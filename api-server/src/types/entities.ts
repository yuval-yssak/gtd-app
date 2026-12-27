export const ItemStatus = {
    inbox: 'inbox',
    nextAction: 'nextAction',
    calendar: 'calendar',
    waitingFor: 'waitingFor',
    somedayMaybe: 'somedayMaybe',
    done: 'done',
    trash: 'trash',
} as const;
export type ItemStatus = (typeof ItemStatus)[keyof typeof ItemStatus];
/** The statuses an item is worked in — everything but the archival `done` / `trash`. */
export type OpenItemStatus = Exclude<ItemStatus, 'done' | 'trash'>;

export type EnergyLevel = 'low' | 'medium' | 'high';
export type EntityType = 'item' | 'routine' | 'person' | 'workContext' | 'reviewInbox' | 'itemBrief' | 'claudeAsk';
export type OpType = 'create' | 'update' | 'delete' | 'rsvp';

/**
 * GCal-mirror types. Server-authoritative on inbound pulls (always overwritten); the only
 * local-write exceptions are RSVP (routed through opType:'rsvp') and the attendee editor
 * (pushed through the standard update with `gcalMeta.sendUpdates`).
 */
export interface GCalPerson {
    email: string;
    displayName?: string;
    self?: boolean;
}
export type GCalResponseStatus = 'needsAction' | 'accepted' | 'declined' | 'tentative';
export interface GCalAttendee extends GCalPerson {
    responseStatus: GCalResponseStatus;
    organizer?: boolean;
    optional?: boolean;
}
// `fromGmail` is Google's eventType for events auto-created from Gmail (e.g. an event attached to
// an email). It surfaces in normal sync payloads — we must accept it on inbound and on echo writes
// from the client; rejecting it at the strict-mode Zod gate broke every sync push for items
// auto-imported from Gmail.
export type GCalEventType = 'default' | 'outOfOffice' | 'focusTime' | 'workingLocation' | 'fromGmail';

/** Keys overwritten verbatim from inbound GCal — replaceById must clear these when absent. */
export const GCAL_OWNED_ITEM_KEYS = ['organizer', 'creator', 'attendees', 'responseStatus', 'eventType', 'meetingLink', 'location', 'htmlLink'] as const;

/**
 * Mirrors `GCAL_OWNED_ITEM_KEYS` for the routine surface (RFC 5545 master) and per-instance overrides.
 * Routines store master attendees/organizer/etc. so the regenerator can copy them onto generated items;
 * per-instance overrides under `routineExceptions[]` carry the same set when they differ from the master.
 */
export const GCAL_OWNED_ROUTINE_KEYS = ['organizer', 'creator', 'attendees', 'responseStatus', 'eventType', 'meetingLink', 'location', 'htmlLink'] as const;

/**
 * What every synced row can carry besides its own fields.
 *
 * `rev` is the row's place in its owner's change sequence: each committed change takes the next
 * number of the account's counter (`UserSyncStateInterface.head`) and stores it here
 * (`lib/commitEntityChanges.ts`). It is written by that door and by nothing else.
 *
 * Until every writer goes through the door (docs/plans/sync-convergence.md, Phase 2) the value is
 * NOT a version to rely on: a writer that has not moved yet changes a row and leaves its `rev`
 * where it was, or drops it with a whole-row replace. Nothing reads it before Phase 3.
 *
 * Server-only. It is taken off every row and op snapshot sent to a device and off every snapshot
 * that comes in (`lib/serverOnlyFields.ts`), because a device that held it would send it back,
 * and a rolled-back server whose strict op schema does not know the field would refuse the push.
 */
export interface RevisionedRow {
    rev?: number;
}

