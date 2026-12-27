import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import type { IDBPDatabase } from 'idb';
import { RRule } from 'rrule';
import { getCalendarHorizonMonths } from '../lib/calendarHorizon';
import { hasUsedAllOccurrences } from '../lib/routineOccurrenceCount';
import { computeFirstOccurrenceDate, mergeRoutineEditIntoOpenItem } from '../lib/routineOpenItemMerge';
import { computeNextOccurrence, RruleExhaustedError } from '../lib/rruleUtils';
import type { GCalOpMeta, GCalOwnedRoutineKey, MyDB, StoredItem, StoredRoutine } from '../types/MyDB';
import { GCAL_OWNED_EXCEPTION_KEYS, GCAL_OWNED_ROUTINE_KEYS } from '../types/MyDB';
import { writeIfAccountOnDevice } from './accountHelpers';
import { ROUTINE_ITEMS_LOCK, withCrossContextLock } from './crossContextLock';
import { topRankForUser } from './itemHelpers';
import { commitLocalChange, commitLocalChanges, type LocalChange, rowCreated, rowRemoved, rowUpdated } from './localWrite';
import { updateRoutine } from './routineMutations';

dayjs.extend(utc);

/**
 * Parse a routine anchor (startDate or createdTs) to a UTC Date at 00:00:00 on that calendar day.
 * startDate is a YYYY-MM-DD string that would otherwise be parsed as local midnight by dayjs and
 * shift across timezones; createdTs is an ISO datetime whose date portion is the authoritative day.
 * Both paths land on the same UTC midnight so `buildCalendarRule`'s slice(0,10) stays stable.
 */
function parseAnchorToUtcDate(anchor: string): Date {
    return dayjs.utc(anchor.slice(0, 10)).toDate();
}

/** True when `startDate` is set AND strictly after today. Creation/edit paths skip seeding the
 *  first nextAction item in that case — the boot-tick materialises the routine on the day. */
export function isFutureStartDate(startDate: string | undefined): boolean {
    // Falsy covers both undefined and the empty string form value — neither is "set".
    if (!startDate) {
        return false;
    }
    return startDate > dayjs().startOf('day').format('YYYY-MM-DD');
}

/** Throws `RruleExhaustedError` once a COUNT-bounded routine has used every occurrence — the
 *  date math alone never ends such a series (see `hasUsedAllOccurrences`). */
async function assertOccurrencesRemain(db: IDBPDatabase<MyDB>, routine: StoredRoutine, expectedBy: string): Promise<void> {
    const routineItems = (await db.getAllFromIndex('items', 'userId', routine.userId)).filter((i) => i.routineId === routine._id);
    if (hasUsedAllOccurrences(routine.rrule, routineItems, expectedBy)) {
        throw new RruleExhaustedError(`routine ${routine._id} has used all of its COUNT occurrences`);
    }
}

/**
 * Build, persist, and queue-sync a nextAction item for the given expectedBy date. Shared body
 * between createNextRoutineItem (disposal path) and createFirstRoutineItem (creation path).
 */
async function persistRoutineItem(db: IDBPDatabase<MyDB>, userId: string, routine: StoredRoutine, expectedBy: string): Promise<void> {
    await assertOccurrencesRemain(db, routine, expectedBy);
    const now = dayjs().toISOString();
    const item = {
        _id: crypto.randomUUID(),
        userId,
        status: 'nextAction' as const,
        title: routine.title,
        routineId: routine._id,
        // Priority order inside the item's day section — minted above the user's existing keys,
        // like every other creation path (mirrors the server's `buildRoutineItemSnapshot`).
        rank: await topRankForUser(db, userId),
        expectedBy,
        // Routine-generated items are hidden until their due date (tickler pattern)
        ignoreBefore: expectedBy,
        ...(routine.template.workContextIds ? { workContextIds: routine.template.workContextIds } : {}),
        ...(routine.template.peopleIds ? { peopleIds: routine.template.peopleIds } : {}),
        ...(routine.template.energy ? { energy: routine.template.energy } : {}),
        ...(routine.template.time !== undefined ? { time: routine.template.time } : {}),
        ...(routine.template.urgent !== undefined ? { urgent: routine.template.urgent } : {}),
        ...(routine.template.notes ? { notes: routine.template.notes } : {}),
        createdTs: now,
        updatedTs: now,
    };

    await commitLocalChange(db, rowCreated('item', item));
}

/**
 * Create the next nextAction item for a routine, scheduling it for the first rrule occurrence
 * after completionDate. Called whenever a routine-linked item is marked done or trashed,
 * regardless of the item's current status — this ensures continuity even if the item was
 * transformed to inbox/calendar/waitingFor before being completed.
 */
export async function createNextRoutineItem(db: IDBPDatabase<MyDB>, userId: string, routine: StoredRoutine, completionDate: Date): Promise<void> {
    // Paused routines never generate new items. Belt-and-suspenders — the pause path explicitly
    // trashes future items, so this guards against disposal hooks firing for a routine that was
    // paused after the current item was created.
    if (!routine.active) {
        return;
    }
    // Anchor at UTC-midnight of the completion's LOCAL calendar date (the floating-date scheme —
    // see createFirstRoutineItem below), max-ed with startDate so a future-start-date routine
    // never produces an item with expectedBy before its startDate. Anchoring on the raw timestamp
    // and formatting locally (the old scheme) drifted a day for users whose local evening had
    // already crossed the UTC boundary — a late-night completion regenerated the item for "today".
    const completionAsUtcDay = dayjs.utc(dayjs(completionDate).format('YYYY-MM-DD')).toDate();
    const startAsUtc = routine.startDate ? dayjs.utc(routine.startDate).toDate() : null;
    const anchor = startAsUtc && startAsUtc > completionAsUtcDay ? startAsUtc : completionAsUtcDay;
    const nextDueDate = computeNextOccurrence(routine.rrule, anchor);
    const expectedBy = dayjs.utc(nextDueDate).format('YYYY-MM-DD');
    await persistRoutineItem(db, userId, routine, expectedBy);
}

