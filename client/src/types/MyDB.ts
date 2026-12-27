import type { DBSchema } from 'idb';
import type { BriefLength } from '../lib/briefLength';

export type OAuthProvider = 'google' | 'github';
export type EnergyLevel = 'low' | 'medium' | 'high';
export type EntityType = 'item' | 'routine' | 'person' | 'workContext' | 'reviewInbox' | 'itemBrief' | 'claudeAsk';
export type OpType = 'create' | 'update' | 'delete' | 'rsvp';

/** Mirrored from api-server/src/types/entities.ts. Keep in sync. */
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
// Mirrors `GCalEventType` in api-server/src/types/entities.ts — `fromGmail` is Google's value
// for events auto-created from Gmail attachments. Keep in lockstep with the server.
export type GCalEventType = 'default' | 'outOfOffice' | 'focusTime' | 'workingLocation' | 'fromGmail';

/**
 * The GCal-master-owned routine fields, mirroring `GCAL_OWNED_ROUTINE_KEYS` in
 * api-server/src/types/entities.ts. Enumerate this tuple instead of hand-listing the keys: the
 * server's `RoutineSnapshotSchema` rejects EVERY one of them on a non-calendar routine, so a
 * client site that strips only some of them sends a snapshot that 400s and jams the push queue.
 * Keep the arity identical to the server constant.
 */
export const GCAL_OWNED_ROUTINE_KEYS = ['organizer', 'creator', 'attendees', 'responseStatus', 'eventType', 'meetingLink', 'location', 'htmlLink'] as const;

export type GCalOwnedRoutineKey = (typeof GCAL_OWNED_ROUTINE_KEYS)[number];

/**
 * The subset of {@link GCAL_OWNED_ROUTINE_KEYS} that `routineExceptions` entries carry as
 * per-instance overrides. Narrower than the master set by design — GCal reports no per-instance
 * meetingLink/location/htmlLink — so it is a separate tuple rather than a slice of that one.
 */
export const GCAL_OWNED_EXCEPTION_KEYS = ['organizer', 'creator', 'attendees', 'responseStatus', 'eventType'] as const;

export interface StoredAccount {
    id: string; // Better Auth user ID (UUID)
    email: string;
    name: string;
    image: string | null; // null (not undefined) to satisfy exactOptionalPropertyTypes
    provider: OAuthProvider; // last provider used to sign in to this account
    addedAt: number; // unix ms — used to preserve order in the switcher
}

/** The statuses an item is worked in — everything but the archival `done` / `trash`. */
export type OpenItemStatus = Exclude<StoredItem['status'], 'done' | 'trash'>;

