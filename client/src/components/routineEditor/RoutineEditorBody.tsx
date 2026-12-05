import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import type { ReassignRoutineEditPatch } from '../../api/syncApi';
import { useAppData } from '../../contexts/AppDataProvider';
import { usePendingReassign } from '../../contexts/PendingReassignProvider';
import { offlineReassignMessage } from '../../db/reassignMutations';
import {
    generateCalendarItemsToHorizon,
    hardDeletePastItems,
    hasOpenNonCalendarRoutineItem,
    hasOpenRoutineItem,
    isFutureStartDate,
    type OpenItemSyncResult,
    partitionPastItemsByDoneness,
    persistRoutineTextEdit,
    reconcileFutureItemsWithSchedule,
    regenerateFutureItemContent,
    restoreTrashedRoutineItem,
    seedFirstItemOrDeactivate,
    syncOpenItemAfterNextActionEdit,
    trashNativeItemsForTypeSwitch,
} from '../../db/routineItemHelpers';
import { createRoutineWithFirstItems, pauseRoutineById, updateRoutine } from '../../db/routineMutations';
import { splitRoutine } from '../../db/routineSplit';
import { Button, Callout, TextField } from '../../designSystem';
import { useAutosave } from '../../hooks/useAutosave';
import { useCalendarOptions } from '../../hooks/useCalendarOptions';
import { useEntityUsage } from '../../hooks/useEntityUsage';
import { usePageEscapeToClose } from '../../hooks/usePageEscapeToClose';
import { useUnsavedChangesGuard } from '../../hooks/useUnsavedChangesGuard';
import { omitArchived } from '../../lib/entityUsage';
import { isBrowserOffline } from '../../lib/onlineStatus';
import { scopeOptionsToOwner } from '../../lib/ownerScopedPickerOptions';
import { isSameManualOrderList } from '../../lib/routineGrouping';
import { computeSplitDate, routineHasPastItems } from '../../lib/routineSplitUtils';
import { RruleExhaustedError } from '../../lib/rruleUtils';
import { collapseToSingleLine } from '../../lib/singleLineText';
import { offerUndo } from '../../lib/undoStore';
import type { EnergyLevel, MyDB, StoredItem, StoredPerson, StoredRoutine, StoredWorkContext } from '../../types/MyDB';
import { GCAL_OWNED_ROUTINE_KEYS } from '../../types/MyDB';
import { AccountPicker } from '../AccountPicker';
import { mergeFormGroup } from '../itemEditor/itemEditorLiveMerge';
import { NotesSection } from '../itemEditor/NotesSection';
import { ReassignInFlightInline } from '../itemEditor/ReassignInFlightInline';
import {
    canExtendEndedRoutine,
    canPauseRoutine,
    isCalendarScheduleChanged,
    isEndedCalendarRoutine,
    isNextActionScheduleChanged,
    isStartDateChanged,
    wouldStayEnded,
} from '../routines/routineEditDecision';
import { UnsavedChangesDialog } from '../UnsavedChangesDialog';
import styles from './RoutineEditorBody.module.css';
import { RoutinePauseAction } from './RoutinePauseAction';
import { RoutineScheduleFields, type ScheduleLock } from './RoutineScheduleFields';
import { buildFinalRrule, buildRoutineTemplateFromForm, buildTemplate, type FormState, initFormState, resolveCalendarLink } from './routineFormState';

/**
 * True when the routine form holds edits that only the explicit Save/Create button would persist —
 * the state the unsaved-changes navigation guard protects. In edit mode title/notes are excluded
 * (they autosave, so navigation can't lose them); in create mode every field counts because
 * nothing persists before Create. Exported for unit-testing.
 */
export function hasUnsavedStructuralRoutineEdits(form: FormState, seed: FormState, isEdit: boolean): boolean {
    return (Object.keys(seed) as Array<keyof FormState>).some((key) => {
        if (isEdit && (key === 'title' || key === 'notes')) {
            return false;
        }
        return JSON.stringify(form[key]) !== JSON.stringify(seed[key]);
    });
}

/** Conflict-notice labels per FormState key. The three Ends fields share one label — they are a
 *  single concept split across inputs, and the conflict list is deduplicated by the caller. */
const ROUTINE_FIELD_LABELS: Record<keyof FormState, string> = {
    routineType: 'Type',
    title: 'Title',
    rrule: 'Frequency',
    recurrenceAnchor: 'Frequency',
    workContextIds: 'Contexts',
    peopleIds: 'People',
    energy: 'Energy',
    time: 'Time estimate',
    urgent: 'Urgent',
    notes: 'Notes',
    allDay: 'All-day',
    timeOfDay: 'Start time',
    duration: 'Duration',
    calendarSyncConfigId: 'Calendar',
    endsMode: 'Ends',
    endsDate: 'Ends',
    endsCount: 'Ends',
    startDate: 'Start date',
};

/**
 * Builds the editRoutinePatch for a cross-account routine reassign. Diffs each whitelisted field
 * against the routine's current value and emits only those that changed (template is always
 * emitted because it's a small object that's cheap to ship and the user may have toggled chips).
 *
 * Exported for unit-testing — verifies the diffing matches the same-account local-update logic.
 */
