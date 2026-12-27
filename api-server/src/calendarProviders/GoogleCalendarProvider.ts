import { createHash } from 'node:crypto';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import { type calendar_v3, google } from 'googleapis';
import rrule from 'rrule';

// `rrule@2.8.1` ships a UMD/CJS bundle as its `main` (no conditional exports), so under Node's
// ESM loader a named import fails at runtime even though types resolve via `dist/esm/index.d.ts`.
// Default-import then destructure works across tsx/Vitest/Node via esModuleInterop.
const { RRule } = rrule;

dayjs.extend(utc);

import { installGoogleErrorRedactor } from '../lib/googleErrorRedactor.js';
import { markdownToHtml } from '../lib/markdownHtml.js';
import { normalizeMasterEventId } from '../lib/routineItemRegeneration.js';
import { extractUntilFromRrule, parseRfc5545DateTime } from '../lib/rruleHelpers.js';
import type { CalendarIntegrationInterface, GCalAttendee, GCalEventType, GCalPerson, GCalResponseStatus, RoutineInterface } from '../types/entities.js';
import type { CalendarProvider, CreatedCalendarEvent, EventSyncResult, GCalEvent, GCalException, InstanceWindow, MasterContent } from './CalendarProvider.js';
import { SyncTokenInvalidError } from './CalendarProvider.js';

// Every google.calendar() client in this file inherits it: a failed push would otherwise carry the
// event body on the thrown error, straight into the `console.error(…, err)` sites in the pushback path.
installGoogleErrorRedactor();

const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function assertValidTimeOfDay(timeOfDay: string): void {
    if (!TIME_OF_DAY_PATTERN.test(timeOfDay)) {
        throw new Error(`Invalid timeOfDay "${timeOfDay}" — expected HH:MM format`);
    }
}

/** Builds a dateTime object for the Google Calendar API from a date string and HH:MM time. */
export function buildDateTime(dateStr: string, timeOfDay: string, timeZone: string): { dateTime: string; timeZone: string } {
    assertValidTimeOfDay(timeOfDay);
    return { dateTime: `${dateStr}T${timeOfDay}:00`, timeZone };
}

/** Computes the end dateTime by adding duration to the start. Uses dayjs to handle midnight overflow correctly. */
export function endDateTime(dateStr: string, timeOfDay: string, durationMinutes: number, timeZone: string): { dateTime: string; timeZone: string } {
    assertValidTimeOfDay(timeOfDay);
    const end = dayjs(`${dateStr}T${timeOfDay}`).add(durationMinutes, 'minute');
    return { dateTime: end.format('YYYY-MM-DDTHH:mm:ss'), timeZone };
}

/**
 * Builds a date-only object for the Google Calendar API (all-day event). No timeZone — GCal
 * treats it as the calendar owner's local date.
 */
export function buildDate(dateStr: string): { date: string } {
    return { date: dateStr };
}

/**
 * A `start`/`end` value for events.patch. Google merges nested objects on patch, so the key of the
 * other shape is sent as null: without it a timed event patched with `{ date }` keeps its
 * `dateTime` (and vice versa) and never switches between timed and all-day.
 */
export function patchEventEdge(value: string, allDay: boolean, timeZone: string) {
    return allDay ? { date: value, dateTime: null, timeZone: null } : { dateTime: value, timeZone, date: null };
}

/**
 * Computes the exclusive end-date for an all-day event. GCal stores Wednesday all-day as
 * `end = Thursday`, so a single-day event has `durationDays = 1`.
 */
export function endDate(startDateStr: string, durationDays = 1): { date: string } {
    return { date: dayjs(startDateStr).add(durationDays, 'day').format('YYYY-MM-DD') };
}

/**
 * Builds the `start`/`end` pair for a recurring series request body. All-day series emit
 * `{ date }` with no timeZone (the calendar owner's local date); timed series emit
 * `{ dateTime, timeZone }` via the existing build/endDateTime helpers. Throws if a timed
 * template is missing the required `timeOfDay`+`duration` fields — the all-day branch allows
 * both to be absent. Centralizes the validation so callers don't repeat it.
 */
function buildRecurringSeriesTiming(
    template: NonNullable<RoutineInterface['calendarItemTemplate']>,
    startDate: string,
    timeZone: string,
    routineId: string,
): { start: { dateTime: string; timeZone: string } | { date: string }; end: { dateTime: string; timeZone: string } | { date: string } } {
    if (template.allDay === true) {
        return { start: buildDate(startDate), end: endDate(startDate) };
    }
    const { timeOfDay, duration } = template;
    if (timeOfDay === undefined || duration === undefined) {
        throw new Error(`Routine ${routineId} calendarItemTemplate missing timeOfDay/duration for a timed routine`);
    }
    return { start: buildDateTime(startDate, timeOfDay, timeZone), end: endDateTime(startDate, timeOfDay, duration, timeZone) };
}

/**
 * The events.patch body for a series master: only the fields Done owns. events.update would replace
 * the whole event and wipe what the user set in Google (reminders, Free/Busy, colour, location).
 * The description is always sent (emptied when the notes are gone) because Done owns it too.
 */
export function buildRecurringSeriesPatch(routine: RoutineInterface, timeZone: string) {
    const template = routine.calendarItemTemplate;
    if (!template) {
        throw new Error(`Routine ${routine._id} has no calendarItemTemplate`);
    }
    const { start, end } = buildRecurringSeriesTiming(template, seriesStartDate(routine), timeZone, routine._id);
    return {
        summary: routine.title,
        start: asPatchEdge(start),
        end: asPatchEdge(end),
        // A whole-array replace, as before: Done owns the rule (EXDATE/RDATE lines are not kept here).
        recurrence: [`RRULE:${routine.rrule}`],
        description: routine.template.notes ? markdownToHtml(routine.template.notes) : '',
    };
}

/** Converts a built edge into its patch form, nulling the other shape's keys (see patchEventEdge). */
function asPatchEdge(edge: { dateTime: string; timeZone: string } | { date: string }) {
    return 'date' in edge ? { date: edge.date, dateTime: null, timeZone: null } : { ...edge, date: null };
}