export interface StoredItem {
    _id: string; // client-generated UUID — doubles as the MongoDB _id
    userId: string; // Better Auth user ID — mirrors ItemInterface.user
    status: 'inbox' | 'nextAction' | 'calendar' | 'waitingFor' | 'somedayMaybe' | 'done' | 'trash';
    // The open status a done item was completed from — mirrors ItemInterface.statusBeforeDone.
    // Only done (and trashed done) rows hold it; the server drops it from a revived item's row.
    statusBeforeDone?: OpenItemStatus;
    title: string;
    createdTs: string;
    updatedTs: string; // ISO datetime — last-write-wins conflict resolution anchor
    workContextIds?: string[]; // refs to StoredWorkContext._id
    peopleIds?: string[]; // refs to StoredPerson._id
    waitingForPersonId?: string; // ref to StoredPerson._id — the person being waited on
    expectedBy?: string; // ISO date — deadline
    ignoreBefore?: string; // ISO date — tickler: item hidden until this date passes
    timeStart?: string; // ISO datetime for timed events, YYYY-MM-DD when allDay — calendar items only
    timeEnd?: string; // ISO datetime for timed events, YYYY-MM-DD (exclusive) when allDay — calendar items only
    allDay?: boolean; // true when timeStart/timeEnd are date-only YYYY-MM-DD strings (GCal exclusive-end preserved)
    calendarEventId?: string;
    calendarIntegrationId?: string;
    calendarSyncConfigId?: string; // ref to StoredCalendarSyncConfig._id — tracks which calendar this event belongs to
    // Set by the disconnect-with-keep path so a later reconnect can do a strong-key relink without
    // the live calendar* fields. Cleared as soon as relink restores those live fields.
    lastKnownCalendarEventId?: string;
    lastKnownCalendarIntegrationId?: string;
    lastKnownCalendarSyncConfigId?: string;
    // Origin Google account email of the markers — lets the server tell a same-account reconnect
    // (rewrite the markers) from a different-account one (wipe). Round-trips through sync untouched.
    lastKnownCalendarAccountEmail?: string;
    // Set on routine-generated calendar items so exception sync can locate them by GCal instance id
    // even after `timeStart` has been shifted by a prior exception. Format: `<masterEventId>_<YYYYMMDDTHHMMSSZ>`.
    calendarInstanceEventId?: string;
    lastPushedToGCalTs?: string; // ISO datetime — echo detection: prevents re-importing changes the app just pushed
    lastSyncedFromGCalTs?: string; // ISO datetime — event.updated of the last inbound GCal payload applied; conflict anchor for inbound updates (independent of local-write updatedTs)
    routineId?: string; // ref to StoredRoutine._id — set if generated by a routine
    energy?: EnergyLevel;
    time?: number; // minutes
    urgent?: boolean;
    /**
     * Fractional-indexing key (`lib/itemRank.ts`) — the manual priority order of Next Actions inside
     * one expected-day section. UNIVERSAL: minted on creation (`collectItem`, the routine generator,
     * the server's creation paths) or when the item first enters `nextAction`, kept across every
     * status change, NEVER cleared — so an absent rank always means "not minted / not pulled yet",
     * which is what lets `db/rankMerge.ts` hand a pulled rank to a newer local row. Compared by
     * code unit, never `localeCompare`. Must never join a status-transition strip list.
     */
    rank?: string;
    notes?: string; // freeform markdown notes — applies to all statuses
    lastSyncedNotes?: string; // last notes value synced from/to Google Calendar — used for conflict detection
    /** GCal-mirror fields. Server-overwritten on every inbound pull; RSVP + attendee-editor are local-write exceptions. */
    organizer?: GCalPerson;
    creator?: GCalPerson;
    attendees?: GCalAttendee[]; // sorted by email
    responseStatus?: GCalResponseStatus; // denormalized from self attendee
    eventType?: GCalEventType;
    meetingLink?: string; // Meet/Zoom join URL — read-only, GCal-owned
    location?: string; // physical / free-text location — read-only, GCal-owned
    htmlLink?: string; // canonical Google Calendar event URL — read-only, GCal-owned
    cancelledByGCal?: boolean; // true when an inbound GCal cancel pushed this item to trash
}

export interface StoredRoutineTemplate {
    workContextIds?: string[];
    peopleIds?: string[];
    energy?: EnergyLevel;
    time?: number;
    urgent?: boolean;
    notes?: string;
}

