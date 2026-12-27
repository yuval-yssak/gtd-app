import {
    type ClaudeAskInterface,
    type EntitySnapshot,
    type EntityTombstoneInterface,
    type EntityType,
    entityTombstoneId,
    type ItemBriefInterface,
    type ItemInterface,
    type OperationInterface,
    type PersonInterface,
    type ReviewInboxInterface,
    type RoutineInterface,
    type WorkContextInterface,
} from '../types/entities.js';
import { LEVEL_ANCHOR_FIELDS, nextUpdatedTs } from './monotonicStamp.js';
import type { OpIdentity } from './opIdentity.js';
import { stableStringify } from './stableStringify.js';

/**
 * The decisions of the commit door (`lib/commitEntityChanges.ts`), as pure functions: given the
 * rows as read inside the transaction and the caller's changes, what is written. Two steps,
 * because the revisions are only known once the account's counter has been raised:
 *
 *  1. `planEntityCommit` / `planOwnerMove` run the caller's `change` functions and decide, per
 *     change, whether anything is committed and what the row becomes;
 *  2. `numberEntityCommit` / `numberOwnerMove` turn that into row writes, tombstones and ops
 *     carrying the revisions.
 *
 * Nothing here reads a clock, a database or a random number: the transaction hands all of it in.
 */

export type SyncedRow = EntitySnapshot;

interface RowByEntityType {
    item: ItemInterface;
    routine: RoutineInterface;
    person: PersonInterface;
    workContext: WorkContextInterface;
    reviewInbox: ReviewInboxInterface;
    itemBrief: ItemBriefInterface;
    claudeAsk: ClaudeAskInterface;
}

export type RowOf<K extends EntityType> = RowByEntityType[K];

/** What a change makes of a row: the row it becomes, its removal, or nothing. */
export type ChangeDecision<T> = T | 'delete' | 'unchanged';

/**
 * One change to one row. `change` receives the row as it is inside the transaction (null when the
 * account has no such row) and must be a pure function of it: it runs again, on a newer row,
 * whenever another writer got in first. The row is frozen — build the next one, do not edit it.
 */
export type EntityChange = {
    [K in EntityType]: { entityType: K; entityId: string; change: (current: RowOf<K> | null) => ChangeDecision<RowOf<K>> };
}[EntityType];

/** One row handed to another account. `change` receives the row as the source account holds it and returns it as the target account will. */
export type OwnerMove = {
    [K in EntityType]: { entityType: K; entityId: string; change: (current: RowOf<K>) => RowOf<K> | 'unchanged' };
}[EntityType];

interface EntityRef {
    entityType: EntityType;
    entityId: string;
}

export type PlannedStep = EntityRef &
    (
        | { kind: 'unchanged' }
        /** `before` is the row this step replaces (null: a create); `row` has its stamp and no revision yet. */
        | { kind: 'put'; before: SyncedRow | null; row: SyncedRow; revOffset: number }
        | { kind: 'delete'; before: SyncedRow; revOffset: number }
    );

export interface CommitPlan {
    /** One per change, in the order given. */
    steps: PlannedStep[];
    /** How many revisions the commit takes. Zero: nothing to commit. */
    revCount: number;
}

/** The key of a row across collections: ids are unique per collection only. */
export const rowKey = (entityType: EntityType, entityId: string) => `${entityType}\u0000${entityId}`;

const keyOf = ({ entityType, entityId }: EntityRef) => rowKey(entityType, entityId);

type Fields = Record<string, unknown>;

/**
 * True for an object that is only its fields. A row read from Mongo can also hold values with a
 * prototype of their own — a `Date`, an `ObjectId`, a `Binary` — whose content is not in their
 * enumerable fields: copying one field by field leaves `{}`. Those are passed along as they are.
 */