/**
 * Returns the first rrule-matching date (YYYY-MM-DD) on or after the routine's createdTs.
 * Google Calendar treats DTSTART as an explicit first occurrence — if it doesn't match the
 * RRULE's BYDAY/BYMONTHDAY constraints, GCal emits a phantom occurrence on DTSTART in addition
 * to the recurrence. Snap DTSTART forward to the first real occurrence to avoid that.
 */
export function seriesStartDate(routine: RoutineInterface): string {
    // Prefer user-set startDate over createdTs. Falls back so legacy routines still work.
    const anchorDate = (routine.startDate ?? routine.createdTs).slice(0, 10);
    const dtStartStr = `${anchorDate.replace(/-/g, '')}T000000Z`;
    const rule = RRule.fromString(`DTSTART:${dtStartStr}\nRRULE:${routine.rrule}`);
    // Search strictly after (anchor - 1 day) so the first occurrence on or after the anchor
    // is returned — preserving already-matching dates (e.g. DAILY) and rolling forward to the
    // next BYDAY/BYMONTHDAY match otherwise.
    const first = rule.after(dayjs.utc(anchorDate).subtract(1, 'day').toDate(), false);
    if (!first) {
        throw new Error(`Routine ${routine._id} has an rrule with no occurrences on or after ${anchorDate}`);
    }
    return first.toISOString().slice(0, 10);
}

/**
 * Rewrites an RRULE: line to have exactly one UNTIL=<untilDate> clause, stripping any prior
 * UNTIL or COUNT (which are mutually exclusive with UNTIL in RFC 5545). Exported for testability.
 *
 * NEVER moves an existing cap FORWARD: capping means "stop producing occurrences", and replacing an
 * earlier UNTIL with a later one would re-extend the series — resurrecting every occurrence between
 * the two dates (e.g. pausing a routine whose GCal master a split already capped months ago). When
 * the existing UNTIL is at-or-before the requested one the line is returned unchanged. COUNT caps
 * are still replaced: without DTSTART a COUNT bound can't be compared against an UNTIL date at this
 * layer, and swapping COUNT for an immediate UNTIL only ever shortens an active segment (the pause
 * gesture's intent).
 */
export function rrulePinnedUntil(rruleLine: string, untilDate: string): string {
    const prefix = 'RRULE:';
    const body = rruleLine.startsWith(prefix) ? rruleLine.slice(prefix.length) : rruleLine;
    const existingUntil = extractUntilFromRrule(body);
    const requestedUntil = parseRfc5545DateTime(untilDate);
    if (existingUntil && requestedUntil && !dayjs(existingUntil).isAfter(dayjs(requestedUntil))) {
        return `${prefix}${body}`;
    }
    const filtered = body
        .split(';')
        .filter((clause) => !clause.startsWith('UNTIL=') && !clause.startsWith('COUNT='))
        .join(';');
    return `${prefix}${filtered};UNTIL=${untilDate}`;
}

/** Type guard for Google API errors which carry a numeric `code` property (e.g. 410 for expired syncTokens). */
export function isGoogleApiError(err: unknown): err is Error & { code: number } {
    return err instanceof Error && 'code' in err && typeof (err as { code: unknown }).code === 'number';
}

/**
 * Type guard for OAuth `invalid_grant` (refresh token revoked / expired). Distinct from
 * `isGoogleApiError` which only inspects numeric `code`. invalid_grant typically arrives
 * without a numeric code — it's an OAuth2 protocol error, not a Calendar API error.
 *
 * googleapis surfaces it in three observed shapes: bare `Error('invalid_grant')`,
 * GaxiosError with `err.response.data.error === 'invalid_grant'`, or wrapped messages
 * containing the substring (e.g. `'Bad Request: invalid_grant'`).
 */
export function isInvalidGrantError(err: unknown): boolean {
    if (!(err instanceof Error)) {
        return false;
    }
    if (err.message === 'invalid_grant') {
        return true;
    }
    if (err.message.includes('invalid_grant')) {
        return true;
    }
    const resp = (err as { response?: { data?: { error?: unknown } } }).response;
    if (resp?.data?.error === 'invalid_grant') {
        return true;
    }
    return false;
}

/**
 * Builds a deterministic Google Calendar event id for the given (entity, integration) pair.
 * GCal accepts client-supplied ids of 5–1024 chars from the alphabet [a-v0-9] (RFC 2938 base32hex);
 * sha256 hex output is [0-9a-f] which is a strict subset, so we slice the digest directly. The
 * `gtd` prefix lets us spot app-originated events on Google's side and keeps total length at 32
 * chars (well under the 1024 max). Determinism is what closes the duplicate-event hole when
 * `events.insert` succeeds on Google but the local DB write fails — the next retry sends the
 * same id and Google replies 409 instead of accepting a second event.
 */
export function buildDeterministicGCalId(entityId: string, integrationId: string): string {
    const digest = createHash('sha256').update(`${entityId}:${integrationId}`).digest('hex');
    return `gtd${digest.slice(0, 29)}`;
}

/** True when err is a Gaxios/googleapis duplicate-id conflict (the id already exists on Google's side). */
export function isDuplicateIdError(err: unknown): boolean {
    if (!isGoogleApiError(err)) {
        return false;
    }
    return err.code === 409;
}

/** Raw shape we accept from googleapis. Loose enough to cover both `start.dateTime` and `start.date`. */
type RawGCalEvent = {
    id?: string | null;
    summary?: string | null;
    start?: { dateTime?: string | null; date?: string | null } | null;
    end?: { dateTime?: string | null; date?: string | null } | null;
    updated?: string | null;
    status?: string | null;
    recurringEventId?: string | null;
    recurrence?: string[] | null;
    description?: string | null;
    organizer?: { email?: string | null; displayName?: string | null; self?: boolean | null } | null;
    creator?: { email?: string | null; displayName?: string | null; self?: boolean | null } | null;
    attendees?: Array<{
        email?: string | null;
        displayName?: string | null;
        responseStatus?: string | null;
        self?: boolean | null;
        organizer?: boolean | null;
        optional?: boolean | null;
    }> | null;
    eventType?: string | null;
    hangoutLink?: string | null;
    htmlLink?: string | null;
    location?: string | null;
    conferenceData?: {
        entryPoints?: Array<{ entryPointType?: string | null; uri?: string | null } | null> | null;
    } | null;
};