/**
 * Create the *first* nextAction item for a brand-new routine. Anchors at the user's local
 * "today" with includeAnchor=true so a daily/interval rule (FREQ=DAILY) lands today, while
 * weekly/monthly rules whose BYDAY/BYMONTHDAY don't match today still advance to the next match.
 *
 * The anchor is constructed as UTC-midnight on the *local calendar date* — i.e. the Date's UTC
 * components (year/month/day/weekday) equal the user's local wall-clock components. parseRrule
 * embeds the anchor's UTC components into DTSTART, so this scheme makes rrule's weekday math
 * (BYDAY) operate on the local weekday. Formatting the resulting occurrence with dayjs.utc()
 * then yields the matching local calendar date string. Anchoring at "real" UTC midnight would
 * land on tomorrow's date for negative-offset users in the late evening and would shift weekday
 * matching off by one for any TZ where local-midnight straddles a UTC day boundary.
 */
export async function createFirstRoutineItem(db: IDBPDatabase<MyDB>, userId: string, routine: StoredRoutine): Promise<void> {
    if (!routine.active) {
        return;
    }
    const expectedBy = computeFirstOccurrenceDate(routine, dayjs().format('YYYY-MM-DD'));
    await persistRoutineItem(db, userId, routine, expectedBy);
}

// ── Open-item propagation for nextAction routine edits ────────────────────────

/** A routine edit as the open-item sync sees it: pre-edit state, post-edit state, and whether the
 *  schedule (rrule or startDate) changed — schedule changes recompute the open item's dates. */
export interface NextActionRoutineEdit {
    previous: StoredRoutine;
    next: StoredRoutine;
    scheduleChanged: boolean;
}

/** What the open-item sync did — drives the caller's snackbar and create-vs-restamp decisions. */
export type OpenItemSyncResult =
    | { outcome: 'noOpenItem' | 'unchanged' | 'updated' }
    /** The new schedule has no future occurrence: item trashed + routine deactivated.
     *  `restorable` is the pre-trash snapshot for the undo snackbar. */
    | { outcome: 'trashedExhausted'; restorable: StoredItem };

/**
 * Propagates a nextAction routine edit to the routine's open generated item, immediately:
 * 1. 3-way content merge — template/title/notes fields the user hasn't hand-tweaked on the item
 *    adopt the new routine values (see `mergeRoutineEditIntoOpenItem`).
 * 2. When the schedule changed, `expectedBy`/`ignoreBefore` are recomputed unconditionally from
 *    the new rrule/startDate (schedule edits win over manual date tweaks — agreed semantics).
 * 3. A schedule with no future occurrence trashes the item and deactivates the routine; the
 *    caller surfaces this via snackbar.
 * Only items still in their NATIVE status count — a transformed (waitingFor/inbox/…) item is the
 * user's own now and is never touched. Paused routines never propagate.
 */
export async function syncOpenItemAfterNextActionEdit(db: IDBPDatabase<MyDB>, edit: NextActionRoutineEdit): Promise<OpenItemSyncResult> {
    if (!edit.next.active) {
        return { outcome: 'noOpenItem' };
    }
    const openItem = await findOpenNextActionItem(db, edit.next.userId, edit.next._id);
    if (!openItem) {
        return { outcome: 'noOpenItem' };
    }
    const now = dayjs().toISOString();
    const merged = mergeRoutineEditIntoOpenItem(openItem, { previous: edit.previous, next: edit.next, now });
    if (!edit.scheduleChanged) {
        if (!merged) {
            return { outcome: 'unchanged' };
        }
        await persistOpenItemUpdate(db, merged);
        return { outcome: 'updated' };
    }
    return recomputeOpenItemSchedule(db, edit.next, { openItem, contentMerged: merged, now });
}

/** The routine's open item still in its native `nextAction` status (at most one by invariant). */
async function findOpenNextActionItem(db: IDBPDatabase<MyDB>, userId: string, routineId: string): Promise<StoredItem | undefined> {
    const items = await db.getAllFromIndex('items', 'userId', userId);
    return items.find((i) => i.routineId === routineId && i.status === 'nextAction');
}

/** True when the routine has ANY open (non-done/non-trash) item — including transformed ones.
 *  This is the seeding guard ("at most one open item"), deliberately broader than the merge's
 *  native-status filter: a transformed item blocks new generation but is never edited. */
export async function hasOpenRoutineItem(db: IDBPDatabase<MyDB>, userId: string, routineId: string): Promise<boolean> {
    const items = await db.getAllFromIndex('items', 'userId', userId);
    return items.some((i) => i.routineId === routineId && i.status !== 'done' && i.status !== 'trash');
}

/** True when a nextAction routine's single open slot is taken: any open item except `calendar`-status
 *  rows — every one, including an occurrence the user scheduled. A calendar → nextAction switch leaves
 *  past occurrences behind as history, and they must not stall the stream forever. Narrower than
 *  `hasOpenRoutineItem`; used by the type-switch seed and the disposal path. */
export async function hasOpenNonCalendarRoutineItem(db: IDBPDatabase<MyDB>, userId: string, routineId: string): Promise<boolean> {
    const items = await db.getAllFromIndex('items', 'userId', userId);
    return items.some((i) => i.routineId === routineId && i.status !== 'done' && i.status !== 'trash' && i.status !== 'calendar');
}

/**
 * Persist a title/notes edit onto the routine and propagate it to generated items — the shared
 * body of the editor's autosave commit. Calendar routines refresh future item content in place;
 * nextAction routines run the content-only open-item sync. `live` must be the pre-write routine
 * state: it is the merge baseline, so a debounced burst chains correctly (each commit's baseline
 * is the routine state the item was last synced against).
 */
export async function persistRoutineTextEdit(db: IDBPDatabase<MyDB>, live: StoredRoutine, value: { title: string; notes: string }): Promise<StoredRoutine> {
    const { notes: _n, ...restTemplate } = live.template;
    const nextTemplate = value.notes.trim() ? { ...restTemplate, notes: value.notes } : restTemplate;
    const updated = await updateRoutine(db, { ...live, title: value.title, template: nextTemplate });
    if (updated.routineType === 'calendar') {
        await regenerateFutureItemContent(db, updated.userId, updated);
    } else if (updated.routineType === 'nextAction') {
        await syncOpenItemAfterNextActionEdit(db, { previous: live, next: updated, scheduleChanged: false });
    }
    return updated;
}