function isPlainObject(value: unknown): value is Fields {
    if (value === null || typeof value !== 'object') {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/** A deep copy without undefined fields — the driver would store those as null — and without anything frozen. */
function withoutUndefined<T>(value: T): T {
    if (Array.isArray(value)) {
        // Cast: mapping an array of T's element type back to T cannot be expressed for an open T.
        return value.map(withoutUndefined) as T;
    }
    if (!isPlainObject(value)) {
        return value;
    }
    const kept = Object.entries(value).filter(([, nested]) => nested !== undefined);
    // Cast: as above, for an object.
    return Object.fromEntries(kept.map(([key, nested]) => [key, withoutUndefined(nested)])) as T;
}

/**
 * A copy the caller's `change` can read and cannot edit: an in-place edit would be taken for
 * "nothing changed". Not `structuredClone`, which hands back an `ObjectId` as a plain object.
 */
function readOnlyCopy<T>(value: T): T {
    if (Array.isArray(value)) {
        // Cast: as in `withoutUndefined`.
        return Object.freeze(value.map(readOnlyCopy)) as T;
    }
    if (!isPlainObject(value)) {
        return value;
    }
    // Cast: as in `withoutUndefined`.
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, readOnlyCopy(nested)]))) as T;
}

/** The fields the door assigns; a change never decides them and two rows that differ only here are the same row. */
const DOOR_ASSIGNED_FIELDS: ReadonlySet<string> = new Set(['rev', 'updatedTs']);

/**
 * The value with every non-plain object replaced by its kind and its JSON form (`toJSON`: a date's
 * ISO string, an id's hex), so that two dates compare by their time rather than as two `{}`.
 */
function comparable(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(comparable);
    }
    if (isPlainObject(value)) {
        return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, comparable(nested)]));
    }
    return value !== null && typeof value === 'object' ? { [`\u0000${value.constructor.name}`]: JSON.stringify(value) } : value;
}

const contentOf = (row: SyncedRow) =>
    stableStringify(comparable(Object.fromEntries(Object.entries(row).filter(([field]) => !DOOR_ASSIGNED_FIELDS.has(field)))));

const NOTES_ANCHORED_ENTITY_TYPES: ReadonlySet<EntityType> = new Set(['item', 'routine']);
const NOTES_ANCHOR_FIELD = 'notesEditedTs';

/**
 * The anchors that follow a stamp, as `stampedUpdatePipeline` computes them inside Mongo
 * (`lib/monotonicStamp.ts` — the rules and their reasons are there). A field the change set to
 * something else is the change's own decision and is left alone.
 */
function followingAnchors(
    { entityType, current, next }: { entityType: EntityType; current: Fields; next: Fields },
    stamp: { clock: string; updatedTs: string },
): Fields {
    const { updatedTs: storedTs } = current;
    const isUndecided = (field: string) => next[field] === current[field];
    const isNudged = typeof storedTs === 'string' && storedTs >= stamp.clock;
    const level = LEVEL_ANCHOR_FIELDS.filter((anchor) => isNudged && isUndecided(anchor) && current[anchor] === storedTs);
    const pinsNotes = NOTES_ANCHORED_ENTITY_TYPES.has(entityType) && isUndecided(NOTES_ANCHOR_FIELD) && current[NOTES_ANCHOR_FIELD] === undefined;
    return {
        ...Object.fromEntries(level.map((anchor) => [anchor, stamp.updatedTs])),
        ...(pinsNotes && storedTs !== undefined ? { [NOTES_ANCHOR_FIELD]: storedTs } : {}),
    };
}

/** A row about to take the place of the stored one (null: there is none). */
interface RowReplacement<T extends SyncedRow> {
    entityType: EntityType;
    current: T | null;
    next: T;
    /** The stamp the row had when the account last held it, for one that comes back after a delete or a move away. */
    lastStamp?: string | undefined;
}

/**
 * `next` as the door stores it over `current`: `updatedTs` strictly past the stored one
 * (`nextUpdatedTs`), whatever the change returned, and the anchors that depend on that stamp.
 * `tests/commitEntityChanges.test.ts` runs the same cases through `writeStamped` and through the
 * door, so the two cannot drift apart.
 *
 * A row the account does not hold is stamped past `lastStamp`: a device that still has the row it
 * saw deleted must find the one that came back newer, or it keeps the old one.
 */
