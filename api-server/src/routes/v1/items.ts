import { createHash, randomUUID } from 'node:crypto';
import dayjs from 'dayjs';
import { Hono } from 'hono';
import type { Filter } from 'mongodb';
import { authenticateBearer, type BearerVariables } from '../../auth/bearerMiddleware.js';
import { authenticatedRateLimit } from '../../auth/rateLimitMiddleware.js';
import { forbiddenScopeBody, requireScope } from '../../auth/scopeMiddleware.js';
import itemsDAO from '../../dataAccess/itemsDAO.js';
import routinesDAO from '../../dataAccess/routinesDAO.js';
import type { ApplyEntityOpOutcome } from '../../lib/applyEntityOp.js';
import { moveItem } from '../../lib/applyItemMove.js';
import { applyAndPublishOperation, applyAndPublishOperationWithOutcome, OperationValidationError } from '../../lib/applyOperation.js';
import type { BriefState } from '../../lib/briefSource.js';
import { predictTrashGoogleEffect } from '../../lib/calendarPushback.js';
import { parseClosingNote, withClosingNote } from '../../lib/closingNote.js';
import { clearBrief, loadBrief, loadBriefsByItemId, matchesBriefStateFilter, parseBriefBody, writeAuthoredBrief } from '../../lib/itemBriefs.js';
import { parseMoveBody } from '../../lib/itemMove.js';
import { type PriorityItem, priorityComparator, type UserClock } from '../../lib/itemPriorityOrder.js';
import { rankAt, topRanks } from '../../lib/itemRank.js';
import { isDuplicateKeyError } from '../../lib/mongoErrors.js';
import { advanceRoutineAfterDisposal } from '../../lib/routineItemGeneration.js';
import { normalizeMasterEventId } from '../../lib/routineItemRegeneration.js';
import { stableStringify } from '../../lib/stableStringify.js';
import { stampStatusBeforeDone, withoutStatusBeforeDone } from '../../lib/statusBeforeDone.js';
import { lowestRankForUser, topRankForUser } from '../../lib/topRankForUser.js';
import { TRASH_GOOGLE_NOTICES, type TrashGoogleEffect } from '../../lib/trashGoogleEffect.js';
import { hasAtLeastOne } from '../../lib/typeUtils.js';
import { localDateInTimezone, resolveUserTimezone, userLocalDate } from '../../lib/userTimezone.js';
import { type ValidationFailure, validateOperation } from '../../schemas/operations/index.js';
import { STATUS_FIELD_MATRIX, STATUS_SPECIFIC_FIELD_LIST } from '../../schemas/operations/item.js';
import { energySchema } from '../../schemas/operations/shared.js';
import { type ApiTokenScope, type EnergyLevel, type ItemBriefInterface, type ItemInterface, ItemStatus, type OpenItemStatus } from '../../types/entities.js';
import { type PublicItem, presentCompactItem, presentItem } from './projections/item.js';

// 24h content-dedupe window: covers retries / double-taps without collapsing genuine recurring
// captures. Callers wanting strict idempotency should provide externalId instead.
const CONTENT_DEDUPE_WINDOW_HOURS = 24;

// Bulk import limits (issue #19 step 6). Tuned to keep a single request bounded — anything
// larger should be chunked client-side.
const MAX_BULK_ITEMS = 5_000;
const DEFAULT_BULK_CHUNK_SIZE = 100;
const MAX_BULK_CHUNK_SIZE = 500;
// Statuses from which `POST /v1/items/:id/complete` is allowed to move an item to `done`.
// `trash` is intentionally not in this list: a trashed item is disposed-of, not completable.
// Disposing of an item via the public API goes through the dedicated `POST /v1/items/:id/trash`
// endpoint (recoverable soft-delete); `PATCH /v1/items/:id` still rejects `{status: 'trash'}` with
// 409 so the trash transition has exactly one entry point.
const COMPLETABLE_FROM: ReadonlyArray<ItemInterface['status']> = ['inbox', 'nextAction', 'calendar', 'waitingFor', 'somedayMaybe', 'done'];

const ITEM_STATUSES = new Set<ItemInterface['status']>(Object.values(ItemStatus));
const BRIEF_STATES = new Set<BriefState>(['none', 'declined', 'fresh', 'pinnedStale']);

/** Rows read from Mongo always carry `_id`; the optional on `ItemInterface` exists only for pre-insert shapes. */
function persistedId(item: ItemInterface): string {
    if (!item._id) {
        throw new Error('persisted item row is missing _id');
    }
    return item._id;
}

/** Projects an item together with its brief sidecar (one lookup — used by every single-item response). */
async function presentWithBrief(userId: string, item: ItemInterface): Promise<PublicItem> {
    return presentItem(item, await loadBrief(userId, persistedId(item)));
}

/**
 * Projects a page of items with their briefs fetched in ONE `$in` query, never per item, applying
 * the optional `briefState` post-filter (see `ListQuery.briefState`) on the raw rows first.
 */
async function presentPageWithBriefs(userId: string, page: ItemInterface[], wanted: BriefState | undefined): Promise<PublicItem[]> {
    const briefs = await loadBriefsByItemId(userId, page.map(persistedId));
    const paired = page.map((item) => ({ item, brief: briefs.get(persistedId(item)) ?? null }));
    const kept = wanted ? paired.filter(({ item, brief }) => matchesBriefStateFilter(item, brief, wanted)) : paired;
    return kept.map(({ item, brief }) => presentItem(item, brief));
}

/** The fields that clarify an item on create: what PATCH accepts, minus the Google linkage only the sync may set. */
const CREATE_CLARIFYING_FIELDS = [
    'workContextIds',
    'peopleIds',
    'waitingForPersonId',
    'expectedBy',
    'ignoreBefore',
    'timeStart',
    'timeEnd',
    'allDay',
    'energy',
    'time',
    'urgent',
] as const satisfies ReadonlyArray<keyof ItemInterface>;

type ClarifyingFields = Partial<Pick<ItemInterface, (typeof CREATE_CLARIFYING_FIELDS)[number]>>;

type CreateItemBody = Partial<Record<'title' | 'notes' | 'externalId' | 'status' | (typeof CREATE_CLARIFYING_FIELDS)[number], unknown>>;

interface ParsedCreateBody {
    title: string;
    notes?: string;
    externalId?: string;
    /** Absent → `inbox`. */
    status?: OpenItemStatus;
    clarifyingFields?: ClarifyingFields;
}

type CreateBodyError = { code: 'invalid_title' | 'invalid_notes' | 'invalid_external_id' | 'invalid_status'; message: string };

const isOpenStatus = (status: unknown): status is OpenItemStatus =>
    status !== 'done' && status !== 'trash' && ITEM_STATUSES.has(status as ItemInterface['status']);

/** `null` and `allDay: false` mean "not set", as on PATCH. Types and status fit are the snapshot schema's job (`rejectNewItem`). */
function clarifyingFieldsOf(raw: CreateItemBody): ClarifyingFields {
    const sent = CREATE_CLARIFYING_FIELDS.map((field) => [field, raw[field]] as const);
    return Object.fromEntries(sent.filter(([field, value]) => value !== undefined && value !== null && !(field === 'allDay' && value === false)));
}

/** Parses & validates the `POST /items` body. Pure — no DB access. */
function parseCreateBody(raw: CreateItemBody): { ok: true; value: ParsedCreateBody } | { ok: false; error: CreateBodyError } {
    if (typeof raw.title !== 'string' || raw.title.trim() === '') {
        return { ok: false, error: { code: 'invalid_title', message: 'title must be a non-empty string' } };
    }
    if (raw.notes !== undefined && typeof raw.notes !== 'string') {
        return { ok: false, error: { code: 'invalid_notes', message: 'notes must be a string when provided' } };
    }
    if (raw.externalId !== undefined && (typeof raw.externalId !== 'string' || raw.externalId.trim() === '')) {
        return { ok: false, error: { code: 'invalid_external_id', message: 'externalId must be a non-empty string when provided' } };
    }
    const status = raw.status ?? 'inbox';
    if (!isOpenStatus(status)) {
        return { ok: false, error: { code: 'invalid_status', message: 'status must be one of: inbox, nextAction, calendar, waitingFor, somedayMaybe' } };
    }
    const value: ParsedCreateBody = { title: raw.title.trim(), status, clarifyingFields: clarifyingFieldsOf(raw) };
    if (raw.notes !== undefined) value.notes = raw.notes;
    if (raw.externalId !== undefined) value.externalId = (raw.externalId as string).trim();
    return { ok: true, value };
}

/**
 * sha256 hex of `${title}\n${notes ?? ''}` — the dedupe key for unkeyed creates. A clarified item
 * hashes its fields too: "Gym" on Monday and "Gym" on Wednesday are two events, not a retry.
 */
function computeContentHash({ title, notes, clarifyingFields = {} }: ParsedCreateBody): string {
    const text = `${title}\n${notes ?? ''}`;
    const isPlain = Object.keys(clarifyingFields).length === 0;
    return createHash('sha256')
        .update(isPlain ? text : `${text}\n${stableStringify(clarifyingFields)}`)
        .digest('hex');
}

/** Looks up an item in the same list with the same content hash created within the dedupe window. Null if none. */
async function findRecentDuplicate({ user, status, contentHash }: NewItem): Promise<ItemInterface | null> {
    const cutoff = dayjs().subtract(CONTENT_DEDUPE_WINDOW_HOURS, 'hour').toISOString();
    return itemsDAO.findOne({ user, status, contentHash, createdTs: { $gte: cutoff } });
}

type NewItem = ItemInterface & { _id: string; contentHash: string };