export interface ItemInterface extends RevisionedRow {
    /**
     * Client-generated UUID used as the MongoDB _id. Optional so MongoDB accepts documents created without one (e.g. in tests) but always present in practice.
     */
    _id?: string;
    user: string; // Better Auth user ID (UUID string, not ObjectId)
    status: ItemStatus;
    /**
     * The open status the item held when it was completed — what a done item "was". Stamped by the
     * client at completion and filled in by the apply pipeline when a snapshot lacks it
     * (`lib/statusBeforeDone.ts`). Held only by `done` rows and trashed done items — the pipeline
     * drops it when an item returns to an open status. Absent on items completed before the field
     * existed; the client infers from the leftover fields there.
     */
    statusBeforeDone?: OpenItemStatus;
    title: string;
    createdTs: string; // ISO datetime
    updatedTs: string; // ISO datetime — used as the conflict-resolution anchor (last write wins)
    /**
     * Refs to WorkContextInterface._id. Relevant for `nextAction` items.
     */
    workContextIds?: string[];
    /**
     * Refs to PersonInterface._id. Relevant for `nextAction` and `waitingFor` items.
     */
    peopleIds?: string[];
    /**
     * Ref to PersonInterface._id. The specific person being waited on. Optional even on `waitingFor`
     * items — a delegated/blocked item need not name a person (e.g. "waiting for a part to arrive").
     */
    waitingForPersonId?: string;
    /**
     * Deadline date (one-day resolution, ISO date string). Relevant for `nextAction`, `waitingFor`,
     * and `somedayMaybe` items.
     */
    expectedBy?: string;
    /**
     * Tickler date (ISO date string). Item is hidden from all lists until this date passes.
     * Applies to `nextAction`, `waitingFor`, and `somedayMaybe` items — `calendar` items ignore
     * this field. Separate from `timeStart` to avoid overloading.
     */
    ignoreBefore?: string;
    /**
     * Calendar event start. ISO datetime string for timed events; `YYYY-MM-DD` when `allDay === true`.
     * `calendar` items only.
     */
    timeStart?: string;
    /**
     * Calendar event end. ISO datetime string for timed events; `YYYY-MM-DD` (exclusive — GCal's
     * convention) when `allDay === true`. `calendar` items only.
     */
    timeEnd?: string;
    /**
     * External calendar event ID (e.g. Google Calendar event ID). Set when this item is synced to a calendar.
     */
    calendarEventId?: string;
    /**
     * Ref to CalendarIntegrationInterface._id. Identifies which calendar integration owns the synced event.
     */
    calendarIntegrationId?: string;
    /**
     * Ref to CalendarSyncConfigInterface._id. Tracks which specific calendar within the integration this event belongs to.
     */
    calendarSyncConfigId?: string;
    /**
     * Disconnect-with-keep markers — set when the user disconnects an integration with
     * `keepLinkedEntities`, capturing the prior `calendar*` ids so a later reconnect can do a
     * strong-key relink without depending on title+time fallback. All three are cleared atomically
     * the moment relink restores the live `calendar*` fields (`tryRestoreFromLastKnownEventId`).
     * The integration id is also used by the OAuth reconnect repair pass
     * (`reconcileLastKnownMarkers`): on a same-account reconnect it rewrites this id to the new
     * integration so the relink still fires; on a different-account reconnect it wipes the markers
     * (otherwise the item would be permanently un-pushable). Same-vs-different is decided by
     * `lastKnownCalendarAccountEmail` below.
     */
    lastKnownCalendarEventId?: string;
    lastKnownCalendarIntegrationId?: string;
    lastKnownCalendarSyncConfigId?: string;
    /**
     * The Google account email (lowercased) that owned the integration when these markers were stamped
     * at disconnect. Lets the reconnect repair pass distinguish a same-account reconnect (rewrite the
     * markers) from a different-account one (wipe them). Absent on legacy markers ⇒ treated as unknown,
     * which falls back to the safe wipe.
     */
    lastKnownCalendarAccountEmail?: string;
    /**
     * Set on routine-generated calendar items so exception sync can locate them even after their
     * `timeStart` has been shifted by a prior exception. Format: `<masterEventId>_<YYYYMMDDTHHMMSSZ>`
     * (e.g. `4l19d4t1kqscltspotnhpiopci_20260519T120000Z`) — matches what Google returns in
     * `event.id` for instances of a recurring series.
     */
    calendarInstanceEventId?: string;
    /**
     * ISO datetime — set when the app pushes an edit to Google Calendar.
     * Used to detect and skip our own echo when a webhook-triggered pull finds the same change.
     */
    lastPushedToGCalTs?: string;
    /**
     * ISO datetime — equal to `event.updated` of the most recent inbound GCal payload applied
     * to this item. Used as the conflict-resolution anchor for inbound GCal updates so that
     * local-only writes (e.g. trash-on-disconnect bumping `updatedTs`) cannot lock GCal out
     * of reasserting state.
     */
    lastSyncedFromGCalTs?: string;
    /**
     * Ref to RoutineInterface._id. Set when this item was generated by a routine.
     */
    routineId?: string;
    energy?: EnergyLevel; // relevant for `nextAction` items
    time?: number; // estimated duration in minutes — relevant for `nextAction` items
    /**
     * Fractional-indexing key (`lib/itemRank.ts`) — the manual priority order of a list: a Next
     * Actions or Waiting For expected-day section (date is the gate, rank the order within it), the
     * Inbox, Someday / Maybe (the Calendar has none: it is chronological). UNIVERSAL, like `title`:
     * minted when the item is created (public API, routine generator, import, the client's collect),
     * or when it first enters `nextAction`; kept across every status change and NEVER cleared.
     * Absent therefore always means "not minted yet / not pulled yet" — which is what lets the apply
     * pipeline carry a stored rank forward over a rank-less snapshot (`lib/rankCarryForward.ts`).
     * Compared by code unit, never `localeCompare`. Deliberately NOT minted by `/sync/push` or
     * `/v1/operations/batch` creates (caller-supplied snapshots); the comparator places unranked
     * items first in their section. `rank` is not status-gated in the op schema.
     */
    rank?: string;
    urgent?: boolean; // must be done very soon — relevant for `nextAction` items
    notes?: string; // freeform markdown notes — applies to all statuses
    /**
     * The last notes value successfully synced from/to Google Calendar.
     * Used to detect whether Google's description changed since the last inbound sync,
     * enabling last-write-wins conflict resolution only when GCal actually changed it.
     */
    lastSyncedNotes?: string;
    /**
     * ISO datetime — when `notes` were last changed by anything other than Google. The local side
     * of the inbound-notes comparison (`lib/notesAnchor.ts`), so a write that moves `updatedTs`
     * without touching the notes cannot make them look newer than Google's. Absent on a row
     * written before the anchor existed, or not edited since it was created: `updatedTs` stands in.
     * Server-only: decided by the server on every write and never sent to a device.
     */
    notesEditedTs?: string;
    /**
     * When true on a `calendar` item, `timeStart` and `timeEnd` are `YYYY-MM-DD` strings
     * (GCal's exclusive-end convention preserved verbatim) rather than ISO datetimes.
     */
    allDay?: boolean;
    /** GCal organizer of this event. Server-overwritten on every inbound pull. */
    organizer?: GCalPerson;
    /** GCal creator of this event (often equal to organizer). Server-overwritten. */
    creator?: GCalPerson;
    /** Attendees, sorted by email for stable equality. Server-overwritten. */
    attendees?: GCalAttendee[];
    /** Denormalized from `attendees.find(a => a.self)?.responseStatus`. GCal-owned with RSVP write exception. */
    responseStatus?: GCalResponseStatus;
    /** GCal event type — usually `'default'`; outOfOffice/focusTime/workingLocation/fromGmail are special. Server-overwritten. */
    eventType?: GCalEventType;
    /** Conferencing join URL — Meet `hangoutLink` or the `video` entry point from conferenceData (e.g. Zoom). GCal-owned; read-only in-app. */
    meetingLink?: string;
    /** Free-text / physical location from the GCal `location` field. GCal-owned; read-only in-app. */
    location?: string;
    /** Canonical Google Calendar event URL (`htmlLink`); opens the event in the GCal UI. GCal-owned; read-only in-app. */
    htmlLink?: string;
    /** Server-set to true when an inbound GCal cancellation pushed this item to trash. UI surfaces it as a badge. */
    cancelledByGCal?: boolean;
    /**
     * Caller-supplied dedupe key, set only by the public API. Sparse-unique on (user, externalId)
     * so re-running an import with the same key upserts instead of creating duplicates.
     */
    externalId?: string;
    /**
     * sha256 of `${title}\n${notes ?? ''}` at creation time. Set only by the public API on inbox items
     * so a duplicate capture within the dedupe window can return the existing item instead of inserting
     * a new one. Recomputed only on create — later edits do not update it.
     */
    contentHash?: string;
    /**
     * Brief-sweep selection marker: `true` while this item's title + notes may have moved on from
     * its `itemBriefs` row (or it never had one). Server-owned and stamped by `ItemsDAO` on every
     * write — never sent by a client, never returned by the public API, and NOT a second authority:
     * `briefWriter`'s compare-and-set still re-reads the item and hashes for real. The marker only
     * decides WHICH items the sweep looks at, so a spurious `true` costs one extra hash and a
     * missing `true` is what the backfill repairs.
     *
     * Tri-state: `true` = needs a sweep, `false` = swept and settled, ABSENT = written before this
     * field existed. `false` and absent are deliberately NOT the same — the boot backfill claims
     * exactly the absent ones, so collapsing them would make it re-mark the whole collection on
     * every Cloud Run cold start. See `lib/brief/briefStaleMarker.ts`.
     */
    briefStale?: boolean;
}

export interface RoutineItemTemplate {
    workContextIds?: string[];
    peopleIds?: string[];
    energy?: EnergyLevel;
    time?: number; // estimated minutes
    urgent?: boolean;
    notes?: string;
}