export function stampCommittedRow<T extends SyncedRow>({ entityType, current, next, lastStamp }: RowReplacement<T>, clock: string): T {
    const updatedTs = nextUpdatedTs(current?.updatedTs ?? lastStamp, clock);
    if (!current) {
        return { ...next, updatedTs };
    }
    return { ...next, ...followingAnchors({ entityType, current: { ...current }, next: { ...next } }, { clock, updatedTs }), updatedTs };
}

interface CommitPlanInput {
    userId: string;
    /** The writer's clock: `updatedTs` of a row that was older than it. */
    clock: string;
    /** The account's rows as read inside the transaction, by `rowKey`. A row that is absent does not exist. */
    stored: ReadonlyMap<string, SyncedRow>;
    /** The account's tombstones for the rows of this commit, by `rowKey`. Absent: none of them was ever removed. */
    tombstones?: TombstonesByRow;
    changes: readonly EntityChange[];
}

export type TombstonesByRow = ReadonlyMap<string, EntityTombstoneInterface>;

/** What a change decided, before revisions are counted. */
type Decision = { kind: 'unchanged' } | { kind: 'put'; before: SyncedRow | null; row: SyncedRow } | { kind: 'delete'; before: SyncedRow };

/** One row on its way through the changes of a commit. `lastStamp` outlives a delete: it is the newest stamp any device may hold for the row. */
interface RowInFlight {
    current: SyncedRow | null;
    lastStamp: string | undefined;
}

interface DecidedChange {
    /** Position in the caller's list. */
    index: number;
    change: EntityChange;
    decision: Decision;
}

const rowAfter = (current: SyncedRow | null, decision: Decision) => (decision.kind === 'unchanged' ? current : decision.kind === 'put' ? decision.row : null);

/** The row a change returned, as the door would store it: under the entity's id and the account, without undefined fields or a revision. */
function ownedRow(next: SyncedRow, { entityId }: EntityRef, userId: string): SyncedRow {
    const { rev: _doorAssigned, ...content } = withoutUndefined(next);
    return { ...content, _id: entityId, user: userId };
}

function decide(change: EntityChange, { current, lastStamp }: RowInFlight, { userId, clock }: Pick<CommitPlanInput, 'userId' | 'clock'>): Decision {
    // Cast: the union pairs each entity type with a change over that type's rows; `stored` is keyed by the same type.
    const decided = (change.change as (row: SyncedRow | null) => ChangeDecision<SyncedRow>)(current && readOnlyCopy(current));
    if (decided === 'unchanged' || (decided === 'delete' && !current)) {
        return { kind: 'unchanged' };
    }
    if (decided === 'delete') {
        // Cast: `current` is non-null here — the missing-row delete returned above.
        return { kind: 'delete', before: current as SyncedRow };
    }
    const next = ownedRow(decided, change, userId);
    const isSameContent = current !== null && contentOf(next) === contentOf(current);
    return isSameContent
        ? { kind: 'unchanged' }
        : { kind: 'put', before: current, row: stampCommittedRow({ entityType: change.entityType, current, next, lastStamp }, clock) };
}

/** The decisions for the changes to ONE row, in order: each sees the row its predecessor left. */
function decideChain(chain: readonly Omit<DecidedChange, 'decision'>[], asRead: RowInFlight, input: CommitPlanInput): DecidedChange[] {
    const folded = chain.reduce<{ row: RowInFlight; decided: DecidedChange[] }>(
        ({ row, decided }, link) => {
            const decision = decide(link.change, row, input);
            const current = rowAfter(row.current, decision);
            return { row: { current, lastStamp: current?.updatedTs ?? row.lastStamp }, decided: [...decided, { ...link, decision }] };
        },
        { row: asRead, decided: [] },
    );
    return folded.decided;
}