export function buildRoutineEditPatch(args: {
    routine: StoredRoutine;
    title: string;
    rrule: string;
    routineType: 'nextAction' | 'calendar';
    template: { workContextIds?: string[]; peopleIds?: string[]; energy?: EnergyLevel; time?: number; urgent?: boolean; notes?: string };
    /** All-day routines carry `{ allDay: true }`; timed routines carry `{ timeOfDay, duration }`. */
    calendarItemTemplate?: { allDay: true } | { timeOfDay: string; duration: number };
    startDate?: string;
    /** Only meaningful for routineType='nextAction'. See StoredRoutine.recurrenceAnchor. */
    recurrenceAnchor?: 'floating' | 'fixed';
    /**
     * True when the editor was opened on a paused routine and Save should also resume it.
     * Mirrors the same-account path's `resumeOnSave = !routine.active` semantics so a cross-account
     * save honours the "Save your changes to resume it" banner shown above paused routines.
     */
    resumeOnSave?: boolean;
}): ReassignRoutineEditPatch {
    const patch: ReassignRoutineEditPatch = {};
    if (args.title !== args.routine.title) {
        patch.title = args.title;
    }
    if (args.rrule !== args.routine.rrule) {
        patch.rrule = args.rrule;
    }
    if (args.routineType !== args.routine.routineType) {
        patch.routineType = args.routineType;
    }
    patch.template = args.template;
    if (args.calendarItemTemplate !== undefined) {
        patch.calendarItemTemplate = args.calendarItemTemplate;
    }
    const originalStartDate = args.routine.startDate ?? '';
    const nextStartDate = args.startDate ?? '';
    if (nextStartDate !== originalStartDate) {
        patch.startDate = nextStartDate;
    }
    if (args.recurrenceAnchor !== undefined && args.recurrenceAnchor !== args.routine.recurrenceAnchor) {
        patch.recurrenceAnchor = args.recurrenceAnchor;
    }
    if (args.resumeOnSave) {
        patch.active = true;
    }
    return patch;
}

/**
 * Narrowing helpers for the discriminated calendarItemTemplate union. The all-day variant has only
 * `allDay`; the timed variant has `timeOfDay`/`duration`. Returning `undefined` from the wrong-side
 * accessor keeps the edit-intent shape compatible with `RoutineEditIntent`.
 */
function getTemplateAllDay(template: { allDay: true } | { timeOfDay: string; duration: number } | undefined): boolean {
    return template !== undefined && 'allDay' in template && template.allDay === true;
}
function getTemplateTimeOfDay(template: { allDay: true } | { timeOfDay: string; duration: number } | undefined): string | undefined {
    if (template === undefined || 'allDay' in template) {
        return undefined;
    }
    return template.timeOfDay;
}
function getTemplateDuration(template: { allDay: true } | { timeOfDay: string; duration: number } | undefined): number | undefined {
    if (template === undefined || 'allDay' in template) {
        return undefined;
    }
    return template.duration;
}

/** Shape of the calendarSyncConfigId / calendarIntegrationId pair attached to a routine. */
interface CalendarLink {
    calendarSyncConfigId?: string;
    calendarIntegrationId?: string;
}

/**
 * Pre-computed values shared by every save branch (reassign / edit-with-startDate-change /
 * edit-without-startDate-change / create). Built once at the top of `onSave` so each branch
 * helper operates at a single level of abstraction.
 */
export interface SaveContext {
    trimmedTitle: string;
    finalRrule: string;
    recurrenceAnchor: 'floating' | 'fixed';
    routineType: 'nextAction' | 'calendar';
    template: ReturnType<typeof buildTemplate>;
    calendarItemTemplate: ReturnType<typeof buildRoutineTemplateFromForm>;
    calendarLink: CalendarLink;
    /** Undefined when the form's startDate is empty (treated as "unset" everywhere). */
    formStartDate: string | undefined;
}

/**
 * Decisions derived from comparing the edit form to the stored routine. Bundles
 * `scheduleChanged` and `resumeOnSave` so the no-startDate-change branch can pass a single
 * domain value instead of two booleans (CLAUDE.md ≤3 args rule).
 */
export interface EditDecision {
    scheduleChanged: boolean;
    /** nextAction analog of `scheduleChanged` — recurrence changed; recomputes the open item's dates instead of regenerating items. */
    nextActionScheduleChanged: boolean;
    resumeOnSave: boolean;
}

/**
 * Builds the in-place `StoredRoutine` update payload that both edit branches write to IDB.
 * Centralises the conditional spread plumbing for calendarItemTemplate / calendarLink / startDate
 * plus the "delete startDate when unset" tweak — previously inlined in two places.
 *
 * Exported for unit-testing.
 */
export function buildUpdatedRoutine(routine: StoredRoutine, ctx: SaveContext, active: boolean | undefined): StoredRoutine {
    const updated: StoredRoutine = {
        ...routine,
        routineType: ctx.routineType,
        title: ctx.trimmedTitle,
        rrule: ctx.finalRrule,
        template: ctx.template,
        ...(active !== undefined ? { active } : {}),
        ...(ctx.calendarItemTemplate !== undefined ? { calendarItemTemplate: ctx.calendarItemTemplate } : {}),
        ...ctx.calendarLink,
        ...(ctx.formStartDate ? { startDate: ctx.formStartDate } : {}),
        // recurrenceAnchor is only meaningful for nextAction routines.
        ...(ctx.routineType === 'nextAction' ? { recurrenceAnchor: ctx.recurrenceAnchor } : {}),
    };
    if (!ctx.formStartDate) {
        delete updated.startDate;
    }
    if (ctx.routineType !== 'nextAction') {
        delete updated.recurrenceAnchor;
    }
    if (!isSameManualOrderList(routine, updated)) {
        // A rank orders a routine within its tab's frequency group — meaningless in another one.
        delete updated.rank;
    }
    if (ctx.routineType !== routine.routineType) {
        // Type switch drops the disconnect-with-keep markers: a later reconnect's strong-key
        // restore would otherwise relink a calendar series onto a non-calendar routine (or a
        // long-dead capped master onto a fresh calendar routine) — the flip-back churn class.
        delete updated.lastKnownCalendarEventId;
        delete updated.lastKnownCalendarIntegrationId;
        delete updated.lastKnownCalendarSyncConfigId;
        delete updated.lastKnownCalendarAccountEmail;
    }
    if (ctx.routineType !== 'calendar') {
        // GCal master-mirror fields are calendar-only — RoutineSnapshotSchema rejects them on a
        // nextAction routine, which would jam the push queue on the first type-switch update op.
        // Driven by the shared tuple: hand-listing a subset here silently reopens that jam for
        // whichever key is missed (meetingLink/location/htmlLink were, before this loop).
        for (const key of GCAL_OWNED_ROUTINE_KEYS) {
            delete updated[key];
        }
    }
    return updated;
}

