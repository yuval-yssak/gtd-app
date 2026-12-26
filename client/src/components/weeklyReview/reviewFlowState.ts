import { compareByRank, compareNextActions } from '../../lib/compareNextActions';
import type { MoveDirection } from '../../lib/nextActionPosition';
import { hasSameContent } from '../../lib/sameContent';
import { isTicklerHidden, participatesInTickler } from '../../lib/ticklerVisibility';
import { compareWaitingForByExpectedBy } from '../../lib/waitingForGroups';
import type { StoredItem, StoredRoutine } from '../../types/MyDB';
import { compareCalendarItems } from '../calendarRouteSort';

/**
 * Pure model of the weekly-review wizard: stage definitions, per-stage item eligibility, and the
 * solo-item queue with Marie Kondo semantics (decide now, or consciously skip past — the walk is
 * linear and ends). Kept free of React and IDB so every transition is unit-testable.
 */

export type ReviewStageKind = 'checklist' | 'clarify' | 'focus';

/** Structural constraint for the stage-list literal below; `ReviewStageDefinition` re-narrows `id` to the derived union. */
interface ReviewStageShape {
    id: string;
    kind: ReviewStageKind;
    title: string;
    /** One-line coaching text shown under the stage title. */
    guidance: string;
}

/**
 * The SINGLE source of stage identity and walk order — ids, the id union, and every index derive
 * from this list. The order is deliberate (and pinned by test): Waiting For precedes Next Actions
 * so items blocked on others are checked — and nudged or unblocked — before scanning your own list.
 */
export const REVIEW_STAGES = [
    {
        id: 'clearInboxes',
        kind: 'checklist',
        title: 'Clear all inboxes',
        guidance: 'Empty every capture bucket — tick each one off as it reaches zero. New thoughts go straight into the inbox.',
    },
    { id: 'clarify', kind: 'clarify', title: 'Clarify', guidance: 'Decide what each captured item is and what to do about it — one at a time.' },
    { id: 'calendar', kind: 'focus', title: 'Calendar', guidance: 'Undone calendar entries, past and future — mark done, reschedule, or capture follow-ups.' },
    { id: 'waitingFor', kind: 'focus', title: 'Waiting For', guidance: 'Has it arrived? Does someone need a nudge?' },
    { id: 'nextActions', kind: 'focus', title: 'Next Actions', guidance: 'Still the right next step? Mark done, defer, or re-clarify.' },
    { id: 'tickler', kind: 'focus', title: 'Tickler', guidance: 'Snoozed items — is the wake-up date still right, or is it time to release one?' },
    { id: 'somedayMaybe', kind: 'focus', title: 'Someday / Maybe', guidance: 'Anything here ready to become real? Anything to let go of?' },
    {
        id: 'finalSweep',
        kind: 'clarify',
        title: 'Final sweep',
        guidance: 'Reviewing generates new thoughts — clarify everything that landed in the inbox on the way.',
    },
] as const satisfies ReadonlyArray<ReviewStageShape>;

export type ReviewStageId = (typeof REVIEW_STAGES)[number]['id'];
export type ReviewStageDefinition = (typeof REVIEW_STAGES)[number];
export const REVIEW_STAGE_IDS: ReadonlyArray<ReviewStageId> = REVIEW_STAGES.map((stage) => stage.id);

/** Reference data eligibility reads besides the items themselves — kept as inputs so it stays pure. */
export interface StageEligibilityContext {
    /** YYYY-MM-DD — passed in (never read from the clock here). */
    todayIso: string;
    /** Drives the calendar stage's routine collapse — occurrences of one routine review as ONE entry. */
    routines: ReadonlyArray<StoredRoutine>;
}

// ── Queue entries ────────────────────────────────────────────────────────────
//
// A stage queue holds ENTRY ids. For most entries the id IS a StoredItem._id; the calendar stage
// additionally collapses all generated occurrences of one routine into a single `routine:<id>`
// pseudo-entry, so a daily routine reviews as one card instead of ~60.

// Collision-proof: item and routine _ids are crypto.randomUUID() on both client and server, so
// no real item id can ever start with this prefix.
const ROUTINE_ENTRY_PREFIX = 'routine:';

export function routineEntryId(routineId: string): string {
    return `${ROUTINE_ENTRY_PREFIX}${routineId}`;
}

/** The routine id inside a `routine:` pseudo-entry id, or null for a plain item entry. */
export function routineIdOfEntry(entryId: string): string | null {
    return entryId.startsWith(ROUTINE_ENTRY_PREFIX) ? entryId.slice(ROUTINE_ENTRY_PREFIX.length) : null;
}

type RoutineException = NonNullable<StoredRoutine['routineExceptions']>[number];

/**
 * GCal-noise filter: the inbound sync records a `modified` exception for EVERY instance whose
 * GCal-owned per-instance mirrors (attendees, response status…) differ from the master — which is
 * essentially every instance of every invited meeting. Only an override the user would recognize
 * as "this occurrence was changed" counts as a modification.
 */
function hasUserVisibleOverride(exception: RoutineException): boolean {
    return exception.newTimeStart !== undefined || exception.newTimeEnd !== undefined || exception.title !== undefined || exception.notes !== undefined;
}

/**
 * Occurrence-keyed exception↔item match, robust to the inbound GCal refresh rewriting the record
 * without `itemId`: a time-moved instance matches by its overridden start (the generated item's
 * `timeStart` mirrors it), an in-place override by the original occurrence date the item still
 * sits on. A time-moved exception whose item has NOT been moved yet deliberately stays collapsed:
 * the inbound path assigns `timeStart = newTimeStart` verbatim, so the row follows within one
 * sync and matches from then on.
 */