/** Converts a raw GCal person object into our GCalPerson shape, dropping entries without an email. */
function toPerson(raw: { email?: string | null; displayName?: string | null; self?: boolean | null } | undefined | null): GCalPerson | undefined {
    if (!raw?.email) {
        return undefined;
    }
    const person: GCalPerson = { email: raw.email };
    if (raw.displayName) {
        person.displayName = raw.displayName;
    }
    if (raw.self) {
        person.self = true;
    }
    return person;
}

/**
 * Normalizes GCal attendees into our GCalAttendee[] shape: drops entries without an email
 * (e.g. calendar resources) and sorts by email so equality checks against the previous
 * stored attendees list are stable.
 */
function toAttendees(raw: RawGCalEvent['attendees']): GCalAttendee[] | undefined {
    if (!raw || raw.length === 0) {
        return undefined;
    }
    const withEmail = raw.filter((a): a is { email: string } & typeof a => Boolean(a.email));
    const mapped = withEmail.map((a) => {
        const attendee: GCalAttendee = {
            email: a.email,
            responseStatus: (a.responseStatus as GCalResponseStatus) ?? 'needsAction',
        };
        if (a.displayName) {
            attendee.displayName = a.displayName;
        }
        if (a.self) {
            attendee.self = true;
        }
        if (a.organizer) {
            attendee.organizer = true;
        }
        if (a.optional) {
            attendee.optional = true;
        }
        return attendee;
    });
    const sorted = mapped.sort((a, b) => a.email.localeCompare(b.email));
    return sorted.length > 0 ? sorted : undefined;
}

/**
 * Resolves the conferencing join URL from a raw GCal event. Google represents conferencing two ways:
 * `hangoutLink` (Google Meet — always wins when present), or `conferenceData.entryPoints[]` carrying
 * a `video` entry whose `uri` is the join link (e.g. a Zoom/Teams link added via a GCal add-on).
 * Picks the first `video` entry point — events can also carry `phone`/`sip`/`more` entries we ignore.
 */
function extractMeetingLink(event: RawGCalEvent): string | undefined {
    if (event.hangoutLink) {
        return event.hangoutLink;
    }
    const videoEntry = event.conferenceData?.entryPoints?.find((entry) => entry?.entryPointType === 'video');
    return videoEntry?.uri ?? undefined;
}

/**
 * Parses raw Google Calendar API event items into typed GCalEvent objects. Accepts both
 * timed events (`start.dateTime`) and all-day events (`start.date`); the latter come back
 * with `allDay: true` and `timeStart`/`timeEnd` as `YYYY-MM-DD` strings (GCal's exclusive-end
 * convention preserved verbatim). Cancelled events keep their sparse shape — no attendee/
 * organizer extraction since those fields are usually absent on cancellation.
 *
 * Exported for unit testing — internal callers still go through the provider methods.
 */
export function parseGCalEvents(items: Array<Record<string, unknown>> | undefined): GCalEvent[] {
    // Type-safe cast: googleapis returns `calendar_v3.Schema$Event[]` but we treat it generically
    // here to decouple the parser from the googleapis type system.
    const events = (items ?? []) as RawGCalEvent[];
    return events.flatMap<GCalEvent>((event) => {
        const eventId = event.id;
        if (!eventId) {
            return [];
        }
        if (event.status === 'cancelled') {
            return [buildCancelledEvent(event, eventId)];
        }
        return buildConfirmedEvent(event, eventId);
    });
}

/** Cancelled events from incremental sync often lack summary/start/end — only id is required. */
function buildCancelledEvent(event: RawGCalEvent, eventId: string): GCalEvent {
    return {
        id: eventId,
        title: event.summary ?? '',
        timeStart: event.start?.dateTime ?? event.start?.date ?? '',
        timeEnd: event.end?.dateTime ?? event.end?.date ?? '',
        updated: event.updated ?? '',
        status: 'cancelled',
        ...(event.recurringEventId ? { recurringEventId: event.recurringEventId } : {}),
        ...(event.recurrence ? { recurrence: event.recurrence } : {}),
    };
}

/** Builds the confirmed/tentative variant, branching on dateTime vs date to support all-day events. */
function buildConfirmedEvent(event: RawGCalEvent, eventId: string): GCalEvent[] {
    if (!event.summary) {
        return [];
    }
    const timing = extractEventTiming(event);
    if (!timing) {
        return [];
    }
    const attendees = toAttendees(event.attendees);
    const status: GCalEvent['status'] = event.status === 'tentative' ? 'tentative' : 'confirmed';
    return [
        {
            id: eventId,
            title: event.summary,
            timeStart: timing.timeStart,
            timeEnd: timing.timeEnd,
            // Fall back to timeStart so last-write-wins comparison doesn't incorrectly
            // treat a missing `updated` field as "just modified now".
            updated: event.updated ?? timing.timeStart,
            status,
            ...(timing.allDay ? { allDay: true } : {}),
            ...(event.description != null ? { description: event.description } : {}),
            ...(event.recurringEventId ? { recurringEventId: event.recurringEventId } : {}),
            ...(event.recurrence ? { recurrence: event.recurrence } : {}),
            ...optionalField('organizer', toPerson(event.organizer)),
            ...optionalField('creator', toPerson(event.creator)),
            ...optionalField('attendees', attendees),
            ...optionalField('responseStatus', attendees?.find((a) => a.self)?.responseStatus),
            ...optionalField('eventType', event.eventType ? (event.eventType as GCalEventType) : undefined),
            ...optionalField('meetingLink', extractMeetingLink(event)),
            ...optionalField('location', event.location ?? undefined),
            ...optionalField('htmlLink', event.htmlLink ?? undefined),
        },
    ];
}