/**
 * Builds the `editedFields` payload passed to `splitRoutine` for both the donePast-split and the
 * scheduleChanged-split call sites. The shape is `Omit<StoredRoutine, '_id'|'userId'|'createdTs'|'updatedTs'|'active'>`
 * — `splitRoutine` synthesises those itself for the tail routine.
 *
 * Exported for unit-testing.
 */
export function buildSplitPatch(ctx: SaveContext): Omit<StoredRoutine, '_id' | 'userId' | 'createdTs' | 'updatedTs' | 'active'> {
    return {
        routineType: ctx.routineType,
        title: ctx.trimmedTitle,
        rrule: ctx.finalRrule,
        template: ctx.template,
        ...(ctx.calendarItemTemplate !== undefined ? { calendarItemTemplate: ctx.calendarItemTemplate } : {}),
        ...ctx.calendarLink,
        ...(ctx.formStartDate ? { startDate: ctx.formStartDate } : {}),
        ...(ctx.routineType === 'nextAction' ? { recurrenceAnchor: ctx.recurrenceAnchor } : {}),
    };
}

/** The before/after pair of an in-place routine edit — the merge baseline and the new truth. */
interface RoutineEditPair {
    previous: StoredRoutine;
    next: StoredRoutine;
}

/**
 * Edit branch: routine.startDate changed. If any past items are done we split (preserve their
 * schedule); otherwise hard-delete the open past items and update in place, then either
 * regenerate future calendar items or restamp/seed the nextAction item (skipping the seed when
 * the new startDate is in the future — the boot-tick will materialise it).
 *
 * Exported for unit-testing.
 */
export async function saveEditWithStartDateChange(db: IDBPDatabase<MyDB>, routine: StoredRoutine, ctx: SaveContext): Promise<OpenItemSyncResult | null> {
    const { donePast, nonDonePast } = await partitionPastItemsByDoneness(db, routine.userId, routine._id);
    if (donePast.length > 0) {
        const yesterday = dayjs().subtract(1, 'day').format('YYYY-MM-DD');
        await splitRoutine(db, routine.userId, routine, buildSplitPatch(ctx), yesterday);
        return null;
    }
    await hardDeletePastItems(db, nonDonePast);
    const updatedRoutine = buildUpdatedRoutine(routine, ctx, true);
    await updateRoutine(db, updatedRoutine);
    if (routine.routineType !== ctx.routineType) {
        // Type switch + startDate change: the old type's surviving items (a future-dated open
        // nextAction item, or future calendar items) must go before the new type seeds, or the
        // seed guard sees them as the open slot and the streams end up interleaved.
        return transitionRoutineType(db, routine, updatedRoutine, ctx);
    }
    return seedAfterStartDateChange(db, { previous: routine, next: updatedRoutine }, ctx);
}

/**
 * Regenerates calendar items, or syncs the open nextAction item, after a startDate-change update.
 * A surviving open item (hardDeletePastItems only removes PAST ones — a future-dated open item
 * survives) is restamped to the new schedule instead of seeding a duplicate beside it; only when
 * no open item remains is a fresh first item created.
 */
async function seedAfterStartDateChange(db: IDBPDatabase<MyDB>, edit: RoutineEditPair, ctx: SaveContext): Promise<OpenItemSyncResult | null> {
    if (ctx.routineType === 'calendar') {
        await reconcileScheduleDeactivatingOnExhaustion(db, edit.next);
        return null;
    }
    const result = await syncOpenItemAfterNextActionEdit(db, { ...edit, scheduleChanged: true });
    if (result.outcome !== 'noOpenItem') {
        return result;
    }
    if (isFutureStartDate(ctx.formStartDate)) {
        return null;
    }
    // A transformed (waitingFor/inbox/…) survivor still claims the routine's single open slot —
    // seeding beside it would surface a visible duplicate. Matches the boot-tick's broad guard.
    if (await hasOpenRoutineItem(db, edit.next.userId, edit.next._id)) {
        return null;
    }
    await seedFirstItemOrDeactivate(db, edit.next);
    return null;
}

/**
 * Edit branch: routine.startDate unchanged. When the schedule changed AND past items already
 * exist for this routine, split at the computed split date. Otherwise update in place and
 * regenerate calendar items only when needed (schedule changed or resuming from pause).
 *
 * Exported for unit-testing.
 */
export async function saveEditWithoutStartDateChange(db: IDBPDatabase<MyDB>, routine: StoredRoutine, ctx: SaveContext): Promise<OpenItemSyncResult | null> {
    const decision = deriveEditDecision(routine, ctx);
    const hasPastItems = decision.scheduleChanged ? await routineHasPastItems(db, routine.userId, routine._id) : false;
    const splitDate = hasPastItems ? computeSplitDate(routine.rrule, routine.createdTs) : null;
    if (splitDate) {
        await splitRoutine(db, routine.userId, routine, buildSplitPatch(ctx), splitDate);
        return null;
    }
    const updatedRoutine = buildUpdatedRoutine(routine, ctx, decision.resumeOnSave ? true : undefined);
    await updateRoutine(db, updatedRoutine);
    if (routine.routineType === 'calendar' && ctx.routineType === 'calendar') {
        await regenerateCalendarItemsForSameTypeEdit(db, updatedRoutine, decision);
        return null;
    }
    if (routine.routineType === 'nextAction' && ctx.routineType === 'nextAction') {
        return syncOpenItemAfterNextActionEdit(db, {
            previous: routine,
            next: updatedRoutine,
            scheduleChanged: decision.nextActionScheduleChanged,
        });
    }
    return transitionRoutineType(db, routine, updatedRoutine, ctx);
}