/** The row a create body describes, before dedupe and rank minting. */
function buildNewItem(userId: string, body: ParsedCreateBody): NewItem {
    const now = dayjs().toISOString();
    return {
        _id: randomUUID(),
        user: userId,
        status: body.status ?? 'inbox',
        title: body.title,
        createdTs: now,
        updatedTs: now,
        contentHash: computeContentHash(body),
        ...body.clarifyingFields,
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
        ...(body.externalId ? { externalId: body.externalId } : {}),
    };
}

function rejectTimelessCalendarItem(item: ItemInterface): ItemWriteError | null {
    if (item.status !== 'calendar' || (item.timeStart && item.timeEnd)) {
        return null;
    }
    return { status: 400, code: 'missing_calendar_times', message: 'a calendar item needs timeStart and timeEnd' };
}

const hasUtcOffset = (value: string) => /(?:Z|[+-]\d{2}:?\d{2})$/.test(value.slice(10));

/** Only like is compared with like: ordering a floating time against an offset one would need the user's timezone. */
function rejectReversedTimes({ timeStart, timeEnd }: ItemInterface): ItemWriteError | null {
    if (!timeStart || !timeEnd || hasUtcOffset(timeStart) !== hasUtcOffset(timeEnd) || !dayjs(timeEnd).isBefore(timeStart)) {
        return null;
    }
    return { status: 400, code: 'invalid_time_range', message: 'timeEnd is before timeStart', path: ['timeEnd'] };
}

/**
 * `items.capture` is the least-privilege scope for drop-into-the-inbox integrations; filling the other
 * lists (a calendar item reaches Google) is a write.
 */
const canCreateInto = (status: ItemInterface['status'], scopes: readonly ApiTokenScope[]) => status === 'inbox' || scopes.includes('items.write');

/** Everything that makes a new item unstorable, checked before the first write so a refusal leaves nothing behind. */
function rejectNewItem(item: NewItem): ItemWriteError | null {
    const validation = validateOperation({ entityType: 'item', opType: 'create', entityId: item._id, snapshot: item });
    if (!validation.ok) {
        return validationWriteError(validation);
    }
    return rejectTimelessCalendarItem(item) ?? rejectInconsistentAllDayTimes(item) ?? rejectReversedTimes(item);
}

/** Looks up an existing item by user+externalId. Null if none. */
async function findByExternalId(userId: string, externalId: string): Promise<ItemInterface | null> {
    return itemsDAO.findOne({ user: userId, externalId });
}

/**
 * Persists a new item via the shared apply pipeline: insert → log op → fan out (SSE, push,
 * GCal pushback, webhook). The (user, externalId) sparse-unique index can still raise E11000
 * under concurrent inserts — `resolveCreateItem` catches that and resolves to the race-winner.
 */
async function persistNewItem(item: ItemInterface, tokenId: string, rank?: string): Promise<ItemInterface> {
    // Minted here for the single create (above the user's existing ones, `ItemInterface.rank`);
    // the bulk import pre-mints one distinct key per row and passes it in, because its rows are
    // inserted in parallel and would otherwise all read the same minimum.
    const ranked: ItemInterface = { ...item, rank: rank ?? (await topRankForUser(item.user)) };
    await itemsDAO.insertOne(ranked);
    await applyAndPublishOperation(
        item.user,
        { entityType: 'item', opType: 'create', entityId: ranked._id ?? '', snapshot: ranked },
        { deviceId: `api:${tokenId}`, now: ranked.updatedTs },
    );
    return ranked;
}

interface CreateItemContext {
    tokenId: string;
    item: NewItem;
    /** Bulk import only: the pre-minted rank for this row (see `persistNewItem`). */
    rank?: string;
}

/**
 * Resolves `POST /items` against the dedupe rules. Returns the item plus whether it was a replay.
 *
 * Race semantics:
 *   - `externalId` is enforced by a sparse-unique index. If two simultaneous calls slip past the
 *     pre-insert SELECT, the loser's INSERT raises E11000; we re-fetch by externalId and treat
 *     the whole thing as a replay. This makes `externalId` strictly idempotent under concurrency.
 *   - Content-hash dedupe (no externalId) is best-effort: there is no unique index, because a
 *     unique index on (user, status, contentHash) would block genuinely recurring captures
 *     (e.g. "Take medication" each day). Two concurrent identical posts within the dedupe
 *     window can therefore produce two rows. Callers wanting strict idempotency must supply
 *     `externalId` — this is documented in PUBLIC_API.md.
 */
async function resolveCreateItem({ tokenId, item, rank }: CreateItemContext): Promise<{ item: ItemInterface; replayed: boolean }> {
    const { user, externalId } = item;
    const existing = externalId ? await findByExternalId(user, externalId) : await findRecentDuplicate(item);
    if (existing) {
        return { item: existing, replayed: true };
    }
    try {
        return { item: await persistNewItem(item, tokenId, rank), replayed: false };
    } catch (err) {
        // The only unique constraint that can fire here is (user, externalId) — see itemsDAO.ts.
        // The race-winner already inserted; resolve the user's request against that row instead
        // of bubbling a 500. Without externalId, the unique index doesn't apply, so this branch
        // can only be reached when externalId is set — but we guard defensively anyway.
        const winner = isDuplicateKeyError(err) && externalId ? await findByExternalId(user, externalId) : null;
        if (!winner) {
            throw err;
        }
        return { item: winner, replayed: true };
    }
}

interface BulkBody {
    items?: unknown;
    chunkSize?: unknown;
}

interface BulkItemRequest {
    title?: unknown;
    notes?: unknown;
    externalId?: unknown;
}

interface BulkItemResult {
    externalId: string;
    status: 'created' | 'replayed' | 'failed';
    _id?: string;
    error?: string;
    code?: string;
}

interface BulkResponse {
    results: BulkItemResult[];
    counts: { created: number; replayed: number; failed: number };
}

interface BulkContext {
    userId: string;
    tokenId: string;
    items: unknown[];
    chunkSize: number;
}

/** Coerces a caller-provided chunkSize to the supported range, applying the default when missing. */
function clampBulkChunkSize(raw: unknown): number {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
        return DEFAULT_BULK_CHUNK_SIZE;
    }
    return Math.min(raw, MAX_BULK_CHUNK_SIZE);
}

/**
 * Validates a single bulk item. Bulk imports require `externalId` on every item — re-running
 * the import after a partial failure must be idempotent, and that requires a stable per-item key.
 */
function parseBulkItem(raw: BulkItemRequest): { ok: true; value: ParsedCreateBody & { externalId: string } } | { ok: false; error: BulkItemResult } {
    if (raw.externalId === undefined || typeof raw.externalId !== 'string' || raw.externalId.trim() === '') {
        return {
            ok: false,
            error: {
                externalId: typeof raw.externalId === 'string' ? raw.externalId : '',
                status: 'failed',
                code: 'externalId_required',
                error: 'bulk imports require an externalId on every item',
            },
        };
    }
    const externalId = raw.externalId.trim();
    if (typeof raw.title !== 'string' || raw.title.trim() === '') {
        return { ok: false, error: { externalId, status: 'failed', code: 'invalid_title', error: 'title must be a non-empty string' } };
    }
    if (raw.notes !== undefined && typeof raw.notes !== 'string') {
        return { ok: false, error: { externalId, status: 'failed', code: 'invalid_notes', error: 'notes must be a string when provided' } };
    }
    const value: ParsedCreateBody & { externalId: string } = { title: raw.title.trim(), externalId };
    if (raw.notes !== undefined) value.notes = raw.notes;
    return { ok: true, value };
}

/** Processes a single item — pre-validated — and reports its outcome. Failures here are
 * persistence-level (Mongo unavailable, etc.); validation failures never reach this path. */
async function importOneItem(ctx: { userId: string; tokenId: string; body: ParsedCreateBody & { externalId: string }; rank: string }): Promise<BulkItemResult> {
    try {
        const { item, replayed } = await resolveCreateItem({ tokenId: ctx.tokenId, item: buildNewItem(ctx.userId, ctx.body), rank: ctx.rank });
        // resolveCreateItem assigns `_id: randomUUID()` to every persisted item, and pre-existing
        // matches always come from Mongo with `_id` populated, so the optional in ItemInterface._id
        // never applies on this path. Default to '' defensively rather than spreading undefined.
        return { externalId: ctx.body.externalId, status: replayed ? 'replayed' : 'created', _id: item._id ?? '' };
    } catch (err) {
        return {
            externalId: ctx.body.externalId,
            status: 'failed',
            code: 'persistence_failed',
            error: err instanceof Error ? err.message : 'unknown error',
        };
    }
}

/**
 * Validates each row, then processes the batch in chunks. Within a chunk, items are processed in
 * parallel via Promise.all. Across chunks, processing is sequential so a flood of concurrent
 * Mongo connections can't blow up under a 5,000-item import.
 */
async function processBulkImport(ctx: BulkContext): Promise<BulkResponse> {
    const validated: Array<{ ok: true; body: ParsedCreateBody & { externalId: string } } | { ok: false; error: BulkItemResult }> = ctx.items.map((row) => {
        const parsed = parseBulkItem((row ?? {}) as BulkItemRequest);
        return parsed.ok ? { ok: true, body: parsed.value } : { ok: false, error: parsed.error };
    });
    // One distinct rank per row, minted up front above the user's existing keys and in request
    // order: the rows of a chunk are inserted in parallel, so minting inside each insert would
    // hand every one of them the same key. Replayed/failed rows simply leave a gap.
    const ranks = topRanks(await lowestRankForUser(ctx.userId), validated.length);
    const results: BulkItemResult[] = [];
    for (let chunkStart = 0; chunkStart < validated.length; chunkStart += ctx.chunkSize) {
        const chunkEnd = Math.min(chunkStart + ctx.chunkSize, validated.length);
        const chunkResults = await Promise.all(
            validated.slice(chunkStart, chunkEnd).map(async (entry, offset) => {
                if (!entry.ok) {
                    return entry.error;
                }
                return importOneItem({ userId: ctx.userId, tokenId: ctx.tokenId, body: entry.body, rank: rankAt(ranks, chunkStart + offset) });
            }),
        );
        results.push(...chunkResults);
    }
    const counts = results.reduce(
        (acc, r) => {
            acc[r.status] += 1;
            return acc;
        },
        { created: 0, replayed: 0, failed: 0 },
    );
    return { results, counts };
}