export interface RoutineInterface extends RevisionedRow {
    _id: string;
    user: string;
    title: string;
    /**
     * nextAction: next instance created after previous is done/trashed (all frequencies are after-completion).
     * calendar: next instance created on a fixed rrule schedule.
     */
    routineType: 'nextAction' | 'calendar';
    /**
     * RFC 5545 RRULE string (e.g. FREQ=WEEKLY;BYDAY=MO). Required for all routines.
     * For nextAction routines, DTSTART is set dynamically to the completion date when computing the next occurrence.
     * For calendar routines, DTSTART is the routine's creation date (fixed absolute schedule).
     */
    rrule: string;
    /**
     * Manual priority order on the /routines page, within a frequency group (daily, weekly, …): a
     * fractional-indexing key (`lib/itemRank.ts`), compared by code unit. Client-written only; the
     * group itself is derived from `rrule`, never stored. Unranked routines sort after ranked ones.
     * Display-only — a rank-only change is never pushed to Google Calendar (`isGoogleInvisibleRoutineChange`).
     */
    rank?: string;
    /**
     * Only meaningful for `routineType: 'nextAction'`. Modifies what `rrule` gets written as — it
     * is NOT a separate computation path; `rrule` remains the single source of truth for actual
     * date computation (`computeNextOccurrence` never branches on this field).
     * - 'floating': `rrule` omits BYMONTHDAY/BYDAY, so the next occurrence's day-of-period floats
     *   to whatever day the item is actually completed on (rrule's own DTSTART-day semantics).
     * - 'fixed': `rrule` carries an explicit BYMONTHDAY/BYDAY, so the next occurrence is always
     *   pinned to that day regardless of completion date.
     * `undefined` means "derive from whether `rrule` currently has BYMONTHDAY/BYDAY" — see
     * `deriveRecurrenceAnchor` in `lib/rruleHelpers.ts`. This keeps existing routines' behavior
     * unchanged; the field only becomes concretely set once explicitly written.
     */
    recurrenceAnchor?: 'floating' | 'fixed';
    /**
     * @deprecated Use routineType instead.
     */
    triggerMode?: 'afterCompletion' | 'fixedSchedule';
    /**
     * @deprecated Use rrule instead.
     */
    afterCompletionDelayDays?: number;
    /**
     * Google Calendar recurring event series ID. Set when the routine is linked to a calendar series.
     */
    calendarEventId?: string;
    /**
     * GCal master organizer/creator/attendees/responseStatus/eventType. Mirrors `ItemInterface`'s
     * GCal-owned fields per RFC 5545: the recurring series carries one canonical attendee list which
     * applies to every generated occurrence unless a per-instance exception overrides it. Always
     * overwritten on inbound master refresh; see `GCAL_OWNED_ROUTINE_KEYS`.
     */
    organizer?: GCalPerson;
    creator?: GCalPerson;
    attendees?: GCalAttendee[];
    responseStatus?: GCalResponseStatus;
    eventType?: GCalEventType;
    /** GCal master conferencing/location/event-URL — mirrored onto generated items. See `GCAL_OWNED_ROUTINE_KEYS`. */
    meetingLink?: string;
    location?: string;
    htmlLink?: string;
    /**
     * Ref to CalendarIntegrationInterface._id. Identifies which calendar integration owns the series.
     */
    calendarIntegrationId?: string;
    /**
     * Ref to CalendarSyncConfigInterface._id. Tracks which specific calendar within the integration this routine is linked to.
     */
    calendarSyncConfigId?: string;
    /**
     * Disconnect-with-keep markers — set when the user disconnects an integration with
     * `keepLinkedEntities`, capturing the prior `calendar*` ids so a later reconnect can do a
     * strong-key relink without depending on the title+rrule+timeOfDay fallback. All three are
     * cleared atomically the moment relink restores the live `calendar*` fields
     * (`tryRestoreRoutineFromLastKnownEventId`). The integration id is also used by the OAuth
     * reconnect repair pass (`reconcileLastKnownMarkers`): same-account reconnect rewrites it to the
     * new integration so the relink fires; different-account reconnect wipes the markers (else the
     * routine is permanently un-pushable). Same-vs-different is decided by `lastKnownCalendarAccountEmail`.
     */
    lastKnownCalendarEventId?: string;
    lastKnownCalendarIntegrationId?: string;
    lastKnownCalendarSyncConfigId?: string;
    /** See `ItemInterface.lastKnownCalendarAccountEmail` — origin Google account email of these markers. */
    lastKnownCalendarAccountEmail?: string;
    /**
     * Ref to the routine this was split from via a "this and all following" edit.
     * Set on the new tail routine; points back to the original (head) routine.
     */
    splitFromRoutineId?: string;
    /**
     * Raw GCal rebased-master id (`<bareId>_R<anchor>`) when this routine is the open-ended tail of a
     * "this and all following" split. `calendarEventId` stores the BARE id (so generated items match
     * GCal's bare-id instance ids), which means multiple split tails on one series share a
     * `calendarEventId` and cannot be told apart by it. The rebased id is the only stable per-tail key:
     * keying split-successor onboarding on it makes re-import idempotent — a re-reported `_R` master
     * updates the same successor instead of minting a fresh routine each webhook fire (which otherwise
     * grew an unbounded routine chain on RSVP-churny series).
     */
    calendarRebasedEventId?: string;
    /**
     * ISO datetime — set when the app pushes an edit to Google Calendar.
     * Used to detect and skip our own echo when a webhook-triggered pull finds the same change.
     */
    lastPushedToGCalTs?: string;
    /**
     * The last template.notes value successfully synced from/to Google Calendar.
     * See ItemInterface.lastSyncedNotes for full semantics.
     */
    lastSyncedNotes?: string;
    /** When `template.notes` were last changed by anything other than Google. See ItemInterface.notesEditedTs. */
    notesEditedTs?: string;
    /**
     * ISO datetime — equal to `event.updated` of the most recent inbound GCal master payload applied
     * to this routine. The structural conflict-resolution anchor for inbound GCal updates (rrule,
     * title, schedule), so local-only writes (or no-op exception churn) that bump `updatedTs` cannot
     * lock GCal out of reasserting the series schedule. See ItemInterface.lastSyncedFromGCalTs.
     */
    lastSyncedFromGCalTs?: string;
    /**
     * Fields copied onto each item instance generated by this routine.
     */
    template: RoutineItemTemplate;
    active: boolean;
    /**
     * True when the routine was deactivated because Google Calendar cancelled its series (the
     * cancelled-master branch or the orphaned-successor reap — both via `deactivateRoutineFromGCal`).
     * Mirrors `ItemInterface.cancelledByGCal`. The `/maintenance` heal endpoints treat a marked row as
     * a DELIBERATE retirement and never resurrect it — without this marker, `healStuckGCalRoutines`
     * matches the exact shape a retirement leaves behind (`!active || past UNTIL`) and regenerates the
     * phantom items the retirement removed. Cleared whenever a structurally-newer CONFIRMED master
     * arrives for the routine (GCal itself proving the series alive supersedes the stale marker).
     */
    retiredByGCal?: boolean;
    createdTs: string;
    updatedTs: string;
    /**
     * ISO date (YYYY-MM-DD) — anchors the rrule schedule. Falls back to createdTs when unset.
     * User-editable in the routine edit dialog. For calendar routines, becomes the GCal series DTSTART
     * (snapped forward to the first BYDAY/BYMONTHDAY match by seriesStartDate). For nextAction routines,
     * no items are generated with an occurrence date before startDate.
     */
    startDate?: string;
    /**
     * Present when routineType === 'calendar'. Defines time + duration (or all-day flag) for generated calendar items.
     * When `allDay === true`, `timeOfDay` and `duration` are ignored; generated items are all-day single-day occurrences.
     */
    calendarItemTemplate?: {
        allDay?: boolean;
        timeOfDay?: string; // HH:MM (24h) — start time. Required when !allDay.
        duration?: number; // minutes. Required when !allDay.
    };
    /**
     * ISO date string of the most recently generated calendar item's date.
     * Used to compute the next occurrence without scanning items.
     */
    lastGeneratedDate?: string;
    /**
     * Exception records: dates in the rrule series that have been overridden or deleted.
     * When a user trashes a future calendar item, its date is recorded here as 'skipped'
     * so the next-item generator skips that occurrence.
     */
    routineExceptions?: Array<{
        date: string; // ISO date of the original rrule occurrence
        type: 'skipped' | 'modified';
        itemId?: string;
        newTimeStart?: string; // ISO datetime — present when type === 'modified'
        newTimeEnd?: string;
        title?: string; // overridden title — present when GCal instance title differs from master
        notes?: string; // overridden description — present when GCal instance description differs from master
        /**
         * Per-instance GCal-owned override fields (RFC 5545: each modified instance is its own VEVENT
         * with its own attendees). Only emitted when the instance value differs from the master; an
         * absent key means "inherit from master". Server-overwritten on inbound exception refresh.
         */
        organizer?: GCalPerson;
        creator?: GCalPerson;
        attendees?: GCalAttendee[];
        responseStatus?: GCalResponseStatus;
        eventType?: GCalEventType;
        meetingLink?: string;
        location?: string;
        htmlLink?: string;
    }>;
}