/**
 * Type-switch branch (nextAction ↔ calendar) for UNLINKED routines: trash the old type's native
 * items (calendar history keeps its past occurrences — only today-forward items go), then seed the
 * new type's stream. GCal-linked calendar routines never reach here — `dispatchEditSameOwner`
 * routes them through the split gesture so the master series gets capped.
 *
 * Exported for unit-testing.
 */
export async function transitionRoutineType(db: IDBPDatabase<MyDB>, previous: StoredRoutine, updated: StoredRoutine, ctx: SaveContext): Promise<null> {
    await trashNativeItemsForTypeSwitch(db, previous);
    if (ctx.routineType === 'calendar') {
        await generateHorizonDeactivatingOnExhaustion(db, updated);
        return null;
    }
    if (isFutureStartDate(ctx.formStartDate)) {
        return null;
    }
    // A transformed (waitingFor/inbox/…) survivor still claims the routine's single open slot;
    // past calendar occurrences kept as history do not.
    if (await hasOpenNonCalendarRoutineItem(db, updated.userId, updated._id)) {
        return null;
    }
    await seedFirstItemOrDeactivate(db, updated);
    return null;
}

/** Calendar analog of `seedFirstItemOrDeactivate`: an exhausted rrule (no occurrence
 *  before the horizon) deactivates the routine instead of failing the save. */
async function generateHorizonDeactivatingOnExhaustion(db: IDBPDatabase<MyDB>, routine: StoredRoutine): Promise<void> {
    await deactivatingOnExhaustion(db, routine, () => generateCalendarItemsToHorizon(db, routine.userId, routine));
}

/** Schedule-edit counterpart: e.g. a COUNT that leaves no future occurrence ends the routine, not the save. */
async function reconcileScheduleDeactivatingOnExhaustion(db: IDBPDatabase<MyDB>, routine: StoredRoutine): Promise<void> {
    await deactivatingOnExhaustion(db, routine, () => reconcileFutureItemsWithSchedule(db, routine.userId, routine));
}

async function deactivatingOnExhaustion(db: IDBPDatabase<MyDB>, routine: StoredRoutine, generate: () => Promise<void>): Promise<void> {
    try {
        await generate();
    } catch (err) {
        if (!(err instanceof RruleExhaustedError)) {
            throw err;
        }
        await updateRoutine(db, { ...routine, active: false });
    }
}

/**
 * A GCal-linked calendar routine cannot switch type in place: the master series would stay live on
 * Google while the app routine stops being a calendar routine, and the inbound sync (which matches
 * by calendarEventId) would keep rewriting it — the flip-back/churn class. Route the switch through
 * the split gesture instead: the capped head keeps the link and its past items, the head's
 * active→false transition caps the GCal master with UNTIL (existing pause pushback), and the tail
 * is born as the new type. Returns the split date, or null when this edit is not a linked type
 * switch — or when the series has no future occurrence (the Type toggle is disabled for ended
 * calendar routines, so that case is unreachable from the UI).
 *
 * Exported for unit-testing.
 */
export function linkedTypeSwitchSplitDate(routine: StoredRoutine, ctx: SaveContext): string | null {
    if (routine.routineType !== 'calendar' || ctx.routineType === 'calendar' || !routine.calendarEventId) {
        return null;
    }
    return computeSplitDate(routine.rrule, routine.createdTs);
}

/** How much of an existing routine's schedule the editor locks (see ScheduleLock). Pure. */
function scheduleLockFor(routine: StoredRoutine | undefined, allRoutines: readonly StoredRoutine[]): ScheduleLock {
    if (!routine || !isEndedCalendarRoutine(routine)) {
        return 'none';
    }
    return canExtendEndedRoutine(routine, allRoutines) ? 'exceptEnds' : 'all';
}

/** Computes the `EditDecision` for an edit (schedule-changed + paused→resume). Pure. */
function deriveEditDecision(routine: StoredRoutine, ctx: SaveContext): EditDecision {
    const intent = buildEditIntentFromContext(ctx);
    return {
        scheduleChanged: isCalendarScheduleChanged(routine, intent),
        nextActionScheduleChanged: isNextActionScheduleChanged(routine, intent),
        resumeOnSave: !routine.active,
    };
}

/** Pure helper: shapes a `SaveContext` into the `RoutineEditIntent` consumed by the decision predicates. */
function buildEditIntentFromContext(ctx: SaveContext) {
    return {
        routineType: ctx.routineType,
        rrule: ctx.finalRrule,
        timeOfDay: getTemplateTimeOfDay(ctx.calendarItemTemplate),
        duration: getTemplateDuration(ctx.calendarItemTemplate),
        allDay: getTemplateAllDay(ctx.calendarItemTemplate),
        startDate: ctx.formStartDate,
    };
}

/**
 * Already inside a confirmed calendar→calendar edit. Picks between full regen and notes-only
 * regen based on the decision. Caller has already checked both type sides are calendar.
 */
async function regenerateCalendarItemsForSameTypeEdit(db: IDBPDatabase<MyDB>, updatedRoutine: StoredRoutine, decision: EditDecision): Promise<void> {
    if (decision.scheduleChanged || decision.resumeOnSave) {
        await reconcileScheduleDeactivatingOnExhaustion(db, updatedRoutine);
        return;
    }
    await regenerateFutureItemContent(db, updatedRoutine.userId, updatedRoutine);
}

/**
 * Create branch: persist the new routine and seed its first item(s). A failure seeding the items is
 * logged, not thrown — the routine itself exists either way and is returned.
 * Delegates to the shared `createRoutineWithFirstItems` so the clarify-to-routine flow and this
 * editor create routines identically.
 *
 * Exported for unit-testing.
 */