/** A row as the transaction read it: the row itself, or the stamp its tombstone remembers. */
function rowAsRead(key: string, { stored, tombstones }: CommitPlanInput): RowInFlight {
    const current = stored.get(key) ?? null;
    return { current, lastStamp: current?.updatedTs ?? tombstones?.get(key)?.lastUpdatedTs };
}

/** Decisions paired with the revision each takes, counted over the committed ones in the caller's order. */
function numberedInOrder<D extends { index: number }>(decided: readonly D[], isCommitted: (decision: D) => boolean) {
    const ordered = [...decided].sort((a, b) => a.index - b.index);
    const committedIndexes = ordered.filter(isCommitted).map(({ index }) => index);
    const offsetByIndex = new Map(committedIndexes.map((index, offset) => [index, offset]));
    return { ordered, revCount: committedIndexes.length, revOffsetOf: (decision: D) => offsetByIndex.get(decision.index) ?? 0 };
}

/** The elements under the key each one has, keys in order of first appearance. (`Map.groupBy` is past this project's `lib` target.) */
export function groupedBy<T, K>(elements: readonly T[], keyOfElement: (element: T) => K): Map<K, T[]> {
    return elements.reduce((groups, element) => {
        const key = keyOfElement(element);
        return groups.set(key, [...(groups.get(key) ?? []), element]);
    }, new Map<K, T[]>());
}

function chainsByRow<C extends EntityRef>(changes: readonly C[]): Map<string, { index: number; change: C }[]> {
    return groupedBy(
        changes.map((change, index) => ({ index, change })),
        ({ change }) => keyOf(change),
    );
}

/** Runs every change against the row as read and decides what the commit holds. Throws what a change throws. */
export function planEntityCommit(input: CommitPlanInput): CommitPlan {
    const decided = [...chainsByRow(input.changes)].flatMap(([key, chain]) => decideChain(chain, rowAsRead(key, input), input));
    const { ordered, revCount, revOffsetOf } = numberedInOrder(decided, ({ decision }) => decision.kind !== 'unchanged');
    const steps = ordered.map((entry): PlannedStep => {
        const ref = { entityType: entry.change.entityType, entityId: entry.change.entityId };
        return entry.decision.kind === 'unchanged' ? { ...ref, kind: 'unchanged' } : { ...ref, ...entry.decision, revOffset: revOffsetOf(entry) };
    });
    return { steps, revCount };
}

/** One write to a synced collection. */
export type RowWrite =
    | { entityType: EntityType; kind: 'insert'; row: SyncedRow }
    | { entityType: EntityType; kind: 'replace'; row: SyncedRow }
    | { entityType: EntityType; kind: 'delete'; entityId: string }
    /** An owner move: the row replaces the one `fromUserId` holds under the same id. */
    | { entityType: EntityType; kind: 'transfer'; fromUserId: string; row: SyncedRow };

export type TombstoneWrite = { kind: 'put'; tombstone: EntityTombstoneInterface } | { kind: 'remove'; _id: string };

/** How one change ended, with the row as stored and the op recorded for it. */
export type CommittedChange = {
    [K in EntityType]:
        | { entityType: K; entityId: string; outcome: 'unchanged' }
        | { entityType: K; entityId: string; outcome: 'created' | 'updated'; rev: number; row: RowOf<K>; op: OperationInterface }
        /** `lastUpdatedTs`: the stamp of the row that was removed. */
        | { entityType: K; entityId: string; outcome: 'deleted'; rev: number; lastUpdatedTs: string; op: OperationInterface };
}[EntityType];

interface WritesOfCommit {
    rowWrites: RowWrite[];
    tombstoneWrites: TombstoneWrite[];
    /** In the order they are inserted, which is the order devices replay them in. */
    ops: OperationInterface[];
    /** The account's counter after the commit; null when nothing was committed. */
    head: number | null;
}

export interface NumberedCommit extends WritesOfCommit {
    /** One per change, in the order given. */
    changes: CommittedChange[];
}