export interface StoredRoutine {
    _id: string;
    userId: string;
    title: string;
    /**
     * nextAction: next instance created after previous is done/trashed (after-completion trigger).
     * calendar: next instance created on a fixed rrule schedule.
     */
    routineType: 'nextAction' | 'calendar';
    /** RFC 5545 RRULE string. Required for all routines. */
    rrule: string;
    /** Manual order on /routines within a frequency group (fractional-indexing key). Unranked sort after ranked. See `lib/routineReorder.ts`. */
    rank?: string;
    /**
     * Only meaningful for `routineType: 'nextAction'`. Modifies what `rrule` gets written as — not
     * a separate computation path; `rrule` remains the single source of truth. 'floating': `rrule`
     * omits BYMONTHDAY/BYDAY, so the next occurrence's day-of-period floats to the completion date.
     * 'fixed': `rrule` carries an explicit BYMONTHDAY/BYDAY, pinning the day regardless of
     * completion date. `undefined` means "derive from whether `rrule` has BYMONTHDAY/BYDAY" — see
     * `deriveRecurrenceAnchor` in `lib/rruleUtils.ts`. Mirrored from api-server's `RoutineInterface`.
     */
    recurrenceAnchor?: 'floating' | 'fixed';
    /** @deprecated Use routineType instead. */
    triggerMode?: 'afterCompletion' | 'fixedSchedule';
    /** @deprecated Use rrule instead. */
    afterCompletionDelayDays?: number;
    calendarEventId?: string;
    calendarIntegrationId?: string;
    calendarSyncConfigId?: string;
    // Set by the disconnect-with-keep path so a later reconnect can do a strong-key relink without
    // the live calendar* fields. Cleared as soon as relink restores those live fields.
    lastKnownCalendarEventId?: string;
    lastKnownCalendarIntegrationId?: string;
    lastKnownCalendarSyncConfigId?: string;
    // Origin Google account email of the markers — lets the server tell a same-account reconnect
    // (rewrite the markers) from a different-account one (wipe). Round-trips through sync untouched.
    lastKnownCalendarAccountEmail?: string;
    /** Ref to the routine this was split from ("this and all following" edit). */
    splitFromRoutineId?: string;
    /** Raw GCal rebased-master id (`<bareId>_R<anchor>`) for split-successor routines — see RoutineInterface. */
    calendarRebasedEventId?: string;
    lastPushedToGCalTs?: string;
    lastSyncedNotes?: string; // last template.notes value synced from/to Google Calendar — used for conflict detection
    /** GCal master organizer/creator/attendees/responseStatus/eventType — RFC 5545 mirror; see RoutineInterface for semantics. */
    organizer?: GCalPerson;
    creator?: GCalPerson;
    attendees?: GCalAttendee[];
    responseStatus?: GCalResponseStatus;
    eventType?: GCalEventType;
    /** GCal master conferencing/location/event-URL — mirrored onto generated items. See `GCAL_OWNED_ROUTINE_KEYS` server-side. */
    meetingLink?: string;
    location?: string;
    htmlLink?: string;
    template: StoredRoutineTemplate;
    active: boolean;
    /** True when GCal cancelled this routine's series and the server retired it — see RoutineInterface. Server-owned; echoed back in snapshots. */
    retiredByGCal?: boolean;
    createdTs: string;
    updatedTs: string;
    /**
     * ISO date (YYYY-MM-DD) — anchors the rrule schedule. Falls back to createdTs when unset.
     * User-editable in the routine edit dialog. For calendar routines, becomes the GCal series DTSTART
     * (snapped forward to the first BYDAY/BYMONTHDAY match). For nextAction routines, no items are
     * generated with an occurrence date before startDate.
     */
    startDate?: string;
    /** Present when routineType === 'calendar'. Defines time + duration (or all-day flag) for generated calendar items. */
    calendarItemTemplate?: {
        allDay?: boolean; // when true, timeOfDay/duration are ignored; generated items are all-day single-day
        timeOfDay?: string; // HH:MM (24h) — start time. Required when !allDay.
        duration?: number; // minutes. Required when !allDay.
    };
    /** ISO date of the most recently generated calendar item. Used to avoid scanning items for the next occurrence. */
    lastGeneratedDate?: string;
    /** Exception dates in the rrule series. 'skipped' when trashed; 'modified' when GCal moves the occurrence. */
    routineExceptions?: Array<{
        date: string; // ISO date of the original rrule occurrence
        type: 'skipped' | 'modified';
        itemId?: string;
        newTimeStart?: string; // ISO datetime — present when type === 'modified'
        newTimeEnd?: string;
        title?: string; // overridden title — present when GCal instance title differs from master
        notes?: string; // overridden description — present when GCal instance description differs from master
        /** Per-instance GCal-owned overrides. Absent ⇒ inherit master. See RoutineInterface. */
        organizer?: GCalPerson;
        creator?: GCalPerson;
        attendees?: GCalAttendee[];
        responseStatus?: GCalResponseStatus;
        eventType?: GCalEventType;
    }>;
}

export interface StoredPerson {
    _id: string;
    userId: string;
    name: string;
    email?: string;
    phone?: string;
    externalCalendarId?: string;
    notes?: string;
    /** Retired from active use: hidden from pickers/filter rows; existing references stay intact. Absent ⇒ active. */
    archived?: boolean;
    createdTs: string;
    updatedTs: string;
}

export interface StoredWorkContext {
    _id: string;
    userId: string;
    name: string; // e.g. "near a phone", "at work", "with family"
    /** Retired from active use: hidden from pickers/filter rows; existing references stay intact. Absent ⇒ active. */
    archived?: boolean;
    createdTs: string;
    updatedTs: string;
}

/**
 * User-defined external capture bucket ticked off during the weekly review's inbox-clearing stage
 * (e.g. "Email", "Physical In Tray"). Mirrors ReviewInboxInterface on the server. `order` is
 * required — full-snapshot LWW would silently clear an omitted optional field on every update.
 */
export interface StoredReviewInbox {
    _id: string;
    userId: string;
    name: string;
    order: number; // display position in the review checklist
    createdTs: string;
    updatedTs: string;
}