interface ListQuery {
    q?: string;
    statuses?: ItemInterface['status'][];
    since?: string;
    /** Exact match on the Google Calendar event id — lets integrations find the item already linked to an event. */
    calendarEventId?: string;
    limit: number;
    /** `updated` (default): updatedTs DESC, keyset-paged. `priority`: the app's order (`priorityComparator`), offset-paged. */
    sort: ListSort;
    cursor?: ListCursor;
    /**
     * Post-filter applied to each fetched page (the state is derived from a hash of the item's
     * current content, so it cannot be a Mongo predicate). A filtered page can come back short
     * or empty while `nextCursor` is still present — callers paginate through.
     */
    briefState?: BriefState;
    /** Any-of match on `workContextIds` — "home or anywhere" in one read. */
    workContextIds?: string[];
    /** Any-of match on the people an item names, in `peopleIds` or as `waitingForPersonId` — "everything about Dana" in one read. */
    personIds?: string[];
    /** Any-of match on `energy`; items with no energy never match. */
    energies?: EnergyLevel[];
    /** `time` (minutes) at most this; items with no estimate never match. */
    maxTime?: number;
    /** `full` (default): every public field + brief. `compact`: the scan fields only (`presentCompactItem`). */
    view: ListView;
}

type ListView = 'full' | 'compact';
type ListSort = 'updated' | 'priority';
type UpdatedCursor = { kind: 'updated'; updatedTs: string; id: string };
type PriorityCursor = { kind: 'priority'; offset: number };
type ListCursor = UpdatedCursor | PriorityCursor;

type ListQueryError = {
    code:
        | 'invalid_status'
        | 'invalid_limit'
        | 'invalid_cursor'
        | 'invalid_brief_state'
        | 'invalid_calendar_event_id'
        | 'invalid_person_id'
        | 'invalid_sort'
        | 'invalid_view'
        | 'invalid_work_context_id'
        | 'invalid_energy'
        | 'invalid_max_time';
    message: string;
};

const LIST_SORTS: ReadonlyArray<ListSort> = ['updated', 'priority'];
const LIST_VIEWS: ReadonlyArray<ListView> = ['full', 'compact'];

function isListSort(raw: string): raw is ListSort {
    return LIST_SORTS.some((sort) => sort === raw);
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

type ListParamResult<T> = { ok: true; value: T } | { ok: false; error: ListQueryError };
type ListParamRefusal = Extract<ListParamResult<never>, { ok: false }>;

/** `status=a,b` → validated status list; `undefined` when absent. */
function parseStatusesParam(raw: string | null): ListParamResult<ItemInterface['status'][] | undefined> {
    if (!raw) {
        return { ok: true, value: undefined };
    }
    const statuses = raw.split(',').map((s) => s.trim());
    const invalid = statuses.find((s) => !ITEM_STATUSES.has(s as ItemInterface['status']));
    if (invalid !== undefined) {
        return { ok: false, error: { code: 'invalid_status', message: `unknown status "${invalid}"` } };
    }
    return { ok: true, value: statuses as ItemInterface['status'][] };
}

function parseLimitParam(raw: string | null): ListParamResult<number> {
    const limit = raw ? Number.parseInt(raw, 10) : DEFAULT_LIMIT;
    if (!Number.isFinite(limit) || limit < 1 || limit > MAX_LIMIT) {
        return { ok: false, error: { code: 'invalid_limit', message: `limit must be between 1 and ${MAX_LIMIT}` } };
    }
    return { ok: true, value: limit };
}

function parseSortParam(raw: string | null): ListParamResult<ListSort> {
    if (raw === null || raw === '') {
        return { ok: true, value: 'updated' };
    }
    return isListSort(raw) ? { ok: true, value: raw } : { ok: false, error: { code: 'invalid_sort', message: 'sort must be one of: updated, priority' } };
}

/** A cursor is a position in ONE order, so one minted under the other sort is refused rather than misread. */
function parseCursorParam(raw: string | null, sort: ListSort): ListParamResult<ListQuery['cursor']> {
    const cursor = parseCursor(raw);
    if (cursor === 'invalid' || (cursor !== null && cursor.kind !== sort)) {
        return { ok: false, error: { code: 'invalid_cursor', message: `cursor is malformed or was not issued for sort=${sort}` } };
    }
    return { ok: true, value: cursor ?? undefined };
}

function parseBriefStateParam(raw: string | null): ListParamResult<BriefState | undefined> {
    if (raw === null) {
        return { ok: true, value: undefined };
    }
    if (!BRIEF_STATES.has(raw as BriefState)) {
        return { ok: false, error: { code: 'invalid_brief_state', message: `briefState must be one of: ${[...BRIEF_STATES].join(', ')}` } };
    }
    return { ok: true, value: raw as BriefState };
}

function parseViewParam(raw: string | null): ListParamResult<ListView> {
    const view = LIST_VIEWS.find((candidate) => candidate === (raw || 'full'));
    return view ? { ok: true, value: view } : { ok: false, error: { code: 'invalid_view', message: 'view must be one of: full, compact' } };
}

/** `param=a,b` → the ids (any-of); absent → no filter. Present but naming no id is refused with `refusal`, never read as "all". */
function parseIdListParam(raw: string | null, refusal: ListParamRefusal): ListParamResult<string[] | undefined> {
    if (raw === null) {
        return { ok: true, value: undefined };
    }
    const ids = raw
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id !== '');
    return hasAtLeastOne(ids) ? { ok: true, value: ids } : refusal;
}

const NO_WORK_CONTEXT_ID = {
    ok: false,
    error: { code: 'invalid_work_context_id', message: 'workContextId must name at least one work context id' },
} as const satisfies ListParamRefusal;

const NO_PERSON_ID = {
    ok: false,
    error: { code: 'invalid_person_id', message: 'personId must name at least one person id' },
} as const satisfies ListParamRefusal;

/** `energy=low,medium` → the levels (any-of); absent → no filter. Naming no level, or an unknown one, is refused. */
function parseEnergiesParam(raw: string | null): ListParamResult<EnergyLevel[] | undefined> {
    if (raw === null) {
        return { ok: true, value: undefined };
    }
    const energies = raw
        .split(',')
        .map((level) => level.trim())
        .filter((level) => level !== '')
        .map((level) => energySchema.safeParse(level));
    const levels = energies.flatMap((parsed) => (parsed.success ? [parsed.data] : []));
    if (!hasAtLeastOne(levels) || levels.length !== energies.length) {
        return { ok: false, error: { code: 'invalid_energy', message: `energy must list one or more of: ${energySchema.options.join(', ')}` } };
    }
    return { ok: true, value: levels };
}

/** `maxTime=5` → a non-negative finite number of minutes; absent → no filter. */
function parseMaxTimeParam(raw: string | null): ListParamResult<number | undefined> {
    if (raw === null) {
        return { ok: true, value: undefined };
    }
    // Plain decimal minutes only: Number() alone would read '' as 0 and accept '0x10' or '1e2'.
    if (!/^\d+(\.\d+)?$/.test(raw)) {
        return { ok: false, error: { code: 'invalid_max_time', message: 'maxTime must be a non-negative number of minutes' } };
    }
    return { ok: true, value: Number(raw) };
}

/** The "what can I do right now" filters: how much energy and how many minutes the task asks for. */
function parseEffortParams(url: URL): ListParamResult<Pick<ListQuery, 'energies' | 'maxTime'>> {
    const energies = parseEnergiesParam(url.searchParams.get('energy'));
    if (!energies.ok) {
        return energies;
    }
    const maxTime = parseMaxTimeParam(url.searchParams.get('maxTime'));
    if (!maxTime.ok) {
        return maxTime;
    }
    const energyFilter = energies.value ? { energies: energies.value } : {};
    const timeFilter = maxTime.value !== undefined ? { maxTime: maxTime.value } : {};
    return { ok: true, value: { ...energyFilter, ...timeFilter } };
}

/** `calendarEventId=` must be non-blank when present; absent → no filter. */
function parseCalendarEventIdParam(raw: string | null): ListParamResult<string | undefined> {
    if (raw === null) {
        return { ok: true, value: undefined };
    }
    const trimmed = raw.trim();
    if (trimmed === '') {
        return { ok: false, error: { code: 'invalid_calendar_event_id', message: 'calendarEventId must be a non-empty string when provided' } };
    }
    return { ok: true, value: trimmed };
}