/** Persist an updated open item and queue its sync op — the standard write pair. */
async function persistOpenItemUpdate(db: IDBPDatabase<MyDB>, item: StoredItem): Promise<void> {
    await commitLocalChange(db, rowUpdated('item', item));
}

/**
 * Re-stamps the open item's `expectedBy`/`ignoreBefore` to the edited schedule's first occurrence
 * (tickler invariant: both move together). When the new rrule is exhausted, the pending item is
 * trashed and the routine deactivated — same series-over semantics as the disposal path, but here
 * the pre-trash snapshot is returned so the UI can offer an undo.
 */
async function recomputeOpenItemSchedule(
    db: IDBPDatabase<MyDB>,
    routine: StoredRoutine,
    state: { openItem: StoredItem; contentMerged: StoredItem | null; now: string },
): Promise<OpenItemSyncResult> {
    const base = state.contentMerged ?? state.openItem;
    try {
        const expectedBy = computeFirstOccurrenceDate(routine, dayjs().format('YYYY-MM-DD'));
        if (expectedBy === state.openItem.expectedBy && state.openItem.ignoreBefore === expectedBy && !state.contentMerged) {
            return { outcome: 'unchanged' };
        }
        await persistOpenItemUpdate(db, { ...base, expectedBy, ignoreBefore: expectedBy, updatedTs: state.now });
        return { outcome: 'updated' };
    } catch (err) {
        if (!(err instanceof RruleExhaustedError)) {
            throw err;
        }
        await persistOpenItemUpdate(db, { ...state.openItem, status: 'trash', updatedTs: state.now });
        await updateRoutine(db, { ...routine, active: false });
        return { outcome: 'trashedExhausted', restorable: state.openItem };
    }
}

/** Undo half of the exhausted-schedule trash: put the pre-trash snapshot back (fresh updatedTs so
 *  LWW wins over the trash op on other devices). The routine stays deactivated — its schedule
 *  still has no future occurrence; only the pending task is rescued. */
export async function restoreTrashedRoutineItem(db: IDBPDatabase<MyDB>, preTrashItem: StoredItem): Promise<void> {
    await persistOpenItemUpdate(db, { ...preTrashItem, updatedTs: dayjs().toISOString() });
}

// ── Calendar routine helpers ───────────────────────────────────────────────────

// Canonical home is lib/rruleUtils.ts so `computeNextOccurrence` can throw the typed error itself;
// re-exported here because the disposal/generation callers historically import it from this module.
export { RruleExhaustedError };

/**
 * Build an RRule anchored to the routine's creation date (UTC midnight) for calendar routines.
 * Uses DTSTART at UTC midnight via RRule.fromString (not the `new RRule({ dtstart })` constructor)
 * because rrule 2.8.1 does not reliably preserve the dtstart time when passed as a Date object —
 * occurrences end up at the current wall-clock time instead. Parsing from a DTSTART string anchors
 * occurrences to 00:00:00Z, and we extract dates with .toISOString().slice(0, 10) for UTC-safe
 * comparison that works in all timezones.
 */
function buildCalendarRule(rruleStr: string, dtstart: Date): RRule {
    const dtStartStr = `${dayjs(dtstart).toISOString().slice(0, 10).replace(/-/g, '')}T000000Z`;
    return RRule.fromString(`DTSTART:${dtStartStr}\nRRULE:${rruleStr}`);
}

/** Return the first rrule occurrence strictly after `afterDate`, skipping any exception dates. */
function computeNextCalendarDate(rruleStr: string, dtstart: Date, afterDate: Date, exceptions: string[]): Date {
    const rule = buildCalendarRule(rruleStr, dtstart);
    let candidate = rule.after(afterDate, false);
    while (candidate) {
        if (!exceptions.includes(candidate.toISOString().slice(0, 10))) {
            return candidate;
        }
        candidate = rule.after(candidate, false);
    }
    throw new RruleExhaustedError(`rrule "${rruleStr}" exhausted after ${dayjs(afterDate).toISOString()}`);
}

/**
 * Determine whether a calendar item was completed on time or late.
 * 'late' means the item was completed more than 24 hours after its scheduled start —
 * in that case the next occurrence advances from now rather than from the original timeStart.
 */
export function getCalendarCompletionTiming(timeStart: string, completionDate: Date): 'onTime' | 'late' {
    return dayjs(completionDate).isAfter(dayjs(timeStart).add(24, 'hour')) ? 'late' : 'onTime';
}

/**
 * Create the next calendar item for a routine.
 * `refDate` determines the search start for the next rrule occurrence:
 *   - pass `item.timeStart` (onTime) to advance to the next occurrence after the item's date
 *   - pass `completionDate` (late) to advance from the actual completion time
 *
 * Also updates `routine.lastGeneratedDate` so the next call knows where to start without
 * scanning items.
 */
export async function createNextCalendarItem(db: IDBPDatabase<MyDB>, userId: string, routine: StoredRoutine, refDate: Date): Promise<void> {
    // Paused routines never generate new items. Early return matches createNextRoutineItem for consistency.
    if (!routine.active) {
        return;
    }
    const { calendarItemTemplate } = routine;
    if (!calendarItemTemplate) {
        throw new Error(`[routine] calendar routine ${routine._id} is missing calendarItemTemplate`);
    }

    const exceptions = (routine.routineExceptions ?? []).map((e) => e.date);
    const dtstart = parseAnchorToUtcDate(routine.startDate ?? routine.createdTs);
    const nextDate = computeNextCalendarDate(routine.rrule, dtstart, refDate, exceptions);

    const now = dayjs().toISOString();
    // Share `buildCalendarItem` with the horizon generator so both paths produce identical
    // shapes, including the all-day branch.
    const item = buildCalendarItem(userId, routine, nextDate, now, calendarItemTemplate);

    await commitLocalChange(db, rowCreated('item', item));

    // Record the generated date so the next completion can advance from here without scanning items
    await updateRoutine(db, { ...routine, lastGeneratedDate: dayjs(nextDate).format('YYYY-MM-DD') });
}