function coversOccurrence(exception: RoutineException, item: StoredItem): boolean {
    if (item.timeStart === undefined) {
        return false;
    }
    // Compared as strings, never as instants: routine-generated rows store a FLOATING wall-clock
    // timeStart while `newTimeStart` carries a GCal offset — `dayjs().isSame()` would resolve the
    // floating side in the browser's zone and flip per user. The inbound path assigns
    // `timeStart = newTimeStart` verbatim, so exact equality is the real relation; the date
    // prefix covers rows whose offset was re-serialized.
    const occurrenceDate = exception.newTimeStart ?? exception.date;
    return item.timeStart === exception.newTimeStart || item.timeStart.startsWith(occurrenceDate.slice(0, 10));
}

/**
 * Whether this item is an occurrence individually modified away from its routine's pattern (a
 * `modified` routine exception — e.g. one meeting moved to another time). Exceptions deviate from
 * the rrule, so the calendar stage reviews them as their OWN card instead of collapsing them.
 * `itemId` matches when present (the pushback path stamps it), but the inbound exception refresh
 * drops it again — so the durable key is the occurrence itself, and only for exceptions carrying
 * a user-visible override (attendee-only records are per-instance mirrors, not modifications).
 */
export function isModifiedExceptionItem(routine: StoredRoutine, item: StoredItem): boolean {
    return (routine.routineExceptions ?? []).some(
        (exception) =>
            exception.type === 'modified' && (exception.itemId === item._id || (hasUserVisibleOverride(exception) && coversOccurrence(exception, item))),
    );
}

/** Canonical calendar-stage entry id for an item: its routine's `routine:` entry when the collapse applies, else its own id. */
function calendarEntryIdForItem(item: StoredItem, routineById: ReadonlyMap<string, StoredRoutine>): string {
    const routine = item.routineId === undefined ? undefined : routineById.get(item.routineId);
    // A PAUSED routine has no live pattern to review — its surviving past-due occurrences are
    // ordinary leftovers the user disposes of individually, so they never collapse.
    if (!routine?.active || isModifiedExceptionItem(routine, item)) {
        return item._id;
    }
    return routineEntryId(routine._id);
}

/**
 * The calendar stage's collapse: each routine's generated occurrences become ONE `routine:` entry
 * at the position of its first occurrence in the page order. Modified exceptions and items whose
 * routine is unknown on this device stay individual.
 */
function collapseCalendarRoutines(sortedItems: ReadonlyArray<StoredItem>, routines: ReadonlyArray<StoredRoutine>): string[] {
    const routineById = new Map(routines.map((routine) => [routine._id, routine]));
    const seenEntryIds = new Set<string>();
    return sortedItems.flatMap((item) => {
        const entryId = calendarEntryIdForItem(item, routineById);
        if (seenEntryIds.has(entryId)) {
            return [];
        }
        seenEntryIds.add(entryId);
        return [entryId];
    });
}

/**
 * The entry ids a stage queues, in presentation order — item ids everywhere except the calendar
 * stage, where a routine's occurrences collapse into a single `routine:` entry.
 */
export function stageEligibleEntryIds(stageId: ReviewStageId, items: ReadonlyArray<StoredItem>, context: StageEligibilityContext): string[] {
    const eligible = stageEligibleItems(stageId, items, context);
    if (stageId !== 'calendar') {
        return eligible.map((item) => item._id);
    }
    return collapseCalendarRoutines(eligible, context.routines);
}

/**
 * The items a stage reviews, in presentation order — each stage walks its items in the EXACT
 * order its own list page renders them, so the review reads like scanning that page top to
 * bottom. Each case names which of its page's views it mirrors: usually the default, but
 * `waitingFor` deliberately walks the page's "By date" view (see the case comment for why).
 */
export function stageEligibleItems(stageId: ReviewStageId, items: ReadonlyArray<StoredItem>, context: StageEligibilityContext): StoredItem[] {
    const { todayIso } = context;
    switch (stageId) {
        case 'clearInboxes':
            return [];
        case 'clarify':
        case 'finalSweep':
            // The manual order, matching the /inbox page (a capture is minted at the top: untouched it is newest-first).
            return items.filter((item) => item.status === 'inbox').sort(compareByRank);
        case 'calendar':
            // "Undone" = still status:calendar — a completed entry became done. Past AND future
            // both qualify (per design: only done-ness excludes an entry, not its date).
            // compareCalendarItems is the /calendar page's rendered order flattened.
            return items.filter((item) => item.status === 'calendar').sort(compareCalendarItems);
        case 'nextActions':
            // Same comparator as the Next Actions page (expected day ascending, then the manual rank inside each day).
            return items.filter((item) => item.status === 'nextAction' && !isTicklerHidden(item, todayIso)).sort(compareNextActions);
        case 'waitingFor':
            // The /waiting-for page's default "By date" view — expectedBy ascending, undated first.
            // Never its optional person view: a person-grouped walk re-scrambles the dates every time
            // the group changes, and a review scans for what's overdue or due soon, not who owes it.
            return items.filter((item) => item.status === 'waitingFor' && !isTicklerHidden(item, todayIso)).sort(compareWaitingForByExpectedBy);
        case 'tickler':
            // Mirrors the /tickler page: every tickler-participating status, snoozed rows only.
            return items
                .filter((item) => participatesInTickler(item) && isTicklerHidden(item, todayIso))
                .sort((a, b) => (a.ignoreBefore ?? '').localeCompare(b.ignoreBefore ?? ''));
        case 'somedayMaybe':
            // The manual order, matching the /someday page (which hides tickler-snoozed items — they
            // are reviewed by the tickler stage instead).
            return items.filter((item) => item.status === 'somedayMaybe' && !isTicklerHidden(item, todayIso)).sort(compareByRank);
    }
}