/** Parses & validates list query params. Pure. */
function parseListQuery(url: URL): ListParamResult<ListQuery> {
    const statuses = parseStatusesParam(url.searchParams.get('status'));
    if (!statuses.ok) {
        return statuses;
    }
    const limit = parseLimitParam(url.searchParams.get('limit'));
    if (!limit.ok) {
        return limit;
    }
    const sort = parseSortParam(url.searchParams.get('sort'));
    if (!sort.ok) {
        return sort;
    }
    const cursor = parseCursorParam(url.searchParams.get('cursor'), sort.value);
    if (!cursor.ok) {
        return cursor;
    }
    const briefState = parseBriefStateParam(url.searchParams.get('briefState'));
    if (!briefState.ok) {
        return briefState;
    }
    const calendarEventId = parseCalendarEventIdParam(url.searchParams.get('calendarEventId'));
    if (!calendarEventId.ok) {
        return calendarEventId;
    }
    const view = parseViewParam(url.searchParams.get('view'));
    if (!view.ok) {
        return view;
    }
    const workContextIds = parseIdListParam(url.searchParams.get('workContextId'), NO_WORK_CONTEXT_ID);
    if (!workContextIds.ok) {
        return workContextIds;
    }
    const personIds = parseIdListParam(url.searchParams.get('personId'), NO_PERSON_ID);
    if (!personIds.ok) {
        return personIds;
    }
    const effort = parseEffortParams(url);
    if (!effort.ok) {
        return effort;
    }
    const q = url.searchParams.get('q') ?? undefined;
    const since = url.searchParams.get('since') || undefined;
    return {
        ok: true,
        value: {
            limit: limit.value,
            sort: sort.value,
            view: view.value,
            ...(q !== undefined ? { q } : {}),
            ...(statuses.value ? { statuses: statuses.value } : {}),
            ...(since ? { since } : {}),
            ...(cursor.value ? { cursor: cursor.value } : {}),
            ...(briefState.value ? { briefState: briefState.value } : {}),
            ...(calendarEventId.value ? { calendarEventId: calendarEventId.value } : {}),
            ...(workContextIds.value ? { workContextIds: workContextIds.value } : {}),
            ...(personIds.value ? { personIds: personIds.value } : {}),
            ...effort.value,
        },
    };
}