interface NumberingInput {
    userId: string;
    /** Who made the change, as the op log records it. */
    deviceId: string;
    /** The first revision of this commit: the counter before it, plus one. */
    firstRev: number;
    stored: ReadonlyMap<string, SyncedRow>;
    /** As in the plan's input: which of the commit's rows the account holds a tombstone for. */
    tombstones?: TombstonesByRow;
    /** One op identity per revision, allocated just before the write. */
    identities: readonly OpIdentity[];
    deletedTs: string;
}

type CommittedStep = Exclude<PlannedStep, { kind: 'unchanged' }>;

const isCommittedStep = (step: PlannedStep): step is CommittedStep => step.kind !== 'unchanged';

interface OpInput {
    userId: string;
    deviceId: string;
    identity: OpIdentity | undefined;
    ref: EntityRef;
    opType: 'create' | 'update' | 'delete';
    snapshot: SyncedRow;
}

function opOf({ userId, deviceId, identity, ref, opType, snapshot }: OpInput): OperationInterface {
    if (!identity) {
        throw new Error('[commit] fewer op identities than committed changes');
    }
    return { _id: identity.id, user: userId, deviceId, ts: identity.ts, entityType: ref.entityType, entityId: ref.entityId, opType, snapshot };
}

function committedChangeOf(step: PlannedStep, input: NumberingInput): CommittedChange {
    const ref = { entityType: step.entityType, entityId: step.entityId };
    if (!isCommittedStep(step)) {
        return { ...ref, outcome: 'unchanged' };
    }
    const rev = input.firstRev + step.revOffset;
    const stamp = { userId: input.userId, deviceId: input.deviceId, identity: input.identities[step.revOffset], ref };
    if (step.kind === 'delete') {
        // The op of a delete carries the row it removed: the Google leg and the reference cascades read it.
        return { ...ref, outcome: 'deleted', rev, lastUpdatedTs: step.before.updatedTs, op: opOf({ ...stamp, opType: 'delete', snapshot: step.before }) };
    }
    const row = { ...step.row, rev };
    const opType = step.before ? 'update' : 'create';
    // Cast: the row belongs to the collection its entity type names; the union cannot follow that through a spread.
    return { ...ref, outcome: step.before ? 'updated' : 'created', rev, row, op: opOf({ ...stamp, opType, snapshot: row }) } as CommittedChange;
}

/** The last committed change to each row, in the order the rows first appear. */
function lastChangeByRow(changes: readonly CommittedChange[]): CommittedChange[] {
    const committed = changes.filter((change) => change.outcome !== 'unchanged');
    return [...new Map(committed.map((change) => [keyOf(change), change])).values()];
}

/** The one write that takes a row from what is stored to what its last change left. */
function rowWriteOf(change: CommittedChange, wasStored: boolean): RowWrite[] {
    if (change.outcome === 'unchanged') {
        return [];
    }
    if (change.outcome === 'deleted') {
        // Created and deleted within this commit: there is no row to remove.
        return wasStored ? [{ entityType: change.entityType, kind: 'delete', entityId: change.entityId }] : [];
    }
    return [{ entityType: change.entityType, kind: wasStored ? 'replace' : 'insert', row: change.row }];
}

type TombstoneVersion = Pick<EntityTombstoneInterface, 'rev' | 'deletedTs' | 'lastUpdatedTs'>;

function tombstoneOf(userId: string, { entityType, entityId }: EntityRef, version: TombstoneVersion): EntityTombstoneInterface {
    return { _id: entityTombstoneId(userId, entityType, entityId), user: userId, entityType, entityId, ...version };
}

/**
 * A removed row leaves a tombstone at the revision of its removal, holding the stamp the row last
 * had. A row that is back takes its tombstone
 * away; one that never had a tombstone has none to take.
 */