// ── Horizon-based batch generation ───────────────────────────────────────────

/**
 * Build a calendar item for a single rrule occurrence date. Branches on the template's `allDay`
 * flag — all-day items carry `allDay: true` and `YYYY-MM-DD` strings; timed items carry the
 * existing `${date}T${timeOfDay}:00` format with a +duration timeEnd.
 *
 * NOTE — `calendarInstanceEventId` is intentionally NOT set here, regardless of allDay. The
 * server-side mirror (`api-server/src/lib/routineItemRegeneration.ts`) sets it because exception
 * sync uses it as the preferred lookup key. The client mirror would also benefit from setting it,
 * but the client doesn't currently sync the calendar TZ (StoredCalendarSyncConfig has no timeZone
 * field), so deriving the timed-id deterministically is not possible here. (All-day ids could
 * technically be derived without a TZ, but keeping client and server symmetric is simpler.)
 * Items born from this path fall back to the date-keyed exception lookup (which works for
 * first-move scenarios) and are picked up by the backfill script once they round-trip through
 * the server.
 */
function buildCalendarItem(
    userId: string,
    routine: StoredRoutine,
    occurrenceDate: Date,
    now: string,
    template: NonNullable<StoredRoutine['calendarItemTemplate']>,
): StoredItem {
    const dateStr = occurrenceDate.toISOString().slice(0, 10);

    // Check for content overrides from GCal single-occurrence edits
    const contentException = (routine.routineExceptions ?? []).find((e) => e.type === 'modified' && e.date === dateStr);
    const title = contentException?.title ?? routine.title;
    const notes = contentException?.notes ?? routine.template.notes;
    // RFC 5545 attendee/organizer/etc. inheritance — exception (if any) overrides master per key.
    const gcalOwned = mergeGCalOwnedForOccurrence(routine, contentException);

    return {
        _id: crypto.randomUUID(),
        userId,
        status: 'calendar' as const,
        title,
        routineId: routine._id,
        ...templateTimesForDate(routine._id, template, dateStr),
        ...(notes ? { notes } : {}),
        ...gcalOwned,
        createdTs: now,
        updatedTs: now,
    };
}

/** The start/end (and all-day flag) a routine's template gives an occurrence on `dateStr`. */
function templateTimesForDate(
    routineId: string,
    template: NonNullable<StoredRoutine['calendarItemTemplate']>,
    dateStr: string,
): { timeStart: string; timeEnd: string; allDay?: true } {
    if (template.allDay === true) {
        return { timeStart: dateStr, timeEnd: dayjs(dateStr).add(1, 'day').format('YYYY-MM-DD'), allDay: true };
    }
    const { timeOfDay, duration } = template;
    if (timeOfDay === undefined || duration === undefined) {
        throw new Error(`[routine] calendar routine ${routineId} template missing timeOfDay/duration for a timed routine`);
    }
    const timeStart = `${dateStr}T${timeOfDay}:00`;
    return { timeStart, timeEnd: dayjs(timeStart).add(duration, 'minute').format('YYYY-MM-DDTHH:mm:ss') };
}

/**
 * Returns the merged GCal-owned slice (organizer/creator/attendees/responseStatus/eventType) for
 * a single occurrence: routine master first, then the per-instance exception override overlayed
 * key by key. Mirrors `api-server/src/lib/routineItemRegeneration.ts`'s `pickGCalOwnedRoutineMirror`.
 */
function mergeGCalOwnedForOccurrence(
    routine: StoredRoutine,
    contentException: NonNullable<StoredRoutine['routineExceptions']>[number] | undefined,
): Partial<Pick<StoredItem, GCalOwnedRoutineKey>> {
    // Loop the shared tuple rather than hand-listing: the server's pickGCalOwnedRoutineMirror
    // mirrors all 8 keys, and enumerating a subset here left generated occurrences missing the
    // master's meetingLink/location/htmlLink.
    const merged: Partial<Pick<StoredItem, GCalOwnedRoutineKey>> = {};
    for (const key of GCAL_OWNED_ROUTINE_KEYS) {
        const value = routine[key];
        if (value !== undefined) {
            Object.assign(merged, { [key]: value });
        }
    }
    // Per-instance GCal overrides win over the master. `routineExceptions` mirrors only the
    // subset GCal reports per instance (no meetingLink/location/htmlLink), so this layer is
    // deliberately narrower than the tuple above rather than indexed by it.
    for (const key of GCAL_OWNED_EXCEPTION_KEYS) {
        const value = contentException?.[key];
        if (value !== undefined) {
            Object.assign(merged, { [key]: value });
        }
    }
    return merged;
}

/** Dates that must be skipped when generating or counting occurrences. Shared between the
 *  generator and the exhaustion check so their notions of "valid occurrence" cannot drift.
 *  - `skipped`: user explicitly trashed this occurrence before due.
 *  - `modified`: an occurrence that was moved to a different day — the original date is no
 *    longer a rrule-backed slot and must not regenerate. `modified` entries whose newTimeStart
 *    stays on the same date are NOT skipped (they're pure time/title/notes overrides). */
function buildExceptionDateSet(routine: StoredRoutine): Set<string> {
    return new Set(
        (routine.routineExceptions ?? [])
            .filter((e) => e.type === 'skipped' || (e.type === 'modified' && typeof e.newTimeStart === 'string' && e.newTimeStart.slice(0, 10) !== e.date))
            .map((e) => e.date),
    );
}

/** Rrule occurrences from today through the horizon, minus any dates carried by exceptions.
 *  The one true source of "future slots that should produce items". */
function getValidFutureOccurrences(routine: StoredRoutine): Date[] {
    const horizonMonths = getCalendarHorizonMonths();
    const startDate = dayjs().startOf('day').subtract(1, 'ms').toDate();
    const endDate = dayjs().add(horizonMonths, 'month').endOf('day').toDate();
    const anchorTs = routine.startDate ?? routine.createdTs;
    const rule = buildCalendarRule(routine.rrule, parseAnchorToUtcDate(anchorTs));
    const exceptionDates = buildExceptionDateSet(routine);
    return rule.between(startDate, endDate, false).filter((d) => !exceptionDates.has(d.toISOString().slice(0, 10)));
}