/** Who produced a brief. `user`/`agent` briefs are pinned (never overwritten by the model sweep). */
export type BriefOrigin = 'model' | 'user' | 'agent' | 'skipped';

/**
 * One-line review-oriented condensation of an item's title + notes. A SIDECAR synced entity
 * (`_id === item._id`) rather than a field on the item, so a server-generated brief never
 * contends with an item edit under full-snapshot LWW. Mirrors ItemBriefInterface on the server
 * (`user` remapped to `userId` like every other Stored* entity).
 */
export interface StoredItemBrief {
    _id: string; // === StoredItem._id
    userId: string;
    itemId: string; // same value as _id — duplicated for readability in queries and the op log
    // null records a decision NOT to write a brief: origin 'skipped' (notes too short to ask) or
    // origin 'model' (the model read the notes and found nothing worth condensing). Both render
    // as briefState 'declined' while the hash still matches.
    text: string | null;
    origin: BriefOrigin;
    sourceHash: string; // briefSourceHash(item.title, item.notes) at generation/authoring time
    model?: string; // model id for origin 'model'
    length?: BriefLength; // legacy: the single length an older model brief was written at. Read-only; display uses `variants`.
    // The other two lengths of a model brief (`text` is standard). Absent on pinned rows and on
    // model rows written before briefs came at every length; those read the same at all lengths.
    variants?: { short: string; detailed: string };
    generatedTs: string; // ISO datetime the text was produced
    createdTs: string;
    updatedTs: string; // LWW anchor for THIS entity only
}

/** How a Claude routine session ended, as reported back by Claude (`done_report_claude_ask`). */
export type ClaudeAskOutcome = 'completed' | 'needsInput';

export interface StoredClaudeAskResult {
    summary: string;
    outcome: ClaudeAskOutcome;
    reportedTs: string;
}

/**
 * One "Ask Claude" request on an item: the prompt, the Claude Code session it started through the
 * user's Claude routine (a Claude Code cloud routine — not a Done routine), and Claude's report.
 * Server-written only: devices apply it from bootstrap/pull and never queue an op for it. Mirrors
 * ClaudeAskInterface on the server (`user` remapped to `userId`). Many per item.
 */
export interface StoredClaudeAsk {
    _id: string;
    userId: string;
    itemId: string;
    prompt: string;
    sessionId: string;
    sessionUrl: string;
    /** Absent until Claude reports back. */
    result?: StoredClaudeAskResult;
    createdTs: string;
    updatedTs: string;
}

/** Per-calendar sync configuration — one OAuth integration can sync multiple Google Calendars. */
export interface StoredCalendarSyncConfig {
    _id: string;
    integrationId: string;
    user: string;
    calendarId: string;
    displayName?: string;
    isDefault: boolean;
    enabled: boolean;
    lastSyncedTs?: string;
    syncToken?: string;
    webhookChannelId?: string;
    webhookResourceId?: string;
    webhookExpiry?: string;
    createdTs: string;
    updatedTs: string;
}

export type StoredEntity = StoredItem | StoredRoutine | StoredPerson | StoredWorkContext | StoredReviewInbox | StoredItemBrief | StoredClaudeAsk;

/**
 * Device-local unsaved-input draft. Never synced to the server — drafts exist so text typed into a
 * capture/edit surface survives reloads and navigation until it is committed as a real entity write.
 * `kind` discriminates draft shapes; keys embed the kind + owning scope (see draftHelpers).
 * The two capture surfaces (inbox page field, global quick-capture dialog) share one shape but
 * keep separate kinds/keys so each restores its own leftover text.
 */
export interface StoredCaptureDraft<Kind extends 'inboxCapture' | 'quickCapture'> {
    key: string; // `<kind>:<userId>`
    kind: Kind;
    userId: string;
    title: string;
    notes: string;
    updatedTs: string; // ISO datetime of the last local keystroke flush
}

export type StoredInboxCaptureDraft = StoredCaptureDraft<'inboxCapture'>;
export type StoredQuickCaptureDraft = StoredCaptureDraft<'quickCapture'>;

/**
 * Device-local weekly-review progress so an interrupted review resumes where it left off. The
 * queue/stage shape is owned by components/weeklyReview/reviewFlowState.ts; it's embedded here as
 * a structural copy to keep MyDB free of component imports.
 */