export async function saveCreate(db: IDBPDatabase<MyDB>, userId: string, ctx: SaveContext): Promise<StoredRoutine> {
    return await createRoutineWithFirstItems(db, {
        userId,
        routineType: ctx.routineType,
        rrule: ctx.finalRrule,
        template: ctx.template,
        title: ctx.trimmedTitle,
        active: true,
        ...(ctx.calendarItemTemplate !== undefined ? { calendarItemTemplate: ctx.calendarItemTemplate } : {}),
        ...ctx.calendarLink,
        ...(ctx.formStartDate ? { startDate: ctx.formStartDate } : {}),
        ...(ctx.routineType === 'nextAction' ? { recurrenceAnchor: ctx.recurrenceAnchor } : {}),
    });
}

export interface RoutineEditorBodyProps {
    db: IDBPDatabase<MyDB>;
    /** Default-owner userId for new routines. Ignored for edits — the routine carries its own owner. */
    userId: string;
    /** Picker option pools — scoped to the owner account internally (scopeOptionsToOwner). Callers
     *  that can host a routine whose owner account is visibility-hidden (deep-link pages) must pass
     *  the unfiltered all* sets, or the picker degrades to already-assigned strays only. */
    workContexts: StoredWorkContext[];
    people: StoredPerson[];
    /** Pass an existing routine to edit it; omit to create a new one. */
    routine?: StoredRoutine | undefined;
    onClose: () => void;
    onSaved: () => Promise<void>;
    /**
     * Focus the title on mount. Defaults to on for a create (a blank form is there to be filled) and
     * off for an edit page, where focus would pin the cursor at the end of a long title.
     */
    autoFocusTitle?: boolean | undefined;
    /**
     * Create mode: receives the routine just created, in place of `onClose`, so the create page can
     * move on to that routine's own page. Omitted, a create closes like an edit.
     */
    onCreated?: ((routine: StoredRoutine) => void) | undefined;
    /**
     * Offer "Pause routine" while editing a running routine. Opt-in: the weekly review's routine
     * card has its own Pause, which also records the review decision.
     */
    hasPauseAction?: boolean | undefined;
}

/**
 * Unified routine editor body — owns all state, save logic, and the per-type forms. Hosts (the
 * routine pages, the weekly review's routine card) supply only the surrounding container.
 *
 * Hosts MUST set `key={routine?._id ?? 'new'}` so React remounts the body when the editor
 * opens on a different routine — otherwise local form state would seed from the wrong routine.
 */