/** Picks the right start/end pair, preferring dateTime when present and falling back to date for all-day. */
function extractEventTiming(event: RawGCalEvent): { timeStart: string; timeEnd: string; allDay: boolean } | null {
    if (event.start?.dateTime && event.end?.dateTime) {
        return { timeStart: event.start.dateTime, timeEnd: event.end.dateTime, allDay: false };
    }
    if (event.start?.date && event.end?.date) {
        return { timeStart: event.start.date, timeEnd: event.end.date, allDay: true };
    }
    return null;
}

/** Spreadable shorthand for `value !== undefined ? { [key]: value } : {}` with strong key typing. */
function optionalField<K extends string, V>(key: K, value: V | undefined): Record<K, V> | Record<string, never> {
    return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

export interface GoogleProviderOptions {
    /**
     * Cuts off each HTTP request to Google after this long. The HTTP client aborts the request
     * itself, so the call fails and nothing of ours keeps running — a timer around the call would
     * leave the request open. The abort does not undo a request Google had already accepted: that
     * one can still be applied, and the caller must treat a timed-out write as possibly done (a
     * cut-off create is found again through its deterministic id). One provider call can take a multiple of it:
     * the client retries an idempotent request (GET, DELETE) that timed out, up to three times.
     * Unset: no limit.
     */
    requestTimeoutMs?: number;
}

export class GoogleCalendarProvider implements CalendarProvider {
    private readonly auth: InstanceType<typeof google.auth.OAuth2>;
    // Per-instance cache for the authenticated account's email. Resolved on first RSVP/lookup and
    // reused for the lifetime of the provider (one request) so we don't issue a userinfo call per RSVP.
    private myEmail?: string;

    constructor(
        integration: CalendarIntegrationInterface,
        onTokenRefresh?: (accessToken: string, refreshToken: string, expiry: string) => Promise<void>,
        options: GoogleProviderOptions = {},
    ) {
        const { GOOGLE_OAUTH_APP_CLIENT_ID: clientId, GOOGLE_OAUTH_APP_CLIENT_SECRET: clientSecret } = process.env;
        const oauth2 = new google.auth.OAuth2({
            ...(clientId !== undefined ? { clientId } : {}),
            ...(clientSecret !== undefined ? { clientSecret } : {}),
            redirectUri: `${process.env.BETTER_AUTH_URL ?? 'http://localhost:4000'}/calendar/auth/google/callback`,
            // On the auth client's transport, so the Calendar calls AND the token refresh in front of
            // them inherit it.
            ...(options.requestTimeoutMs !== undefined ? { transporterOptions: { timeout: options.requestTimeoutMs } } : {}),
        });
        oauth2.setCredentials({
            access_token: integration.accessToken,
            refresh_token: integration.refreshToken,
            // googleapis expects expiry_date as unix ms — dayjs().valueOf() returns that.
            expiry_date: dayjs(integration.tokenExpiry).valueOf(),
        });
        if (onTokenRefresh) {
            // googleapis emits 'tokens' whenever it silently refreshes an expired access token.
            // Persist the new credentials so the next request doesn't start with a stale token.
            // Must be let — updated on each token refresh event so subsequent persists use the
            // latest value instead of the stale one captured at construction time.
            let latestRefreshToken = integration.refreshToken;
            let latestTokenExpiry = integration.tokenExpiry;
            oauth2.on('tokens', (tokens) => {
                if (!tokens.access_token) {
                    // Partial token events (no access_token) can occur on malformed responses —
                    // nothing useful to persist; persisting the old expired token would cause a loop.
                    console.warn('[GoogleCalendarProvider] tokens event fired without access_token; skipping persist');
                    return;
                }
                if (tokens.refresh_token) {
                    latestRefreshToken = tokens.refresh_token;
                }
                const expiry = tokens.expiry_date ? dayjs(tokens.expiry_date).toISOString() : latestTokenExpiry;
                latestTokenExpiry = expiry;
                onTokenRefresh(tokens.access_token, latestRefreshToken, expiry).catch(console.error);
            });
        }
        this.auth = oauth2;
    }

    async getCalendarTimeZone(calendarId: string): Promise<string> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        const response = await cal.calendars.get({ calendarId });
        if (!response.data.timeZone) {
            // The calendar id is the account's email address for a primary calendar — keep it out of the logs.
            console.warn('[GoogleCalendarProvider] calendars.get returned no timeZone — falling back to UTC');
        }
        return response.data.timeZone ?? 'UTC';
    }

    async createRecurringEvent(routine: RoutineInterface, calendarId: string, timeZone: string, options?: { id?: string }): Promise<string> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        const template = routine.calendarItemTemplate;
        if (!template) {
            throw new Error(`Routine ${routine._id} has no calendarItemTemplate`);
        }
        const startDate = seriesStartDate(routine);
        // GCal recurrence uses RRULE: prefix — the stored rrule omits it.
        const recurrence = [`RRULE:${routine.rrule}`];

        // Caller may supply a deterministic id so retries collide on 409 instead of creating a
        // second series. Without it, Google generates a fresh id per call.
        const requestBody = {
            summary: routine.title,
            ...buildRecurringSeriesTiming(template, startDate, timeZone, routine._id),
            recurrence,
            ...(routine.template.notes !== undefined ? { description: markdownToHtml(routine.template.notes) } : {}),
            ...(options?.id ? { id: options.id } : {}),
        };

        const response = await cal.events.insert({ calendarId, requestBody });

        const eventId = response.data.id;
        if (!eventId) {
            throw new Error('Google Calendar did not return an event ID');
        }
        return eventId;
    }

    async updateRecurringEvent(eventId: string, routine: RoutineInterface, calendarId: string, timeZone: string): Promise<void> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        await cal.events.patch({ calendarId, eventId, requestBody: buildRecurringSeriesPatch(routine, timeZone) });
    }

    async deleteRecurringEvent(eventId: string, calendarId: string): Promise<void> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        await cal.events.delete({ calendarId, eventId });
    }

    /**
     * Caps the existing GCal master with UNTIL=<untilDate> via events.patch. Reads the master's
     * current recurrence array, rewrites only the RRULE clause (strips any prior UNTIL/COUNT and
     * appends the new UNTIL), and preserves EXDATE/RDATE lines untouched. Uses patch (not update)
     * so start/summary/description are left alone — this is a pure "stop producing new occurrences"
     * operation.
     */
    async capRecurringEvent(eventId: string, untilDate: string, calendarId: string, _timeZone: string): Promise<void> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        const existing = await cal.events.get({ calendarId, eventId });
        const currentRecurrence = existing.data.recurrence ?? [];
        const nextRecurrence = currentRecurrence.map((line) => (line.startsWith('RRULE:') ? rrulePinnedUntil(line, untilDate) : line));
        await cal.events.patch({ calendarId, eventId, requestBody: { recurrence: nextRecurrence } });
    }

    async listCalendars(): Promise<Array<{ id: string; name: string; primary: boolean; accessRole: string }>> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        const response = await cal.calendarList.list();
        // `primary` and `accessRole` drive the picker's grouping (primary → owned → shared); without
        // them the client can't tell which calendar to pre-select or how to order the list.
        return (response.data.items ?? [])
            .filter((item): item is typeof item & { id: string; summary: string } => Boolean(item.id && item.summary))
            .map((item) => ({ id: item.id, name: item.summary, primary: Boolean(item.primary), accessRole: item.accessRole ?? 'reader' }));
    }

    async listEvents(calendarId: string, since: string, until: string): Promise<GCalEvent[]> {
        // singleEvents: true expands recurring series into individual instances so each
        // occurrence gets its own id, timeStart, and timeEnd — needed for per-event upsert.
        // showDeleted: true includes cancelled events so we can trash the corresponding items.
        // PAGINATED via `paginatedEventsFetch`: Google defaults to 250 results/page and truncates
        // silently. Callers treat the result as a complete window snapshot — the split-chain walk in
        // particular reads "no continuation instance found" as proof a series is over and RETIRES the
        // routine, so a truncated page must never masquerade as absence. With singleEvents Google
        // returns no nextSyncToken, so the '' fallback is inert and only `events` is used.
        const { events } = await this.paginatedEventsFetch(
            { calendarId, timeMin: since, timeMax: until, singleEvents: true, showDeleted: true, orderBy: 'startTime', maxResults: 2500 },
            '',
        );
        return events;
    }

    async getEvent(calendarId: string, eventId: string): Promise<GCalEvent | null> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        try {
            const response = await cal.events.get({ calendarId, eventId });
            // parseGCalEvents drops confirmed events with no summary/timing (sparse rows a list sync
            // can't use) — for a direct get, treat that the same as "gone": there is nothing to relink to.
            const [event] = parseGCalEvents([response.data as Record<string, unknown>]);
            return event ?? null;
        } catch (err) {
            // 404: the event never existed on this calendar (or its tombstone aged out). 410: Google
            // reports the event as permanently deleted. Both mean "gone" to the relink sweep.
            if (isGoogleApiError(err) && (err.code === 404 || err.code === 410)) {
                return null;
            }
            throw err;
        }
    }

    async listEventsIncremental(calendarId: string, syncToken: string): Promise<EventSyncResult> {
        try {
            // syncToken returns only events changed since the token was issued.
            // showDeleted must be true to receive cancellation notifications.
            // singleEvents must NOT be set when using syncToken — Google rejects the combination.
            return await this.paginatedEventsFetch({ calendarId, syncToken, showDeleted: true }, syncToken);
        } catch (err: unknown) {
            // Google returns 410 Gone when the syncToken has expired or been invalidated.
            if (isGoogleApiError(err) && err.code === 410) {
                throw new SyncTokenInvalidError();
            }
            throw err;
        }
    }

    async listEventsFull(calendarId: string, timeMin: string): Promise<EventSyncResult> {
        // Initial full sync: fetch all future events and obtain a syncToken for incremental use.
        // singleEvents must NOT be set so that Google returns a nextSyncToken.
        return this.paginatedEventsFetch({ calendarId, timeMin, showDeleted: true }, '');
    }

    /**
     * Fetches all pages of events from Google Calendar.
     * Google returns max ~250 events per page; nextSyncToken is only present on the final page.
     */
    private async paginatedEventsFetch(params: Record<string, unknown>, fallbackSyncToken: string): Promise<EventSyncResult> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        const allEvents: GCalEvent[] = [];
        let pageToken: string | undefined;

        do {
            const response = await cal.events.list({ ...params, ...(pageToken ? { pageToken } : {}) });
            allEvents.push(...parseGCalEvents(response.data.items as Array<Record<string, unknown>> | undefined));
            pageToken = response.data.nextPageToken ?? undefined;
            // nextSyncToken is only present on the final page (when nextPageToken is absent).
            if (!pageToken) {
                return { events: allEvents, nextSyncToken: response.data.nextSyncToken ?? fallbackSyncToken };
            }
        } while (pageToken);

        // Unreachable — the do-while exits via the return above when pageToken is absent.
        return { events: allEvents, nextSyncToken: fallbackSyncToken };
    }

    async watchEvents(calendarId: string, webhookUrl: string, channelId: string): Promise<{ resourceId: string; expiration: string }> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        const response = await cal.events.watch({
            calendarId,
            requestBody: {
                id: channelId,
                type: 'web_hook',
                address: webhookUrl,
            },
        });
        const resourceId = response.data.resourceId;
        if (!resourceId) {
            throw new Error('Google Calendar did not return a resourceId for the watch channel');
        }
        // Google returns expiration as unix ms string — convert to ISO for consistent storage.
        const expiration = response.data.expiration ? dayjs(Number(response.data.expiration)).toISOString() : dayjs().add(7, 'day').toISOString();
        return { resourceId, expiration };
    }

    async stopWatch(channelId: string, resourceId: string): Promise<void> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        await cal.channels.stop({ requestBody: { id: channelId, resourceId } });
    }

    async createEvent(
        calendarId: string,
        event: { title: string; timeStart: string; timeEnd: string; description?: string; allDay?: boolean; attendees?: GCalAttendee[] },
        timeZone: string,
        options?: { id?: string; sendUpdates?: 'all' | 'none' },
    ): Promise<CreatedCalendarEvent> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        const allDay = event.allDay === true;
        // All-day requests use `{ date }` with no timeZone; timed requests use `{ dateTime, timeZone }`.
        // GCal stores all-day end as exclusive (Wed all-day → end = Thu) — we pass through whatever
        // the caller computed without converting.
        const startObj = allDay ? buildDate(event.timeStart) : { dateTime: event.timeStart, timeZone };
        const endObj = allDay ? buildDate(event.timeEnd) : { dateTime: event.timeEnd, timeZone };
        // Caller may supply a deterministic id so retries collide on 409 instead of creating a
        // second event. Without it, Google generates a fresh id per call.
        const requestBody = {
            summary: event.title,
            start: startObj,
            end: endObj,
            ...(event.description !== undefined ? { description: event.description } : {}),
            ...(event.attendees !== undefined ? { attendees: event.attendees } : {}),
            ...(options?.id ? { id: options.id } : {}),
        };
        // sendUpdates defaults to 'none' to preserve the historical silent-create behavior. Callers
        // that want attendees to receive an invite must opt in explicitly.
        const response = await cal.events.insert({ calendarId, requestBody, sendUpdates: options?.sendUpdates ?? 'none' });
        const eventId = response.data.id;
        if (!eventId) {
            throw new Error('Google Calendar did not return an event ID');
        }
        // Capture htmlLink from the insert response — the own-echo guard suppresses the webhook
        // report that would otherwise deliver it, so this is the only chance to learn it.
        const htmlLink = response.data.htmlLink;
        return { eventId, ...(htmlLink ? { htmlLink } : {}) };
    }

    async updateEvent(
        calendarId: string,
        eventId: string,
        updates: {
            title?: string;
            timeStart?: string;
            timeEnd?: string;
            description?: string;
            colorId?: string | null;
            allDay?: boolean;
            attendees?: GCalAttendee[];
        },
        timeZone: string,
        options?: { sendUpdates?: 'all' | 'none' },
    ): Promise<void> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        const allDay = updates.allDay === true;
        // Use patch (not update) so only the provided fields are modified — update would clear omitted fields.
        // `colorId: null` is forwarded as-is so Google clears the override and the event reverts to the
        // calendar's default color; `undefined` skips the field entirely.
        await cal.events.patch({
            calendarId,
            eventId,
            requestBody: {
                ...(updates.title !== undefined ? { summary: updates.title } : {}),
                ...(updates.timeStart !== undefined ? { start: patchEventEdge(updates.timeStart, allDay, timeZone) } : {}),
                ...(updates.timeEnd !== undefined ? { end: patchEventEdge(updates.timeEnd, allDay, timeZone) } : {}),
                ...(updates.description !== undefined ? { description: updates.description } : {}),
                ...(updates.colorId !== undefined ? { colorId: updates.colorId } : {}),
                ...(updates.attendees !== undefined ? { attendees: updates.attendees } : {}),
            },
            // Default 'none' preserves current silent-edit behavior for code paths that don't yet
            // forward the user's SendUpdatesDialog choice.
            sendUpdates: options?.sendUpdates ?? 'none',
        });
    }

    async deleteEvent(calendarId: string, eventId: string): Promise<void> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        await cal.events.delete({ calendarId, eventId });
    }

    async updateRecurringInstance(
        masterEventId: string,
        originalDate: string,
        updates: {
            title?: string;
            timeStart?: string;
            timeEnd?: string;
            description?: string;
            colorId?: string | null;
            allDay?: boolean;
            attendees?: GCalAttendee[];
        },
        calendarId: string,
        timeZone: string,
        options?: { sendUpdates?: 'all' | 'none'; instanceEventId?: string },
    ): Promise<void> {
        // Prefer the caller's known instance id (e.g. `item.calendarInstanceEventId`, which GCal returns
        // verbatim as `event.id` for series instances). It's deterministic and stable across prior
        // exceptions, so it patches the right occurrence without a live `events.instances` round-trip —
        // which `findInstanceId` can silently miss for already-modified instances. Fall back to the
        // date-window lookup only for legacy items that predate the field.
        const instanceId = options?.instanceEventId ?? (await this.findInstanceId(masterEventId, originalDate, calendarId, 'updateRecurringInstance'));
        if (!instanceId) {
            return;
        }
        const allDay = updates.allDay === true;
        await this.patchInstanceById(
            calendarId,
            instanceId,
            {
                ...(updates.title !== undefined ? { summary: updates.title } : {}),
                ...(updates.timeStart !== undefined ? { start: patchEventEdge(updates.timeStart, allDay, timeZone) } : {}),
                ...(updates.timeEnd !== undefined ? { end: patchEventEdge(updates.timeEnd, allDay, timeZone) } : {}),
                ...(updates.description !== undefined ? { description: updates.description } : {}),
                ...(updates.colorId !== undefined ? { colorId: updates.colorId } : {}),
                ...(updates.attendees !== undefined ? { attendees: updates.attendees } : {}),
            },
            'updateRecurringInstance',
            // cal.events.patch accepts sendUpdates the same as update; default 'none' preserves the
            // historical silent-override behavior for code paths that don't yet forward a choice.
            options?.sendUpdates ?? 'none',
        );
    }

    async cancelRecurringInstance(masterEventId: string, originalDate: string, calendarId: string, options?: { instanceEventId?: string }): Promise<void> {
        // Same rationale as updateRecurringInstance: prefer the caller's known instance id when present,
        // skipping the date-window lookup that misses already-modified instances.
        const instanceId = options?.instanceEventId ?? (await this.findInstanceId(masterEventId, originalDate, calendarId, 'cancelRecurringInstance'));
        if (!instanceId) {
            return;
        }
        await this.patchInstanceById(calendarId, instanceId, { status: 'cancelled' }, 'cancelRecurringInstance');
    }

    /**
     * Patches a recurring-series instance by its (already-resolved) event id. Treats a 404 as a
     * skip — when a caller-supplied `instanceEventId` (e.g. a legacy item's deterministic id) has
     * drifted from what GCal actually materialized, we want the same warn-and-skip behavior as a
     * missed `findInstanceId` lookup, not a raw googleapis error bubbling up through the
     * fire-and-forget pushback caller.
     */
    private async patchInstanceById(
        calendarId: string,
        instanceId: string,
        requestBody: calendar_v3.Schema$Event,
        callerLabel: string,
        sendUpdates: 'all' | 'none' = 'none',
    ): Promise<void> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        try {
            await cal.events.patch({ calendarId, eventId: instanceId, requestBody, sendUpdates });
        } catch (err) {
            if (isGoogleApiError(err) && err.code === 404) {
                console.warn(`[GoogleCalendarProvider] ${callerLabel}: instance ${instanceId} no longer exists (404) — skipping`);
                return;
            }
            throw err;
        }
    }

    async listLiveInstanceIds(masterEventId: string, calendarId: string, window: InstanceWindow): Promise<Set<string>> {
        const ids = new Set<string>();
        for await (const instance of this.seriesInstances(masterEventId, calendarId, window)) {
            if (instance.id) {
                ids.add(instance.id);
            }
        }
        return ids;
    }

    /** Every live occurrence of a recurring master within `window`, across `events.instances` pages. */
    private async *seriesInstances(masterEventId: string, calendarId: string, window: InstanceWindow) {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        let pageToken: string | undefined;
        do {
            const page = await cal.events.instances({
                calendarId,
                eventId: masterEventId,
                ...window,
                showDeleted: false,
                maxResults: 250,
                ...(pageToken ? { pageToken } : {}),
            });
            yield* page.data.items ?? [];
            pageToken = page.data.nextPageToken ?? undefined;
        } while (pageToken);
    }

    /**
     * Resolves the instance-specific event id for a given occurrence date of a recurring master.
     * Windows the `events.instances` call by ±1 day because `dayjs(dateString).startOf('day')` uses
     * the server's local timezone, but the instance's UTC start can fall on the prior UTC day for any
     * calendar in a positive-offset timezone. ±1 day covers every real-world tz and keeps pagination
     * tiny; the `.find()` narrows to the exact `originalDate` via string comparison.
     */
    private async findInstanceId(masterEventId: string, originalDate: string, calendarId: string, callerLabel: string): Promise<string | null> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        const windowStart = dayjs(originalDate).subtract(1, 'day').toISOString();
        const windowEnd = dayjs(originalDate).add(1, 'day').toISOString();
        const instanceList = await cal.events.instances({
            calendarId,
            eventId: masterEventId,
            timeMin: windowStart,
            timeMax: windowEnd,
            showDeleted: false,
            maxResults: 10,
        });
        const instance = (instanceList.data.items ?? []).find((ev) => {
            const origIso = ev.originalStartTime?.dateTime ?? ev.originalStartTime?.date ?? '';
            return origIso.slice(0, 10) === originalDate;
        });
        if (!instance?.id) {
            // Surface as a warning so the fire-and-forget pushback caller doesn't throw.
            console.warn(`[GoogleCalendarProvider] ${callerLabel}: no instance for master ${masterEventId} on ${originalDate} — skipping`);
            return null;
        }
        return instance.id;
    }

    async getExceptions(eventId: string, calendarId: string, since: string, masterContent?: MasterContent): Promise<GCalException[]> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });

        // singleEvents: true expands the recurrence so we get individual instances.
        // showDeleted: true includes cancelled (deleted) instances.
        // orderBy: 'startTime' requires singleEvents: true.
        // timeMax caps the window to 1 year ahead of NOW — anchoring to `since` would give a useless
        // window on the first sync (since defaults to 1970-01-01 when lastSyncedTs is unset).
        // timeMin is clamped to at most 30 days before now, even when `since` is epoch. Without the
        // floor, a fresh reconnect (`lastSyncedTs` unset) would return every modified instance from
        // 1970 onward — for yearly-birthday routines that's dozens of `* […]` past exceptions that
        // the orphan-create path would otherwise materialize as ancient calendar items.
        const floor = dayjs().subtract(30, 'day').toISOString();
        const timeMin = dayjs(since).isAfter(dayjs(floor)) ? since : floor;
        const timeMax = dayjs().add(1, 'year').toISOString();
        const response = await cal.events.list({
            calendarId,
            timeMin,
            timeMax,
            singleEvents: true,
            showDeleted: true,
            orderBy: 'startTime',
        });

        // Caller passes `eventId` as the bare master id; inbound `event.recurringEventId` from GCal
        // can carry the `_R<YYYYMMDDTHHMMSS>` rebased-master suffix after a "this and following"
        // split. Normalize both sides — otherwise exceptions on rebased series are silently dropped
        // and modified/deleted GCal instances never reach the items table.
        const normalizedEventId = normalizeMasterEventId(eventId);
        return (response.data.items ?? []).flatMap((event): GCalException[] => {
            // Only care about instances that belong to this recurring series.
            if (normalizeMasterEventId(event.recurringEventId ?? '') !== normalizedEventId) {
                return [];
            }

            const originalDate = event.originalStartTime?.dateTime?.slice(0, 10) ?? event.originalStartTime?.date;
            if (!originalDate) {
                return [];
            }

            if (event.status === 'cancelled') {
                // Spread optional fields conditionally — exactOptionalPropertyTypes forbids assigning `string | undefined` to `string`.
                return [{ originalDate, type: 'deleted', ...(event.id ? { googleEventId: event.id } : {}) }];
            }

            return buildModifiedException(event as RawGCalEvent & { originalStartTime?: { dateTime?: string | null } | null }, originalDate, masterContent);
        });
    }

    /**
     * Returns the authenticated Google account's primary email via `oauth2.userinfo.get`. Result is
     * cached on the instance so repeated RSVP pushes within one request don't issue extra userinfo
     * round-trips. Throws if Google omits the email — the RSVP path can't proceed without it.
     */
    async getMyEmail(): Promise<string> {
        if (this.myEmail !== undefined) {
            return this.myEmail;
        }
        const { data } = await google.oauth2({ version: 'v2', auth: this.auth }).userinfo.get();
        if (!data.email) {
            throw new Error('Google userinfo did not return an email for the authenticated account');
        }
        this.myEmail = data.email;
        return data.email;
    }

    async patchEventAttendees(calendarId: string, eventId: string, attendees: GCalAttendee[], options?: { sendUpdates?: 'all' | 'none' }): Promise<void> {
        const cal = google.calendar({ version: 'v3', auth: this.auth });
        // Patch (not update) so only the attendees array is sent — the rest of the event body is preserved.
        // sendUpdates defaults to 'none' to match the rest of the provider; the RSVP endpoint passes 'all'
        // explicitly so the organizer sees the response status change.
        await cal.events.patch({
            calendarId,
            eventId,
            requestBody: { attendees },
            sendUpdates: options?.sendUpdates ?? 'none',
        });
    }
}