/**
 * Upper bound on consecutive skipped (exception) dates walked. Hitting it returns the last, skipped,
 * date — deliberately read as "not over": wrongly ending a series (and capping it in Google) is far
 * worse than keeping an all-skipped one active.
 */
const MAX_SKIPPED_OCCURRENCES = 366;

/** The first occurrence after `from` that no exception skips, or null when the rule has none left
 *  (see MAX_SKIPPED_OCCURRENCES for the capped case). */
function firstLiveOccurrenceAfter(rule: RRule, exceptionDates: Set<string>, from: Date, skipsLeft = MAX_SKIPPED_OCCURRENCES): Date | null {
    const next = rule.after(from, false);
    if (!next || !exceptionDates.has(next.toISOString().slice(0, 10)) || skipsLeft === 0) {
        return next;
    }
    return firstLiveOccurrenceAfter(rule, exceptionDates, next, skipsLeft - 1);
}

/**
 * True when the rule produces no date from today on — however far past the horizon. A yearly
 * birthday's next date is usually beyond the horizon: "nothing to generate yet" is not "over".
 */
function hasNoOccurrenceLeft(routine: StoredRoutine): boolean {
    const rule = buildCalendarRule(routine.rrule, parseAnchorToUtcDate(routine.startDate ?? routine.createdTs));
    const startOfToday = dayjs().startOf('day').subtract(1, 'ms').toDate();
    return firstLiveOccurrenceAfter(rule, buildExceptionDateSet(routine), startOfToday) === null;
}

/** A calendar series is over when no live `calendar` item remains and the rule has no date left. */
function isSeriesOver(routine: StoredRoutine, liveCalendarItems: StoredItem[]): boolean {
    return liveCalendarItems.length === 0 && hasNoOccurrenceLeft(routine);
}

/**
 * Read-only exhaustion check for the disposal path, which deactivates one-shot (`COUNT=1`) and
 * otherwise-finished routines without invoking the generator. Shares `isSeriesOver` with
 * `generateCalendarItemsToHorizon` so the two never disagree.
 */
export async function isCalendarRoutineExhausted(db: IDBPDatabase<MyDB>, userId: string, routine: StoredRoutine): Promise<boolean> {
    const items = await db.getAllFromIndex('items', 'userId', userId);
    return isSeriesOver(
        routine,
        items.filter((i) => i.routineId === routine._id && i.status === 'calendar'),
    );
}

/**
 * The routine's calendar template, validated up front so a misconfigured timed routine fails before
 * any item is written rather than mid-loop. All-day templates only need the `allDay: true` flag.
 */
function requireCompleteCalendarTemplate(routine: StoredRoutine): NonNullable<StoredRoutine['calendarItemTemplate']> {
    const template = routine.calendarItemTemplate;
    if (!template) {
        throw new Error(`[routine] calendar routine ${routine._id} is missing calendarItemTemplate`);
    }
    if (template.allDay !== true && (template.timeOfDay === undefined || template.duration === undefined)) {
        throw new Error(`[routine] calendar routine ${routine._id} template missing timeOfDay/duration for a timed routine`);
    }
    return template;
}

/**
 * Generate calendar items for all rrule occurrences from now until the user's horizon.
 * Skips exception dates and dates that already have items, then persists and queues sync ops —
 * the items and the routine's `lastGeneratedDate` in one write.
 */
export async function generateCalendarItemsToHorizon(db: IDBPDatabase<MyDB>, userId: string, routine: StoredRoutine): Promise<void> {
    const { newItems, routine: generated } = await planCalendarItemsToHorizon(db, userId, routine);
    const routineUpdated = generated === routine ? [] : [rowUpdated('routine', { ...generated, updatedTs: dayjs().toISOString() })];
    await commitLocalChanges(db, [...newItems.map((item) => rowCreated('item', item)), ...routineUpdated]);
}

/** What generating to the horizon writes: the items to create, and the routine as it then stands (the same object when nothing changes on it). */
export interface HorizonPlan {
    newItems: StoredItem[];
    routine: StoredRoutine;
}

/**
 * Decides what `generateCalendarItemsToHorizon` writes, without writing — for a gesture that
 * commits the items with its other steps (a split creates the tail and its items in one write).
 * Throws `RruleExhaustedError` when the series is over.
 */
export async function planCalendarItemsToHorizon(db: IDBPDatabase<MyDB>, userId: string, routine: StoredRoutine): Promise<HorizonPlan> {
    // Paused routines never generate new items — this guards any caller that forgets the check
    // (e.g. disposal hooks, boot-time refreshes).
    if (!routine.active) {
        return { newItems: [], routine };
    }
    const calendarItemTemplate = requireCompleteCalendarTemplate(routine);

    const validOccurrences = getValidFutureOccurrences(routine);
    // Dedupe against any item tied to this routine regardless of status — a `done`/`trash` item on
    // a given date still "claims" that occurrence, so the user doesn't get a duplicate calendar item
    // when the horizon is re-extended on disposal (matrix A8).
    const allRoutineItems = (await db.getAllFromIndex('items', 'userId', userId)).filter((i) => i.routineId === routine._id);
    // Filter out items without a timeStart (e.g. an inbox item briefly re-attached to the routine)
    // so they don't seed an empty-string date key that would spuriously match against slice(0,10).
    const existingDates = new Set(allRoutineItems.map((i) => i.timeStart?.slice(0, 10)).filter((d): d is string => Boolean(d)));
    // Exhaustion check uses only live `calendar` items — a series with only disposed (done/trash)
    // items and no future occurrences is genuinely over, even if historical items remain.
    const liveCalendarItems = allRoutineItems.filter((i) => i.status === 'calendar');

    // If the series is over (no live item, no date left at all), signal to the caller
    if (validOccurrences.length === 0 && isSeriesOver(routine, liveCalendarItems)) {
        throw new RruleExhaustedError(`rrule "${routine.rrule}" has no occurrences in the horizon`);
    }

    const newDates = validOccurrences.filter((d) => !existingDates.has(d.toISOString().slice(0, 10)));
    const now = dayjs().toISOString();
    const lastDate = validOccurrences.at(-1);
    return {
        newItems: newDates.map((date) => buildCalendarItem(userId, routine, date, now, calendarItemTemplate)),
        routine: lastDate ? { ...routine, lastGeneratedDate: dayjs(lastDate).format('YYYY-MM-DD') } : routine,
    };
}