export interface PersonInterface extends RevisionedRow {
    _id: string;
    user: string;
    name: string;
    email?: string;
    phone?: string;
    /**
     * Google Calendar "other person's calendar" ID, used for scheduling meetings with them.
     */
    externalCalendarId?: string;
    notes?: string;
    /**
     * Retired from active use: hidden from pickers and filter rows in the client, but existing
     * item references stay intact and render. Absent ⇒ active. Full-snapshot LWW: a client that
     * omits this field on an update clears it, so pre-`archived` client builds unarchive on any
     * edit — acceptable because the flag is purely a display filter.
     */
    archived?: boolean;
    createdTs: string;
    updatedTs: string;
}

export interface WorkContextInterface extends RevisionedRow {
    _id: string;
    user: string;
    /**
     * Human-readable label, e.g. "near a phone", "at work", "with family", "focused at laptop".
     */
    name: string;
    /**
     * Retired from active use: hidden from pickers and filter rows in the client, but existing
     * item references stay intact and render. Absent ⇒ active. Full-snapshot LWW: a client that
     * omits this field on an update clears it, so pre-`archived` client builds unarchive on any
     * edit — acceptable because the flag is purely a display filter.
     */
    archived?: boolean;
    createdTs: string;
    updatedTs: string;
}

/**
 * A user-defined external capture bucket ticked off during the weekly review's inbox-clearing
 * stage (e.g. "Email", "Physical In Tray", "Voice recordings"). Lives outside the system —
 * the row is only a named checklist entry, not a container of items.
 */
export interface ReviewInboxInterface extends RevisionedRow {
    _id: string;
    user: string;
    name: string;
    /**
     * Display position in the review checklist. Required (not optional) so full-snapshot LWW can
     * never silently clear it: a snapshot missing `order` fails strict validation instead of
     * destroying the list ordering.
     */
    order: number;
    createdTs: string;
    updatedTs: string;
}

/**
 * Who produced an item brief. `model` and `skipped` are server-only origins (the generation
 * sweep); `user` and `agent` are authored and therefore PINNED — the sweeper never overwrites
 * them and the UI keeps showing them after the notes change (with a "notes changed" marker).
 */
export type BriefOrigin = 'model' | 'user' | 'agent' | 'skipped';

/**
 * The lengths every model brief is written at (`lib/brief/briefPrompt.ts` defines each). Which one
 * is SHOWN is a display choice: the account default in `userPreferences`, overridable per page.
 */
export const BRIEF_LENGTHS = ['short', 'standard', 'detailed'] as const;
export type BriefLength = (typeof BRIEF_LENGTHS)[number];

/** The non-standard renderings of a model brief; the standard one is the row's `text`. */
export interface BriefVariants {
    short: string;
    detailed: string;
}

/**
 * One-line review-oriented condensation of an item's title + notes ("what the commitment is and
 * why it is still open"). A sidecar entity rather than an item field so a server-generated brief
 * has its own LWW anchor and can never clobber an offline item edit (see docs/plans/item-brief.md,
 * "Why a sidecar"). One-to-one with the item: `_id === item._id`.
 */
export interface ItemBriefInterface extends RevisionedRow {
    /** Same value as the owning item's `_id` (one-to-one; O(1) lookup in Mongo and IDB). */
    _id?: string;
    user: string;
    /** Duplicates `_id` for readable queries and op-log rows. */
    itemId: string;
    /** `null` only when `origin === 'skipped'` (notes too short to condense). */
    text: string | null;
    origin: BriefOrigin;
    /** `briefSourceHash(item.title, item.notes)` at generation/authoring time — the staleness anchor. */
    sourceHash: string;
    /** Model id when `origin === 'model'`. */
    model?: string;
    /**
     * The short and detailed renderings of a `model` brief (`text` is the standard one), written by
     * the same model call. Absent on authored, skipped and declined rows, which read the same at
     * every length, and on model rows written before all three lengths were generated — the sweep
     * regenerates those (`lacksBriefVariants`).
     */
    variants?: BriefVariants;
    /**
     * LEGACY, read-only: the single length a `model` brief was written under while the account
     * preset chose one (absent = `standard`). Nothing writes it any more; kept so the op snapshot
     * schema still accepts rows that carry it.
     */
    length?: BriefLength;
    /** ISO datetime the text was produced. */
    generatedTs: string;
    createdTs: string;
    /** LWW anchor for THIS entity only — independent of the item's `updatedTs`. */
    updatedTs: string;
}

/** How a Claude routine session ended, as reported back by Claude through `done_report_claude_ask`. */
export type ClaudeAskOutcome = 'completed' | 'needsInput';

/** Claude's one-line report on what a started session did — written by the `/v1` result route. */
export interface ClaudeAskResult {
    summary: string;
    outcome: ClaudeAskOutcome;
    reportedTs: string;
}

/**
 * One "Ask Claude" request on an item: the prompt the user typed, the Claude Code session it
 * started (through the user's Claude routine), and Claude's result once it reports one. A synced
 * entity written ONLY by the server — devices read it but never push it (`/sync/push` drops it).
 * Many per item, newest shown first.
 */
export interface ClaudeAskInterface extends RevisionedRow {
    _id?: string;
    user: string;
    itemId: string;
    prompt: string;
    /** Claude Code session id returned by the Claude routine start call. */
    sessionId: string;
    /** claude.ai link to that session. */
    sessionUrl: string;
    /** Absent until Claude reports back; a session stuck on a permission prompt never does. */
    result?: ClaudeAskResult;
    createdTs: string;
    updatedTs: string;
}

/**
 * The user's Claude routine (a Claude Code cloud routine, NOT a Done routine): the id and the
 * per-routine bearer token Done uses to start it. Server-only — the token is encrypted at rest
 * (`lib/tokenEncryption.ts`) and never returned to a client. One row per user.
 */
export interface ClaudeRoutineConnectionInterface {
    _id?: string;
    user: string;
    /** `trig_…` id of the Claude routine. */
    claudeRoutineId: string;
    /** `encrypt(token)` — `iv:authTag:ciphertext`. */
    tokenEncrypted: string;
    /** Last four characters of the token, so Settings can say which token is stored. */
    tokenHint: string;
    createdTs: string;
    updatedTs: string;
}

/**
 * Account-wide preferences that follow the user across devices (device-only choices such as the
 * colour scheme stay in the browser). Server-only, one row per user, created on the first change —
 * an absent row or field means the default.
 */
export interface UserPreferencesInterface {
    /** The owning user's id — one row per user. */
    _id: string;
    user: string;
    /** The brief length the app shows by default; absent = `standard`. Display only — briefs are written at every length. */
    briefLength?: BriefLength;
    createdTs: string;
    updatedTs: string;
}

export type BriefBatchStatus = 'processing' | 'harvested' | 'expired' | 'failed';

/** Per-result tallies of one harvested Message Batch (`lib/brief/briefBatch.ts`). */
export interface BriefBatchResultCounts {
    succeeded: number;
    errored: number;
    canceled: number;
    expired: number;
    /** Succeeded results whose item content moved on between submit and harvest — nothing written. */
    discardedStale: number;
    /** Succeeded results that met an authored brief written meanwhile — nothing written. */
    pinned: number;
    /** Succeeded results that became an `origin: 'model'` row. */
    written: number;
}

/**
 * One Anthropic Message Batch submitted by the brief sweep. Server-only bookkeeping (not a
 * synced entity, not user-scoped): a `processing` row is the "one batch in flight" guard, and a
 * harvested row keeps its tallies for the operator.
 */