// ── Solo-item queue ──────────────────────────────────────────────────────────

/**
 * How a decision can be reversed. `snapshot` is the item as it was the moment before the
 * decision's write; a present-but-empty undo marks a no-write decision ("Looks good") whose
 * reversal is just a requeue.
 */
export interface StageDecisionUndo {
    snapshot?: StoredItem;
}

/** One decision made in a stage (done/kept/released/trashed/edited — anything but skip). */
export interface StageDecision {
    itemId: string;
    /**
     * Present iff the decision is reversible; the "Undo decision" button renders exactly on this.
     * Deliberately absent for routine-generated items (their disposal already advanced the
     * routine's series — a snapshot restore would double-book it), for clarify-to-routine (a
     * compound write: routine + seeded items + item trash — a bare snapshot restore would orphan
     * the routine), and for decisions coerced from legacy drafts.
     */
    undo?: StageDecisionUndo;
    /**
     * The occurrence a calendar-routine entry (`routine:<id>`) was decided over — the revisit view
     * reopens its editor on that row, done or not. Absent for plain items and older decisions.
     */
    occurrenceId?: string;
}

export interface StageQueue {
    /** Undecided item ids in presentation order — a skipped id stays in place (no reordering). */
    pending: string[];
    /**
     * Index of the current item within `pending`. `pending.length` means past the end: the walk
     * is LINEAR and ends at the stage-end card (▶ never cycles back to the beginning).
     */
    cursor: number;
    /**
     * Decisions made in this stage, oldest first. Entries (not a bare id list) so the back arrow
     * can revisit each decision and offer its undo; ids alone still drive revisit dedupe.
     */
    decisions: StageDecision[];
    /**
     * Ids removed from THIS visit's walk without a decision (a blocked item dropped via the
     * escape hatch, or an undo whose deferred requeue is still in flight). The live-append
     * reconcile must not re-offer these mid-stage; a stage re-entry clears the list and offers
     * them again. Optional: absent on queues persisted before the field existed.
     */
    droppedIds?: string[];
    /**
     * The entry on screen whose rank the user just changed from its card. The next reconcile lays
     * it out by list order instead of pinning it on screen — a card pushed down hands the walk to
     * the next entry and is re-offered at its new place — and consumes the mark. Absent otherwise.
     */
    yieldedEntryId?: string;
}

export function buildStageQueue(itemIds: ReadonlyArray<string>): StageQueue {
    return { pending: [...itemIds], cursor: 0, decisions: [] };
}

/** Ids decided in this stage, in decision order. */
export function decidedItemIds(queue: StageQueue): string[] {
    return queue.decisions.map((decision) => decision.itemId);
}

/** The current solo item, or null when the queue is empty or the cursor walked past the end. */
export function currentQueueItemId(queue: StageQueue): string | null {
    return queue.pending[queue.cursor] ?? null;
}

/**
 * How far into the stage's walk the user is: entries walked past, whether decided OR ▶-skipped.
 * Drives the stage counter's position (walked + 1) and the bar's share — a pure decided count
 * would sit still through an all-skips walk even as the user nears the end. Never exceeds the queue total: `cursor` is
 * clamped to `pending.length` everywhere it moves.
 */
export function walkedEntryCount(queue: StageQueue): number {
    return queue.decisions.length + queue.cursor;
}

/**
 * The header's stage progress: `position` is the 1-based ordinal of the item on screen ("1 of 1"
 * on a single-item stage), null on the stage-end card — that card is not an item, so it never
 * takes an ordinal of its own. `percent` is the share walked past, reaching 100 only at the end.
 * `revisitOffset` > 0 means the card on screen is the n-th most recent decision (◀ revisit): it
 * takes that decision's place in the walk instead, while the bar keeps the share walked past.
 */
export function stageItemProgress(queue: StageQueue | undefined, revisitOffset = 0) {
    if (!queue) {
        return null;
    }
    const total = queue.decisions.length + queue.pending.length;
    if (total === 0) {
        return null;
    }
    const walked = walkedEntryCount(queue);
    // Whole percent: the bar announces this as aria-valuenow, and "66.666…" reads as noise.
    return { position: onScreenPosition(queue, revisitOffset), total, percent: Math.round((walked / total) * 100) };
}

/** 1-based ordinal of the card on screen — a revisited decision, the live item, or null for the stage-end card. */
function onScreenPosition(queue: StageQueue, revisitOffset: number) {
    const offset = clampRevisitOffset(queue, revisitOffset);
    if (offset > 0) {
        return revisitedDecisionOrdinal(queue, offset);
    }
    return currentQueueItemId(queue) === null ? null : walkedEntryCount(queue) + 1;
}

/** 1-based chronological place of the decision `offset` steps back — shared by the header counter and the revisit card's label. */
export function revisitedDecisionOrdinal(queue: StageQueue, offset: number) {
    return queue.decisions.length - offset + 1;
}

/** A stored revisit offset can outlive part of the history it pointed into (an undo shrinks it). */
export function clampRevisitOffset(queue: StageQueue, revisitOffset: number): number {
    return Math.min(revisitOffset, queue.decisions.length);
}

/** Why a revisited decision offers no undo — the disabled button's tooltip; null when it can be undone. */
export function undoUnavailableReason(decision: StageDecision): string | null {
    if (decision.undo) {
        return null;
    }
    return routineIdOfEntry(decision.itemId)
        ? 'Completing, pausing or editing a recurring event can’t be undone from the review'
        : 'This decision changed more than a snapshot can restore';
}

/**
 * A decision was made on the current item — it leaves the queue for good (unless undone). The
 * cursor stays put, so it now points at the next undecided item (or past the end).
 */