function tombstoneWriteOf(change: CommittedChange, { userId, deletedTs, tombstones }: NumberingInput): TombstoneWrite[] {
    if (change.outcome === 'deleted') {
        return [{ kind: 'put', tombstone: tombstoneOf(userId, change, { rev: change.rev, deletedTs, lastUpdatedTs: change.lastUpdatedTs }) }];
    }
    const hadTombstone = change.outcome !== 'unchanged' && tombstones?.has(keyOf(change));
    return hadTombstone ? [{ kind: 'remove', _id: entityTombstoneId(userId, change.entityType, change.entityId) }] : [];
}

/** The plan with its revisions: every write of the commit, and what each change came to. */
export function numberEntityCommit(plan: CommitPlan, input: NumberingInput): NumberedCommit {
    const changes = plan.steps.map((step) => committedChangeOf(step, input));
    const finalChanges = lastChangeByRow(changes);
    const wasStored = (change: CommittedChange) => input.stored.has(keyOf(change));
    return {
        changes,
        rowWrites: finalChanges.flatMap((change) => rowWriteOf(change, wasStored(change))),
        tombstoneWrites: finalChanges.flatMap((change) => tombstoneWriteOf(change, input)),
        ops: changes.flatMap((change) => (change.outcome === 'unchanged' ? [] : [change.op])),
        head: plan.revCount > 0 ? input.firstRev + plan.revCount - 1 : null,
    };
}

// ── Owner moves ───────────────────────────────────────────────────────────────────────────────

export type PlannedMove = EntityRef &
    /** The source account holds no such row: already moved, deleted, or never its own. */
    ({ kind: 'not-owned' } | { kind: 'unchanged' } | { kind: 'moved'; before: SyncedRow; row: SyncedRow; revOffset: number });

export interface OwnerMovePlan {
    steps: PlannedMove[];
    revCount: number;
}

interface OwnerMovePlanInput {
    fromUserId: string;
    toUserId: string;
    clock: string;
    /** The SOURCE account's rows as read inside the transaction, by `rowKey`. */
    stored: ReadonlyMap<string, SyncedRow>;
    moves: readonly OwnerMove[];
}

type MoveDecision = { kind: 'not-owned' } | { kind: 'unchanged' } | { kind: 'moved'; before: SyncedRow; row: SyncedRow };

/**
 * The row under its new owner. No notes anchor crosses the move: under its new owner the row is a
 * new one, compared by its `updatedTs` (see `lib/ownerMove.ts`). No revision yet.
 */
function movedRow({ next, before, entityId }: { next: SyncedRow; before: SyncedRow; entityId: string }, { toUserId, clock }: OwnerMovePlanInput): SyncedRow {
    const { rev: _doorAssigned, ...content } = withoutUndefined<SyncedRow & { notesEditedTs?: string }>(next);
    const { notesEditedTs: _leftBehind, ...carried } = content;
    return { ...carried, _id: entityId, user: toUserId, updatedTs: nextUpdatedTs(before.updatedTs, clock) };
}

function decideMove(move: OwnerMove, before: SyncedRow | undefined, input: OwnerMovePlanInput): MoveDecision {
    if (!before) {
        return { kind: 'not-owned' };
    }
    // Cast: as in `decide` — the union pairs each entity type with a change over that type's rows.
    const next = (move.change as (row: SyncedRow) => SyncedRow | 'unchanged')(readOnlyCopy(before));
    return next === 'unchanged' ? { kind: 'unchanged' } : { kind: 'moved', before, row: movedRow({ next, before, entityId: move.entityId }, input) };
}

function assertEachRowMovedOnce(moves: readonly OwnerMove[]): void {
    const repeated = [...chainsByRow(moves).values()].find((chain) => chain.length > 1)?.[0];
    if (repeated) {
        throw new Error(`[commit] ${repeated.change.entityType} ${repeated.change.entityId} is moved twice in one commit`);
    }
}