export interface BriefBatchInterface {
    /** The Anthropic batch id (`msgbatch_…`). */
    _id: string;
    createdTs: string;
    submittedCount: number;
    status: BriefBatchStatus;
    harvestedTs?: string;
    resultCounts?: BriefBatchResultCounts;
    /**
     * BSON Date (not an ISO string — Mongo's TTL monitor only reaps real Dates) after which the
     * row is dropped: a bounded operator audit trail, not a live-state field.
     */
    expiresAt: Date;
}

/**
 * Maps a batch request's `custom_id` back to the (user, item, sourceHash) it was built from.
 * Anthropic caps `custom_id` at 64 chars of `[A-Za-z0-9_-]`, which a Better Auth user id + item
 * UUID + hash cannot fit, so the identity lives here and the `custom_id` is an opaque token.
 * Rows are deleted once their batch is harvested or expired.
 */
export interface BriefBatchRequestInterface {
    /** The `custom_id` sent to Anthropic. */
    _id: string;
    batchId: string;
    user: string;
    itemId: string;
    /** Hash of the title + notes the request was built from — the compare-and-set anchor at harvest. */
    sourceHash: string;
    createdTs: string;
    /** BSON Date TTL anchor (see the DAO): rows stranded by a crash between paired writes are reaped, not kept forever. */
    expiresAt: Date;
}

/**
 * Payload for an `rsvp` opType: a local RSVP click that needs to push the user's responseStatus
 * to GCal as the only sanctioned local-write into the GCal-owned attendee set. Carried in the
 * op log so an offline RSVP replays correctly on reconnect.
 */
export interface RsvpOpPayload {
    itemId: string;
    calendarEventId: string;
    calendarIntegrationId: string;
    responseStatus: GCalResponseStatus;
}

/**
 * Reason an op's side effect could not be applied. UI maps each to a remediation action.
 * `entity_missing`: an update op whose target row was gone at apply time (deleted or moved to
 * another account) — quarantined via `notApplied`, never retryable (the entity is not coming back).
 * `entity_conflict`: the snapshot claimed a unique key (e.g. a `calendarEventId` or
 * `calendarInstanceEventId`) that a different row owns, so it can never apply — quarantined via
 * `notApplied`, never retryable (the owning row is the one to edit).
 */
export type OpFailureReason =
    | 'transient_exhausted'
    | 'scope_missing'
    | 'calendar_missing'
    | 'edit_conflict'
    | 'terminal'
    | 'entity_missing'
    | 'entity_conflict';

/**
 * How pushback treats Google for one op. `keepGoogleEvent` rides on a trash op that disposes of
 * an item in Done only, so Google's event (or instance) is left as it is: a missed past routine
 * occurrence stays as history, and a paused routine's future occurrences go with the series cap
 * rather than one cancellation each. An op-level sidecar, never an item
 * field: it describes this one write, and a field would linger on a row restored from the trash.
 */
export interface GCalOpMeta {
    sendUpdates: 'all' | 'none';
    keepGoogleEvent?: boolean;
    /**
     * The trash is a pause's: the series cap ends this occurrence in Google, and a resume brings it
     * back. The row gives up its `calendarInstanceEventId` (never carried forward from the stored row)
     * so the resume's regeneration can claim the instance again on the presence-partial
     * `(user, calendarInstanceEventId)` unique index. A missed occurrence keeps its id: its Google
     * instance stays as history and nothing regenerates it.
     */
    seriesCapped?: boolean;
}

export interface OperationInterface {
    _id: string; // server-generated UUID
    user: string;
    /**
     * Stable device UUID generated on first app launch. Identifies the originating device.
     */
    deviceId: string;
    ts: string; // ISO datetime — server-stamped at insert time together with `_id` (see `restampOpIdentities`); the device clock is not trusted
    entityType: EntityType;
    entityId: string;
    opType: OpType;
    /**
     * Full entity state at the time of the operation. null for delete operations.
     * Stored to allow any device to reconstruct state by replaying operations in ts order.
     * For opType === 'rsvp', snapshot is null and rsvp lives in `rsvp` sidecar instead.
     */
    snapshot: ItemInterface | RoutineInterface | PersonInterface | WorkContextInterface | ReviewInboxInterface | ItemBriefInterface | ClaudeAskInterface | null;
    /**
     * Sidecar for GCal-coupled writes. Populated when the user picked Send/Don't Send in the
     * SendUpdatesDialog so the choice survives offline queueing and replays through pushback.
     */
    gcalMeta?: GCalOpMeta;
    /**
     * Pre-update snapshot of a calendar item whose update transitions it to an active
     * non-calendar status (inbox/nextAction/waitingFor/somedayMaybe). Clients strip the GCal
     * linkage fields off such snapshots before pushing, so by the time pushback runs the op
     * itself no longer knows which GCal event to remove — this sidecar (hydrated server-side
     * before `applyOpToStoredRow` overwrites the row) carries that evidence. Absent otherwise.
     *
     * Intentionally persisted with the op (not stripped before insert): detach ops are rare, the
     * duplicate snapshot is small relative to op-log volume, and keeping it makes the persisted
     * op self-describing for audits/replays. Clients ignore unknown op fields on pull.
     */
    detachedCalendar?: ItemInterface;
    /**
     * Server-set (`carryForwardOntoItemOp`) on an item trash update that lands on a row ALREADY in
     * trash — an edit of a trashed item. Pushback removes nothing from Google for it: only the move
     * into trash deletes the event or cancels the occurrence, so a later edit cannot cancel a missed
     * occurrence that Google deliberately kept. Persisted so a Retry replays the same decision.
     */
    rowAlreadyTrash?: boolean;
    /**
     * RSVP payload for opType === 'rsvp'. Required when opType === 'rsvp'; absent otherwise.
     */
    rsvp?: RsvpOpPayload;
    /**
     * Set true when the op's GCal side-effect threw (pushback has no retry loop; only the RSVP replay
     * does), or — with `failureReason: 'entity_missing'` — when `applyOpToStoredRow` found no target row.
     * Surfaced via SyncIssuesPanel. Never set for a push skipped on a suspended/revoked integration.
     */
    syncFailed?: boolean;
    failureReason?: OpFailureReason;
    failureDetail?: string;
    failedTs?: string;
    /**
     * Set true when `applyOpToStoredRow` skipped this op because its target row no longer exists
     * (deleted or reassigned away) or because the snapshot claims a unique key another row owns.
     * Quarantine marker: `/sync/pull` excludes `notApplied` ops so other devices never replay a
     * change the server's collections never saw — replaying an update for a moved entity would
     * resurrect it client-side under the old owner, and replaying a duplicate-key snapshot would
     * leave devices showing a linkage the server refused (a phantom second calendar item).
     */
    notApplied?: boolean;
}

/**
 * LEGACY cursor sentinel that sorts strictly above every operation `_id` (all printable ASCII,
 * which sorts below U+FFFF). Bootstrap used to stamp `(serverTs, MAX_OP_ID)` meaning "everything
 * ≤ serverTs is delivered"; it now stamps the held-back boundary `(serverTs − holdback, '')`
 * instead so late-committing boundary ops are re-delivered rather than skipped (see
 * `cursorHoldbackBoundary` in routes/sync.ts). Pre-holdback `deviceSyncState` rows still carry
 * this value in `lastSyncedId` — the compound cursor and purge-floor comparisons treat it like
 * any other id, so it must keep sorting above real op ids. Do not stamp it on new cursors.
 */
export const MAX_OP_ID = '￿';