export function RoutineEditorBody({
    db,
    userId,
    workContexts,
    people,
    routine,
    onClose,
    onSaved,
    onCreated,
    autoFocusTitle,
    hasPauseAction,
}: RoutineEditorBodyProps) {
    const isEdit = routine !== undefined;
    const [form, setForm] = useState<FormState>(() => initFormState(routine));
    const [isSaving, startSaving] = useTransition();
    const { options: calendarOptions } = useCalendarOptions(db);
    // all* (unfiltered) sets: the live-row lookup and assigned-tag resolution must keep working
    // when this routine's owner account is toggled out of view (editor reached via deep link).
    const { loggedInAccounts, allRoutines, allWorkContexts, allPeople, syncAndRefresh } = useAppData();
    const { runReassignWithOverlay, isPending } = usePendingReassign();

    // Live row — reflects remote sync merges and our own committed autosaves. Every persistence
    // path builds on this (never the mount-time `routine` prop) so a save can't clobber fields
    // another device changed while the editor was open. Undefined in create mode.
    const liveRoutine = routine ? (allRoutines.find((r) => r._id === routine._id) ?? routine) : undefined;
    const liveRoutineRef = useRef(liveRoutine);
    liveRoutineRef.current = liveRoutine;

    const formRef = useRef(form);
    formRef.current = form;
    // Form values last seeded/merged from the live routine — a differing field is "dirty".
    const seedRef = useRef<FormState>(initFormState(routine));
    const [conflictFields, setConflictFields] = useState<string[]>([]);
    // Bumped when a remote rrule is adopted into a clean form — remounts FrequencyPicker (it holds
    // internal state seeded from `value` once, so a silent value change would desync its display).
    const [rruleSeedVersion, setRruleSeedVersion] = useState(0);

    // Title/notes autosave (edit mode only). Schedule/type/template stay on explicit Save — those
    // edits can split the routine or regenerate items, which must never fire per keystroke.
    const textAutosave = useAutosave<{ title: string; notes: string }>({
        initial: { title: routine?.title ?? '', notes: routine?.template.notes ?? '' },
        commit: async (value, baseline) => {
            if (!isEdit || !value.title.trim()) {
                return; // create mode commits via the Create button; a blank title is never persisted
            }
            await persistRoutineText(value);
            offerUndo({
                key: `routine:${routine._id}:text`,
                message: 'Saved',
                undo: async () => {
                    await persistRoutineText(baseline);
                    patch({ title: baseline.title, notes: baseline.notes });
                    textAutosave.reset(baseline);
                },
                onExpire: () => textAutosave.endBurst(),
            });
        },
    });

    /** Writes title/notes onto the live routine (raw, untrimmed — see item editor rationale) and
     *  refreshes future generated items' content, mirroring the explicit-save content-only path. */
    async function persistRoutineText(value: { title: string; notes: string }) {
        const live = liveRoutineRef.current;
        if (!live) {
            return;
        }
        await persistRoutineTextEdit(db, live, value);
        await onSaved();
    }

    // Live merge: adopt remote changes into clean fields; dirty fields keep local edits and flag
    // conflicts (deduplicated labels). Our own autosave echo is recognized via lastCommitted.
    const lastMergedUpdatedTsRef = useRef(routine?.updatedTs);
    useEffect(() => {
        if (!liveRoutine || liveRoutine.updatedTs === lastMergedUpdatedTsRef.current) {
            return;
        }
        lastMergedUpdatedTsRef.current = liveRoutine.updatedTs;
        const incoming = initFormState(liveRoutine);
        const { merged, conflicts } = mergeFormGroup(formRef.current, seedRef.current, incoming, ROUTINE_FIELD_LABELS);
        const committedText = textAutosave.lastCommitted();
        const realConflicts = [
            ...new Set(
                conflicts.filter((label) => {
                    if (label === 'Title') {
                        return incoming.title !== committedText.title;
                    }
                    if (label === 'Notes') {
                        return incoming.notes !== committedText.notes;
                    }
                    return true;
                }),
            ),
        ];
        if (formRef.current.rrule === seedRef.current.rrule && incoming.rrule !== formRef.current.rrule) {
            setRruleSeedVersion((v) => v + 1);
        }
        seedRef.current = incoming;
        setForm(merged);
        if (merged.title === incoming.title && merged.notes === incoming.notes) {
            // Text fully clean/adopted — tighten the baseline. A dirty burst keeps its pending commit.
            textAutosave.reset({ title: incoming.title, notes: incoming.notes });
        }
        if (realConflicts.length > 0) {
            setConflictFields((existing) => [...new Set([...existing, ...realConflicts])]);
        }
    }, [liveRoutine, textAutosave]);

    /** "Use their version": re-seed the whole form from the live routine, dropping local edits. */
    function adoptTheirVersion() {
        const live = liveRoutineRef.current;
        if (!live) {
            return;
        }
        const seeds = initFormState(live);
        seedRef.current = seeds;
        setForm(seeds);
        setOwnerUserId(live.userId);
        textAutosave.reset({ title: seeds.title, notes: seeds.notes });
        setRruleSeedVersion((v) => v + 1);
        setConflictFields([]);
    }
    // Refuse to render the form while a cross-account reassign is in flight on this routine —
    // the form would seed `ownerUserId` from the overlayed (target) user and a save would write
    // IDB under the target. Read here, render the guard after all hooks below (rules-of-hooks).
    const reassignInFlight = routine !== undefined && isPending('routine', routine._id);
    const [ownerUserId, setOwnerUserId] = useState<string>(routine?.userId ?? userId);
    const [reassignError, setReassignError] = useState<string | null>(null);
    const ownerUserIdRef = useRef(ownerUserId);
    ownerUserIdRef.current = ownerUserId;

    // Picker options scoped to the owner account: the merged multi-account sets would otherwise
    // offer another account's identically-named contexts/people — duplicate "anywhere" chips —
    // and allow cross-account tagging on the routine template. Archived entities are hidden,
    // except ids the template already carries (they must stay removable).
    const entityUsage = useEntityUsage();
    const pickerWorkContexts = useMemo(
        () =>
            omitArchived(
                scopeOptionsToOwner(workContexts, { ownerUserId, assignedIds: form.workContextIds, allOptions: allWorkContexts }),
                new Set(form.workContextIds),
            ),
        [workContexts, ownerUserId, form.workContextIds, allWorkContexts],
    );
    const pickerPeople = useMemo(
        () => omitArchived(scopeOptionsToOwner(people, { ownerUserId, assignedIds: form.peopleIds, allOptions: allPeople }), new Set(form.peopleIds)),
        [people, ownerUserId, form.peopleIds, allPeople],
    );

    // ── Unsaved-changes guard ────────────────────────────────────────────────
    // Schedule/type/template edits (and the whole form in create mode) only persist on explicit
    // Save/Create — navigating away or reloading would silently drop them. Pause in-app
    // navigations behind a confirm dialog and arm the native beforeunload prompt meanwhile.
    const guardBypassRef = useRef(false);

    /** Deliberate close (Cancel, post-save) — the navigation it triggers must never re-prompt
     *  about the edits the user just chose to discard or already saved. */
    function closeEditor() {
        guardBypassRef.current = true;
        onClose();
    }

    /** Post-create exit — same guard bypass as closeEditor: the form was just saved. */
    function finishCreate(created: StoredRoutine) {
        if (!onCreated) {
            closeEditor();
            return;
        }
        guardBypassRef.current = true;
        onCreated(created);
    }

    function hasStructuralEdits(): boolean {
        if (guardBypassRef.current) {
            return false;
        }
        // ownerUserId is seeded from the mount-time routine and only changes via the picker, so a
        // REMOTE reassign of the open routine makes this true without a local edit — one spurious
        // prompt, no data loss. Accepted: the save paths use the same comparison to route saves.
        const live = liveRoutineRef.current;
        if (live && ownerUserIdRef.current !== live.userId) {
            return true;
        }
        return hasUnsavedStructuralRoutineEdits(formRef.current, seedRef.current, isEdit);
    }

    const navigationBlocker = useUnsavedChangesGuard({
        hasUnsavedChanges: hasStructuralEdits,
        // A hard unload also kills a debounced title/notes commit mid-window — the unmount flush
        // that covers in-app navigation never runs on reload/close.
        hasUnsavedChangesOnUnload: () => hasStructuralEdits() || textAutosave.isDirty(),
    });

    // Deliberately the raw `onClose` (not closeEditor): on a route host the resulting navigation stays
    // behind the guard above, exactly like the header's back arrow. Inline hosts (review card, Process
    // Inbox wizard) close without navigating, so they own the discard decision themselves.
    usePageEscapeToClose({ enabled: true, onEscape: onClose });

    function patch(update: Partial<FormState>) {
        setForm((f) => ({ ...f, ...update }));
    }

    function onSave() {
        const trimmedTitle = form.title.trim();
        if (!trimmedTitle || !form.rrule || isSaving) {
            return;
        }
        // All-day routines don't require a time-of-day input — the timeOfDay value is hidden
        // and ignored. Only enforce the time-of-day requirement on timed calendar routines.
        if (form.routineType === 'calendar' && !form.allDay && !form.timeOfDay) {
            return;
        }
        setReassignError(null);
        // Block an owner change BEFORE the save closure runs — the edit patch only lives in this
        // mount's form state, so closing on a doomed offline reassign would discard every edit.
        // Read the live ref (not the mount-time prop) so this agrees with the dispatch decision
        // below even when a remote reassign changed the owner while the editor was open.
        const liveForGuard = liveRoutineRef.current;
        if (liveForGuard && ownerUserId !== liveForGuard.userId && isBrowserOffline()) {
            setReassignError(offlineReassignMessage(trimmedTitle));
            return;
        }

        startSaving(async () => {
            // Drain any title/notes edit still inside the debounce window so its write can't land
            // after this save with a newer updatedTs and resurrect pre-save structural fields.
            await textAutosave.flush();
            const ctx = buildSaveContext();
            const live = liveRoutineRef.current;
            // Reassign is fire-and-forget: it owns its own onSaved() via runReassignWithOverlay's
            // .then(). Bailing here keeps the outer postlude from double-firing onSaved/onClose
            // before the reassign has actually committed.
            if (live && ownerUserId !== live.userId) {
                dispatchReassign(live, ctx);
                return;
            }
            if (live) {
                // No undo snackbar for structural routine saves in general: a schedule edit may
                // split the routine or delete+regenerate items — restoring a snapshot can't
                // reverse that. The one exception is the exhausted-schedule trash below, which
                // is a single reversible item write and MUST be surfaced explicitly.
                const result = await dispatchEditSameOwner(live, ctx);
                if (result?.outcome === 'trashedExhausted') {
                    offerExhaustedTrashUndo(live._id, result.restorable);
                }
            } else {
                const created = await saveCreate(db, userId, ctx);
                await onSaved();
                finishCreate(created);
                return;
            }
            await onSaved();
            closeEditor();
        });

        function buildSaveContext(): SaveContext {
            const finalRrule = buildFinalRrule(form.rrule, form.endsMode, form.endsDate, form.endsCount);
            const calendarLink: CalendarLink = form.routineType === 'calendar' ? resolveCalendarLink(form.calendarSyncConfigId, calendarOptions) : {};
            return {
                trimmedTitle,
                finalRrule,
                recurrenceAnchor: form.recurrenceAnchor,
                routineType: form.routineType,
                template: buildTemplate(form),
                calendarItemTemplate: buildRoutineTemplateFromForm(form),
                calendarLink,
                formStartDate: form.startDate || undefined,
            };
        }

        async function dispatchEditSameOwner(currentRoutine: StoredRoutine, ctx: SaveContext): Promise<OpenItemSyncResult | null> {
            // Linked calendar→nextAction switch goes through the split gesture — see
            // linkedTypeSwitchSplitDate for why an in-place switch is unsafe for GCal-linked routines.
            const linkedSplitDate = linkedTypeSwitchSplitDate(currentRoutine, ctx);
            if (linkedSplitDate) {
                await splitRoutine(db, currentRoutine.userId, currentRoutine, buildSplitPatch(ctx), linkedSplitDate);
                return null;
            }
            if (isStartDateChanged(currentRoutine, buildEditIntentFromContext(ctx))) {
                return saveEditWithStartDateChange(db, currentRoutine, ctx);
            }
            return saveEditWithoutStartDateChange(db, currentRoutine, ctx);
        }

        function dispatchReassign(currentRoutine: StoredRoutine, ctx: SaveContext): void {
            startRoutineReassignInBackground({
                routine: currentRoutine,
                toUserId: ownerUserId,
                title: ctx.trimmedTitle,
                rrule: ctx.finalRrule,
                routineType: ctx.routineType,
                template: ctx.template,
                ...(ctx.calendarItemTemplate !== undefined ? { calendarItemTemplate: ctx.calendarItemTemplate } : {}),
                ...(ctx.formStartDate ? { startDate: ctx.formStartDate } : {}),
                ...(ctx.routineType === 'nextAction' ? { recurrenceAnchor: ctx.recurrenceAnchor } : {}),
                ...(ctx.calendarLink.calendarIntegrationId !== undefined ? { targetIntegrationId: ctx.calendarLink.calendarIntegrationId } : {}),
                ...(ctx.calendarLink.calendarSyncConfigId !== undefined ? { targetSyncConfigId: ctx.calendarLink.calendarSyncConfigId } : {}),
                resumeOnSave: !currentRoutine.active,
            });
            closeEditor();
        }
    }

    /**
     * Explicit snackbar for the exhausted-schedule save: the edited recurrence has no future
     * occurrence, so the pending next action was trashed and the routine deactivated. Undo
     * restores the pending item only — the routine stays inactive because its schedule is
     * genuinely over. Offered before the editor closes; the snackbar is app-global so it
     * survives the close.
     */
    function offerExhaustedTrashUndo(routineId: string, restorable: StoredItem) {
        offerUndo({
            key: `routine:${routineId}:exhaustedTrash`,
            message: 'Schedule ended — the pending next action was moved to trash',
            undo: async () => {
                await restoreTrashedRoutineItem(db, restorable);
                await onSaved();
            },
        });
    }

    /**
     * Registers the presentational overlay and fires /sync/reassign in the background. The
     * editor closes before this resolves — `runReassignWithOverlay` owns the failure UX
     * (snackbar revert).
     */
    function startRoutineReassignInBackground(args: {
        routine: StoredRoutine;
        toUserId: string;
        title: string;
        rrule: string;
        routineType: 'nextAction' | 'calendar';
        template: ReturnType<typeof buildTemplate>;
        // All-day routines carry only `{ allDay: true }`; timed routines carry `{ timeOfDay, duration }`.
        calendarItemTemplate?: { allDay: true } | { timeOfDay: string; duration: number };
        startDate?: string;
        recurrenceAnchor?: 'floating' | 'fixed';
        resumeOnSave?: boolean;
        targetIntegrationId?: string;
        targetSyncConfigId?: string;
    }): void {
        const editRoutinePatch = buildRoutineEditPatch(args);
        runReassignWithOverlay({
            kind: 'routine',
            entityId: args.routine._id,
            label: args.title,
            override: {
                toUserId: args.toUserId,
                ...(args.targetIntegrationId !== undefined ? { targetIntegrationId: args.targetIntegrationId } : {}),
                ...(args.targetSyncConfigId !== undefined ? { targetSyncConfigId: args.targetSyncConfigId } : {}),
            },
            params: {
                entityType: 'routine',
                entityId: args.routine._id,
                fromUserId: args.routine.userId,
                toUserId: args.toUserId,
                editRoutinePatch,
            },
        })
            // Only fire the success postlude on a confirmed move — a blocked/failed reassign
            // already showed its snackbar, and onSaved would refresh as if the move landed.
            .then((didMove) => (didMove ? onSaved() : undefined))
            .catch((err) => console.error('[routine reassign] post-flight refresh failed:', err));
    }

    /**
     * Inside the save transition, like every other write here: Save stays disabled until the
     * pause lands — a Save from the pre-pause live row would spread `active: true` back over it.
     */
    function onPauseConfirmed() {
        if (!routine) {
            return;
        }
        startSaving(async () => {
            // Pending title/notes first, so the pause write carries them.
            await textAutosave.flush();
            if (!(await pauseRoutineById(db, routine._id))) {
                return; // deleted on another device meanwhile — nothing to pause
            }
            await onSaved();
            // Push the pause and pull the Google Calendar cap echo without holding the editor up.
            void syncAndRefresh();
        });
    }

    const scheduleLock = scheduleLockFor(routine, allRoutines);
    const isPausable = hasPauseAction === true && liveRoutine !== undefined && canPauseRoutine(liveRoutine);
    // Saving an extendable routine whose end is still past would resume it only for the exhaustion
    // check to pause it again — a silent no-op. The ended banner says what to change instead.
    const isExtensionStillEnded =
        scheduleLock === 'exceptEnds' &&
        routine !== undefined &&
        wouldStayEnded(routine, buildFinalRrule(form.rrule, form.endsMode, form.endsDate, form.endsCount));
    const saveDisabled = !form.title.trim() || !form.rrule || isSaving || isExtensionStillEnded;

    if (reassignInFlight) {
        return (
            <div className={styles.body}>
                <ReassignInFlightInline onClose={closeEditor} entityLabel="routine" />
            </div>
        );
    }

    return (
        <div className={styles.body}>
            {conflictFields.length > 0 && (
                <Callout
                    tone="info"
                    onClose={() => setConflictFields([])}
                    action={
                        <Button tone="neutral" size="sm" onClick={adoptTheirVersion} data-testid="routineEditorUseTheirs">
                            Use their version
                        </Button>
                    }
                    data-testid="routineEditorConflictNotice"
                >
                    This routine changed on another device ({conflictFields.join(', ')}). Your edits are kept and will overwrite on save.
                </Callout>
            )}
            {/* Live row, not the mount-time prop: a Pause from this editor must show the notice at once. */}
            {liveRoutine && !liveRoutine.active && scheduleLock === 'none' && (
                <Callout tone="info" variant="outline">
                    This routine is paused. Save your changes to resume it.
                </Callout>
            )}
            {scheduleLock === 'exceptEnds' && (
                <Callout tone="info" variant="outline" data-testid="routineEndedExtendableNotice">
                    This routine has ended. To continue it, set Ends to Never or to a date after today, then save.
                </Callout>
            )}
            {scheduleLock === 'all' && (
                <Callout tone="info" variant="outline" data-testid="routineEndedNotice">
                    This routine has ended and continues in a newer routine. Only title and notes can be edited.
                </Callout>
            )}

            <TextField
                label="Title"
                value={form.title}
                onChange={(e) => {
                    // Collapse first: the field wraps (multiline), so a paste can carry newlines
                    // into a title that renders on one line everywhere it is shown.
                    const nextTitle = collapseToSingleLine(e.target.value);
                    patch({ title: nextTitle });
                    textAutosave.onChange({ title: nextTitle, notes: formRef.current.notes });
                }}
                onBlur={() => void textAutosave.flush()}
                inputProps={{ 'data-testid': 'routineEditorTitle' }}
                // Wraps instead of scrolling horizontally, so a long routine title is readable in
                // full — including on the weekly review's routine cards.
                multiline
                // Enter would insert a newline in a multiline field; commit instead.
                onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        void textAutosave.flush();
                    }
                }}
                fullWidth
                required
                autoFocus={autoFocusTitle ?? !isEdit}
            />

            <RoutineScheduleFields
                form={form}
                onPatch={patch}
                calendarOptions={calendarOptions}
                workContexts={pickerWorkContexts}
                people={pickerPeople}
                usage={entityUsage}
                frequencyKey={`${routine?._id ?? 'new'}:${rruleSeedVersion}`}
                scheduleLock={scheduleLock}
                fallbackAnchorDate={routine?.createdTs.slice(0, 10)}
            />

            <NotesSection
                notes={form.notes}
                onNotesChange={(notes) => {
                    patch({ notes });
                    textAutosave.onChange({ title: formRef.current.title, notes });
                }}
            />

            {/* Account picker — auto-hides on single-account devices */}
            {loggedInAccounts.length > 1 && (
                <AccountPicker value={ownerUserId} onChange={setOwnerUserId} disabled={isSaving} {...(reassignError ? { error: reassignError } : {})} />
            )}

            <div className={styles.inlineActions}>
                {isPausable && (
                    <div className={styles.leadingActions}>
                        <RoutinePauseAction routine={liveRoutine} onConfirmed={onPauseConfirmed} disabled={isSaving} />
                    </div>
                )}
                <Button onClick={closeEditor} data-testid="routineEditorCancelButton">
                    Cancel
                </Button>
                <Button variant="solid" disabled={saveDisabled} onClick={() => onSave()} data-testid="routineEditorSaveButton">
                    {isEdit ? 'Save changes' : 'Create routine'}
                </Button>
            </div>
            <UnsavedChangesDialog blocker={navigationBlocker} />
        </div>
    );
}