export function completeCurrentItem(queue: StageQueue, undo?: StageDecisionUndo): StageQueue {
    const current = currentQueueItemId(queue);
    return current === null ? queue : completeEntry(queue, { itemId: current, ...(undo ? { undo } : {}) });
}

/**
 * A decision was made on `decision.itemId` — the entry the user acted on, resolved when they
 * acted, not when the decision lands. It leaves the queue for good (unless undone).
 */
export function completeEntry(queue: StageQueue, decision: StageDecision): StageQueue {
    const entryId = decision.itemId;
    if (decidedItemIds(queue).includes(entryId)) {
        return queue;
    }
    // Absent from `pending` is still a decision: the write being recorded can make its own entry
    // ineligible, and the reconcile may drop it before the decision lands. The cursor stays on the
    // same next entry either way.
    const index = queue.pending.indexOf(entryId);
    return {
        ...queue,
        pending: index === -1 ? queue.pending : queue.pending.filter((id) => id !== entryId),
        cursor: index !== -1 && index < queue.cursor ? queue.cursor - 1 : queue.cursor,
        decisions: [...queue.decisions, decision],
    };
}

/** Drops one decision from the history without touching `pending` — phase 1 of a snapshot undo. */
export function removeDecision(queue: StageQueue, itemId: string): StageQueue {
    const decisions = queue.decisions.filter((decision) => decision.itemId !== itemId);
    return decisions.length === queue.decisions.length ? queue : { ...queue, decisions };
}

/**
 * Marks an id as excluded from the live-append reconcile without recording a decision — phase 1
 * of a snapshot undo parks the id here so the reconcile can't re-offer it at the END of the walk
 * during the gap before the deferred requeue lands. Cleared by `requeueAtCursor` and on stage
 * re-entry.
 */
export function excludeFromLiveAppend(queue: StageQueue, itemId: string): StageQueue {
    const droppedIds = queue.droppedIds ?? [];
    return droppedIds.includes(itemId) ? queue : { ...queue, droppedIds: [...droppedIds, itemId] };
}

/**
 * A routine card decided its entry while showing one occurrence in the editor. An edit there (a
 * moved time, an autosaved note) turns that occurrence into a modified exception — its OWN
 * calendar entry — which the reconcile would otherwise re-offer at the end of the walk although
 * the user just reviewed it. Pulls it out of `pending` (if already appended) and keeps it out for
 * the rest of the visit; no decision is recorded, so the walk counter stays one per card.
 */
export function retireReviewedOccurrence(queue: StageQueue, occurrenceId: string): StageQueue {
    const index = queue.pending.indexOf(occurrenceId);
    const withoutEntry =
        index === -1
            ? queue
            : { ...queue, pending: queue.pending.filter((id) => id !== occurrenceId), cursor: index < queue.cursor ? queue.cursor - 1 : queue.cursor };
    return excludeFromLiveAppend(withoutEntry, occurrenceId);
}

/** Lifts an id off the live-append exclusion list; same reference when it was not on it. */
function withoutLiveAppendExclusion(queue: StageQueue, itemId: string): StageQueue {
    const droppedIds = (queue.droppedIds ?? []).filter((id) => id !== itemId);
    return droppedIds.length === (queue.droppedIds ?? []).length ? queue : { ...queue, droppedIds };
}

/** Moves an id to the cursor slot — inserting it, or relocating it from elsewhere in pending. */
function placeAtCursor(queue: StageQueue, itemId: string): StageQueue {
    const existingIndex = queue.pending.indexOf(itemId);
    const pendingWithout = existingIndex >= 0 ? queue.pending.filter((id) => id !== itemId) : queue.pending;
    // Removing an id from BEFORE the cursor shifts the target slot one left; clamp past-the-end.
    const removedBeforeCursor = existingIndex >= 0 && existingIndex < queue.cursor ? 1 : 0;
    const cursor = Math.min(queue.cursor - removedBeforeCursor, pendingWithout.length);
    return { ...queue, cursor, pending: [...pendingWithout.slice(0, cursor), itemId, ...pendingWithout.slice(cursor)] };
}

/**
 * Returns an undone id to the CURSOR position so the item renders as the current live item again
 * — phase 2 of a snapshot undo. No-op if the id was (re-)decided in the meantime, so a late
 * deferred requeue can never duplicate a decision. An id that is already pending but NOT at the
 * cursor is MOVED there (a racing live-append may have queued it at the end first), and the id
 * leaves the live-append exclusion list.
 */
export function requeueAtCursor(queue: StageQueue, itemId: string): StageQueue {
    if (decidedItemIds(queue).includes(itemId)) {
        return queue;
    }
    const lifted = withoutLiveAppendExclusion(queue, itemId);
    if (lifted === queue && queue.pending[queue.cursor] === itemId) {
        return queue;
    }
    return placeAtCursor(lifted, itemId);
}

/**
 * Reverses a decision made this stage in one step: the entry leaves the decision history and its
 * id returns to the cursor position of the pending queue. Used directly for no-write undos;
 * snapshot undos run the two phases separately (see useDecisionUndo). Restoring the data snapshot
 * is the caller's job — this is pure queue bookkeeping.
 */
export function undoDecision(queue: StageQueue, itemId: string): StageQueue {
    const withoutDecision = removeDecision(queue, itemId);
    return withoutDecision === queue ? queue : requeueAtCursor(withoutDecision, itemId);
}

/** Armed by an "Undo decision": re-deciding the undone item resumes the revisit walk at `offset`. */
export interface RevisitResume {
    itemId: string;
    offset: number;
}

/**
 * Whether an armed revisit-resume applies to the decision about to be recorded: only when the
 * live queue's current item IS the resumed item. Any other current item means the user moved on
 * (skip, reconcile drop, a different decision) and the stored position no longer applies.
 */