/**
 * Durable receipt that a cross-account move of `entityId` from `fromUserId` to `toUserId` was
 * initiated. Written by `applyAndPublishOwnerMove` BEFORE the atomic owner flip; consumed by the
 * reassign already-moved idempotency branch as positive provenance (see entityMovesDAO). Never
 * pulled by devices and never purged — one small row per completed move.
 */
export interface EntityMoveReceiptInterface {
    /** `${entityId}::${fromUserId}::${toUserId}` — idempotent upsert key for retries. */
    _id: string;
    entityId: string;
    entityType: EntityType;
    fromUserId: string;
    toUserId: string;
    ts: string; // ISO datetime of the (first) move attempt
}

/**
 * One row per account: `head`, the number of the account's latest committed change. Every commit
 * through `lib/commitEntityChanges.ts` raises it inside the transaction that writes the rows, so
 * a reader that sees `head = 120` can rely on every change up to 120 being visible — and two
 * commits of one account can never both succeed without one having seen the other's `head`.
 */
export interface UserSyncStateInterface {
    /** The user id: one counter per account. */
    _id: string;
    /** Same value as `_id`, so deletion and export select it like every other collection. */
    user: string;
    head: number;
}

/**
 * What is left of a synced row once it is gone from an account: deleted, or moved to another
 * account. It carries the `rev` of that change, so a device that asks for "everything after rev N"
 * hears about the removal the same way it hears about an edit. Written and removed only by
 * `lib/commitEntityChanges.ts`, in the transaction of the change itself; a row that comes back
 * (re-created, or moved back) takes its tombstone away.
 */
export interface EntityTombstoneInterface {
    /** `entityTombstoneId(user, entityType, entityId)`: at most one tombstone per row and account. */
    _id: string;
    user: string;
    entityType: EntityType;
    entityId: string;
    rev: number;
    /** ISO datetime of the commit. For the expiry Phase 3 adds; nothing compares it. */
    deletedTs: string;
    /** `updatedTs` of the row when it was removed. A row that comes back under this id is stamped past it. */
    lastUpdatedTs: string;
}

/** The tombstone key. The row's own id cannot be the key: after a move the same id is gone from one account and present in another. */
export function entityTombstoneId(userId: string, entityType: EntityType, entityId: string): string {
    return `${userId}::${entityType}::${entityId}`;
}

export interface DeviceSyncStateInterface {
    /**
     * Composite id `${deviceId}::${userId}`. One row per (device, user) pair so two
     * Better Auth sessions on the same device each track their own pull cursor — a
     * single shared cursor would let one user's pull advance past the other user's
     * boundary op (the bug fixed by per-user cursors).
     */
    _id: string;
    /**
     * Stable device UUID (client-generated on first launch). Duplicated as a queryable
     * field so device-scoped operations (stale-device cleanup, push-subscription
     * removal) can scan by deviceId without parsing `_id`.
     */
    deviceId: string;
    user: string;
    /**
     * ISO datetime of the most recent operation this (device, user) pair has pulled
     * from the server. Operations older than the minimum lastSyncedTs across all
     * (device, user) rows for a user can be purged.
     */
    lastSyncedTs: string;
    /**
     * `_id` of the most recent operation this (device, user) pair has pulled, paired with
     * `lastSyncedTs` to form the compound `(ts, _id)` purge floor. Two ops in one push batch share
     * an identical `lastSyncedTs`, so the `_id` component is what lets the purge delete only the
     * same-`ts` ops at-or-below this exact position and keep the unacked survivors. Legacy rows
     * written before this field existed are read as `''` (lowest id) — see purgeOldOperations.
     */
    lastSyncedId: string;
    /**
     * ISO datetime of the most recent /sync/bootstrap, /sync/pull or /sync/push from this
     * (device, user) pair — "Last seen" in Connected devices, and one half of the stale-device reap test.
     */
    lastSeenTs: string;
    name?: string; // user-given label, e.g. "iPhone", "Work laptop" — set via PATCH /devices/:deviceId, wins over autoLabel
    /**
     * Client-derived label sent with /sync/bootstrap (e.g. "Chrome on macOS"). Refreshed on every
     * bootstrap; display fallback when the user hasn't named the device. Rows created before this
     * field existed (or via /sync/pull cursor writes alone) have neither — the UI shows a generic
     * "Unknown device" for those.
     */
    autoLabel?: string;
    /**
     * IANA timezone (e.g. "Asia/Jerusalem") last reported by this device on /sync/bootstrap or
     * /sync/pull. Server-side routine-item generation resolves the user's local calendar day from
     * the most recently reporting device (see `resolveUserTimezone`), so `expectedBy`/`ignoreBefore`
     * land on the user's local date — matching the client's local-midnight tickler boundary.
     * When the account is active in two timezones at once, last-reporting-device-wins; the blast
     * radius is a ±1-day stamp on server-generated items during the hours the zones disagree.
     */
    timezone?: string;
    /** ISO datetime of the last `timezone` report — the recency key for `resolveUserTimezone`. */
    timezoneReportedTs?: string;
    /**
     * Commit hash (short or full) of the client build this device last reported on /sync/bootstrap
     * or /sync/pull — the bundle its Service Worker served. Shown in Settings → Connected devices.
     * Absent until the device reports a recognizable hash (older clients, or a build stamped 'unknown').
     */
    appVersion?: string;
    /**
     * ISO datetime this device last proved it holds what the server holds: its fingerprint over
     * `(type, id, updatedTs)` equalled the server's (`GET /sync/digest`), straight away or after a
     * repair. Absent until the first match. Shown in Settings → Connected devices.
     */
    lastVerifiedTs?: string;
    /** ISO datetime of the device's last replica-check report, whatever its outcome. Tells a first check from a later one. */
    lastCheckReportTs?: string;
    /** Rows the replica check has replaced, restored or removed on this device, summed over every check since the row was created. */
    rowsRepaired?: number;
    /** ISO datetime of the last check that repaired at least one row. */
    lastRepairTs?: string;
    /**
     * ISO datetime of the device's first replica-check report. Drift reported by a device that has
     * never matched (`lastVerifiedTs` absent) is expected for a week from here — it is clearing what
     * it collected before the check existed — and an error after that.
     */
    firstCheckReportTs?: string;
    /** ISO datetime a drift report of this device was last LOGGED; reports inside the next minute are counted, not logged. */
    lastDriftLogTs?: string;
    /** As `lastDriftLogTs`, for reports holding a repair that did not stick (`notSticking`): they have their own line a minute. */
    lastNotStickingLogTs?: string;
    /** Drift reports answered without a log line since the last logged one (the flood limit). */
    driftReportsNotLogged?: number;
    /** ISO datetime the device last had "cannot be checked: unsent changes have not drained" logged; logged once a day. */
    lastBlockedReportTs?: string;
}

/**
 * Compose the deviceSyncState document _id from a (deviceId, userId) pair.
 * Invariant: neither deviceId nor userId may contain `::` — UUIDs (deviceIds) and Better Auth
 * user IDs never do, but we throw defensively so a future ID-format change can't silently
 * corrupt the legacy-row detection in `migrateDeviceSyncStateToPerUserCursor`.
 */
export function deviceSyncStateId(deviceId: string, userId: string): string {
    if (deviceId.includes('::') || userId.includes('::')) {
        throw new Error(`deviceSyncStateId: '::' is reserved as the deviceId/userId separator (deviceId=${deviceId}, userId=${userId})`);
    }
    return `${deviceId}::${userId}`;
}