/**
 * Delete future calendar items for a routine starting from a given date.
 * Used during a routine split to remove items that the tail routine will regenerate.
 */
export async function deleteFutureItemsFromDate(db: IDBPDatabase<MyDB>, userId: string, routineId: string, fromDate: string): Promise<void> {
    await commitLocalChanges(db, await futureItemsRemovedFromDate(db, { userId, routineId, fromDate }));
}

/** The removals `deleteFutureItemsFromDate` makes, for a gesture that commits them together with its other steps. */
export async function futureItemsRemovedFromDate(
    db: IDBPDatabase<MyDB>,
    { userId, routineId, fromDate }: { userId: string; routineId: string; fromDate: string },
): Promise<LocalChange[]> {
    const allItems = await db.getAllFromIndex('items', 'userId', userId);
    const futureItems = allItems.filter((i) => i.routineId === routineId && i.status === 'calendar' && (i.timeStart ?? '') >= fromDate);
    return futureItems.map(itemRemoved);
}

const itemRemoved = (item: StoredItem) => rowRemoved('item', item._id, item.userId);

/**
 * Trashes (status='trash' + update op) every future open item tied to a routine. "Future open"
 * means status is not `done`/`trash` AND the item's forward-looking date (timeStart for calendar,
 * expectedBy for nextAction) is >= today. Used by the pause gesture so other devices converge via
 * LWW — a hard delete would lose the sync breadcrumb that past devices use to clear the item.
 * Past-due open items are intentionally left alone (the pause invariant is forward-looking).
 */
export async function trashFutureItemsFromDate(db: IDBPDatabase<MyDB>, routine: StoredRoutine, fromDate: string): Promise<void> {
    const now = dayjs().toISOString();
    const allItems = await db.getAllFromIndex('items', 'userId', routine.userId);
    const futureOpenItems = allItems.filter((i) => {
        if (i.routineId !== routine._id) return false;
        if (i.status === 'done' || i.status === 'trash') return false;
        const forwardDate = i.timeStart ?? i.expectedBy ?? '';
        return forwardDate >= fromDate;
    });
    const isLeftToSeriesCap = routine.routineType === 'calendar';

    const trashedRows = futureOpenItems.map((item): StoredItem => {
        const trashed: StoredItem = { ...item, status: 'trash', updatedTs: now };
        return isLeftToSeriesCap ? withoutInstanceId(trashed) : trashed;
    });
    await commitLocalChanges(
        db,
        trashedRows.map((trashed) => rowUpdated('item', trashed, isLeftToSeriesCap ? LEAVE_TO_SERIES_CAP : undefined)),
    );
}

// The pause caps the Google series, which already removes these occurrences there. Cancelling each one
// as well would send one write per occurrence, and a weekly series yields ~50 — a burst Google rate-limits.
// `seriesCapped` frees each row's instance id (server: GCalOpMeta.seriesCapped) so a resume revives the same row.
const LEAVE_TO_SERIES_CAP: GCalOpMeta = { sendUpdates: 'none', keepGoogleEvent: true, seriesCapped: true };

/** A pause left to the series cap frees the occurrence's Google instance id, so the resume can claim it again. */
function withoutInstanceId({ calendarInstanceEventId: _released, ...rest }: StoredItem): StoredItem {
    return rest;
}

/**
 * Trashes (status='trash' + update op) the items still in the OLD type's native status when a
 * routine's type switches (nextAction ↔ calendar). Native-status-only on purpose — a transformed
 * (waitingFor/inbox/…) item is the user's own and is never touched. Scope differs per old type:
 *  - nextAction: every open native item regardless of date (the new type reseeds its stream).
 *  - calendar: future items only — past occurrences remain in the app as history.
 */
export async function trashNativeItemsForTypeSwitch(db: IDBPDatabase<MyDB>, previousRoutine: StoredRoutine): Promise<void> {
    await commitLocalChanges(db, await nativeItemsTrashedForTypeSwitch(db, previousRoutine));
}

/** The trashings `trashNativeItemsForTypeSwitch` makes, for a gesture that commits them together with its other steps. */
export async function nativeItemsTrashedForTypeSwitch(db: IDBPDatabase<MyDB>, previousRoutine: StoredRoutine): Promise<LocalChange[]> {
    const now = dayjs().toISOString();
    const todayStr = dayjs().startOf('day').format('YYYY-MM-DD');
    const allItems = await db.getAllFromIndex('items', 'userId', previousRoutine.userId);
    const nativeVictims = allItems.filter((i) => i.routineId === previousRoutine._id && isNativeOldTypeItem(i, previousRoutine.routineType, todayStr));
    return nativeVictims.map((item) => rowUpdated('item', { ...item, status: 'trash', updatedTs: now }));
}

/** Predicate for `trashNativeItemsForTypeSwitch`: native-status item the type switch supersedes. */
function isNativeOldTypeItem(item: StoredItem, previousType: StoredRoutine['routineType'], todayStr: string): boolean {
    if (previousType === 'nextAction') {
        return item.status === 'nextAction';
    }
    return item.status === 'calendar' && (item.timeStart ?? '') >= todayStr;
}

/**
 * The changes that trash (status='trash' + update op) every open item tied to a routine,
 * regardless of date, for the caller to commit with the routine's own delete. Routine deletion — unlike pause — has no "keep working the backlog" nuance: the
 * routine is gone, so every non-`done`/non-`trash` item it generated is trashed, including
 * past-due ones that `trashFutureItemsFromDate` would leave alone.
 */