export function shouldResumeRevisit(resume: RevisitResume | null, liveQueue: StageQueue): boolean {
    return resume !== null && resume.itemId === currentQueueItemId(liveQueue);
}

/** The two states of a row around a snapshot undo's restore write. */
export interface UndoneRestore {
    /** The row as the shared items snapshot showed it when Undo was clicked — the state the decision left. Absent if the snapshot did not hold the row. */
    decided: StoredItem | undefined;
    /** The row the restore wrote. */
    restored: StoredItem;
}

/**
 * Whether a snapshot undo's deferred phase-2 requeue may run: `wait` while the shared items
 * snapshot still shows the row the decision left, `abort` if the row vanished entirely
 * (hard-deleted mid-restore — waiting would never resolve).
 *
 * "The restore is visible" is read as "the snapshot no longer shows the decided row" — by content,
 * never by comparing `updatedTs` order. A local `updatedTs` can go DOWN: the restore is pushed at
 * once, and when the server stored it under an earlier timestamp (this device's clock runs fast)
 * the row adopts that one. Waiting for the timestamp to reach the restore's then never ended.
 * Every snapshot read after the restore write differs from the decided row, so any difference is
 * the signal — unless the restore itself changed nothing, in which case there is nothing to wait for.
 */
export function requeueReadiness(row: StoredItem | undefined, { decided, restored }: UndoneRestore): 'wait' | 'requeue' | 'abort' {
    if (!row) {
        return 'abort';
    }
    const isRestoreIndistinguishable = hasSameContent(decided, restored);
    return !isRestoreIndistinguishable && hasSameContent(row, decided) ? 'wait' : 'requeue';
}

/**
 * Conscious skip: step PAST the current item, leaving it undecided in place — the ▶ arrow and
 * Escape-close behavior. The walk is linear and ends at the stage-end card (cursor ==
 * pending.length); it never cycles back to the beginning. Skipped items are re-offered on the
 * next stage entry.
 */
export function skipCurrentItem(queue: StageQueue): StageQueue {
    if (queue.cursor >= queue.pending.length) {
        return queue;
    }
    return { ...queue, cursor: queue.cursor + 1 };
}

/** The ◀ inverse of a ▶ skip: step back to the previously skipped item. Same reference at the start. */
export function stepBack(queue: StageQueue): StageQueue {
    if (queue.cursor <= 0) {
        return queue;
    }
    return { ...queue, cursor: queue.cursor - 1 };
}

/**
 * Remove the current item WITHOUT recording a decision — for an item that can't be acted on right
 * now (a reassign in flight freezes its editor). Unlike a completion it doesn't count as
 * reviewed: a stage re-entry re-offers the item if it is still eligible.
 */
export function dropCurrentItem(queue: StageQueue): StageQueue {
    const current = queue.pending[queue.cursor];
    if (current === undefined) {
        return queue;
    }
    // Recorded in droppedIds so the live-append reconcile can't immediately re-offer the (still
    // eligible) item it just escaped from — only a stage re-entry brings it back.
    return { ...queue, pending: queue.pending.filter((_, index) => index !== queue.cursor), droppedIds: [...(queue.droppedIds ?? []), current] };
}

/** The stage-end card's per-stage wording — the skipped count always prefixes with `stageName`. */
export interface StageEndLabels {
    /** Display name prefixing the "N skipped" variant. */
    stageName: string;
    /** Every queued item decided. */
    allReviewed: string;
    /** The stage never had anything to offer. */
    empty: string;
}

/**
 * Stage-end card title — reached by deciding everything, by ▶-walking past the rest, or by the
 * stage being empty from the start. Skipped-past items are called out so ending the walk never
 * reads as having reviewed them.
 */
export function stageEndTitle(labels: StageEndLabels, queue: StageQueue): string {
    if (queue.pending.length > 0) {
        return `${labels.stageName} — ${queue.pending.length} skipped`;
    }
    return queue.decisions.length > 0 ? labels.allReviewed : labels.empty;
}

const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.length === b.length && a.every((id, index) => id === b[index]);

/** Eligible ids this visit has neither queued nor decided, minus `excluded` — in list order. */
function newcomerIds(queue: StageQueue, eligibleIds: ReadonlyArray<string>, excluded: ReadonlySet<string>): string[] {
    const alreadyQueued = new Set([...queue.pending, ...decidedItemIds(queue)]);
    return eligibleIds.filter((id) => !alreadyQueued.has(id) && !excluded.has(id));
}

/** The ids of `candidates` in list order. */
function inListOrder(candidates: ReadonlySet<string>, eligibleIds: ReadonlyArray<string>): string[] {
    return eligibleIds.filter((id) => candidates.has(id));
}

/** The walk still ahead of the user: the entries that followed the current one, plus this reconcile's arrivals. */
interface WalkAhead {
    /** Pending entries that sat after the cursor. */
    leftovers: ReadonlySet<string>;
    /** Eligible entries joining the walk now. */
    newcomers: ReadonlySet<string>;
}

/** The entry on screen, and whether it holds its slot through this reconcile. */
interface CurrentEntry {
    id: string;
    isPinned: boolean;
}

/**
 * The part of the walk still ahead of the user, in LIST order — the review follows the page's
 * manual order live, so raising or lowering an item's rank (from the card's Position row, or on
 * another device) moves it in the walk too. The card on screen is the exception: it stays PINNED
 * at the head while entries rank past it — a newcomer ranked above it (a fresh capture is minted
 * at the top of the inbox) waits its turn instead of swapping the card mid-edit, and the
 * reconcile cannot tell "this card was pushed down" from "something now ranks above it". Only a
 * card the user re-ranked from its own Position row (`yieldCurrentSlot`) is unpinned, once: the
 * whole tail then follows the list order, so a card pushed down leaves the slot and a card pulled
 * up keeps it.
 */