export interface PushSubscriptionRecord {
    _id: string; // deviceId — one record per device, so upsert by deviceId keeps it current
    /**
     * Better Auth user ID of the account that registered the subscription.
     * Informational only: a single device may host several logged-in accounts; reads of
     * "which devices to push to for user X" go through `deviceUsers` joined on `deviceId`.
     */
    user: string;
    endpoint: string;
    keys: { p256dh: string; auth: string };
    updatedTs: string;
}

/**
 * Join row recording every (device, user) pair the device currently hosts a Better Auth session for.
 * Maintained by the auth middleware on every authenticated request and removed on signOut /
 * push subscription expiry.
 */
export interface DeviceUserInterface {
    /** Composite key `<deviceId>:<userId>` — one row per (device, user) pair. */
    _id: string;
    deviceId: string;
    userId: string;
    createdTs: string; // ISO datetime — first time this device announced this user
    lastSeenTs: string; // ISO datetime — most recent authenticated request from this device for this user
}

export interface CalendarIntegrationInterface {
    _id: string;
    user: string;
    provider: 'google'; // extensible: 'apple' | 'microsoft' in future
    accessToken: string; // OAuth access token — must be encrypted at rest
    refreshToken: string; // OAuth refresh token — must be encrypted at rest
    tokenExpiry: string; // ISO datetime
    /**
     * @deprecated Per-calendar sync state moved to `CalendarSyncConfigInterface` (one config row per
     * synced calendar). New integrations no longer write this field; legacy rows keep it for lazy
     * migration in `ensureSyncConfigExists`. New code paths must read sync configs instead.
     */
    calendarId?: string;
    lastSyncedTs?: string; // ISO datetime of last successful pull from this calendar
    /**
     * OAuth auth state. Absent ⇒ treated as `'active'`. Lifecycle:
     *  - `'active'`: tokens believed valid; sync + pushback proceed normally.
     *  - `'suspended'`: a refresh attempt failed with `invalid_grant`; warning email sent. The client-driven
     *     `POST /calendar/integrations/:id/sync` (and other user-driven routes such as calendar listing and
     *     routine linking) still call Google — the failure may have been transient — while webhook
     *     deliveries, the renew cron and outbound pushback all skip: `resolvePushContext` returns null for
     *     any non-active status and the op is left without failure markers. The first `invalid_grant` seen
     *     at least 24h after `suspendedAt` flips status to `'revoked'`.
     *  - `'revoked'`: soft-deleted. Sync and pushback both skip; sync endpoint returns HTTP 410. Reconnect via
     *     OAuth (`upsertEncrypted`) clears status back to `'active'`; dropped pushes are only replayed by the
     *     outbound backfill + missed-push sweep inside `POST /calendar/integrations/:id/sync`, which the
     *     client calls on every sync cycle.
     */
    status?: 'active' | 'suspended' | 'revoked';
    /**
     * The Google account email this integration authorized (lowercased). Set from the OAuth callback's
     * `authorizedEmail`. Used to tell a same-account reconnect (rewrite the disconnect markers to the
     * new integration id) from a genuinely different-account reconnect (wipe the now-orphaned markers).
     * Absent on legacy rows → callers treat the identity as unknown and fall back to the safe wipe.
     */
    accountEmail?: string;
    suspendedAt?: string; // ISO datetime — set when first invalid_grant detected
    revokedAt?: string; // ISO datetime — set when 24h grace expires
    lastAuthErrorAt?: string; // ISO datetime — bumped on every invalid_grant occurrence
    /**
     * OAuth scopes actually granted by Google on the most recent consent. Populated from
     * `tokens.scope` in the OAuth callback. Absent on legacy integrations → treated as permissive
     * (those users authorized the full `auth/calendar` scope). New consents stamp it explicitly;
     * since 2026-09-27 they carry the granular calendar.events + calendarlist.readonly +
     * calendars.readonly set instead of the full scope.
     */
    grantedScopes?: string[];
    createdTs: string;
    updatedTs: string;
}

/**
 * Audit row for outbound emails. The current `sendEmail` implementation is a stub that logs and
 * persists this row; a real email provider replaces the body of `sendEmail` while preserving this
 * audit log so prior sends remain queryable.
 */
export interface SentEmailInterface {
    _id: string;
    userId: string;
    to: string;
    subject: string;
    body: string;
    kind: 'calendar_auth_warning' | 'calendar_auth_revoked';
    sentAt: string;
}

export interface CalendarSyncConfigInterface {
    _id: string;
    /** Ref to CalendarIntegrationInterface._id — the OAuth integration this calendar belongs to. */
    integrationId: string;
    user: string;
    /** Google Calendar ID (e.g. 'primary', 'work@group.calendar.google.com'). */
    calendarId: string;
    /** Human-readable calendar name from Google (e.g. "Work", "Holidays"). */
    displayName?: string;
    /** When true, new app-created calendar items default to this calendar. Only one config per integration may be default. */
    isDefault: boolean;
    /** User can pause sync for individual calendars without removing them. */
    enabled: boolean;
    /** ISO datetime of last successful pull from this specific calendar. */
    lastSyncedTs?: string;
    /** Google incremental sync token — used to fetch only changed events since last sync. */
    syncToken?: string;
    /** UUID for the Google Calendar push notification channel. */
    webhookChannelId?: string;
    /** Google's resource ID for the active watch. Paired with webhookChannelId for verification. */
    webhookResourceId?: string;
    /** ISO datetime when the webhook channel expires and must be renewed. */
    webhookExpiry?: string;
    /** IANA timezone of this calendar (e.g. "Asia/Jerusalem"). Fetched from Google, refreshed on sync. */
    timeZone?: string;
    createdTs: string;
    updatedTs: string;
}

/** Union of all entity types that can appear as an operation snapshot. */
export type EntitySnapshot =
    | ItemInterface
    | RoutineInterface
    | PersonInterface
    | WorkContextInterface
    | ReviewInboxInterface
    | ItemBriefInterface
    | ClaudeAskInterface;

/** Discrete event types webhooks can subscribe to. Adding a new event requires extending `mapOpToEvents`. */
export type WebhookEvent = 'item.created' | 'item.completed';

export const VALID_WEBHOOK_EVENTS: ReadonlySet<WebhookEvent> = new Set(['item.created', 'item.completed']);

/**
 * Outbound webhook subscription. The user provides a `url` and an `events` filter; the
 * server enqueues a delivery for each matching public-API mutation, signs the payload with
 * `secret` (HMAC-SHA256), and POSTs to the URL. Subscriptions auto-disable after enough
 * consecutive failures so a dead endpoint can't keep generating zombie deliveries.
 */
export interface WebhookSubscriptionInterface {
    _id: string;
    user: string;
    url: string;
    events: WebhookEvent[];
    /** HMAC-SHA256 secret. 32 random bytes, base64url. Shown to the caller exactly once at creation. */
    secret: string;
    createdTs: string;
    /** Bumped on every successful 2xx delivery. */
    lastDeliveredTs?: string;
    /** Consecutive failures since the last success. Resets to 0 on a 2xx delivery. */
    failureCount?: number;
    /** Set when the subscription was auto-disabled or revoked. New events for disabled subs are not enqueued. */
    disabledTs?: string;
    disabledReason?: string;
}

/**
 * One pending or completed delivery attempt. Acts as both queue (`deliveredTs unset, abandonedTs unset`)
 * and audit log (rows are kept after delivery for diagnostics, with TTL governed by the surrounding
 * operations cleanup story rather than by a separate purge).
 */