export async function openItemsTrashedForRoutine(db: IDBPDatabase<MyDB>, userId: string, routineId: string): Promise<LocalChange[]> {
    const now = dayjs().toISOString();
    const allItems = await db.getAllFromIndex('items', 'userId', userId);
    const openItems = allItems.filter((i) => i.routineId === routineId && i.status !== 'done' && i.status !== 'trash');
    return openItems.map((item) => rowUpdated('item', { ...item, status: 'trash', updatedTs: now }));
}

/**
 * Partitions a routine's past items into done vs non-done so the startDate-edit decision can branch:
 * - any `done` past items → trigger the split gesture (done items must remain tied to the old routine).
 * - no `done` past items → it's safe to hard-delete the past non-done items and update in place.
 * "Past" = the item's forward-looking date falls strictly before today.
 */
export async function partitionPastItemsByDoneness(
    db: IDBPDatabase<MyDB>,
    userId: string,
    routineId: string,
): Promise<{ donePast: StoredItem[]; nonDonePast: StoredItem[] }> {
    const now = dayjs();
    const allItems = await db.getAllFromIndex('items', 'userId', userId);
    const pastItems = allItems.filter((i) => {
        if (i.routineId !== routineId) return false;
        const forwardDate = i.timeStart ?? i.expectedBy ?? '';
        if (forwardDate === '') return false;
        // Use a datetime comparison, not a naive string compare. `forwardDate` can be either a
        // full local datetime ("2026-04-24T09:00:00") or a date-only string ("2026-04-24" for
        // nextAction.expectedBy). The old string compare `forwardDate < todayStr` wrongly returned
        // `false` for a same-day datetime vs a date-only today (the "T…" suffix sorts higher than
        // the empty-suffix date), so a done item earlier in today was left out of `donePast` and
        // the K2 startDate-edit split path fell through to the in-place branch.
        // dayjs parses both forms as local time; .isBefore(now) covers "earlier today" correctly.
        return dayjs(forwardDate).isBefore(now);
    });
    const donePast = pastItems.filter((i) => i.status === 'done');
    const nonDonePast = pastItems.filter((i) => i.status !== 'done');
    return { donePast, nonDonePast };
}

/** Hard-delete each item and queue a delete sync op — used only when we know no done items exist
 *  for the routine at that date range (so nothing valuable is lost). */
export async function hardDeletePastItems(db: IDBPDatabase<MyDB>, items: StoredItem[]): Promise<void> {
    await commitLocalChanges(db, items.map(itemRemoved));
}

/**
 * Boot-tick: for every active nextAction routine that has no open (non-done/non-trash) item,
 * materialize the first item. Runs on app boot and after each sync pull.
 *
 * Coverage map:
 *   - In-app routine create (the routine editor → `createRoutine` + `createFirstRoutineItem`):
 *     the client already produces an item directly; this tick is a no-op.
 *   - Public-API routine create (`POST /v1/routines`): the server materializes the first item
 *     server-side; this tick is a no-op once that op syncs in.
 *   - Pre-server-bootstrap routines, future-startDate routines whose dates have arrived since
 *     last boot, and any routine whose first-item generation failed: this tick is the backstop.
 *
 * Delegates to `createFirstRoutineItem` so the anchor semantics match the server exactly
 * (`includeAnchor=true`, anchored at `max(today, startDate)`). The earlier implementation skipped
 * future-startDate routines and used `startDate - 1 day` with `createNextRoutineItem`
 * (`includeAnchor=false`), which produced wrong dates on weekly rules with mismatched BYDAY.
 *
 * Preserves the "at most one open item" invariant by skipping routines that already have one —
 * under ROUTINE_ITEMS_LOCK, so a done/trash disposal can't be caught between its two writes.
 *
 * The pass runs late in a sync pass, when the account may already have been signed out, so it
 * writes only while the account is still on the device (lock order: apply, then routine items).
 */
export async function materializePendingNextActionRoutines(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    await writeIfAccountOnDevice(db, userId, () =>
        withCrossContextLock(ROUTINE_ITEMS_LOCK, async () => {
            const routines = await db.getAllFromIndex('routines', 'userId', userId);
            const allItems = await db.getAllFromIndex('items', 'userId', userId);

            for (const routine of routines) {
                if (!routine.active) {
                    continue;
                }
                if (routine.routineType !== 'nextAction') {
                    continue;
                }
                // Deliberately broader than hasOpenNonCalendarRoutineItem: this pass seeds without any
                // disposal event, so calendar history conservatively blocks it (the switch seeds directly).
                const hasOpen = allItems.some((i) => i.routineId === routine._id && i.status !== 'done' && i.status !== 'trash');
                if (hasOpen) {
                    continue;
                }
                await seedFirstItemOrDeactivate(db, routine);
            }
        }),
    );
}

/** Seeds the first nextAction item; an exhausted series (UNTIL passed, COUNT used up) is over, so the
 *  routine is deactivated instead of failing the save — or, in the boot tick, aborting the pass over
 *  the routines after it. */
export async function seedFirstItemOrDeactivate(db: IDBPDatabase<MyDB>, routine: StoredRoutine): Promise<void> {
    try {
        await createFirstRoutineItem(db, routine.userId, routine);
    } catch (err) {
        if (!(err instanceof RruleExhaustedError)) {
            throw err;
        }
        await updateRoutine(db, { ...routine, active: false });
    }
}

/**
 * Brings a routine's future calendar items in line with an edited routine without recreating them
 * (see `planScheduleReconcile`), then generates only the dates the new rule adds. Deleting and
 * recreating every item used to fire one Google call per item and race the server's relink of the
 * same occurrences into duplicates. Throws `RruleExhaustedError` like the generator.
 */
export async function reconcileFutureItemsWithSchedule(db: IDBPDatabase<MyDB>, userId: string, routine: StoredRoutine): Promise<void> {
    requireCompleteCalendarTemplate(routine);
    const todayStr = dayjs().startOf('day').format('YYYY-MM-DD');
    const allItems = await db.getAllFromIndex('items', 'userId', userId);
    const futureItems = allItems.filter((i) => i.routineId === routine._id && i.status === 'calendar' && (i.timeStart ?? '') >= todayStr);
    const plan = planScheduleReconcile(routine, futureItems);
    await commitLocalChanges(db, [...plan.deletes.map(itemRemoved), ...plan.updates.map((item) => rowUpdated('item', item))]);
    await generateCalendarItemsToHorizon(db, userId, routine);
}