function encodeCursorPayload(payload: Record<string, unknown>): string {
    return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

/** Encodes the last item's (updatedTs, _id) as an opaque base64url cursor (`sort=updated`). */
function encodeCursor(item: ItemInterface): string {
    return encodeCursorPayload({ u: item.updatedTs, i: item._id });
}

/** The cursor of a `sort=priority` page: the offset of the next row in the priority order. */
function encodePriorityCursor(offset: number): string {
    return encodeCursorPayload({ o: offset });
}

function cursorFromPayload(decoded: { u?: unknown; i?: unknown; o?: unknown }): ListCursor | 'invalid' {
    if (typeof decoded.u === 'string' && typeof decoded.i === 'string') {
        return { kind: 'updated', updatedTs: decoded.u, id: decoded.i };
    }
    if (typeof decoded.o === 'number' && Number.isInteger(decoded.o) && decoded.o >= 0) {
        return { kind: 'priority', offset: decoded.o };
    }
    return 'invalid';
}

/** Decodes a cursor or returns 'invalid' on malformed input. null when absent. */
function parseCursor(raw: string | null): ListCursor | null | 'invalid' {
    if (!raw) {
        return null;
    }
    try {
        return cursorFromPayload(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { u?: unknown; i?: unknown; o?: unknown });
    } catch {
        return 'invalid';
    }
}

/**
 * Google Calendar linkage lives in two fields: `calendarEventId` (standalone events, series
 * masters) and `calendarInstanceEventId` (a routine occurrence's own instance id). An integration
 * holding an id from Google cannot know which one the sync used, so both are matched.
 */
function calendarEventClause(eventId: string): Filter<ItemInterface> {
    return { $or: [{ calendarEventId: eventId }, { calendarInstanceEventId: eventId }] };
}

/** An item names a person either as an association (`peopleIds`) or as the one it waits on (`waitingForPersonId`). */
function personClause(personIds: string[]): Filter<ItemInterface> {
    return { $or: [{ peopleIds: { $in: personIds } }, { waitingForPersonId: { $in: personIds } }] };
}

/** Case-insensitive literal substring match on title and notes. Acceptable for the GTD scale — a full-text index would be the next step. */
function searchClause(q: string): Filter<ItemInterface> {
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = { $regex: escaped, $options: 'i' };
    return { $or: [{ title: regex }, { notes: regex }] };
}

/** Strictly-less-than (updatedTs, _id): updatedTs DESC primary key, _id DESC tiebreak so same-millisecond writes paginate deterministically. */
function cursorClause(cursor: UpdatedCursor): Filter<ItemInterface> {
    return { $or: [{ updatedTs: { $lt: cursor.updatedTs } }, { updatedTs: cursor.updatedTs, _id: { $lt: cursor.id } }] };
}

interface ListPage {
    page: ItemInterface[];
    nextCursor?: string;
    /** Every row the filters match across all pages — before any `briefState` post-filter. */
    total: number;
}

interface PagingFacts {
    nextCursor?: string;
    total?: number;
}

/** `total` is left out under a `briefState` filter: it drops rows only after the page is read, so the count would overstate the result. */
function pagingFacts({ nextCursor, total }: ListPage, query: ListQuery): PagingFacts {
    return { ...(nextCursor ? { nextCursor } : {}), ...(query.briefState ? {} : { total }) };
}

/** The paging facts lead and the items trail: a reader that truncates long tool output (voice mode) loses the end of the body, never the cursor. */
function listEnvelope<T>(items: T[], paging: PagingFacts) {
    return { ...paging, items };
}

function withoutCursor({ cursor: _cursor, ...query }: ListQuery): ListQuery {
    return query;
}

/** `sort=updated`: updatedTs DESC straight from Mongo, keyset-paged on (updatedTs, _id). */
async function updatedPage(userId: string, query: ListQuery): Promise<ListPage> {
    // Fetch limit+1 to detect another page from this read alone; the count beside it only reports `total`.
    const [rows, total] = await Promise.all([
        itemsDAO.findArray(buildListFilter(userId, query), { sort: { updatedTs: -1, _id: -1 }, limit: query.limit + 1 }),
        // Counted without the cursor clause, so every page reports the same total.
        itemsDAO.countDocuments(buildListFilter(userId, withoutCursor(query))),
    ]);
    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const last = page.at(-1);
    // The cursor is derived from the UNFILTERED page so a briefState post-filter never skips rows.
    return hasMore && last ? { page, total, nextCursor: encodeCursor(last) } : { page, total };
}

// Exactly the fields `priorityComparator` reads — the in-memory sort never loads notes or calendar anchors.
const PRIORITY_SORT_FIELDS = {
    _id: 1,
    user: 1,
    status: 1,
    title: 1,
    rank: 1,
    createdTs: 1,
    updatedTs: 1,
    expectedBy: 1,
    ignoreBefore: 1,
    timeStart: 1,
    allDay: 1,
};

function withPriorityId(row: ItemInterface): PriorityItem[] {
    return row._id ? [{ ...row, _id: row._id }] : [];
}

/** The user's day as the priority order reads it: their reported timezone and local today. */
async function userClock(userId: string): Promise<UserClock> {
    const timeZone = await resolveUserTimezone(userId);
    return { timeZone, today: localDateInTimezone(timeZone) };
}

/** Full documents for `ids`, returned in `ids` order (a row deleted since the key read simply drops out). */
async function fullRowsInOrder(userId: string, ids: readonly string[]): Promise<ItemInterface[]> {
    const rows = await itemsDAO.findArray({ user: userId, _id: { $in: [...ids] } });
    const byId = new Map(rows.map((row) => [row._id, row]));
    return ids.flatMap((id) => byId.get(id) ?? []);
}

/**
 * `sort=priority`: the app's order (`priorityComparator`). The expected day and the tickler depend
 * on the user's timezone, so the order cannot be a Mongo sort: every matching row's SORT KEYS are
 * read (a small projection, so even years of done items stay a light read) and sorted in memory,
 * then only the page's full documents are loaded. Pages are offsets into that order — an edit
 * between two page reads can shift a row across the boundary (read twice or skipped); a caller
 * needing an exact snapshot reads it in one page (`limit` up to the max) narrowed by `status`.
 */
async function priorityPage(userId: string, query: ListQuery): Promise<ListPage> {
    const [keys, clock] = await Promise.all([itemsDAO.findArray(buildListFilter(userId, query), { projection: PRIORITY_SORT_FIELDS }), userClock(userId)]);
    const offset = query.cursor?.kind === 'priority' ? query.cursor.offset : 0;
    const end = offset + query.limit;
    const pageIds = keys
        .flatMap(withPriorityId)
        .sort(priorityComparator(clock))
        .slice(offset, end)
        .map((row) => row._id);
    const page = await fullRowsInOrder(userId, pageIds);
    const total = keys.length;
    return end < total ? { page, total, nextCursor: encodePriorityCursor(end) } : { page, total };
}

/**
 * Builds the Mongo filter for `GET /items`. Status defaults to "everything except trash" so
 * scripts asking for the user's stuff don't have to filter trash explicitly. Each optional
 * predicate is its own `$or` clause, combined under `$and` so they never clobber each other.
 */
function buildListFilter(userId: string, query: ListQuery): Filter<ItemInterface> {
    const filter: Filter<ItemInterface> = {
        user: userId,
        status: query.statuses ? { $in: query.statuses } : { $ne: 'trash' },
    };
    if (query.since) {
        filter.updatedTs = { $gt: query.since };
    }
    const clauses = [
        ...(query.calendarEventId ? [calendarEventClause(query.calendarEventId)] : []),
        ...(query.workContextIds ? [{ workContextIds: { $in: query.workContextIds } }] : []),
        ...(query.personIds ? [personClause(query.personIds)] : []),
        ...(query.energies ? [{ energy: { $in: query.energies } }] : []),
        ...(query.maxTime !== undefined ? [{ time: { $lte: query.maxTime } }] : []),
        ...(query.q ? [searchClause(query.q)] : []),
        ...(query.cursor?.kind === 'updated' ? [cursorClause(query.cursor)] : []),
    ];
    if (hasAtLeastOne(clauses)) {
        filter.$and = clauses;
    }
    return filter;
}

interface CompleteContext {
    userId: string;
    tokenId: string;
    itemId: string;
    /** See `lib/closingNote.ts`. Ignored when the item already has the target status, so a retry never stacks a second note. */
    closingNote: string | null;
}

type CompleteResult =
    | { ok: true; item: ItemInterface; alreadyDone: boolean }
    | { ok: false; status: 404 | 409; code: 'not_found' | 'not_completable'; message: string };

/**
 * How to put the closing note on an item, dated by the user's own calendar day. The day is looked up
 * here, before the caller reads the item, so nothing slow sits between that read and its write.
 */
async function closingAnnotator(userId: string, closingNote: string | null): Promise<(item: ItemInterface) => ItemInterface> {
    if (closingNote === null) {
        return (item) => item;
    }
    const date = await userLocalDate(userId);
    return (item) => ({ ...item, notes: withClosingNote(item.notes, { text: closingNote, date }) });
}

/** Marks an item done if allowed; idempotent for already-done items. */
async function completeItem({ userId, tokenId, itemId, closingNote }: CompleteContext): Promise<CompleteResult> {
    const withNote = await closingAnnotator(userId, closingNote);
    const existing = await itemsDAO.findByOwnerAndId(itemId, userId);
    if (!existing) {
        return { ok: false, status: 404, code: 'not_found', message: 'item not found' };
    }
    if (existing.status === 'done') {
        return { ok: true, item: existing, alreadyDone: true };
    }
    if (!COMPLETABLE_FROM.includes(existing.status)) {
        return { ok: false, status: 409, code: 'not_completable', message: `cannot complete item in status "${existing.status}"` };
    }
    // `done` items strip status-specific fields (energy/timeStart/etc) so the snapshot conforms
    // to the status→field matrix. The shared apply pipeline enforces this in strict-mode after
    // the audit lands; doing it here keeps the existing tests green.
    const now = dayjs().toISOString();
    // Built from the stored row, so there is no device value to trust: stamp from the row's own status.
    const updated: ItemInterface = stampStatusBeforeDone(
        existing,
        withoutStatusBeforeDone(sanitizeForStatus({ ...withNote(existing), status: 'done', updatedTs: now })),
    );
    await applyAndPublishOperation(userId, { entityType: 'item', opType: 'update', entityId: itemId, snapshot: updated }, { deviceId: `api:${tokenId}`, now });
    // If the item belonged to an active nextAction routine, advance the series by generating the
    // next occurrence's item. Mirrors the client-side `maybeCreateNextRoutineItem` so completing
    // a routine-linked item via the public API doesn't leave the series stranded. The helper is
    // a no-op for non-routine / non-nextAction / inactive routines and swallows its own errors.
    await maybeAdvanceRoutineForItem(existing, { userId, tokenId });
    return { ok: true, item: updated, alreadyDone: false };
}

/**
 * If the freshly-disposed item is tied to a nextAction routine, run the server-side generator to
 * produce the next occurrence. Resolves the routine snapshot via the DAO (the item only carries
 * the routineId, not the routine itself) and hands off to `advanceRoutineAfterDisposal`.
 * Errors inside the generator are already logged + swallowed there — `await` is still used so the
 * fan-out has settled before the request returns.
 */
async function maybeAdvanceRoutineForItem(item: ItemInterface, ctx: { userId: string; tokenId: string }): Promise<void> {
    if (!item.routineId) {
        return;
    }
    const routine = await routinesDAO.findByOwnerAndId(item.routineId, ctx.userId);
    if (!routine?.active) {
        return;
    }
    await advanceRoutineAfterDisposal({ userId: ctx.userId, deviceId: `api:${ctx.tokenId}` }, routine, dayjs().toDate());
}

interface TrashContext {
    userId: string;
    tokenId: string;
    itemId: string;
    /** See `lib/closingNote.ts`. Ignored when the item already has the target status, so a retry never stacks a second note. */
    closingNote: string | null;
}

type TrashResult =
    | { ok: true; item: ItemInterface; alreadyTrashed: boolean; googleEffect?: TrashGoogleEffect | undefined }
    | { ok: false; status: 404; code: 'not_found'; message: string };

/**
 * Soft-deletes an item by moving it to `status: 'trash'` — the RECOVERABLE disposal primitive for
 * the public API. A trashed item still exists in the collection and surfaces in the in-app Trash
 * view, where the user can restore it; contrast with a hard `opType: 'delete'` (physical row
 * removal), which `/v1/operations/batch` now rejects for items precisely because it is
 * unrecoverable. Idempotent — trashing an already-trashed item returns it unchanged.
 *
 * `trash` accepts every status-specific field per the matrix (it is archival, like `done`), so the
 * snapshot is preserved as-is — no field sanitisation. Trashing a routine-linked item advances the
 * series via `maybeAdvanceRoutineForItem`, identical to `completeItem`. Note this only generates
 * the next item for `nextAction` routines (`advanceRoutineAfterDisposal` hard-returns for calendar
 * routines); the client's `clarifyToTrash` additionally records a `skipped` exception for calendar
 * routines, which the public API does not — a pre-existing parity gap shared with `completeItem`.
 */
async function trashItem({ userId, tokenId, itemId, closingNote }: TrashContext): Promise<TrashResult> {
    const withNote = await closingAnnotator(userId, closingNote);
    const existing = await itemsDAO.findByOwnerAndId(itemId, userId);
    if (!existing) {
        return { ok: false, status: 404, code: 'not_found', message: 'item not found' };
    }
    if (existing.status === 'trash') {
        return { ok: true, item: existing, alreadyTrashed: true };
    }
    const now = dayjs().toISOString();
    const updated: ItemInterface = { ...withNote(existing), status: 'trash', updatedTs: now };
    // Predicted from the PRE-trash state, before the write: advancing the routine can deactivate it.
    const googleEffect = await predictTrashGoogleEffect(existing, userId);
    await applyAndPublishOperation(userId, { entityType: 'item', opType: 'update', entityId: itemId, snapshot: updated }, { deviceId: `api:${tokenId}`, now });
    await maybeAdvanceRoutineForItem(existing, { userId, tokenId });
    return { ok: true, item: updated, alreadyTrashed: false, googleEffect };
}

// ── PATCH /v1/items/:id (full-surface update) ──────────────────────────────────────────────
//
// Phase 3 broadened this from a clarify-only handler to a general update surface: any status
// transition allowed by the matrix (inbox → nextAction/waitingFor/somedayMaybe/calendar/done/trash,
// nextAction → calendar, calendar → done, etc.) and any user-settable field including `title`,
// `timeStart`/`timeEnd` for calendar items, etc. The route layer just narrows the writable-key
// set; the apply pipeline's `strict: true` mode enforces every type, the status×field matrix,
// and `floatingDateTime` rules via `RoutineSnapshotSchema`/`ItemSnapshotSchema`.
//
// Sending `null` for an optional field clears it (see `PATCH_CLEARABLE_FIELDS`); `title`/`status`
// (required) and the GCal linkage ids (see `PATCH_CALENDAR_LINKAGE_FIELDS`) reject `null` with
// `400 not_clearable`.
//
// Requires the `items.write` scope.

// User-settable fields. Server-managed (`_id`, `user`, `createdTs`, `updatedTs`, `routineId`,
// `contentHash`, `lastPushedToGCalTs`, `lastSyncedFromGCalTs`, `lastSyncedNotes`, `externalId`)
// are intentionally excluded — the route layer rejects them as `forbidden_field` before Zod
// would (the snapshot schema is `.strict()` so it would also reject, but a friendlier route-level
// error helps integrations debug). `routineId` cannot be set via the public API — items born of
// a routine are server-generated; reassigning by hand would silently desynchronize the routine's
// generation cursor.
const PATCH_WRITABLE_FIELDS = new Set<keyof ItemInterface>([
    'status',
    'title',
    'notes',
    'workContextIds',
    'peopleIds',
    'waitingForPersonId',
    'expectedBy',
    'ignoreBefore',
    'timeStart',
    'timeEnd',
    'allDay',
    'calendarEventId',
    'calendarIntegrationId',
    'calendarSyncConfigId',
    'energy',
    'time',
    'urgent',
]);

/**
 * Removed fields that integrations written against the old contract may still send. Accepted and
 * DROPPED — both as an assignment and as a `null` clear — rather than rejected, because breaking
 * changes ship as `/v2` (PUBLIC_API.md) and a 400 here would break every caller echoing an old
 * read. `focus` was replaced by the read-only `rank` priority order; `rank` itself is NOT writable
 * here (forbidden_field) — reorder in the app, or round-trip it through `/v1/operations/batch`.
 */
const PATCH_DEPRECATED_FIELDS: ReadonlySet<string> = new Set(['focus']);

/** The body without the deprecated keys — what the merge below actually applies. */
function dropDeprecatedPatchFields(raw: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(raw).filter(([key]) => !PATCH_DEPRECATED_FIELDS.has(key)));
}

// Linkage to a real Google Calendar event is not a plain optional field: dropping it while the
// item stays `calendar` makes pushback (`handleItemPush`) treat the item as never-pushed and mint
// a SECOND event, orphaning the first — and clearing only `calendarIntegrationId` would route the
// next update to the default integration instead of the event's real one. Detaching from GCal is
// a status transition (→ nextAction/etc.), which routes through `hydrateCalendarDetachSnapshots`
// and deletes the event properly.
const PATCH_CALENDAR_LINKAGE_FIELDS = new Set<keyof ItemInterface>(['calendarEventId', 'calendarIntegrationId', 'calendarSyncConfigId']);