function layOutTail(current: CurrentEntry | undefined, ahead: WalkAhead, eligibleIds: ReadonlyArray<string>): string[] {
    const followers = new Set([...ahead.leftovers, ...ahead.newcomers]);
    if (current === undefined) {
        return inListOrder(followers, eligibleIds);
    }
    if (!current.isPinned) {
        return inListOrder(new Set([current.id, ...followers]), eligibleIds);
    }
    return [current.id, ...inListOrder(followers, eligibleIds)];
}

/** The queue without its one-shot yield mark; same reference when there is none. */
function withoutYield(queue: StageQueue): StageQueue {
    if (queue.yieldedEntryId === undefined) {
        return queue;
    }
    const { yieldedEntryId: _consumed, ...rest } = queue;
    return rest;
}

/**
 * Marks the entry on screen as re-ranked from its card: the next reconcile (which runs on the
 * refreshed items) lays it out by list order instead of pinning it. No-op on the stage-end card.
 */
export function yieldCurrentSlot(queue: StageQueue): StageQueue {
    const current = currentQueueItemId(queue);
    return current === null ? queue : { ...queue, yieldedEntryId: current };
}

/**
 * The stages' reaction to a Position-row move on the card: only a DOWNWARD move yields the slot.
 * Pulled up, the item is still the one to review next, and unpinning it would let an entry that
 * already ranks above it (a fresh capture, a remote reorder) take the screen.
 */
export function yieldSlotOnDownMove(onQueueChange: (updateQueue: (queue: StageQueue) => StageQueue) => void) {
    return (direction: MoveDirection): void => {
        if (direction === 'down') {
            onQueueChange(yieldCurrentSlot);
        }
    };
}

/**
 * Mid-stage reconcile: drops queue entries that no longer qualify — the item was completed on
 * another device, or resumed state references ids that have since changed status — and merges
 * newly-eligible arrivals into the walk ahead (per design: items added while a stage is being
 * reviewed join it live; the "12 of 34" total grows). The walked prefix (▶-skipped entries) keeps
 * its order; the current entry stays on screen and everything after it follows the list order
 * (`layOutTail`); a one-shot `yieldCurrentSlot` mark is consumed here.
 * Ids the user removed from this visit's walk without deciding (`droppedIds`) are never
 * re-offered mid-stage. A user parked on the stage-end card is handed the first arrival as the
 * new current item. Same reference when nothing changed, so the wizard's effect settles.
 */
export function reconcileQueue(queue: StageQueue, eligibleIds: ReadonlyArray<string>): StageQueue {
    const eligible = new Set(eligibleIds);
    const walkedPrefix = queue.pending.slice(0, queue.cursor).filter((id) => eligible.has(id));
    const current = queue.pending[queue.cursor];
    const ahead: WalkAhead = {
        leftovers: new Set(queue.pending.slice(queue.cursor + 1).filter((id) => eligible.has(id))),
        newcomers: new Set(newcomerIds(queue, eligibleIds, new Set(queue.droppedIds ?? []))),
    };
    const currentEntry = current !== undefined && eligible.has(current) ? { id: current, isPinned: queue.yieldedEntryId !== current } : undefined;
    const pending = [...walkedPrefix, ...layOutTail(currentEntry, ahead, eligibleIds)];
    const settled = withoutYield(queue);
    return sameIds(pending, queue.pending) ? settled : { ...settled, pending, cursor: walkedPrefix.length };
}

/**
 * Folds decisions onto canonical entry ids — the first decision per entry survives. A folded raw
 * occurrence loses its undo: routine entries are undo-less by design, and its snapshot restores
 * one item, not the series. Dropping it is safe ONLY because routine-generated items never carry
 * an undo in the first place (`captureUndo` in FocusStage/ClarifyStage returns undefined on
 * `routineId`) — if that ever changes, an in-flight phase-2 `requeueAtCursor` would re-insert the
 * raw id alongside its routine entry.
 */
function normalizeDecisions(decisions: ReadonlyArray<StageDecision>, canonicalOf: (entryId: string) => string): StageDecision[] {
    const seenIds = new Set<string>();
    return decisions.flatMap((decision) => {
        const itemId = canonicalOf(decision.itemId);
        if (seenIds.has(itemId)) {
            return [];
        }
        seenIds.add(itemId);
        // The folded raw id IS the occurrence the decision was made over.
        return [itemId === decision.itemId ? decision : { itemId, occurrenceId: decision.itemId }];
    });
}

/** Maps ids onto canonical form, dropping duplicates and `excluded` ids while preserving first positions. */
function dedupeMapped(ids: ReadonlyArray<string>, canonicalOf: (entryId: string) => string, excluded: ReadonlySet<string>): string[] {
    const seenIds = new Set<string>();
    return ids.flatMap((id) => {
        const mapped = canonicalOf(id);
        if (excluded.has(mapped) || seenIds.has(mapped)) {
            return [];
        }
        seenIds.add(mapped);
        return [mapped];
    });
}

/** Keeps the cursor on the entry it pointed at (via its canonical id); a folded-away current entry falls back to its successor's slot. */
function followCursor(queue: StageQueue, pending: ReadonlyArray<string>, canonicalOf: (entryId: string) => string): number {
    const currentEntry = queue.pending[queue.cursor];
    const target = currentEntry === undefined ? -1 : pending.indexOf(canonicalOf(currentEntry));
    if (target >= 0) {
        return target;
    }
    // The current entry folded onto an already-decided one. Shift left by however many entries
    // BEFORE the cursor left the list — a bare `Math.min(cursor, len)` would keep a stale index
    // and walk silently past entries the user never saw. Mirrors mergeQueueWithEligible.
    const survivors = new Set(pending);
    const removedBeforeCursor = queue.pending.slice(0, queue.cursor).filter((id) => !survivors.has(canonicalOf(id))).length;
    return Math.min(Math.max(queue.cursor - removedBeforeCursor, 0), pending.length);
}