export interface StoredWeeklyReviewDraft {
    key: string; // `weeklyReview:<userId>`
    kind: 'weeklyReview';
    userId: string;
    updatedTs: string;
    flow: {
        stageIndex: number;
        // The resume stage's id. Authoritative on read — an id survives a stage-list reorder,
        // where the raw ordinal would silently retarget. Optional: drafts written before the
        // field existed carry only the ordinal.
        stageId?: string;
        tickedInboxIds: string[];
        // decisions is the current shape (id + optional undo payload); the legacy optional fields
        // cover device-local drafts written by earlier builds (flat undoSnapshot, processedIds, or
        // only a count before that) — the read path coerces them all (see flowFromDraft). cursor
        // is optional for the same reason (pre-cursor drafts rotated the pending list instead).
        queues: Partial<
            Record<
                string,
                {
                    pending: string[];
                    cursor?: number;
                    decisions?: Array<{ itemId: string; undo?: { snapshot?: StoredItem }; undoSnapshot?: StoredItem; occurrenceId?: string }>;
                    processedIds?: string[];
                }
            >
        >;
        skippedStageIds: string[];
        startedTs: string;
    };
}

export type StoredDraft = StoredInboxCaptureDraft | StoredQuickCaptureDraft | StoredWeeklyReviewDraft;

/**
 * Singleton record holding device-scoped state — the stable deviceId and the cross-context flush
 * lock. Split from `StoredSyncCursor` because the device identity and flush coordination are
 * shared across every Better Auth session on this device, while pull cursors must be per-user.
 */
export interface StoredDeviceMeta {
    _id: 'local'; // singleton
    deviceId: string; // stable UUID generated on first launch; sent with every push/pull request
    flushingTs: string | null; // ISO datetime — cross-context flush lock between main thread and SW
}

/**
 * Per-user pull cursor. One row per Better Auth account currently logged in on this device — a
 * shared cursor lets one session's pull advance past another session's boundary op (the bug fix
 * that motivated the schema split). Keyed by Better Auth userId.
 */
export interface StoredSyncCursor {
    userId: string;
    lastSyncedTs: string; // ISO datetime of the last successful pull for this (device, user) pair
    // `_id` of the last pulled op, paired with `lastSyncedTs` so the cursor advances on the totally-
    // ordered `(ts, _id)` pair — a same-`ts` batch can't be split across two pulls and lose ops.
    // Backfilled to '' by the v6 migration on rows written before this field existed.
    lastSyncedId: string;
}

/** RSVP payload mirrored from RsvpOpPayload on the server side. */
export interface StoredRsvpOpPayload {
    itemId: string;
    calendarEventId: string;
    calendarIntegrationId: string;
    responseStatus: GCalResponseStatus;
}

/**
 * How the server's pushback treats Google for one op — mirrors `GCalOpMeta` in
 * api-server/src/types/entities.ts. `keepGoogleEvent` rides on a trash that disposes of an item in
 * Done only, leaving Google as it is: a missed past routine occurrence stays as history, and a paused
 * routine's future occurrences go with the series cap instead of one cancellation each.
 */
export interface GCalOpMeta {
    sendUpdates: 'all' | 'none';
    keepGoogleEvent?: boolean;
    /** A pause's trash: the row gives up its `calendarInstanceEventId` so a resume can regenerate it. */
    seriesCapped?: boolean;
}

export interface SyncOperation {
    id?: number; // auto-increment — omitted before insertion
    /**
     * Owning user id (Better Auth UUID). Required so the multi-account flush can fan out per user
     * — `flushSyncQueue({ userIdFilter })` keeps each per-account flush scoped to ops queued under
     * that account's active session, avoiding cross-account leakage when the active session is
     * pivoted between flushes by `syncAllLoggedInUsers`.
     */
    userId: string;
    entityType: EntityType;
    entityId: string;
    opType: OpType;
    queuedAt: string; // ISO datetime — determines replay order when multiple ops are queued offline
    /**
     * Full entity state at the time of the operation. null for delete operations.
     * Stored as a snapshot (not a diff) so last-write-wins resolution is trivial on the server.
     * Null for opType === 'rsvp' (use `rsvp` sidecar instead).
     */
    snapshot: StoredEntity | null;
    /** Captured at edit time from SendUpdatesDialog (or a missed-occurrence trash); replays through pushback on flush. */
    gcalMeta?: GCalOpMeta;
    /** Required when opType === 'rsvp'; absent otherwise. */
    rsvp?: StoredRsvpOpPayload;
    /**
     * Whether a push request has carried this row (`db/pushAttempts.ts`). Written `false` when the
     * op is queued and `true`, in IndexedDB, before the request goes out — so every context (tabs,
     * the Service Worker) sees it. Absent on a row queued by a build that kept this in memory:
     * nothing says whether it was sent, so it counts as carried. Never sent to the server.
     */
    pushAttempted?: boolean;
    /**
     * The local writes this row carries (`WriteStamp.writeId`, one random id per
     * `commitLocalChanges` call; more than one once a create absorbed a later update). A write run
     * again after a lost connection finds its own rows by it. Never sent to the server.
     */
    writeIds?: string[];
}