/** Runs every move against the source account's row and decides what the commit holds. */
export function planOwnerMove(input: OwnerMovePlanInput): OwnerMovePlan {
    assertEachRowMovedOnce(input.moves);
    const decided = input.moves.map((move, index) => ({ index, move, decision: decideMove(move, input.stored.get(keyOf(move)), input) }));
    const { ordered, revCount, revOffsetOf } = numberedInOrder(decided, ({ decision }) => decision.kind === 'moved');
    const steps = ordered.map((entry): PlannedMove => {
        const ref = { entityType: entry.move.entityType, entityId: entry.move.entityId };
        return entry.decision.kind === 'moved' ? { ...ref, ...entry.decision, revOffset: revOffsetOf(entry) } : { ...ref, kind: entry.decision.kind };
    });
    return { steps, revCount };
}

/** How one move ended. A moved row leaves a delete op under its old account and a create op under its new one. */
export type CommittedMove = {
    [K in EntityType]:
        | { entityType: K; entityId: string; outcome: 'not-owned' | 'unchanged' }
        | { entityType: K; entityId: string; outcome: 'moved'; rev: number; row: RowOf<K>; deleteOp: OperationInterface; createOp: OperationInterface };
}[EntityType];

export interface NumberedOwnerMove extends WritesOfCommit {
    /** One per move, in the order given. */
    moves: CommittedMove[];
}

interface OwnerMoveNumberingInput {
    fromUserId: string;
    toUserId: string;
    deviceId: string;
    /** `max(head of the source, head of the target) + 1`: both accounts end on the last revision of this commit. */
    firstRev: number;
    /** Two op identities per moved row: the delete leg, then the create leg. */
    identities: readonly OpIdentity[];
    deletedTs: string;
}

function committedMoveOf(step: PlannedMove, input: OwnerMoveNumberingInput): CommittedMove {
    const ref = { entityType: step.entityType, entityId: step.entityId };
    if (step.kind !== 'moved') {
        return { ...ref, outcome: step.kind };
    }
    const rev = input.firstRev + step.revOffset;
    const row = { ...step.row, rev };
    const leg = { deviceId: input.deviceId, ref };
    // Delete first: a subscriber of the target must never see the create before the source has the delete.
    const deleteOp = opOf({ ...leg, userId: input.fromUserId, identity: input.identities[step.revOffset * 2], opType: 'delete', snapshot: step.before });
    const createOp = opOf({ ...leg, userId: input.toUserId, identity: input.identities[step.revOffset * 2 + 1], opType: 'create', snapshot: row });
    // Cast: as in `committedChangeOf`.
    return { ...ref, outcome: 'moved', rev, row, deleteOp, createOp } as CommittedMove;
}

/**
 * The source keeps a tombstone at the move's revision; the target loses the one it would hold had
 * the row been there before (removed unread: the moved row's stamp is already past every stamp the
 * row had on its way, so there is nothing in it to learn).
 */
function moveTombstones(step: PlannedMove, { fromUserId, toUserId, deletedTs, firstRev }: OwnerMoveNumberingInput): TombstoneWrite[] {
    if (step.kind !== 'moved') {
        return [];
    }
    const version = { rev: firstRev + step.revOffset, deletedTs, lastUpdatedTs: step.before.updatedTs };
    return [
        { kind: 'put', tombstone: tombstoneOf(fromUserId, step, version) },
        { kind: 'remove', _id: entityTombstoneId(toUserId, step.entityType, step.entityId) },
    ];
}

/** The move plan with its revisions. The moved row and the source tombstone take the same one. */
export function numberOwnerMove(plan: OwnerMovePlan, input: OwnerMoveNumberingInput): NumberedOwnerMove {
    const moves = plan.steps.map((step) => committedMoveOf(step, input));
    const moved = moves.flatMap((move) => (move.outcome === 'moved' ? [move] : []));
    return {
        moves,
        rowWrites: moved.map((move) => ({ entityType: move.entityType, kind: 'transfer', fromUserId: input.fromUserId, row: move.row })),
        tombstoneWrites: plan.steps.flatMap((step) => moveTombstones(step, input)),
        ops: moved.flatMap((move) => [move.deleteOp, move.createOp]),
        head: plan.revCount > 0 ? input.firstRev + plan.revCount - 1 : null,
    };
}