/**
 * Detects time-move and/or content changes on a non-cancelled instance compared to the master.
 * Emits per-instance overrides for the GCal-owned set (see `GCAL_OWNED_ROUTINE_KEYS`) only when the
 * instance value diverges from the master — preserving RFC 5545 inheritance so a routine with a
 * master attendee list and a date-only override still inherits attendees from the master.
 *
 * Exported for unit testing — internal callers still go through `getExceptions`.
 */
export function buildModifiedException(
    event: RawGCalEvent & { originalStartTime?: { dateTime?: string | null } | null },
    originalDate: string,
    masterContent?: MasterContent,
): GCalException[] {
    const startDateTime = event.start?.dateTime ?? null;
    const originalDateTime = event.originalStartTime?.dateTime ?? null;
    const timeMoved = Boolean(startDateTime && originalDateTime && startDateTime !== originalDateTime);

    const instanceTitle = event.summary ?? '';
    const instanceDesc = event.description ?? '';
    const titleChanged = masterContent ? instanceTitle !== masterContent.title : false;
    const descChanged = masterContent ? instanceDesc !== masterContent.description : false;

    const instanceOrganizer = toPerson(event.organizer);
    const instanceCreator = toPerson(event.creator);
    const instanceAttendees = toAttendees(event.attendees);
    const instanceEventType = event.eventType ? (event.eventType as GCalEventType) : undefined;
    const instanceMeetingLink = extractMeetingLink(event);
    const instanceLocation = event.location ?? undefined;
    const instanceHtmlLink = event.htmlLink ?? undefined;

    const organizerChanged = masterContent ? !shallowPersonEqual(instanceOrganizer, masterContent.organizer) : false;
    const creatorChanged = masterContent ? !shallowPersonEqual(instanceCreator, masterContent.creator) : false;
    const attendeesChanged = masterContent ? !attendeesEqual(instanceAttendees, masterContent.attendees) : false;
    const eventTypeChanged = masterContent ? instanceEventType !== masterContent.eventType : false;
    const meetingLinkChanged = masterContent ? instanceMeetingLink !== masterContent.meetingLink : false;
    const locationChanged = masterContent ? instanceLocation !== masterContent.location : false;
    const htmlLinkChanged = masterContent ? instanceHtmlLink !== masterContent.htmlLink : false;

    if (
        !timeMoved &&
        !titleChanged &&
        !descChanged &&
        !organizerChanged &&
        !creatorChanged &&
        !attendeesChanged &&
        !eventTypeChanged &&
        !meetingLinkChanged &&
        !locationChanged &&
        !htmlLinkChanged
    ) {
        return [];
    }

    return [
        {
            originalDate,
            type: 'modified',
            ...(timeMoved && startDateTime ? { newTimeStart: startDateTime } : {}),
            ...(timeMoved && event.end?.dateTime ? { newTimeEnd: event.end.dateTime } : {}),
            ...(titleChanged ? { title: instanceTitle } : {}),
            ...(descChanged ? { notes: instanceDesc } : {}),
            ...(organizerChanged && instanceOrganizer ? { organizer: instanceOrganizer } : {}),
            ...(creatorChanged && instanceCreator ? { creator: instanceCreator } : {}),
            ...(attendeesChanged && instanceAttendees ? { attendees: instanceAttendees } : {}),
            ...(eventTypeChanged && instanceEventType ? { eventType: instanceEventType } : {}),
            ...(meetingLinkChanged && instanceMeetingLink ? { meetingLink: instanceMeetingLink } : {}),
            ...(locationChanged && instanceLocation ? { location: instanceLocation } : {}),
            ...(htmlLinkChanged && instanceHtmlLink ? { htmlLink: instanceHtmlLink } : {}),
            ...(event.id ? { googleEventId: event.id } : {}),
        },
    ];
}