/**
 * Re-maps a persisted calendar-stage queue onto TODAY's collapse. A draft can hold raw occurrence
 * ids from before the collapse shipped, or from a window where the routine row was missing or
 * stale on this device (e.g. a sync gap pinning it `active: false`) — left alone they would walk
 * the user occurrence-by-occurrence forever, mixing plain cards with routine cards. Raw ids in
 * `pending` AND `decisions` fold onto their `routine:` entry (the first occurrence keeps the
 * slot, the rest drop); a pending entry whose canonical form is already decided leaves the walk;
 * the cursor follows its entry. Idempotent and same-reference when nothing changes, so the
 * wizard's reconcile effect settles.
 */
export function normalizeCalendarQueue(queue: StageQueue, items: ReadonlyArray<StoredItem>, routines: ReadonlyArray<StoredRoutine>): StageQueue {
    const routineById = new Map(routines.map((routine) => [routine._id, routine]));
    const itemById = new Map(items.map((item) => [item._id, item]));
    // Unknown ids (already-`routine:` entries, or items gone from this device) pass through — the
    // reconcile merge drops stale ones against eligibility, which is not this function's job.
    const canonicalOf = (entryId: string): string => {
        const item = itemById.get(entryId);
        return item === undefined ? entryId : calendarEntryIdForItem(item, routineById);
    };
    const decisions = normalizeDecisions(queue.decisions, canonicalOf);
    const pending = dedupeMapped(queue.pending, canonicalOf, new Set(decisions.map((decision) => decision.itemId)));
    // `droppedIds` is deliberately NOT remapped: a drop means "the user escaped THIS entry", and
    // folding it onto the routine would suppress the whole series for the rest of the visit (and
    // mark it "seen" for the pre-celebration sweep) off a single occurrence. Stale raw ids are
    // harmless — they simply never match an entry again, and stage entry clears the list.
    if (isQueueCanonical(queue, pending, decisions)) {
        return queue;
    }
    return { ...queue, pending, decisions, cursor: followCursor(queue, pending, canonicalOf) };
}

/** Whether normalization changed nothing — the same-reference guard the wizard's effect settles on. */
function isQueueCanonical(queue: StageQueue, pending: ReadonlyArray<string>, decisions: ReadonlyArray<StageDecision>): boolean {
    return (
        sameIds(pending, queue.pending) &&
        sameIds(
            decisions.map((decision) => decision.itemId),
            decidedItemIds(queue),
        )
    );
}

/**
 * Stage (re-)entry queue: everything eligible that has not been decided this review, laid out in
 * the list's current order — so revisiting a stage offers exactly the undecided leftovers plus
 * new arrivals (e.g. captures made since the stage was first entered), never items already
 * decided this review, and a rank change made since is honoured. No card is on screen at entry,
 * so unlike the mid-stage reconcile there is no slot to protect. Entry clears the per-visit
 * `droppedIds` (dropped items are consciously re-offered) and always restarts the walk at the
 * first undecided item (cursor 0), and drops a pending yield. Returns the same reference when
 * nothing changed.
 */
export function refreshQueueOnEntry(queue: StageQueue | undefined, eligibleIds: ReadonlyArray<string>): StageQueue {
    if (!queue) {
        return buildStageQueue(eligibleIds);
    }
    const decided = new Set(decidedItemIds(queue));
    const pending = eligibleIds.filter((id) => !decided.has(id));
    if (sameIds(pending, queue.pending) && queue.cursor === 0 && (queue.droppedIds?.length ?? 0) === 0 && queue.yieldedEntryId === undefined) {
        return queue;
    }
    // A yield is one-shot per visit like `droppedIds`: a draft persisted between the yield commit
    // and its reconcile must not resume unpinned.
    return { ...withoutYield(queue), pending, cursor: 0, droppedIds: [] };
}

// ── Whole-flow state ─────────────────────────────────────────────────────────

export interface ReviewFlowState {
    stageIndex: number;
    /** Ticked-off user-defined inbox ids in the clearInboxes checklist. */
    tickedInboxIds: string[];
    /** Lazily created on first entry to each stage; keyed by stage id. */
    queues: Partial<Record<ReviewStageId, StageQueue>>;
    /** Stages the user skipped wholesale. */
    skippedStageIds: ReviewStageId[];
    startedTs: string;
}

/**
 * Functional flow update. Queue-affecting callers MUST use this form: two same-tick commits (the
 * deferred undo requeue and the wizard's reconcile both wake on the same items change) would
 * otherwise each replace the flow from their own render's stale copy, silently clobbering one
 * another. The route resolves updaters against the latest flow (see weekly-review.tsx).
 */
export type ReviewFlowUpdater = (prev: ReviewFlowState) => ReviewFlowState;

export function startReviewFlow(startedTs: string): ReviewFlowState {
    return { stageIndex: 0, tickedInboxIds: [], queues: {}, skippedStageIds: [], startedTs };
}

export function currentStage(state: ReviewFlowState): ReviewStageDefinition | null {
    return REVIEW_STAGES[state.stageIndex] ?? null;
}

export function isFlowComplete(state: ReviewFlowState): boolean {
    return state.stageIndex >= REVIEW_STAGES.length;
}

export function advanceStage(state: ReviewFlowState): ReviewFlowState {
    return { ...state, stageIndex: state.stageIndex + 1 };
}