// Fields a caller may clear by sending `null`: every writable field except the two that are
// required on every item (`title`, `status`) and the GCal linkage above. `null` is the JSON-native
// way to say "unset" — an empty string would still have to pass `nonEmptyString`, and omitting the
// key means "leave as is" on a merge-style PATCH, so without this there was no way to drop e.g.
// `waitingForPersonId` once set (short of trashing the item and recreating it).
const PATCH_CLEARABLE_FIELDS = new Set<keyof ItemInterface>(
    [...PATCH_WRITABLE_FIELDS].filter((field) => field !== 'title' && field !== 'status' && !PATCH_CALENDAR_LINKAGE_FIELDS.has(field)),
);

/** A PATCH body split into fields to assign and fields to clear (`null`-valued keys). */
interface PartitionedPatch {
    assignments: Record<string, unknown>;
    clearedFields: string[];
}

function partitionPatchBody(raw: Record<string, unknown>): PartitionedPatch {
    const entries = Object.entries(raw);
    return {
        assignments: Object.fromEntries(entries.filter(([, value]) => value !== null)),
        clearedFields: entries.filter(([, value]) => value === null).map(([key]) => key),
    };
}

function withClearedFieldsRemoved(item: ItemInterface, clearedFields: ReadonlyArray<string>): ItemInterface {
    const dropped = new Set(clearedFields);
    return Object.fromEntries(Object.entries(item).filter(([key]) => !dropped.has(key))) as ItemInterface;
}

function notClearableError(field: string): ItemWriteError {
    const reason = PATCH_CALENDAR_LINKAGE_FIELDS.has(field as keyof ItemInterface)
        ? "cannot be cleared — change the item's status to detach it from Google Calendar"
        : 'is required and cannot be cleared with null';
    return { status: 400, code: 'not_clearable', message: `field "${field}" ${reason}`, path: [field] };
}

/**
 * Body-shape guards that need no DB access, in order: empty → forbidden key → un-clearable
 * `null` → trash transition. Returns the first failure or `null` when the body is acceptable.
 */
function rejectPatchBody(raw: Record<string, unknown>, clearedFields: ReadonlyArray<string>): ItemWriteError | null {
    if (Object.keys(raw).length === 0) {
        return { status: 400, code: 'empty_body', message: 'PATCH body must include at least one field' };
    }
    const forbidden = Object.keys(raw).find((key) => !PATCH_WRITABLE_FIELDS.has(key as keyof ItemInterface) && !PATCH_DEPRECATED_FIELDS.has(key));
    if (forbidden !== undefined) {
        return { status: 400, code: 'forbidden_field', message: `field "${forbidden}" cannot be set via the public API` };
    }
    const unclearable = clearedFields.find((key) => !PATCH_CLEARABLE_FIELDS.has(key as keyof ItemInterface));
    if (unclearable !== undefined) {
        return notClearableError(unclearable);
    }
    // Trashing has exactly one public entry point: POST /v1/items/:id/trash (which also handles
    // routine advancement). PATCH keeps rejecting `{status: 'trash'}` so callers can't reach the
    // trash transition through the general-purpose update surface — funnelling it through the
    // dedicated endpoint keeps the disposal semantics (idempotency, routine advancement) in one
    // place and avoids PATCH having to special-case routine advancement for a trash transition.
    //
    // Note on routine advancement via replay: a `trash` snapshot can still arrive through
    // `/v1/operations/batch` (replay of a client-originated trash op). That path does NOT trigger
    // server-side `advanceRoutineAfterDisposal` — the client already ran its own
    // `maybeCreateNextRoutineItem` when it staged the trash op locally, so advancing again would
    // double-create the tail item.
    // Bracket access is required by `noPropertyAccessFromIndexSignature` on the `Record` type;
    // suppress Biome's dot-notation preference, which would conflict with tsc.
    // biome-ignore lint/complexity/useLiteralKeys: see above.
    if (raw['status'] === 'trash') {
        return { status: 409, code: 'invalid_transition', message: 'PATCH cannot transition to status "trash" — undeleting requires the in-app UI' };
    }
    return null;
}

type ItemWriteError = {
    status: 400 | 404 | 409;
    code: string;
    message: string;
    path?: ReadonlyArray<string | number>;
    extra?: { status: string; field: string } | CalendarEventOwner;
};

function writeErrorBody({ message, code, path, extra }: ItemWriteError) {
    return { error: message, code, ...(path ? { path } : {}), ...(extra ? { extra } : {}) };
}

interface PatchContext {
    userId: string;
    tokenId: string;
    itemId: string;
    raw: Record<string, unknown>;
}

type PatchResult = { ok: true; item: ItemInterface } | { ok: false; error: ItemWriteError };

/**
 * The row already linked to a Google Calendar event: a `calendar`/`done` item (standalone, or a
 * routine occurrence holding the instance id) or an active routine's series.
 */
type CalendarEventOwner = { ownerType: 'item' | 'routine'; ownerId: string };

/**
 * Series master behind any spelling of an event id. Google instance ids are
 * `<master>_<YYYYMMDD[THHMMSSZ]>` and split successors `<master>_R<anchor>`; the master itself is
 * base32hex and never contains `_`, so stripping both suffixes is safe.
 */
function masterEventIdOf(eventId: string): string {
    return normalizeMasterEventId(eventId.replace(/_\d{8}(T\d{6}Z?)?$/, ''));
}

/**
 * Item-side ownership predicate. Mirrors both unique indexes in `itemsDAO.ts`: the status-scoped
 * one on `calendarEventId` — widened to `done`, since a completed item keeps its Google event
 * (✓ marker) and a second link would wipe that marker — and the presence-only one on
 * `calendarInstanceEventId`, which even a trashed occurrence keeps. `trash` rows on
 * `calendarEventId` are excluded on purpose: standalone trash deleted the event, so relinking is legitimate.
 */
function itemOwnerPredicate(userId: string, eventId: string, itemId: string): Filter<ItemInterface> {
    return {
        user: userId,
        _id: { $ne: itemId },
        $or: [{ status: { $in: ['calendar', 'done'] }, calendarEventId: eventId }, { calendarInstanceEventId: eventId }],
    };
}

/**
 * Finds who already owns `eventId` for this user, ignoring `itemId` itself (re-sending an item's
 * own linkage is a no-op, not a conflict). Routines are matched by the derived master id, since
 * an item pointing at a series master or one of its instances would be rerouted by pushback.
 */
async function findCalendarEventOwner(userId: string, eventId: string, itemId: string): Promise<CalendarEventOwner | null> {
    const item = await itemsDAO.findOne(itemOwnerPredicate(userId, eventId, itemId));
    if (item?._id) {
        return { ownerType: 'item', ownerId: item._id };
    }
    const routine = await routinesDAO.findOne({ user: userId, active: true, calendarEventId: masterEventIdOf(eventId) });
    return routine?._id ? { ownerType: 'routine', ownerId: routine._id } : null;
}

function calendarEventLinkedError(calendarEventId: string, owner: CalendarEventOwner | null): ItemWriteError {
    return {
        status: 409,
        code: 'calendar_event_linked',
        message: `calendar event "${calendarEventId}" is already linked to another ${owner?.ownerType ?? 'entity'} — update that one instead of linking a second item`,
        ...(owner ? { extra: owner } : {}),
    };
}

/**
 * Refuses a PATCH that would point this item at a Google Calendar event another live row already
 * owns. The unique index would make the apply a silent `skipped_duplicate_key`; checking up front
 * names the owner so an integration can update the right row instead of creating an orphan
 * (the 2026-09-27 duplicate-calendar-item incident). Null when the linkage is free or unchanged.
 */
async function rejectConflictingCalendarLink(existing: ItemInterface, assignments: Record<string, unknown>): Promise<ItemWriteError | null> {
    const { calendarEventId: requested } = assignments;
    if (typeof requested !== 'string' || requested === existing.calendarEventId) {
        return null;
    }
    const owner = await findCalendarEventOwner(existing.user, requested, persistedId(existing));
    return owner ? calendarEventLinkedError(requested, owner) : null;
}

/**
 * Maps a non-`applied` outcome to the error the caller must see. The write never reached the
 * collection, so answering 200 with the merged snapshot would misreport it as done.
 */
async function patchOutcomeError(outcome: Exclude<ApplyEntityOpOutcome, 'applied'>, ctx: PatchContext, attempted: ItemInterface): Promise<ItemWriteError> {
    switch (outcome) {
        case 'skipped_missing':
            return { status: 404, code: 'not_found', message: 'item not found' };
        case 'skipped_stale':
            return {
                status: 409,
                code: 'stale_write',
                message: 'the item changed concurrently (its updatedTs is ahead of this write) — re-read it and retry',
            };
        case 'skipped_duplicate_key': {
            // PATCH cannot write `calendarInstanceEventId`, so a duplicate key here is the event id
            // the caller asked for; the generic branch is a defensive fallback only.
            const calendarEventId = attempted.calendarEventId;
            if (!calendarEventId) {
                return { status: 409, code: 'entity_conflict', message: 'the write claims a unique key that another row owns — change not applied' };
            }
            return calendarEventLinkedError(calendarEventId, await findCalendarEventOwner(ctx.userId, calendarEventId, ctx.itemId));
        }
    }
}

function validationWriteError(failure: ValidationFailure): ItemWriteError {
    return {
        status: 400,
        code: failure.code,
        message: failure.message,
        ...(failure.path ? { path: failure.path } : {}),
        // Propagate `extra: { status, field }` for status_field_violation so callers can
        // programmatically branch on the offending matrix cell.
        ...(failure.code === 'status_field_violation' && failure.extra ? { extra: failure.extra } : {}),
    };
}

/**
 * Runs the merged snapshot through the strict apply pipeline. Returns the error the caller must
 * see when the write was refused (schema/matrix violation) or never landed (non-`applied`
 * outcome); null when it applied. `snapshot.updatedTs` is the server stamp for this write.
 */