/** Stable equality for `GCalPerson | undefined` — compares the only persisted keys. */
function shallowPersonEqual(a: GCalPerson | undefined, b: GCalPerson | undefined): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.email === b.email && a.displayName === b.displayName && Boolean(a.self) === Boolean(b.self);
}

/**
 * Stable equality for attendee arrays. Sorts by email and compares projected key sets so callers
 * that happen to mint attendees in a different key order (e.g. `{email, responseStatus}` vs
 * `{responseStatus, email}`) or with absent-vs-`false` boolean flags still compare equal. Exported
 * for reuse by the pushback divergence gate (which compares routine master ↔ item snapshot).
 */
export function attendeesEqual(a: GCalAttendee[] | undefined, b: GCalAttendee[] | undefined): boolean {
    if (a === b) return true;
    const left = a ?? [];
    const right = b ?? [];
    if (left.length !== right.length) return false;
    const project = (att: GCalAttendee) => ({
        email: att.email.toLowerCase(),
        responseStatus: att.responseStatus,
        displayName: att.displayName,
        self: Boolean(att.self),
        organizer: Boolean(att.organizer),
        optional: Boolean(att.optional),
    });
    const sortByEmail = (xs: GCalAttendee[]) => [...xs].sort((x, y) => x.email.toLowerCase().localeCompare(y.email.toLowerCase()));
    const leftCanonical = sortByEmail(left).map(project);
    const rightCanonical = sortByEmail(right).map(project);
    return JSON.stringify(leftCanonical) === JSON.stringify(rightCanonical);
}