/** One calendar the item/routine editors can put an event on — a flattened, enabled sync config. */
export interface CalendarOption {
    configId: string;
    integrationId: string;
    /** Better Auth user ID — owner of the calendar. Lets the picker group by account and lets save-time logic record where to push. */
    userId: string;
    /** Email of the owning account — used as the group label in the picker UI. */
    accountEmail: string;
    /** Calendar display name (e.g. "Work", "Holidays"). Picker shows this as the row label. */
    displayName: string;
    /** True when this is the owning account's default calendar. */
    isDefault: boolean;
}

/** The last calendar list fetched for one account — what the editors read, network or not. */
export interface StoredCalendarOptions {
    userId: string;
    accountEmail: string;
    options: CalendarOption[];
    /** ISO datetime of the fetch that produced `options`. */
    fetchedTs: string;
}

export interface MyDB extends DBSchema {
    // All known accounts across all sign-ins
    accounts: {
        key: string; // StoredAccount.id
        value: StoredAccount;
        indexes: { email: string };
    };
    // Which account is currently active (`active`, matches the live Better Auth session), and —
    // only while a sync pass has that pointer on another account — the account the pass started
    // on (`beforePivot`), so a page killed mid-pass can put the user's account back at next boot.
    activeAccount: {
        key: 'active' | 'beforePivot';
        // `toUserId` only on `beforePivot`: the account the pass pointed the device at. The record
        // is believed only while `active` still names it.
        value: { userId: string; toUserId?: string };
    };
    // All GTD items for all accounts on this device
    items: {
        key: string; // StoredItem._id
        value: StoredItem;
        indexes: { userId: string };
    };
    // Recurring task definitions
    routines: {
        key: string; // StoredRoutine._id
        value: StoredRoutine;
        indexes: { userId: string };
    };
    // Named people referenced in items and waitingFor
    people: {
        key: string; // StoredPerson._id
        value: StoredPerson;
        indexes: { userId: string };
    };
    // Named work contexts used to tag and filter nextAction items
    workContexts: {
        key: string; // StoredWorkContext._id
        value: StoredWorkContext;
        indexes: { userId: string };
    };
    // User-defined external capture buckets for the weekly review's inbox-clearing stage
    reviewInboxes: {
        key: string; // StoredReviewInbox._id
        value: StoredReviewInbox;
        indexes: { userId: string };
    };
    // One-line review briefs, keyed by the item id they describe (sidecar of `items`)
    itemBriefs: {
        key: string; // StoredItemBrief._id === StoredItem._id
        value: StoredItemBrief;
        indexes: { userId: string };
    };
    // "Ask Claude" history rows — many per item, server-written (sidecar of `items`)
    claudeAsks: {
        key: string; // StoredClaudeAsk._id
        value: StoredClaudeAsk;
        indexes: { userId: string; itemId: string };
    };
    // Pending mutations to replay against the server when connectivity is restored
    syncOperations: {
        key: number; // auto-increment
        value: SyncOperation;
    };
    // Device-scoped state: stable deviceId + flush lock. Singleton keyed by 'local'.
    deviceMeta: {
        key: 'local';
        value: StoredDeviceMeta;
    };
    // Per-user pull cursors. One row per logged-in Better Auth account.
    syncCursors: {
        key: string; // StoredSyncCursor.userId
        value: StoredSyncCursor;
    };
    // Device-local unsaved-input drafts (inbox capture, …). Never synced; cleared on commit.
    drafts: {
        key: string; // StoredDraft.key
        value: StoredDraft;
    };
    // Last fetched calendar picker options, one row per account. Device-local, refreshed in the background.
    calendarOptions: {
        key: string; // StoredCalendarOptions.userId
        value: StoredCalendarOptions;
    };
}