async function applyPatchSnapshot(ctx: PatchContext, snapshot: ItemInterface): Promise<ItemWriteError | null> {
    try {
        const { outcome } = await applyAndPublishOperationWithOutcome(
            ctx.userId,
            { entityType: 'item', opType: 'update', entityId: ctx.itemId, snapshot },
            { deviceId: `api:${ctx.tokenId}`, now: snapshot.updatedTs, strict: true },
        );
        return outcome === 'applied' ? null : await patchOutcomeError(outcome, ctx, snapshot);
    } catch (err) {
        if (err instanceof OperationValidationError) {
            return validationWriteError(err.failure);
        }
        throw err;
    }
}

/** `allDay: false` means "timed", which is stored as the flag's absence — so it clears like `null`. */
function withAllDayFalseAsClear(body: Record<string, unknown>): Record<string, unknown> {
    const { allDay } = body;
    return allDay === false ? { ...body, allDay: null } : body;
}

const ALL_DAY_TIME_FIELDS = ['allDay', 'timeStart', 'timeEnd', 'status'] as const satisfies ReadonlyArray<keyof ItemInterface>;

/** Only a patch that writes the timing (or enters `calendar`) is checked, so legacy rows stay editable. */
function touchesCalendarTimes(body: Record<string, unknown>): boolean {
    return ALL_DAY_TIME_FIELDS.some((field) => field in body);
}

function isBooleanOrAbsent(value: unknown): boolean {
    return value === undefined || typeof value === 'boolean';
}