export function skipStage(state: ReviewFlowState): ReviewFlowState {
    const stage = currentStage(state);
    if (!stage) {
        return state;
    }
    // Dedupe: with free timeline jumps a stage can be skipped, revisited, and skipped again.
    const skippedStageIds = state.skippedStageIds.includes(stage.id) ? state.skippedStageIds : [...state.skippedStageIds, stage.id];
    return { ...advanceStage(state), skippedStageIds };
}

/** Free timeline navigation: jump to any stage, no skip marks, clamped into the stage range. */
export function jumpToStage(state: ReviewFlowState, stageIndex: number): ReviewFlowState {
    return { ...state, stageIndex: Math.min(Math.max(stageIndex, 0), REVIEW_STAGES.length - 1) };
}

export function isReviewStageId(value: unknown): value is ReviewStageId {
    return typeof value === 'string' && (REVIEW_STAGE_IDS as ReadonlyArray<string>).includes(value);
}

/** Precondition: `stageId` is a known stage (guard with `isReviewStageId` first) — returns -1 otherwise. */
export function stageIndexOf(stageId: ReviewStageId): number {
    return REVIEW_STAGES.findIndex((stage) => stage.id === stageId);
}

/** Whether the clearInboxes checklist is fully ticked: every listed external bucket. */
export function isChecklistComplete(tickedInboxIds: ReadonlyArray<string>, inboxIds: ReadonlyArray<string>): boolean {
    return inboxIds.every((id) => tickedInboxIds.includes(id));
}

export function toggleInboxTick(state: ReviewFlowState, inboxId: string): ReviewFlowState {
    const isTicked = state.tickedInboxIds.includes(inboxId);
    return { ...state, tickedInboxIds: isTicked ? state.tickedInboxIds.filter((id) => id !== inboxId) : [...state.tickedInboxIds, inboxId] };
}

export function withStageQueue(state: ReviewFlowState, stageId: ReviewStageId, queue: StageQueue): ReviewFlowState {
    return { ...state, queues: { ...state.queues, [stageId]: queue } };
}

export interface StageArrival {
    stageId: ReviewStageId;
    title: string;
    count: number;
}

/**
 * Ids decided in FOCUS stages this review. A focus decision (snooze, release, done) consciously
 * chose the item's new list placement, so re-offering it in the sweep would second-guess the
 * user's seconds-old decision. A CLARIFY decision is different: it determined what the item IS,
 * but the resulting list entry was never reviewed in its list's context — so clarify-decided ids
 * deliberately stay eligible as arrivals for the focus stage they landed in.
 */
function focusStageDecidedIds(state: ReviewFlowState): Set<string> {
    return new Set(
        REVIEW_STAGES.filter((stage) => stage.kind === 'focus').flatMap((stage) => {
            const queue = state.queues[stage.id];
            return queue ? decidedItemIds(queue) : [];
        }),
    );
}

/** Eligible entries a visited stage never offered: not queued, not decided there, not dropped, not focus-decided elsewhere. */
function stageArrivalCount(queue: StageQueue, eligibleEntryIds: ReadonlyArray<string>, settledIds: ReadonlySet<string>): number {
    // droppedIds count as seen: a blocked item consciously dropped from the walk was offered —
    // the sweep surfaces only entries the user never saw in this stage.
    const seenIds = new Set([...queue.pending, ...decidedItemIds(queue), ...(queue.droppedIds ?? [])]);
    return eligibleEntryIds.filter((id) => !seenIds.has(id) && !settledIds.has(id)).length;
}

// The `clarify` stage is excluded from the sweep scan: it shares the inbox eligibility with
// finalSweep, which is by definition the review's inbox catcher — scanning both would report
// every late capture twice and jump the user back to stage 2 for it.
const SWEPT_STAGES: ReadonlyArray<ReviewStageDefinition> = REVIEW_STAGES.filter((stage) => stage.kind === 'focus' || stage.id === 'finalSweep');

/**
 * Pre-celebration sweep: stages the user already worked through that have since gained eligible
 * items they never saw (a queued-but-skipped item was consciously offered and does not count).
 * Stages without a queue were bypassed wholesale via timeline jumps; treating their entire
 * content as "arrivals" would block every fast-forwarded review, so they are excluded — the
 * completion stats already call them out as skipped. Returned in stage order, so the earliest
 * stale stage leads.
 */
export function unreviewedStageArrivals(state: ReviewFlowState, items: ReadonlyArray<StoredItem>, context: StageEligibilityContext): StageArrival[] {
    const settledIds = focusStageDecidedIds(state);
    return SWEPT_STAGES.flatMap((stage) => {
        const queue = state.queues[stage.id];
        if (!queue) {
            return [];
        }
        const count = stageArrivalCount(queue, stageEligibleEntryIds(stage.id, items, context), settledIds);
        return count > 0 ? [{ stageId: stage.id, title: stage.title, count }] : [];
    });
}

/** Per-stage decision counts for the completion screen, in stage order. */
export function reviewStats(state: ReviewFlowState): Array<{ stageId: ReviewStageId; title: string; processedCount: number; wasSkipped: boolean }> {
    return REVIEW_STAGES.filter((stage) => stage.kind !== 'checklist').map((stage) => ({
        stageId: stage.id,
        title: stage.title,
        processedCount: state.queues[stage.id]?.decisions.length ?? 0,
        // Derived, not just stored: a wholesale skip the user later returned to and worked
        // through (free timeline jumps) is no longer "skipped" — decisions trump the skip mark.
        wasSkipped: state.skippedStageIds.includes(stage.id) && (state.queues[stage.id]?.decisions.length ?? 0) === 0,
    }));
}