/** What a routine edit does to its existing future items: the rows to delete and the rewritten rows. */
export interface ScheduleReconcilePlan {
    deletes: StoredItem[];
    updates: StoredItem[];
}

/**
 * Pure plan for `reconcileFutureItemsWithSchedule`. An item whose occurrence the edited rule still
 * produces keeps its id and Google link and is rewritten — in one update — to the routine's current
 * time, title and notes; an occurrence moved in Google (pinned by a `modified` exception) keeps the
 * time the user gave it. An item whose occurrence the rule no longer produces is deleted.
 */
export function planScheduleReconcile(routine: StoredRoutine, futureItems: StoredItem[]): ScheduleReconcilePlan {
    const producesDate = buildDateProducedCheck(routine);
    const updatedTs = dayjs().toISOString();
    const outcomes = futureItems.map((item) => {
        const pin = findPinningException(routine, item);
        const occurrenceDate = pin?.date ?? (item.timeStart ?? '').slice(0, 10);
        if (!producesDate(occurrenceDate)) {
            return { item, rewritten: null, isDeleted: true };
        }
        return { item, rewritten: rewriteToRoutine(routine, item, { occurrenceDate, isPinned: pin !== undefined, updatedTs }), isDeleted: false };
    });
    return {
        deletes: outcomes.filter((o) => o.isDeleted).map((o) => o.item),
        updates: outcomes.flatMap((o) => (o.rewritten ? [o.rewritten] : [])),
    };
}

/**
 * The `modified` exception an item stands for when its occurrence was moved. In-app moves carry the
 * item's id; moves made in Google never do, so those are matched by their verbatim new start time —
 * the same pinning rule the server's regeneration applies.
 */
function findPinningException(routine: StoredRoutine, item: StoredItem) {
    return (routine.routineExceptions ?? []).find(
        (e) => e.type === 'modified' && (e.itemId === item._id || (typeof e.newTimeStart === 'string' && e.newTimeStart === item.timeStart)),
    );
}

/** Per-date "does the rule produce this day" check — exceptions ignored, any date (past ones too). */
function buildDateProducedCheck(routine: StoredRoutine): (dateStr: string) => boolean {
    const rule = buildCalendarRule(routine.rrule, parseAnchorToUtcDate(routine.startDate ?? routine.createdTs));
    return (dateStr) => rule.between(dayjs.utc(dateStr).toDate(), dayjs.utc(dateStr).endOf('day').toDate(), true).length > 0;
}

/** Where a kept item's occurrence sits, and whether a Google/in-app move pinned its time. */
interface KeptOccurrence {
    occurrenceDate: string;
    isPinned: boolean;
    updatedTs: string;
}

/** The item rewritten to the routine's time, title and notes for its occurrence, or null when nothing changed. */
function rewriteToRoutine(routine: StoredRoutine, item: StoredItem, occurrence: KeptOccurrence): StoredItem | null {
    const contentOverride = (routine.routineExceptions ?? []).find((e) => e.type === 'modified' && e.date === occurrence.occurrenceDate);
    const title = contentOverride?.title ?? routine.title;
    const notes = contentOverride?.notes ?? routine.template.notes;
    const { allDay: _previousAllDay, notes: _previousNotes, ...rest } = item;
    // A pinned occurrence keeps its own timing (still on `rest`, plus its all-day flag).
    const timing = occurrence.isPinned
        ? { ...(item.allDay ? { allDay: item.allDay } : {}) }
        : templateTimesForDate(routine._id, requireCompleteCalendarTemplate(routine), occurrence.occurrenceDate);
    const rewritten: StoredItem = { ...rest, ...timing, title, ...(notes ? { notes } : {}) };
    return isSameOccurrenceContent(item, rewritten) ? null : { ...rewritten, updatedTs: occurrence.updatedTs };
}

function isSameOccurrenceContent(a: StoredItem, b: StoredItem): boolean {
    return (
        a.timeStart === b.timeStart &&
        a.timeEnd === b.timeEnd &&
        (a.allDay ?? false) === (b.allDay ?? false) &&
        a.title === b.title &&
        (a.notes ?? '') === (b.notes ?? '')
    );
}

/**
 * Update title/notes on all future calendar items whose content isn't overridden by a
 * per-instance `routineExceptions` entry. Preserves item IDs (and hence GCal event IDs
 * and any existing overrides) so a simple master rename never deletes and recreates items.
 */
export async function regenerateFutureItemContent(db: IDBPDatabase<MyDB>, userId: string, routine: StoredRoutine): Promise<void> {
    const todayStr = dayjs().startOf('day').format('YYYY-MM-DD');
    const now = dayjs().toISOString();
    const allItems = await db.getAllFromIndex('items', 'userId', userId);
    const futureItems = allItems.filter((i) => i.routineId === routine._id && i.status === 'calendar' && (i.timeStart ?? '') >= todayStr);
    const exceptions = routine.routineExceptions ?? [];
    const masterNotes = routine.template.notes;

    const rewritten = futureItems.flatMap((item) => {
        const dateStr = (item.timeStart ?? '').slice(0, 10);
        const override = exceptions.find((e) => e.type === 'modified' && e.date === dateStr);
        const nextTitle = override?.title ?? routine.title;
        const nextNotes = override?.notes ?? masterNotes;
        if (item.title === nextTitle && (item.notes ?? undefined) === (nextNotes ?? undefined)) {
            return [];
        }
        const { notes: _replaced, ...withoutNotes } = item;
        return [{ ...withoutNotes, title: nextTitle, ...(nextNotes ? { notes: nextNotes } : {}), updatedTs: now } satisfies StoredItem];
    });
    await commitLocalChanges(
        db,
        rewritten.map((item) => rowUpdated('item', item)),
    );
}