function isDateOnly(value: string | undefined): boolean {
    return value !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * The flag and the time shape must agree, or Google gets a 00:00–24:00 timed block for an
 * "all-day" item (or a date where it needs a time). All-day: both `YYYY-MM-DD`, end exclusive
 * (after the start). Timed: neither is date-only.
 */
function rejectInconsistentAllDayTimes(item: ItemInterface): ItemWriteError | null {
    // A non-boolean flag is a type error for the schema (invalid_operation), not a shape mismatch.
    if (item.status !== 'calendar' || item.timeStart === undefined || item.timeEnd === undefined || !isBooleanOrAbsent(item.allDay)) {
        return null;
    }
    const isConsistent = item.allDay
        ? isDateOnly(item.timeStart) && isDateOnly(item.timeEnd) && item.timeEnd > item.timeStart
        : !isDateOnly(item.timeStart) && !isDateOnly(item.timeEnd);
    if (isConsistent) {
        return null;
    }
    const message = item.allDay
        ? 'an all-day item needs date-only timeStart/timeEnd (YYYY-MM-DD), with timeEnd the day AFTER the last day (exclusive)'
        : 'date-only timeStart/timeEnd need allDay: true; a timed item needs date-time values';
    return { status: 400, code: 'invalid_all_day_times', message, path: ['allDay'] };
}

/**
 * Applies the patch to the existing item via the shared apply pipeline. The pipeline's strict-
 * mode Zod validation is the single source of truth for which transitions and field combinations
 * are valid — the route layer only filters out non-writable keys (e.g. caller-supplied `user`).
 *
 * Status transitions are no longer restricted to inbox-only. The matrix in
 * `schemas/operations/item.ts` enforces the destination status's field set; the apply pipeline
 * stamps `user`/`updatedTs` and `applyEntityOp`'s LWW guard handles concurrent writes.
 */
async function patchItem(ctx: PatchContext): Promise<PatchResult> {
    const { userId, tokenId, itemId, raw } = ctx;
    // Deprecated keys are dropped BEFORE partitioning, so `focus: null` is a no-op too, not `not_clearable`.
    const effective = withAllDayFalseAsClear(dropDeprecatedPatchFields(raw));
    const { assignments, clearedFields } = partitionPatchBody(effective);
    const rejection = rejectPatchBody(raw, clearedFields);
    if (rejection) {
        return { ok: false, error: rejection };
    }
    const existing = await itemsDAO.findByOwnerAndId(itemId, userId);
    if (!existing) {
        return { ok: false, error: { status: 404, code: 'not_found', message: 'item not found' } };
    }
    // A body made only of deprecated keys changes nothing — answer with the current row, no write.
    if (Object.keys(effective).length === 0) {
        return { ok: true, item: existing };
    }
    const linkConflict = await rejectConflictingCalendarLink(existing, assignments);
    if (linkConflict) {
        return { ok: false, error: linkConflict };
    }
    const now = dayjs().toISOString();
    // Merge the assignments onto existing, drop the `null`-cleared keys outright, then sanitize
    // fields that came *from existing* but no longer fit the target status. Fields the caller
    // explicitly supplied stay in the snapshot — if they violate the matrix, Zod surfaces a
    // `status_field_violation` 400 rather than silently dropping the caller's intent. (The old
    // clarify-only handler silently sanitized everything, which masked client-side bugs.)
    // A cleared key is simply absent from the snapshot: the apply pipeline replaces the whole
    // row and clients `put` pulled snapshots wholesale, so absence IS the tombstone under LWW.
    // The cast through `ItemInterface` is a type-level lie at the merge boundary — `assignments`
    // is structurally `Record<string, unknown>` after the writable-key filter. Safety relies on
    // (a) `PATCH_WRITABLE_FIELDS` having filtered non-ItemInterface keys, and (b) the apply
    // pipeline's strict-mode Zod check rejecting any remaining shape errors.
    const merged = withClearedFieldsRemoved({ ...existing, ...assignments, updatedTs: now } as ItemInterface, clearedFields);
    // Stamped here as well as in the apply pipeline so the response carries it. The merge starts from
    // the stored row (PATCH cannot write the field), so its copy is dropped rather than trusted.
    const updated = stampStatusBeforeDone(
        existing,
        withoutStatusBeforeDone(await withRankOnEnteringNextAction(existing, sanitizeStaleFields(merged, assignments))),
    );
    const timesError = touchesCalendarTimes(effective) ? rejectInconsistentAllDayTimes(updated) : null;
    if (timesError) {
        return { ok: false, error: timesError };
    }
    const applyError = await applyPatchSnapshot(ctx, updated);
    if (applyError) {
        return { ok: false, error: applyError };
    }
    // PATCH→done parity with POST /complete: when a routine-linked item is patched to `done` (and
    // wasn't already done), advance the series. Skipped on already-done items so a re-PATCH from
    // done→done doesn't duplicate the tail. Trash transitions are blocked above, so the only
    // disposal a PATCH can produce is `done`.
    if (updated.status === 'done' && existing.status !== 'done') {
        await maybeAdvanceRoutineForItem(existing, { userId, tokenId });
    }
    return { ok: true, item: updated };
}

/**
 * An item ENTERING `nextAction` is minted a priority key above the user's existing ones, where a
 * fresh item lands: always when it comes from `inbox`, otherwise only when it has none (born
 * before the rollout, or through a `/v1/operations/batch` / `/sync/push` create, which never mint)
 * — a calendar detach or a revive keeps its place. A plain edit of an unranked row that is already
 * `nextAction` is left alone: the comparator shows unranked rows first, and minting on a title
 * edit would move the row.
 */
async function withRankOnEnteringNextAction(existing: ItemInterface, snapshot: ItemInterface): Promise<ItemInterface> {
    const isEntering = snapshot.status === 'nextAction' && existing.status !== 'nextAction';
    // Clarifying an inbox capture is when it becomes actionable: always a FRESH key at the top of its
    // section (the create-time key may be weeks old). Mirrors the client's `clarifyToNextAction`.
    const mintsFresh = isEntering && (existing.status === 'inbox' || snapshot.rank === undefined);
    if (!mintsFresh) {
        return snapshot;
    }
    return { ...snapshot, rank: await topRankForUser(existing.user) };
}

/**
 * Strips status-specific fields that don't belong on the new status, BUT only when those
 * fields came from the existing row (not the caller's patch). Caller-supplied incompatible
 * fields stay in the snapshot so Zod can surface a `status_field_violation` 400 — silently
 * dropping the caller's intent would mask client bugs (the regression that the old
 * `findIncompatibleField` guarded against).
 *
 * `done` and `trash` are archival — they accept all status-specific fields per the matrix,
 * so this is a no-op for transitions to those states (preserves audit-trail metadata like
 * a completed routine instance's `timeStart`).
 */
function sanitizeStaleFields(merged: ItemInterface, callerRaw: Record<string, unknown>): ItemInterface {
    const out: ItemInterface = { ...merged };
    const allowed = STATUS_FIELD_MATRIX[merged.status];
    for (const field of STATUS_SPECIFIC_FIELD_LIST) {
        if (allowed.has(field)) {
            continue;
        }
        // The field is not allowed under the target status. Strip it ONLY if it came from the
        // existing row — leaving caller-supplied incompatible fields lets Zod 400 them.
        if (callerRaw[field] === undefined) {
            delete (out as unknown as Record<string, unknown>)[field];
        }
    }
    return out;
}

interface BriefBodyContext {
    userId: string;
    /** Route param — the id the DAO lookup just proved matches `item`. */
    itemId: string;
    item: ItemInterface;
    /** Trimmed brief text, or `null` to clear. */
    text: string | null;
    deviceId: string;
}

/**
 * Dispatches a parsed PUT body: `null` clears the row, a string upserts an agent-authored brief.
 * Accepted TOCTOU: the item was read one round-trip earlier, and item hard-delete is not reachable
 * from the public API, so a concurrent delete landing in that window (leaving a brief row with no
 * item) is a first-party-only race — the cascade has already fired, and the orphan is harmless.
 */
async function applyBriefBody({ userId, itemId, item, text, deviceId }: BriefBodyContext): Promise<ItemBriefInterface | null> {
    if (text === null) {
        await clearBrief(userId, itemId, deviceId);
        return null;
    }
    return writeAuthoredBrief({ userId, itemId, item, text, origin: 'agent', deviceId });
}

/**
 * Used by `completeItem` for the POST /complete shortcut. The caller explicitly asked for a
 * complete, so all stale fields are dropped (no caller-supplied conflicts possible).
 */
function sanitizeForStatus(item: ItemInterface): ItemInterface {
    const out: ItemInterface = { ...item };
    const allowed = STATUS_FIELD_MATRIX[item.status];
    for (const field of STATUS_SPECIFIC_FIELD_LIST) {
        if (!allowed.has(field)) {
            delete (out as unknown as Record<string, unknown>)[field];
        }
    }
    return out;
}

export const v1ItemsRoutes = new Hono<{ Variables: BearerVariables }>()
    // authenticateBearer also consumes from the IP-keyed anon bucket on failed auth, so a flood
    // of bad-credential calls can't keep hammering tokenHash lookups. Successful auth skips the
    // anon bucket and uses the tokenId-keyed limiter below instead.
    .use('*', authenticateBearer)
    // Per-token limiter runs AFTER auth so it has tokenId to scope by. Read and write buckets
    // are independent (see `rateLimitMiddleware.ts`).
    .use('*', authenticatedRateLimit())

    // ── POST /v1/items/bulk — migration import ──────────────────────────────
    // Mounted before /items so Hono's POST /items handler doesn't shadow this on path-collision.
    .post('/items/bulk', requireScope('items.capture'), async (c) => {
        const { userId, tokenId } = c.var.apiAuth;
        const raw = (await c.req.json().catch(() => null)) as BulkBody | null;
        if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) {
            return c.json({ error: 'request body must be { items: [...] }', code: 'invalid_body' }, 400);
        }
        if (raw.items.length === 0) {
            return c.json({ error: 'items must not be empty', code: 'invalid_body' }, 400);
        }
        if (raw.items.length > MAX_BULK_ITEMS) {
            return c.json({ error: `bulk imports are capped at ${MAX_BULK_ITEMS} items per request`, code: 'too_many_items' }, 413);
        }
        const chunkSize = clampBulkChunkSize(raw.chunkSize);
        const result = await processBulkImport({ userId, tokenId, items: raw.items, chunkSize });
        return c.json(result);
    })

    // ── POST /v1/items — create an item (inbox unless a status is sent) ─────
    .post('/items', requireScope('items.capture'), async (c) => {
        const { userId, tokenId, scopes } = c.var.apiAuth;
        const raw = (await c.req.json().catch(() => null)) as CreateItemBody | null;
        if (!raw || typeof raw !== 'object') {
            return c.json({ error: 'request body must be a JSON object', code: 'invalid_body' }, 400);
        }
        const parsed = parseCreateBody(raw);
        if (!parsed.ok) {
            return c.json({ error: parsed.error.message, code: parsed.error.code }, 400);
        }
        const newItem = buildNewItem(userId, parsed.value);
        if (!canCreateInto(newItem.status, scopes)) {
            return c.json(forbiddenScopeBody('items.write'), 403);
        }
        const rejection = rejectNewItem(newItem);
        if (rejection) {
            return c.json(writeErrorBody(rejection), rejection.status);
        }
        const { item, replayed } = await resolveCreateItem({ tokenId, item: newItem });
        if (replayed) {
            c.header('X-Idempotent-Replay', 'true');
        }
        return c.json(await presentWithBrief(userId, item), 201);
    })

    // ── GET /v1/items — list / search ───────────────────────────────────────
    .get('/items', requireScope('items.read'), async (c) => {
        const { userId } = c.var.apiAuth;
        const parsed = parseListQuery(new URL(c.req.url));
        if (!parsed.ok) {
            return c.json({ error: parsed.error.message, code: parsed.error.code }, 400);
        }
        const query = parsed.value;
        const listPage = query.sort === 'priority' ? await priorityPage(userId, query) : await updatedPage(userId, query);
        const items = await presentPageWithBriefs(userId, listPage.page, query.briefState);
        return c.json(listEnvelope(query.view === 'compact' ? items.map(presentCompactItem) : items, pagingFacts(listPage, query)));
    })

    // ── GET /v1/items/:id ───────────────────────────────────────────────────
    .get('/items/:id', requireScope('items.read'), async (c) => {
        const { userId } = c.var.apiAuth;
        const id = c.req.param('id');
        const item = await itemsDAO.findByOwnerAndId(id, userId);
        if (!item) {
            return c.json({ error: 'item not found', code: 'not_found' }, 404);
        }
        return c.json(await presentWithBrief(userId, item));
    })

    // ── PUT /v1/items/:id/brief — author (or clear) the item's brief ────────
    // Bearer callers are agents by definition, so the row is stamped `origin: 'agent'` (pinned:
    // the generation sweep never overwrites it). The first-party client writes `origin: 'user'`
    // rows through /sync/push instead. `sourceHash` is taken from the item's CURRENT title +
    // notes so the brief reads as `fresh` until the item changes. `{ brief: null }` deletes the
    // row (recorded delete op); clearing an item that has no brief is a no-op, not an error.
    .put('/items/:id/brief', requireScope('items.write'), async (c) => {
        const { userId, tokenId } = c.var.apiAuth;
        const id = c.req.param('id');
        const parsed = parseBriefBody(await c.req.json().catch(() => null));
        if (!parsed.ok) {
            return c.json({ error: parsed.error.message, code: parsed.error.code }, 400);
        }
        const item = await itemsDAO.findByOwnerAndId(id, userId);
        if (!item) {
            return c.json({ error: 'item not found', code: 'not_found' }, 404);
        }
        const brief = await applyBriefBody({ userId, itemId: id, item, text: parsed.value, deviceId: `api:${tokenId}` });
        return c.json(presentItem(item, brief));
    })

    // ── PATCH /v1/items/:id — full-surface update ───────────────────────────
    .patch('/items/:id', requireScope('items.write'), async (c) => {
        const { userId, tokenId } = c.var.apiAuth;
        const id = c.req.param('id');
        const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return c.json({ error: 'request body must be a JSON object', code: 'invalid_body' }, 400);
        }
        const result = await patchItem({ userId, tokenId, itemId: id, raw });
        if (!result.ok) {
            return c.json(writeErrorBody(result.error), result.error.status);
        }
        return c.json(await presentWithBrief(userId, result.item));
    })

    // ── POST /v1/items/:id/complete ─────────────────────────────────────────
    .post('/items/:id/complete', requireScope('items.write'), async (c) => {
        const { userId, tokenId } = c.var.apiAuth;
        const id = c.req.param('id');
        const closingNote = parseClosingNote(await c.req.json().catch(() => null));
        if (!closingNote.ok) {
            return c.json({ error: closingNote.message, code: closingNote.code }, 400);
        }
        const result = await completeItem({ userId, tokenId, itemId: id, closingNote: closingNote.value });
        if (!result.ok) {
            return c.json({ error: result.message, code: result.code }, result.status);
        }
        if (result.alreadyDone) {
            c.header('X-Idempotent-Replay', 'true');
        }
        return c.json(await presentWithBrief(userId, result.item));
    })

    // ── POST /v1/items/:id/trash ────────────────────────────────────────────
    // Recoverable soft-delete: moves the item to `status: 'trash'`. This is the public API's
    // disposal primitive — it replaces the old `done_batch` hard-delete hack, which physically
    // removed the row (unrecoverable). A trashed item stays in the collection and shows up in the
    // in-app Trash view for restore. Idempotent (already-trashed → X-Idempotent-Replay).
    .post('/items/:id/trash', requireScope('items.write'), async (c) => {
        const { userId, tokenId } = c.var.apiAuth;
        const id = c.req.param('id');
        const closingNote = parseClosingNote(await c.req.json().catch(() => null));
        if (!closingNote.ok) {
            return c.json({ error: closingNote.message, code: closingNote.code }, 400);
        }
        const result = await trashItem({ userId, tokenId, itemId: id, closingNote: closingNote.value });
        if (!result.ok) {
            return c.json({ error: result.message, code: result.code }, result.status);
        }
        if (result.alreadyTrashed) {
            c.header('X-Idempotent-Replay', 'true');
        }
        const presented = await presentWithBrief(userId, result.item);
        // Tells the caller (an AI assistant, typically) that a synced event goes away too, so it can tell the user.
        const googleCalendar = result.googleEffect ? { effect: result.googleEffect, notice: TRASH_GOOGLE_NOTICES[result.googleEffect] } : undefined;
        return c.json(googleCalendar ? { ...presented, googleCalendar } : presented);
    })

    // ── POST /v1/items/:id/move ─────────────────────────────────────────────
    // Re-orders the item inside its priority section (Next Actions / Waiting For day, Inbox,
    // Someday / Maybe) — the API twin of dragging it in the app. Writes only `rank`. Body: exactly
    // one of `{ position: 'top' | 'bottom' }`, `{ before: <id> }`, `{ after: <id> }`. Already in
    // place → no write, X-Idempotent-Replay.
    .post('/items/:id/move', requireScope('items.write'), async (c) => {
        const { userId, tokenId } = c.var.apiAuth;
        const parsed = parseMoveBody(await c.req.json().catch(() => null));
        if (!parsed.ok) {
            return c.json({ error: parsed.message, code: 'invalid_body' }, 400);
        }
        const result = await moveItem({ userId, tokenId, itemId: c.req.param('id'), target: parsed.value });
        if (!result.ok) {
            return c.json({ error: result.message, code: result.code }, result.status);
        }
        if (result.isNoop) {
            c.header('X-Idempotent-Replay', 'true');
        }
        return c.json({ ...(await presentWithBrief(userId, result.item)), placement: result.placement });
    });