export interface WebhookDeliveryInterface {
    _id: string;
    user: string;
    subscriptionId: string;
    event: WebhookEvent;
    /** Snapshot of the payload at enqueue time — deliveries cannot drift if the source entity changes. */
    payload: unknown;
    /** Number of attempts so far (0 before the first send). */
    attempts: number;
    /** Earliest time the worker should pick this up. Pushed forward on retry. */
    nextAttemptTs: string;
    lastError?: string;
    deliveredTs?: string;
    abandonedTs?: string;
    /** Optimistic-lock claim flag: set true while a worker is delivering, reset on completion. */
    claimed?: boolean;
}

/**
 * Capability scopes granted to a personal API token. A token is permitted to perform any
 * action whose scope appears in its `scopes` array. Issuing tokens with the smallest possible
 * scope set is the right hygiene; e.g. a Raycast capture extension only needs `items.capture`.
 *
 * **Reassign is a two-token gesture.** `reassign` lets a token move entities OUT of its user
 * to another user; `reassign.accept` lets *another* token move entities INTO this user. The
 * `/v1/reassign` route requires both — the calling token's `reassign` plus the recipient
 * token's `reassign.accept` (sent in `X-Reassign-Recipient-Token`). This is the bearer-token
 * analog of the device-multi-session check enforced by the in-app `/sync/reassign`.
 */
export type ApiTokenScope =
    | 'items.capture'
    | 'items.read'
    | 'items.write'
    | 'routines.read'
    | 'routines.write'
    | 'people.read'
    | 'people.write'
    | 'contexts.read'
    | 'contexts.write'
    | 'reassign'
    | 'reassign.accept'
    | 'webhooks.manage';

/** Default scopes minted onto a token when the caller did not specify any. */
export const DEFAULT_API_TOKEN_SCOPES: ApiTokenScope[] = ['items.capture', 'items.read'];

/** Allowlist enforced by the token mint endpoint. Currently every scope is mintable. */
export const MINTABLE_API_TOKEN_SCOPES: ReadonlySet<ApiTokenScope> = new Set([
    'items.capture',
    'items.read',
    'items.write',
    'routines.read',
    'routines.write',
    'people.read',
    'people.write',
    'contexts.read',
    'contexts.write',
    'reassign',
    'reassign.accept',
    'webhooks.manage',
]);

/**
 * Personal API token issued by the user from the app's settings page. Authenticates calls to
 * the public `/v1/*` API. Only the sha256 hash is stored — the plaintext is shown to the user
 * exactly once at creation.
 */
export interface ApiTokenInterface {
    _id: string;
    user: string; // Better Auth user ID
    /** sha256 hex of the plaintext token (`gtd_<random>`). Unique. */
    tokenHash: string;
    /** Human label provided at creation, e.g. "iOS Shortcut", "Local MCP". */
    label: string;
    createdTs: string;
    /**
     * Capabilities the token is allowed to exercise. Pre-scopes tokens have this field absent;
     * the bearer middleware lazily backfills `DEFAULT_API_TOKEN_SCOPES` on first use so the
     * scope check downstream always sees a populated array.
     */
    scopes?: ApiTokenScope[];
    /** Updated best-effort on every authenticated request. May lag a few seconds behind. */
    lastUsedTs?: string;
    /** Set when the token was revoked. Once set, the token can never authenticate again. */
    revokedTs?: string;
    /**
     * Set on OAuth-issued access tokens (the remote MCP flow); absent on personal settings-minted
     * tokens, which never expire. ISO datetime. Auth resolution rejects tokens whose `expiresTs`
     * is in the past — enforced INSIDE the Mongo query so the no-cache revocation guardrail holds.
     */
    expiresTs?: string;
    /** BSON twin of `expiresTs` for the TTL index (lib/ttlExpiry.ts) — never compared in queries. */
    expiresAt?: Date;
    /** Token provenance. Absent ⇒ 'personal'. 'oauth_access' ⇒ short-lived, issued via /mcp-oauth/token. */
    kind?: 'personal' | 'oauth_access';
    /** For `kind:'oauth_access'`: the `oauthClients._id` that obtained it (surfaces as AuthInfo.clientId). */
    oauthClientId?: string;
}

/**
 * A registered OAuth 2.1 client (RFC 7591 Dynamic Client Registration) for the remote MCP flow.
 * `_id` IS the `client_id`. MCP clients are public (PKCE-only) by default — `clientSecretHash` is
 * absent for those. Only the sha256 hash of any secret is stored; the plaintext is returned once.
 */
export interface OAuthClientInterface {
    _id: string;
    /** sha256 hex of the client secret. Absent ⇒ public client (token_endpoint_auth_method 'none'). */
    clientSecretHash?: string;
    clientName?: string;
    /** Exact-match allowlist — the open-redirect gate. A redirect_uri must equal one of these verbatim. */
    redirectUris: string[];
    grantTypes: string[];
    tokenEndpointAuthMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
    /** Scopes this client may request. The granted token's scopes are bounded by this set. */
    scopes: ApiTokenScope[];
    createdTs: string;
}

/**
 * A one-time OAuth authorization code (Authorization Code + PKCE). `_id` is the sha256 hash of the
 * code plaintext — the raw code is never stored. Bound to the user resolved at `/authorize` and to
 * the client/redirect/PKCE-challenge so `/token` can verify the redemption. Consumed atomically
 * (single `findOneAndUpdate` setting `consumedTs`) to defeat replay; ~60s TTL.
 */
export interface OAuthAuthCodeInterface {
    _id: string;
    user: string;
    clientId: string;
    redirectUri: string;
    /** S256 PKCE challenge (base64url). `plain` is never accepted. */
    codeChallenge: string;
    codeChallengeMethod: 'S256';
    scopes: ApiTokenScope[];
    /** ISO datetime, ~now+60s. Redemption requires `expiresTs > now`. */
    expiresTs: string;
    /** BSON twin of `expiresTs` for the TTL index (lib/ttlExpiry.ts) — never compared in queries. */
    expiresAt: Date;
    /** Set on first redemption. A second redemption finds it set → `invalid_grant` (replay guard). */
    consumedTs?: string;
    createdTs: string;
}

/**
 * A rotating OAuth refresh token. `_id` is the sha256 hash of the refresh plaintext. Rotated on
 * every use (OAuth 2.1): redemption sets `rotatedToId` atomically; a second redemption of the same
 * row (reuse) signals compromise → the whole family is revoked. Pairs with the access token it
 * minted via `accessTokenId` so rotation can revoke the prior access token.
 */
export interface OAuthRefreshTokenInterface {
    _id: string;
    user: string;
    clientId: string;
    scopes: ApiTokenScope[];
    /** The `apiTokens._id` of the access token this refresh currently pairs with (revoked on rotation). */
    accessTokenId?: string;
    /** Set when this refresh token is rotated. Its presence at redemption time = reuse → revoke family. */
    rotatedToId?: string;
    revokedTs?: string;
    expiresTs?: string;
    /** BSON twin of `expiresTs` for the TTL index (lib/ttlExpiry.ts) — never compared in queries. */
    expiresAt?: Date;
    createdTs: string;
}

/**
 * Permanent marker that a user was deleted (`deletedUsers` collection, `_id` = the deleted
 * Better Auth user id). Written by `lib/deleteUserCompletely.ts` and read by the unauthenticated
 * `GET /auth/user-status` so a device that has been offline for a year — whose session cookie is
 * long dead — can still learn that its account is gone using only the `userId` it keeps in IDB.
 * Never deleted: ~100 bytes per ever-deleted user is the price of that guarantee. Deliberately
 * carries NO personal data (no email): the privacy policy promises that only the fact of the
 * deletion is kept.
 */
export interface DeletedUserTombstone {
    _id: string;
    deletedAt: string; // ISO datetime
}
