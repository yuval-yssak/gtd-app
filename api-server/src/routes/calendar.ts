import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import dayjs from 'dayjs';
import timezone from 'dayjs/plugin/timezone.js';
import utc from 'dayjs/plugin/utc.js';

dayjs.extend(utc);
dayjs.extend(timezone);

import { google } from 'googleapis';
import { type Context, Hono } from 'hono';
import type { Filter } from 'mongodb';
import { requireCronSecret } from '../auth/cronSecret.js';
import { authenticateRequest } from '../auth/middleware.js';
import type { CalendarProvider, EventSyncResult, GCalEvent, GCalException } from '../calendarProviders/CalendarProvider.js';
import { SyncTokenInvalidError } from '../calendarProviders/CalendarProvider.js';
import { buildDeterministicGCalId, GoogleCalendarProvider, isInvalidGrantError } from '../calendarProviders/GoogleCalendarProvider.js';
import { clientUrl } from '../config.js';
import calendarIntegrationsDAO from '../dataAccess/calendarIntegrationsDAO.js';
import calendarSyncConfigsDAO from '../dataAccess/calendarSyncConfigsDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import { withAuthFailureHandling } from '../lib/calendarAuthEscalation.js';
import { integrationStatus } from '../lib/calendarIntegrationStatus.js';
import { propagateRoutineNotesToItems } from '../lib/calendarItemNotes.js';
import {
    ensureTimeZone,
    handleItemPush,
    maybePushToGCal,
    type PushContext,
    type PushOutcome,
    pushItemToGCalWithContext,
    pushRoutineDeletion,
    pushRoutineToGCalWithContext,
    recordedOpsOf,
    runMissedPushSweep,
    runRoutineSeriesSweep,
    surfacePushFailure,
} from '../lib/calendarPushback.js';
import { withSyncLock } from '../lib/calendarSyncLock.js';
import { resolveDeviceAccount } from '../lib/deviceAccount.js';
import { DONE_PREFIX, stripDoneMarker } from '../lib/doneMarker.js';
import { revokeGoogleGrant } from '../lib/googleTokenRevoke.js';
import { toInstant } from '../lib/isoInstant.js';
import { htmlToMarkdown, markdownToHtml } from '../lib/markdownHtml.js';
import { isDuplicateKeyError } from '../lib/mongoErrors.js';
import { rowChangeBetween, type StampedChange, type StampedWrite, stampedUpdatePipeline, writeManyStamped, writeStamped } from '../lib/monotonicStamp.js';
import { localNotesAnchor } from '../lib/notesAnchor.js';
import { recordOperation } from '../lib/operationHelpers.js';
import { exceptionsWithinSeries, withoutExceptionsPastSeriesEnd } from '../lib/routineExceptionPrune.js';
import { type RoutineException, rebaseRoutineExceptions } from '../lib/routineExceptionRebase.js';
import {
    buildCalendarInstanceEventId,
    normalizeMasterEventId,
    propagateRoutineTitleToItems,
    regenerateFutureRoutineItems,
    routineGeneratesOccurrenceOnDate,
} from '../lib/routineItemRegeneration.js';
import { addUntilToRrule } from '../lib/routineSplitUtils.js';
import { extractUntilFromRrule } from '../lib/rruleHelpers.js';
import { applyRsvpToAttendees, resolveSyncConfigForItem } from '../lib/rsvpHelpers.js';
import { publishRsvpWrite } from '../lib/rsvpReplay.js';
import { rowForDevice } from '../lib/serverOnlyFields.js';
import { SharedRuns } from '../lib/sharedRuns.js';
import { type ChainProvider, type ChainTerminal, type RoutineChainResolver, resolveSplitChainTerminal } from '../lib/splitChainResolution.js';
import { notifyUserViaSse } from '../lib/sseConnections.js';
import { stableStringify } from '../lib/stableStringify.js';
import { hasAtLeastOne, type NonEmptyArray } from '../lib/typeUtils.js';
import { renewAllExpiring } from '../lib/webhookRenewal.js';
import { notifyViaWebPush } from '../lib/webPush.js';
import { auth } from '../loaders/mainLoader.js';
import type { AuthVariables } from '../types/authTypes.js';
import {
    type CalendarIntegrationInterface,
    type CalendarSyncConfigInterface,
    GCAL_OWNED_ITEM_KEYS,
    GCAL_OWNED_ROUTINE_KEYS,
    type GCalAttendee,
    type GCalEventType,
    type GCalPerson,
    type GCalResponseStatus,
    type ItemInterface,
    type OperationInterface,
    type RoutineInterface,
    type RoutineItemTemplate,
} from '../types/entities.js';

type UnlinkAction = 'keepLinkedEntities' | 'removeLinkedEntities';

/** Parses the disconnect-action query string into a typed UnlinkAction. Defaults to keepLinkedEntities when omitted; rejects unknown values. */
function parseUnlinkAction(raw: string | undefined): UnlinkAction | null {
    if (raw === undefined) {
        return 'keepLinkedEntities';
    }
    if (raw === 'keepLinkedEntities' || raw === 'removeLinkedEntities') {
        return raw;
    }
    return null;
}
export type SyncContext = { userId: string; now: string; ops: OperationInterface[]; timeZone?: string };
type RoutineSyncCtx = { userId: string; since: string; now: string; calendarId: string; ops: OperationInterface[]; timeZone?: string };
type UnlinkSideEffectCtx = { userId: string; now: string; accountEmail?: string };
/** Groups the integration + sync config identity needed by import/upsert functions. */
export type CalendarSource = { integration: CalendarIntegrationInterface; config: CalendarSyncConfigInterface };
// Discriminated union to distinguish network failures from missing-token responses in the OAuth flow.
// `grantedScopes` rides along on success when Google's response carried `tokens.scope` (every fresh
// consent emits it). Absent → legacy/permissive at downstream call sites.
type OAuthTokenResult =
    | { ok: true; accessToken: string; refreshToken: string; expiryDate: number | null | undefined; grantedScopes?: string[] }
    | { ok: false; reason: 'exchange_failed' | 'missing_tokens' };

// ISO date string pattern — used to validate originalDate before building MongoDB queries.
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// 5 seconds is enough for the push→GCal→webhook roundtrip (< 2s typical). Kept short
// because `lastSyncedNotes` provides a second layer of protection: even if an echo leaks
// through, `resolveInboundNotes` will detect the description hasn't actually changed.
const ECHO_WINDOW_SECONDS = 5;

/** Returns true if the GCal event's `updated` timestamp falls within the echo window of a recent app push. */
function isOwnEcho(lastPushedTs: string, eventUpdated: string): boolean {
    return Math.abs(dayjs(eventUpdated).diff(dayjs(lastPushedTs), 'second')) < ECHO_WINDOW_SECONDS;
}

// Grace period that shields the full-sync reconciliation sweep from a create/update still
// propagating to GCal's list index. An item just pushed to GCal can be absent from a full-sync
// response for several seconds before Google indexes it; trashing it then would be a false
// positive. A real deletion simply heals on the next full sync after the grace window, so erring
// long here is safe — the cost of a wrong trash (losing a live item) dwarfs one sync of latency.
const RECONCILE_GRACE_SECONDS = 120;

/** True if the item was created/pushed so recently that its GCal event may not be in the snapshot yet. */
function isRecentlyTouchedForReconcile(item: ItemInterface, now: string): boolean {
    const lastTouch = item.lastPushedToGCalTs ?? item.updatedTs;
    return Boolean(lastTouch) && dayjs(now).diff(dayjs(lastTouch), 'second') < RECONCILE_GRACE_SECONDS;
}

/**
 * True when an event id carries a recurring-series INSTANCE suffix (`_<YYYYMMDD>` all-day or
 * `_<YYYYMMDDTHHMMSSZ>` timed) — the form GCal returns for individual occurrences. Such an id is
 * never returned by `listEventsFull` (master-only), so the reconciliation sweep must not judge it
 * "vanished". Mirrors the suffix `buildCalendarInstanceEventId` produces.
 */
function isInstanceFormEventId(eventId: string): boolean {
    return /_\d{8}(T\d{6}Z)?$/.test(eventId);
}

/** Start of today (00:00) in the given IANA timezone, returned as ISO. */
function startOfTodayInTz(nowIso: string, timeZone: string): string {
    // Re-parse the local date as midnight in the zone: `tz().startOf('day')` keeps now's UTC offset, which is
    // an hour off on a DST-transition day (midnight and now sit on different sides of the shift).
    return dayjs.tz(dayjs(nowIso).tz(timeZone).format('YYYY-MM-DD'), timeZone).toISOString();
}

/** Returns true if the event ended strictly before `cutoffIso`. */
function isPastEvent(event: { timeEnd: string }, cutoffIso: string): boolean {
    return dayjs(event.timeEnd).isBefore(dayjs(cutoffIso));
}

const calendarRoutes = new Hono<{ Variables: AuthVariables }>();

/**
 * If the integration is `'revoked'`, returns the JSON body for an HTTP 410 Gone response so the
 * client can clear its local sync state and show a reconnect banner. Returns `null` for `'active'`
 * and `'suspended'` — suspended integrations still attempt the operation (24h hasn't elapsed yet);
 * the call-site `withAuthFailureHandling` handles re-escalation if Google still rejects the refresh.
 *
 * Client contract: any 410 + `{ error: 'integration_revoked' }` from a calendar endpoint means
 * "show reconnect banner, hide calendar UI."
 */
function revokedIntegrationBody(integration: CalendarIntegrationInterface) {
    if (integrationStatus(integration) !== 'revoked') {
        return null;
    }
    return {
        error: 'integration_revoked' as const,
        integrationId: integration._id,
        ...(integration.suspendedAt ? { suspendedAt: integration.suspendedAt } : {}),
        ...(integration.revokedAt ? { revokedAt: integration.revokedAt } : {}),
    };
}

/**
 * Error codes for failures that are not the caller's fault, sent with 503 (never 502 — see root
 * CLAUDE.md: the Cloudflare proxy swaps an origin 502/504 for an HTML page). `google_calendar_unavailable`
 * when the failing call was Google's; `calendar_sync_failed` for the sync catch-all, which also catches
 * our own errors (Mongo, bugs) and so must not blame Google.
 */
const GOOGLE_CALENDAR_UNAVAILABLE = 'google_calendar_unavailable';
const CALENDAR_SYNC_FAILED = 'calendar_sync_failed';

// ── OAuth ─────────────────────────────────────────────────────────────────────

function buildOAuthClient() {
    return new google.auth.OAuth2(
        process.env.GOOGLE_OAUTH_APP_CLIENT_ID,
        process.env.GOOGLE_OAUTH_APP_CLIENT_SECRET,
        `${process.env.BETTER_AUTH_URL ?? 'http://localhost:4000'}/calendar/auth/google/callback`,
    );
}

function authSecret(): string {
    return process.env.BETTER_AUTH_SECRET ?? 'dev_better_auth_secret_change_in_production';
}

interface OAuthStatePayload {
    /**
     * The active-session user id at /auth/google time. Retained for CSRF/audit context and HMAC
     * binding, but NOT used to choose the integration owner — the callback resolves the owner from
     * the authorized Google email against the device's signed-in sessions instead, so a drifted
     * active-session cookie can't attach the integration to the wrong account.
     */
    userId: string;
    /** Email of the Google account the user expects to authorize. The callback requires the authorized email to match it. */
    loginHint?: string;
    /** Caller-supplied hint for what the user came here to do. `'rsvp'` triggers a popup-close redirect target. */
    intent?: 'rsvp';
}

/** Signs a state payload with HMAC-SHA256 to prevent CSRF / userId injection in the OAuth callback. */
function signState(payload: OAuthStatePayload): string {
    const serialized = JSON.stringify(payload);
    const sig = createHmac('sha256', authSecret()).update(serialized).digest('hex');
    return Buffer.from(JSON.stringify({ payload: serialized, sig })).toString('base64url');
}

/**
 * Parses and base64url-decodes the outer state envelope.
 * Wrapped in its own function so verifyState can use const — JSON.parse throws on invalid input.
 */
function parseStateEnvelope(stateParam: string): { payload: string; sig: string } {
    try {
        return JSON.parse(Buffer.from(stateParam, 'base64url').toString('utf8')) as { payload: string; sig: string };
    } catch {
        throw new Error('Malformed state parameter');
    }
}

/** Verifies the HMAC signature and extracts the state payload. Throws if the signature is invalid. */
function verifyState(stateParam: string): OAuthStatePayload {
    // JSON.parse is wrapped in parseStateEnvelope — a non-JSON or non-base64url value would
    // otherwise produce an uncaught SyntaxError that Hono turns into a 500 instead of a 400.
    const { payload, sig } = parseStateEnvelope(stateParam);
    const expected = createHmac('sha256', authSecret()).update(payload).digest('hex');
    // timingSafeEqual prevents timing attacks that could leak the expected HMAC byte-by-byte.
    const sigBuf = Buffer.from(sig, 'hex');
    const expectedBuf = Buffer.from(expected, 'hex');
    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
        throw new Error('Invalid state signature');
    }
    try {
        return JSON.parse(payload) as OAuthStatePayload;
    } catch {
        throw new Error('Malformed state payload');
    }
}

/**
 * Exchanges an OAuth authorization code for tokens.
 * Returns a discriminated union so callers can map each failure mode to the right HTTP response
 * without wrapping a second try/catch around the call.
 */
/** Wraps verifyState so the OAuth callback can use const — verifyState throws, which would require a let across a try/catch. */
function tryVerifyState(stateParam: string): OAuthStatePayload | null {
    try {
        return verifyState(stateParam);
    } catch {
        return null;
    }
}

async function tryExchangeOAuthTokens(oauth2: ReturnType<typeof buildOAuthClient>, code: string): Promise<OAuthTokenResult> {
    try {
        const { tokens } = await oauth2.getToken(code);
        if (!tokens.access_token || !tokens.refresh_token) {
            return { ok: false, reason: 'missing_tokens' };
        }
        // Google returns `tokens.scope` as a space-separated string when the consent screen produced
        // a new grant. Absent on some refresh paths; the callback leaves grantedScopes undefined in
        // that case (treated as permissive — legacy integrations).
        const grantedScopes = parseGrantedScopes(tokens.scope);
        return {
            ok: true,
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token,
            expiryDate: tokens.expiry_date,
            ...(grantedScopes ? { grantedScopes } : {}),
        };
    } catch {
        return { ok: false, reason: 'exchange_failed' };
    }
}

/** Splits Google's space-separated `scope` string into a typed array; returns undefined when absent. */
function parseGrantedScopes(scope: string | null | undefined): string[] | undefined {
    if (typeof scope !== 'string' || scope.trim() === '') {
        return undefined;
    }
    return scope.split(/\s+/).filter((s) => s.length > 0);
}

calendarRoutes.get('/auth/google', authenticateRequest, (c) => {
    const oauth2 = buildOAuthClient();
    const userId = c.get('session').user.id;

    // login_hint pre-selects an account in Google's picker. The callback verifies the authorized
    // account email matches the hint and attaches the integration to whichever signed-in account
    // owns that Google identity — preventing a user from accidentally authorizing an unrelated
    // Google identity, and tolerating drift between the app's active account and the API-origin cookie.
    const rawHint = c.req.query('login_hint');
    const loginHint = typeof rawHint === 'string' && rawHint.trim() !== '' ? rawHint.trim() : undefined;
    // `intent=rsvp` rides through state so the callback can route to the popup-close finalizer
    // page (versus the normal /settings landing) when an RSVP re-consent popup completes.
    const intent = c.req.query('intent') === 'rsvp' ? ('rsvp' as const) : undefined;

    // state is HMAC-signed so the callback can verify it wasn't tampered with.
    // userinfo.email is required so the callback can verify the authorized account matches
    // the login_hint + active session (mismatch protection); without this scope, the resulting
    // access token can't call /oauth2/v2/userinfo and the connect flow always rejects.
    const url = oauth2.generateAuthUrl({
        access_type: 'offline', // request refresh token
        // `select_account` forces Google's account chooser even when a Google session is already
        // signed in — without it, connecting a SECOND account silently reuses the first signed-in
        // identity, so the callback's email-mismatch guard rejects the connect ("authorized account
        // didn't match the one you selected"). `consent` is kept so we still always get a refresh token.
        prompt: 'select_account consent',
        scope: [...REQUIRED_CALENDAR_SCOPES, USERINFO_EMAIL_SCOPE],
        state: signState({ userId, ...(loginHint ? { loginHint } : {}), ...(intent ? { intent } : {}) }),
        ...(loginHint ? { login_hint: loginHint } : {}),
    });

    return c.redirect(url);
});

/**
 * The granular consent trio every connect must grant — narrower than the legacy full `auth/calendar`
 * (every API call the app makes is events-level, audited 2026-09-26, except the picker's
 * calendarList.list and the timeZone calendars.get), so the grant screen is less alarming and the
 * Google verification review lighter.
 */
const REQUIRED_CALENDAR_SCOPES = [
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
    'https://www.googleapis.com/auth/calendar.calendars.readonly',
] as const;
/** Required so the callback can verify the authorized account matches the selected one. */
const USERINFO_EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';
/** Legacy full read/write scope — consents from before 2026-09-27 carry it and cover the trio above. */
const FULL_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar';

/**
 * Google's granular consent screen lets the user untick individual scopes. A partial grant must not
 * be persisted: the integration would look healthy (picker works) and then 403 on its first events
 * call — categorised terminal, so every push lands in the SyncIssuesPanel as Dismiss-only instead of
 * a reconnect prompt. Absent scopes ⇒ legacy token response shape, which was full-scope in practice.
 */
function grantCoversRequiredScopes(granted: string[] | undefined) {
    if (!granted) {
        return true;
    }
    return granted.includes(FULL_CALENDAR_SCOPE) || REQUIRED_CALENDAR_SCOPES.every((scope) => granted.includes(scope));
}

calendarRoutes.get('/auth/google/callback', async (c) => {
    const code = c.req.query('code');
    const stateParam = c.req.query('state');
    if (!code || !stateParam) {
        return c.text('Missing code or state', 400);
    }

    const state = tryVerifyState(stateParam);
    if (!state) {
        return c.text('Invalid state parameter', 400);
    }
    // `state.userId` (the cookie-derived id at /auth/google time) is intentionally NOT read here:
    // the integration owner is resolved from the authorized Google email instead, so a drifted
    // active-session cookie can't attach the integration to the wrong signed-in account.
    const { loginHint, intent } = state;

    const oauth2 = buildOAuthClient();
    const tokenResult = await tryExchangeOAuthTokens(oauth2, code);
    if (!tokenResult.ok) {
        return tokenResult.reason === 'missing_tokens'
            ? c.text('OAuth did not return required tokens', 400)
            : c.text('Failed to exchange OAuth code for tokens', 503);
    }
    const { accessToken, refreshToken, expiryDate, grantedScopes } = tokenResult;

    // Verify the user actually authorized the account they targeted, then attach the integration to
    // the GTD account that OWNS that Google identity — NOT the state's `userId` (which is stamped
    // from the ambient active-session cookie at /auth/google time and can point at a different
    // signed-in account when the app's active account and the API-origin session cookie have drifted;
    // that drift was the "switches me back to my work account" mismatch). We resolve the owner by
    // matching the authorized Google email against the device's signed-in sessions, so the integration
    // lands on the right account regardless of which session the cookie happened to point at.
    oauth2.setCredentials({ access_token: accessToken, refresh_token: refreshToken });
    const authorizedEmail = await tryFetchAuthorizedEmail(oauth2);
    const ownerUserId = await resolveOwnerUserIdForAuthorizedEmail(c.req.raw.headers, authorizedEmail);
    if (!authorizedConnectIsValid(authorizedEmail, loginHint, ownerUserId)) {
        await oauth2.revokeToken(accessToken).catch(() => {});
        if (intent === 'rsvp') {
            return renderPopupCloser(c, { ok: false, reason: 'mismatch' });
        }
        return c.redirect(`${clientUrl}/settings?calendarConnectError=mismatch`);
    }

    // Reject partial grants: nothing is persisted and the user is sent back to retry. Deliberately
    // NO revokeToken here (unlike the mismatch path, where the wrong account authorized): revoking
    // wipes the app's whole grant for this Google account, which would kill the refresh token of an
    // already-working integration when the user re-consents over it and unticks a box. The partial
    // token is simply dropped; `prompt: consent` on retry re-asks for everything anyway.
    if (!grantCoversRequiredScopes(grantedScopes)) {
        if (intent === 'rsvp') {
            return renderPopupCloser(c, { ok: false, reason: 'scope_missing' });
        }
        return c.redirect(`${clientUrl}/settings?calendarConnectError=scope_missing`);
    }

    const now = dayjs().toISOString();
    const integration: CalendarIntegrationInterface = {
        _id: randomUUID(),
        user: ownerUserId,
        provider: 'google',
        accessToken,
        refreshToken,
        tokenExpiry: expiryDate ? dayjs(expiryDate).toISOString() : dayjs().add(1, 'hour').toISOString(),
        // calendarId intentionally omitted — per-calendar state lives on CalendarSyncConfigInterface.
        // The client picks one or more calendars via ChooseCalendarDialog after this redirect.
        createdTs: now,
        updatedTs: now,
        // Reconnect overwrites prior grantedScopes verbatim (no union with the existing list) so a
        // narrowed re-consent is reflected accurately. Absent ⇒ legacy/permissive downstream.
        ...(grantedScopes ? { grantedScopes } : {}),
        // Persist the authorized account (lowercased) so reconcileLastKnownMarkers can tell a same-account
        // reconnect from a different-account one. authorizedConnectIsValid above guarantees it's non-null.
        ...(authorizedEmail ? { accountEmail: authorizedEmail.toLowerCase() } : {}),
    };

    // Use the PERSISTED id (the surviving row's _id on reconnect), not the phantom randomUUID above —
    // the redirect carries it so the client's calendar picker targets a row that actually exists.
    const persistedIntegrationId = await calendarIntegrationsDAO.upsertEncrypted(integration);
    // Reconnect repair pass: reconcile lastKnown* markers against the just-persisted integration.
    // Same-account reconnect → rewrite the markers' (stale, since-deleted) integration id to the live
    // one so the inbound strong-key relink still fires; cross-account → wipe true orphans. Critically,
    // this must NOT blanket-wipe on a same-account reconnect — wiping the marker re-opens the duplicate
    // push that creates a `gtd*` clone master alongside the real one. Runs on every OAuth completion,
    // scoped to `ownerUserId` (the resolved Google-identity owner), matching the integration above.
    await reconcileLastKnownMarkers(ownerUserId);

    // intent=rsvp branch: the OAuth ran in a popup launched by MeetingDetails. Serve a tiny HTML
    // page that posts a message to window.opener and closes itself — saves the parent a 500ms poll
    // and gives a clean visual "popup vanishes on success" UX.
    if (intent === 'rsvp') {
        return renderPopupCloser(c, { ok: true });
    }

    // Redirect back to client settings page so the user sees the new integration. The integration id
    // rides along so the picker opens against the persisted row, not whichever row a stale resource
    // cache happened to hold (the disconnect/reconnect 404 race).
    return c.redirect(`${clientUrl}/settings?calendarConnected=${encodeURIComponent(persistedIntegrationId)}`);
});

/**
 * Renders a minimal HTML page that posts an rsvp-reconsent result to the parent window via
 * postMessage, then closes itself. Same-origin restrictions don't apply to postMessage; the parent
 * filters on the message shape + the API origin to authenticate the message.
 */
function renderPopupCloser(c: Context, result: { ok: true } | { ok: false; reason: string }) {
    const payload = JSON.stringify({ type: 'gtd-rsvp-reconsent', ...result });
    // Target origin '*' is acceptable here because the payload contains no secrets — the parent
    // re-fetches /calendar/integrations over its authenticated session to learn the actual scope state.
    const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>RSVP reconnect</title></head>
<body><script>
try { if (window.opener) { window.opener.postMessage(${payload}, '*'); } } catch (e) {}
setTimeout(() => window.close(), 100);
</script><p>You can close this window.</p></body></html>`;
    return c.html(html);
}

/**
 * Reconciles `lastKnown*` calendar markers on items and routines after an OAuth completion. A marker
 * is set by disconnect-with-keep ($rename of `calendarEventId → lastKnownCalendarEventId`) and is what
 * the pushback duplicate-suppression guard reads to skip an outbound push until the entity is relinked
 * (by the inbound strong-key restore, or actively by `relinkStrandedMarkers`).
 *
 * **Same-account reconnect.** Disconnect HARD-DELETES the integration row, so reconnect mints a NEW
 * integration `_id` (`upsertEncrypted` inserts, since the old `(user, provider)` row is gone). The
 * marker's `lastKnownCalendarIntegrationId` therefore points at the now-dead old id. We must NOT wipe
 * it — wiping destroys the guard, and the next outbound backfill then pushes the routine as a fresh
 * `gtd*` clone master ALONGSIDE the real master that still lives on Google (the duplicate-event bug).
 * Instead we REWRITE the marker's integration id to the live integration so both relink paths (inbound
 * strong-key restore and the active sweep) recognize it. `(user, provider)` is unique, so there is at
 * most one live Google integration to rewrite to. `lastKnownCalendarEventId` is preserved — it's the
 * real master id the relink matches.
 *
 * **Cross-account markers are deliberately left untouched.** When the marker's origin account differs
 * from the connected one (or is unknown/legacy), the app has no credentials for the calendar that owns
 * the original events — relinking is impossible and wiping would be irreversible: it re-arms the
 * outbound backfill (minting clone events on the NEW account's calendar) and permanently severs the
 * original events, so a later reconnect of the origin account could no longer relink. Leaving the
 * marker intact keeps those entities unlinked-and-unpushed until their own account returns, at which
 * point the same-account paths above heal them. (Explicit product decision — "leave unlinked" — over
 * the previous wipe-and-repush behavior.)
 */
async function reconcileLastKnownMarkers(userId: string): Promise<void> {
    const liveIntegrations = await calendarIntegrationsDAO.findArray({ user: userId });
    const liveGoogleIntegration = liveIntegrations.find((i) => i.provider === 'google');
    const liveEmail = liveGoogleIntegration?.accountEmail?.toLowerCase();
    const liveIds = liveIntegrations.map((i) => i._id);

    // Rewrite only fires when we have a live Google integration with a known email to match against.
    if (liveGoogleIntegration && liveEmail) {
        const sameAccountFilter: StaleMarkerFilter = {
            user: userId,
            lastKnownCalendarIntegrationId: { $exists: true, $nin: liveIds },
            lastKnownCalendarAccountEmail: liveEmail,
        };
        await rewriteMarkersToLiveIntegration(userId, sameAccountFilter, liveGoogleIntegration._id);
    }
}

/** The stale-marker filter shape — identical fields on items and routines, so it types as both. */
type StaleMarkerFilter = {
    user: string;
    lastKnownCalendarIntegrationId: { $exists: true; $nin: string[] };
    lastKnownCalendarAccountEmail?: string | { $ne: string };
};

/**
 * Same-account reconnect: repoint stale markers at the live integration's id so the strong-key relink
 * still matches on the next inbound pull. Preserves `lastKnownCalendarEventId` (the real master id)
 * and `calendarInstanceEventId` (still valid — same master). Records ops so peers converge.
 */
async function rewriteMarkersToLiveIntegration(userId: string, filter: StaleMarkerFilter, liveIntegrationId: string): Promise<void> {
    const [staleItems, staleRoutines] = await Promise.all([itemsDAO.findArray(filter), routinesDAO.findArray(filter)]);
    if (!hasAtLeastOne(staleItems) && !hasAtLeastOne(staleRoutines)) {
        return;
    }
    const repoint: StampedChange<CalendarLinkedRow> = { set: { lastKnownCalendarIntegrationId: liveIntegrationId }, clock: dayjs().toISOString() };
    await Promise.all([
        itemsDAO.updateMany(filter, stampedUpdatePipeline(repoint, itemsDAO)),
        routinesDAO.updateMany(filter, stampedUpdatePipeline(repoint, routinesDAO)),
    ]);
    await recordRepairOpsForOrphans(userId, staleItems, staleRoutines);
}

/**
 * Re-fetches each repaired entity and records an `update` op so the operations log advertises the
 * cleared markers to every other device for this user. Uses post-wipe snapshots so the op carries
 * the correct (no-marker) state — recording the pre-wipe snapshot would propagate the stale data.
 */
async function recordRepairOpsForOrphans(userId: string, orphanItems: ItemInterface[], orphanRoutines: RoutineInterface[]): Promise<void> {
    const now = dayjs().toISOString();
    // Dedupe by _id — the caller may pass an item twice (once for its own lastKnown* marker,
    // once because its routine's instance id was wiped). Recording two ops would double-bump
    // updatedTs and confuse last-write-wins.
    const seen = new Set<string>();
    const itemOpPromises = orphanItems.flatMap((item) => {
        if (!item._id || seen.has(item._id)) {
            return [];
        }
        seen.add(item._id);
        return [recordRepairOp(userId, 'item', item._id, now)];
    });
    const routineOpPromises = orphanRoutines.map((routine) => recordRepairOp(userId, 'routine', routine._id, now));
    await Promise.all([...itemOpPromises, ...routineOpPromises]);
}

async function recordRepairOp(userId: string, entityType: 'item' | 'routine', entityId: string, now: string): Promise<void> {
    const dao = entityType === 'item' ? itemsDAO : routinesDAO;
    const fresh = await dao.findByOwnerAndId(entityId, userId);
    if (!fresh) {
        return;
    }
    await recordOperation(userId, { entityType, entityId, snapshot: fresh, opType: 'update', now });
}

/** Reads the authorized account email from Google's userinfo endpoint. Returns null on any error. */
async function tryFetchAuthorizedEmail(oauth2: ReturnType<typeof buildOAuthClient>): Promise<string | null> {
    try {
        const { data } = await google.oauth2({ auth: oauth2, version: 'v2' }).userinfo.get();
        return typeof data.email === 'string' ? data.email : null;
    } catch (err) {
        console.error('[calendar] failed to fetch authorized userinfo:', err);
        return null;
    }
}

/**
 * Resolves which GTD account should OWN a calendar integration for the just-authorized Google
 * identity. Matches `authorizedEmail` (case-insensitive) against every account signed in on this
 * device and returns that account's userId — this is the fix for the cookie/IDB drift: the owner is
 * derived from the Google identity the user actually authorized, not from whichever session the
 * API-origin cookie happened to point at.
 *
 * The candidate set is the active session (`getSession`, always available from the main session
 * cookie — covers the single-account case) UNION the device's other signed-in sessions
 * (`listDeviceSessions`, set only after "add another account" — covers the multi-account drift case).
 *
 * Returns null when no signed-in account owns the authorized email (or there's no authorized email).
 * The callback treats null as a mismatch and revokes the tokens — the security guard: we only ever
 * attach an integration to an account the user is actually signed in as, never to a Google identity
 * with no corresponding session on this device.
 */
async function resolveOwnerUserIdForAuthorizedEmail(headers: Headers, authorizedEmail: string | null): Promise<string | null> {
    if (!authorizedEmail) {
        return null;
    }
    const candidates = await signedInAccountsForDevice(headers);
    const target = authorizedEmail.toLowerCase();
    return candidates.find((a) => a.email.toLowerCase() === target)?.id ?? null;
}

/**
 * Enumerates every account signed in on this device: the active session plus any additional
 * multi-session accounts, de-duplicated by userId. Each lookup degrades to empty on failure so a
 * transient error in one source still lets the other resolve an owner.
 */
async function signedInAccountsForDevice(headers: Headers): Promise<Array<{ id: string; email: string }>> {
    const [active, deviceSessions] = await Promise.all([tryFetchActiveAccount(headers), tryListDeviceSessions(headers)]);
    const byId = new Map<string, { id: string; email: string }>();
    for (const account of [...(active ? [active] : []), ...deviceSessions]) {
        byId.set(account.id, account);
    }
    return [...byId.values()];
}

/** Resolves the active session's account from the main session cookie; null when there's no active session. */
async function tryFetchActiveAccount(headers: Headers): Promise<{ id: string; email: string } | null> {
    try {
        const session = await auth.api.getSession({ headers });
        return session ? { id: session.user.id, email: session.user.email } : null;
    } catch {
        return null;
    }
}

/** Lists the device's additional signed-in sessions; returns [] on any failure so resolution degrades to the active account. */
async function tryListDeviceSessions(headers: Headers): Promise<Array<{ id: string; email: string }>> {
    try {
        const sessions = await auth.api.listDeviceSessions({ headers });
        return sessions.map((s) => ({ id: s.user.id, email: s.user.email }));
    } catch {
        return [];
    }
}

/**
 * A connect is valid when the authorized Google email matches the login_hint we sent (when present)
 * AND we resolved a GTD owner account for it. `authorizedEmail` is required (we just got it from
 * Google). Requiring `loginHint` to match guards against the user picking a different account in
 * Google's chooser than the one the app intended to connect.
 */
function authorizedConnectIsValid(authorizedEmail: string | null, loginHint: string | undefined, ownerUserId: string | null): ownerUserId is string {
    if (!authorizedEmail || !ownerUserId) {
        return false;
    }
    if (loginHint && authorizedEmail.toLowerCase() !== loginHint.toLowerCase()) {
        return false;
    }
    return true;
}

// ── Provider factory ─────────────────────────────────────────────────────────

/** Creates a GoogleCalendarProvider that persists refreshed tokens back to MongoDB. */
function buildProvider(integration: CalendarIntegrationInterface, userId: string): GoogleCalendarProvider {
    return new GoogleCalendarProvider(integration, (accessToken, refreshToken, expiry) =>
        calendarIntegrationsDAO.updateTokens({ id: integration._id, userId, accessToken, refreshToken, tokenExpiry: expiry }),
    );
}

/** Fetches the timezone from Google and updates the sync config if it changed or was never cached. */
async function refreshTimeZone(config: CalendarSyncConfigInterface, provider: GoogleCalendarProvider): Promise<void> {
    const timeZone = await provider.getCalendarTimeZone(config.calendarId);
    if (timeZone !== config.timeZone) {
        await calendarSyncConfigsDAO.upsertTimeZone(config._id, timeZone);
        // Keep in-memory object in sync with DB so downstream readers see the fresh value.
        (config as { timeZone: string }).timeZone = timeZone;
    }
}

/** Returns the cached timezone for a calendar, or fetches it from Google and caches it on the default sync config. */
async function resolveTimeZoneForIntegration(integrationId: string, provider: GoogleCalendarProvider, calendarId: string): Promise<string> {
    const configs = await calendarSyncConfigsDAO.findEnabledByIntegration(integrationId);
    const config = configs.find((c) => c.calendarId === calendarId) ?? configs.find((c) => c.isDefault);
    if (!config) {
        return provider.getCalendarTimeZone(calendarId);
    }
    return ensureTimeZone(config, provider);
}

/**
 * Resolves the default calendar ID for an integration by reading the default sync config first,
 * falling back to the deprecated `integration.calendarId` for legacy rows.
 * Returns null when neither source has a value (caller should reject the request).
 */
async function resolveDefaultCalendarId(integrationId: string, integration: CalendarIntegrationInterface): Promise<string | null> {
    const configs = await calendarSyncConfigsDAO.findEnabledByIntegration(integrationId);
    const defaultConfig = configs.find((c) => c.isDefault) ?? configs[0];
    return defaultConfig?.calendarId ?? integration.calendarId ?? null;
}

// ── Integration management ────────────────────────────────────────────────────

calendarRoutes.get('/integrations', authenticateRequest, async (c) => {
    const userId = await resolveRequestedAccount(c);
    if (!userId) {
        return c.json({ error: 'session_user_mismatch' }, 412);
    }
    const integrations = await calendarIntegrationsDAO.findByUserDecrypted(userId);
    // Lazy migration: ensure each integration has at least one CalendarSyncConfig.
    // Existing integrations created before multi-calendar support have only a calendarId field
    // but no sync config document — create one transparently on first load.
    await Promise.all(integrations.map((integration) => ensureSyncConfigExists(integration)));
    // Strip sensitive token fields from the response.
    const safe = integrations.map(({ accessToken: _a, refreshToken: _r, ...rest }) => rest);
    return c.json(safe);
});

// ── Aggregated sync configs across all logged-in accounts on this device ─────
//
// Used by the unified calendar picker — the picker needs to show every connected
// integration + sync config for every Better Auth session present on this device,
// not just the active one. Authenticates normally; the multi-session cookie tells
// us which other sessions exist, and we aggregate per-user data from there.
type IntegrationWithConfigs = Omit<CalendarIntegrationInterface, 'accessToken' | 'refreshToken'> & {
    syncConfigs: CalendarSyncConfigInterface[];
};
type AccountSyncConfigsBundle = {
    userId: string;
    accountEmail: string;
    integrations: IntegrationWithConfigs[];
};

/** Strips OAuth tokens from a decrypted integration row before sending to the client. */
function stripIntegrationTokens(integration: CalendarIntegrationInterface): Omit<CalendarIntegrationInterface, 'accessToken' | 'refreshToken'> {
    const { accessToken: _a, refreshToken: _r, ...rest } = integration;
    return rest;
}

/** Fetches one user's integrations + sync configs and pairs them. Used inside the per-session aggregation. */
async function loadIntegrationsWithConfigs(userId: string): Promise<IntegrationWithConfigs[]> {
    const integrations = await calendarIntegrationsDAO.findByUserDecrypted(userId);
    // Lazy migration parity with /integrations — keep behavior consistent across reads.
    await Promise.all(integrations.map((integration) => ensureSyncConfigExists(integration)));
    const allConfigs = await calendarSyncConfigsDAO.findByUser(userId);
    return integrations.map((integration) => ({
        ...stripIntegrationTokens(integration),
        syncConfigs: allConfigs.filter((config) => config.integrationId === integration._id),
    }));
}

calendarRoutes.get('/all-sync-configs', authenticateRequest, async (c) => {
    const sessions = await auth.api.listDeviceSessions({ headers: c.req.raw.headers });
    // De-duplicate by userId — a single user can have multiple sessions on one device
    // (e.g. after a session-revoke + re-auth for the same email). We only want one bundle per user.
    const seen = new Set<string>();
    const bundles = await Promise.all(
        sessions
            .filter((s) => {
                if (seen.has(s.user.id)) {
                    return false;
                }
                seen.add(s.user.id);
                return true;
            })
            .map(
                async (s): Promise<AccountSyncConfigsBundle> => ({
                    userId: s.user.id,
                    accountEmail: s.user.email,
                    integrations: await loadIntegrationsWithConfigs(s.user.id),
                }),
            ),
    );
    return c.json(bundles);
});

/**
 * Disconnect-with-keep orchestrator. Two sibling passes operate on disjoint slices of the docs
 * matched by `baseFilter`:
 *
 *  - `renameCalendarLinkFieldsToLastKnown` — docs WITH `calendarEventId`. Renames all three
 *    `calendar*` fields to their `lastKnown*` counterparts so a later reconnect can do a
 *    strong-key relink. The `calendarEventId: { $exists: true }` predicate also protects an
 *    already-renamed second-disconnect from clobbering a previously-stored
 *    `lastKnownCalendarEventId`.
 *  - `unsetUnpushedCalendarLinkFields` — docs WITHOUT `calendarEventId` (linked at the integration
 *    level but never pushed to GCal yet). Nothing to preserve, but they must still be unlinked so
 *    they don't keep pointing at a now-defunct integration.
 *
 * Both passes share the `$set: { updatedTs }` bump so sync picks up the change.
 */
type CalendarLinkDAO = { COLLECTION_NAME: string; updateMany: (filter: object, update: object) => Promise<unknown> };

/** The calendar-link fields items and routines share — what the disconnect and reconnect writers move. */
type CalendarLinkedRow = Pick<
    ItemInterface,
    | 'updatedTs'
    | 'calendarEventId'
    | 'calendarIntegrationId'
    | 'calendarSyncConfigId'
    | 'lastKnownCalendarEventId'
    | 'lastKnownCalendarIntegrationId'
    | 'lastKnownCalendarSyncConfigId'
    | 'lastKnownCalendarAccountEmail'
>;

async function renameOrUnsetCalendarLinkFields(dao: CalendarLinkDAO, baseFilter: object, now: string, accountEmail?: string): Promise<void> {
    await Promise.all([renameCalendarLinkFieldsToLastKnown(dao, baseFilter, now, accountEmail), unsetUnpushedCalendarLinkFields(dao, baseFilter, now)]);
}

async function renameCalendarLinkFieldsToLastKnown(dao: CalendarLinkDAO, baseFilter: object, now: string, accountEmail?: string): Promise<void> {
    await dao.updateMany(
        { ...baseFilter, calendarEventId: { $exists: true } },
        stampedUpdatePipeline<CalendarLinkedRow>(
            {
                rename: {
                    calendarEventId: 'lastKnownCalendarEventId',
                    calendarIntegrationId: 'lastKnownCalendarIntegrationId',
                    calendarSyncConfigId: 'lastKnownCalendarSyncConfigId',
                },
                // Stamp the origin account so a later reconnect can tell same-account (rewrite markers) from
                // a different-account one (wipe them). Lowercased to match the integration's stored form.
                set: accountEmail ? { lastKnownCalendarAccountEmail: accountEmail.toLowerCase() } : {},
                clock: now,
            },
            dao,
        ),
    );
}

async function unsetUnpushedCalendarLinkFields(dao: CalendarLinkDAO, baseFilter: object, now: string): Promise<void> {
    await dao.updateMany(
        { ...baseFilter, calendarEventId: { $exists: false } },
        stampedUpdatePipeline<CalendarLinkedRow>({ unset: ['calendarIntegrationId', 'calendarSyncConfigId'], clock: now }, dao),
    );
}

/**
 * Handles the `removeLinkedEntities` disconnect path for items:
 * - Items with status 'done' are treated as terminal — they are unlinked (calendar fields cleared)
 *   but kept as 'done', so a later GCal reconnect will not resurrect them as live calendar items.
 * - All other linked items are trashed.
 * Records ops for cross-device convergence. Never touches GCal.
 */
async function trashItemsForIntegration(userId: string, integrationId: string, now: string): Promise<void> {
    const linked = await itemsDAO.findArray({ user: userId, calendarIntegrationId: integrationId });
    if (!hasAtLeastOne(linked)) {
        return;
    }
    const openIds = linked
        .filter((item) => item.status !== 'done')
        .map((item) => item._id)
        .filter((id): id is string => Boolean(id));
    const doneIds = linked
        .filter((item) => item.status === 'done')
        .map((item) => item._id)
        .filter((id): id is string => Boolean(id));

    if (hasAtLeastOne(openIds)) {
        // Free `calendarInstanceEventId` on trash so a reconnect re-import can regenerate these
        // occurrences — a trashed item otherwise keeps reserving its id on the presence-partial
        // unique index, silently E11000-blocking the new routine's inserts (→ invisible series).
        await writeManyStamped(itemsDAO, {
            filter: { _id: { $in: openIds }, user: userId },
            set: { status: 'trash' },
            unset: ['calendarInstanceEventId'],
            clock: now,
        });
    }
    if (hasAtLeastOne(doneIds)) {
        // Done items: unlink only (clear calendar fields, status stays 'done'). Same shape as
        // the keepLinkedEntities path, so reconnect won't create a duplicate or revive the item.
        await renameOrUnsetCalendarLinkFields(itemsDAO, { _id: { $in: doneIds }, user: userId }, now);
    }

    // Re-fetch so operation snapshots reflect the persisted state.
    const allIds = [...openIds, ...doneIds];
    if (!hasAtLeastOne(allIds)) {
        return;
    }
    const updated = await itemsDAO.findArray({ _id: { $in: allIds }, user: userId });
    await Promise.all(
        updated.flatMap((item) => {
            const itemId = item._id;
            if (!itemId) {
                return [];
            }
            return [recordOperation(userId, { entityType: 'item', entityId: itemId, snapshot: item, opType: 'update', now })];
        }),
    );
}

/**
 * Handles app-side cleanup when the user disconnects. Never touches GCal.
 * - keepLinkedEntities: items + routines stay; their calendar links are cleared (`unlinkItems` + `unlinkRoutines`).
 * - removeLinkedEntities: items and routines are trashed. Routine cascade reuses `pushRoutineDeletion`
 *   with `skipGCalDelete` so the GCal master events are preserved.
 */
async function applyUnlinkSideEffects(action: UnlinkAction, integrationId: string, routines: RoutineInterface[], ctx: UnlinkSideEffectCtx): Promise<void> {
    if (action === 'keepLinkedEntities') {
        await unlinkItems(ctx.userId, integrationId, ctx.now, ctx.accountEmail);
        await unlinkRoutines(ctx.userId, routines, ctx.now, ctx.accountEmail);
        return;
    }
    // removeLinkedEntities: trash items first, then trash routines + cascade their generated items.
    await trashItemsForIntegration(ctx.userId, integrationId, ctx.now);
    await trashRoutinesForIntegration(ctx.userId, routines, ctx.now, ctx.accountEmail);
}

/**
 * Clears `calendarEventId` / `calendarIntegrationId` / `calendarSyncConfigId` on every item linked
 * to the integration, leaving the item's status untouched. Records ops for cross-device convergence.
 * Parallel to `unlinkRoutines` — both publish the cleared snapshot via the operation log.
 */
async function unlinkItems(userId: string, integrationId: string, now: string, accountEmail?: string): Promise<void> {
    const linked = await itemsDAO.findArray({ user: userId, calendarIntegrationId: integrationId });
    const ids = linked.map((item) => item._id).filter((id): id is string => Boolean(id));
    if (!hasAtLeastOne(ids)) {
        return;
    }
    await renameOrUnsetCalendarLinkFields(itemsDAO, { _id: { $in: ids }, user: userId }, now, accountEmail);
    // Re-fetch by stable IDs so snapshots reflect the cleared fields.
    const updated = await itemsDAO.findArray({ _id: { $in: ids }, user: userId });
    await Promise.all(
        updated.flatMap((item) => {
            const itemId = item._id;
            if (!itemId) {
                return [];
            }
            return [recordOperation(userId, { entityType: 'item', entityId: itemId, snapshot: item, opType: 'update', now })];
        }),
    );
}

/**
 * Trashes routines linked to the integration and cascades generated items via `pushRoutineDeletion`,
 * passing `skipGCalDelete: true` so the GCal master event is preserved (disconnect must never touch GCal).
 */
async function trashRoutinesForIntegration(userId: string, routines: RoutineInterface[], now: string, accountEmail?: string): Promise<void> {
    if (!hasAtLeastOne(routines)) {
        return;
    }
    const ids = routines.map((r) => r._id);
    await writeManyStamped(routinesDAO, { filter: { _id: { $in: ids }, user: userId }, set: { active: false }, clock: now });
    // Rename link fields to lastKnown* (same shape as the keep path) so a same-account reconnect
    // RESTORES these routines via `tryRestoreRoutineFromLastKnownEventId` instead of minting duplicate
    // twins — the deactivated routines would otherwise keep pointing at the deleted integration id,
    // which the integration-scoped strong-key lookup can never match. Must run BEFORE the re-fetch so
    // the recorded op snapshots advertise the renamed state to other devices.
    await renameOrUnsetCalendarLinkFields(routinesDAO, { _id: { $in: ids }, user: userId }, now, accountEmail);
    const updated = await routinesDAO.findArray({ _id: { $in: ids }, user: userId });
    await Promise.all(
        updated.map(async (r) => {
            await recordOperation(userId, { entityType: 'routine', entityId: r._id, snapshot: r, opType: 'update', now });
            // Cascade generated items via the existing routine-delete cascade, but skip the GCal call.
            await pushRoutineDeletion(r, userId, () => buildLocalProvider(), { skipGCalDelete: true });
        }),
    );
}

/**
 * Local provider stub used when `pushRoutineDeletion` is invoked with `skipGCalDelete: true` — no
 * GCal call will be made, but the function signature still requires a provider factory. Throws if
 * accidentally invoked, surfacing the bug rather than silently calling Google.
 */
function buildLocalProvider(): GoogleCalendarProvider {
    throw new Error('buildLocalProvider must not be invoked — disconnect path uses skipGCalDelete=true');
}

/** Clears calendarEventId and calendarIntegrationId from routines in the DB and records operations so other devices sync the cleared fields. */
async function unlinkRoutines(userId: string, routines: RoutineInterface[], now: string, accountEmail?: string): Promise<void> {
    await Promise.all(routines.map((r) => renameOrUnsetCalendarLinkFields(routinesDAO, { _id: r._id, user: userId }, now, accountEmail)));
    // Record the unlinked state so other devices learn about the cleared calendarEventId/calendarIntegrationId.
    // TOCTOU note: the updateOne + findByOwnerAndId pair is non-atomic; a concurrent write between
    // the two could produce a snapshot that doesn't match the persisted document. This is an
    // accepted trade-off — MongoDB lacks multi-document transactions in this codebase, and the
    // sync pull's last-write-wins merge will reconcile any discrepancy on the next pull.
    await Promise.all(
        routines.map(async (r) => {
            const updated = await routinesDAO.findByOwnerAndId(r._id, userId);
            if (updated) {
                await recordOperation(userId, { entityType: 'routine', entityId: r._id, snapshot: updated, opType: 'update', now });
            }
        }),
    );
}

calendarRoutes.delete('/integrations/:id', authenticateRequest, async (c) => {
    const userId = c.get('session').user.id;
    const integrationId = c.req.param('id');
    const action = parseUnlinkAction(c.req.query('action'));
    if (!action) {
        return c.json({ error: 'Invalid action — must be keepLinkedEntities or removeLinkedEntities' }, 400);
    }

    const integration = await calendarIntegrationsDAO.findByOwnerAndIdDecrypted(integrationId, userId);
    if (!integration) {
        return c.json({ error: 'Integration not found' }, 404);
    }

    const now = dayjs().toISOString();
    const provider = buildProvider(integration, userId);
    const linkedRoutines = await routinesDAO.findArray({ user: userId, calendarIntegrationId: integrationId });

    await applyUnlinkSideEffects(action, integrationId, linkedRoutines, {
        userId,
        now,
        ...(integration.accountEmail ? { accountEmail: integration.accountEmail } : {}),
    });
    // Stop all webhook channels before deleting configs so Google stops sending notifications.
    const configs = await calendarSyncConfigsDAO.findByIntegration(integrationId);
    await Promise.all(configs.map((cfg) => teardownWatch(cfg, provider, integration._id).catch(() => {})));
    // Tell Google the grant is over, while we still hold the (decrypted) tokens. Best-effort: the
    // disconnect must succeed even when Google is unreachable or already dropped the grant. NOT
    // done on the callback's partial-grant rejection path — see the comment there — and not when
    // another GTD user has connected the same Google account (Google revokes per client + account,
    // so it would kill their refresh token too).
    const revokeOutcome = (await calendarIntegrationsDAO.isGoogleAccountUsedByOtherUser(integration.accountEmail, userId))
        ? 'skipped_shared_account'
        : await revokeGoogleGrant(integration);
    // One line per disconnect so production logs show which branch ran (no email, no token).
    console.log(`[calendar] disconnect revoke outcome | integration=${integrationId} outcome=${revokeOutcome}`);
    await calendarSyncConfigsDAO.deleteByIntegration(integrationId);
    await calendarIntegrationsDAO.deleteByOwner(integrationId, userId);
    return c.json({ ok: true });
});

// ── Integration update ────────────────────────────────────────────────────────

calendarRoutes.patch('/integrations/:id', authenticateRequest, async (c) => {
    const userId = c.get('session').user.id;
    const integrationId = c.req.param('id');

    const body = await c.req.json<{ calendarId?: unknown }>();
    if (typeof body.calendarId !== 'string' || body.calendarId.trim() === '') {
        return c.json({ error: 'calendarId must be a non-empty string' }, 400);
    }

    const integration = await calendarIntegrationsDAO.findByOwnerAndId(integrationId, userId);
    if (!integration) {
        return c.json({ error: 'Integration not found' }, 404);
    }

    await calendarIntegrationsDAO.updateCalendarId(integrationId, userId, body.calendarId);
    return c.json({ ok: true });
});

// ── Calendar listing ──────────────────────────────────────────────────────────

calendarRoutes.get('/integrations/:id/calendars', authenticateRequest, async (c) => {
    const userId = c.get('session').user.id;
    const integrationId = c.req.param('id');

    const integration = await calendarIntegrationsDAO.findByOwnerAndIdDecrypted(integrationId, userId);
    if (!integration) {
        return c.json({ error: 'Integration not found' }, 404);
    }
    const revokedBody = revokedIntegrationBody(integration);
    if (revokedBody) {
        return c.json(revokedBody, 410);
    }

    try {
        const provider = buildProvider(integration, userId);
        const calendars = await withAuthFailureHandling(integration._id, () => provider.listCalendars());
        return c.json(calendars);
    } catch (err) {
        console.error(`[calendar] listCalendars failed for integration ${integrationId}:`, err);
        // 503, never 502: the Cloudflare proxy swaps an origin 502/504 for its own HTML page without
        // CORS headers, which the browser reports as a network failure instead of this JSON.
        return c.json({ error: 'Failed to fetch calendars from Google', code: GOOGLE_CALENDAR_UNAVAILABLE }, 503);
    }
});

// ── Sync config management ───────────────────────────────────────────────────

/**
 * Creates a default CalendarSyncConfig for an integration if none exists yet.
 *
 * Lazy migration for legacy integrations created before multi-calendar support — those rows have
 * `integration.calendarId` set, which we use to seed the config. New (Step 2+) integrations skip
 * this path because `calendarId` is no longer written; instead, the client picks one or more
 * calendars via `ChooseCalendarDialog` immediately after the OAuth redirect.
 */
async function ensureSyncConfigExists(integration: CalendarIntegrationInterface): Promise<void> {
    const existing = await calendarSyncConfigsDAO.findByIntegration(integration._id);
    if (hasAtLeastOne(existing)) {
        return;
    }
    if (!integration.calendarId) {
        // New-style integration awaiting an explicit calendar choice — nothing to migrate.
        return;
    }
    const now = dayjs().toISOString();
    const config: CalendarSyncConfigInterface = {
        _id: randomUUID(),
        integrationId: integration._id,
        user: integration.user,
        calendarId: integration.calendarId,
        isDefault: true,
        enabled: true,
        ...(integration.lastSyncedTs ? { lastSyncedTs: integration.lastSyncedTs } : {}),
        createdTs: now,
        updatedTs: now,
    };
    // Use updateOne+upsert keyed by (integrationId, calendarId) to avoid duplicates
    // if two concurrent requests both see zero configs and try to insert.
    await calendarSyncConfigsDAO.updateOne({ integrationId: integration._id, calendarId: integration.calendarId } as never, { $setOnInsert: config } as never, {
        upsert: true,
    });
}

calendarRoutes.get('/integrations/:id/sync-configs', authenticateRequest, async (c) => {
    const userId = c.get('session').user.id;
    const integrationId = c.req.param('id');

    const integration = await calendarIntegrationsDAO.findByOwnerAndId(integrationId, userId);
    if (!integration) {
        return c.json({ error: 'Integration not found' }, 404);
    }

    const configs = await calendarSyncConfigsDAO.findByIntegration(integrationId);
    return c.json(configs);
});

calendarRoutes.post('/integrations/:id/sync-configs', authenticateRequest, async (c) => {
    const userId = c.get('session').user.id;
    const integrationId = c.req.param('id');

    const integration = await calendarIntegrationsDAO.findByOwnerAndIdDecrypted(integrationId, userId);
    if (!integration) {
        return c.json({ error: 'Integration not found' }, 404);
    }
    const revokedBody = revokedIntegrationBody(integration);
    if (revokedBody) {
        return c.json(revokedBody, 410);
    }

    const body = await c.req.json<{ calendarId?: unknown; displayName?: unknown; isDefault?: unknown }>();
    if (typeof body.calendarId !== 'string' || body.calendarId.trim() === '') {
        return c.json({ error: 'calendarId must be a non-empty string' }, 400);
    }

    const now = dayjs().toISOString();
    const configId = randomUUID();
    const isDefault = body.isDefault === true;

    const config: CalendarSyncConfigInterface = {
        _id: configId,
        integrationId,
        user: userId,
        calendarId: body.calendarId,
        ...(typeof body.displayName === 'string' ? { displayName: body.displayName } : {}),
        isDefault,
        enabled: true,
        createdTs: now,
        updatedTs: now,
    };

    try {
        await calendarSyncConfigsDAO.insertOne(config);
    } catch (err: unknown) {
        if (err instanceof Error && 'code' in err && (err as { code: number }).code === 11000) {
            return c.json({ error: 'This calendar is already being synced' }, 409);
        }
        throw err;
    }

    if (isDefault) {
        await calendarSyncConfigsDAO.setDefault(configId, integrationId);
    } else {
        // Guarantee the integration always has a default — promotes this config when it's the first enabled one,
        // so a calendar added without an explicit isDefault (e.g. the "Add calendar" flow) can't leave the integration defaultless.
        await calendarSyncConfigsDAO.ensureDefaultExists(integrationId);
    }

    // Start receiving push notifications for this calendar (best-effort — sync still works without it).
    // Skip setup if the integration is suspended — pushing more provider calls would just re-trigger
    // the same invalid_grant. The next OAuth reconnect or sync flips status back to active.
    if (integrationStatus(integration) === 'active') {
        const provider = buildProvider(integration, userId);
        await setupWatch(config, provider, integration._id).catch((err) => {
            console.error(`[calendar] setupWatch failed for config ${configId}:`, err);
        });
    }

    return c.json(config, 201);
});

calendarRoutes.patch('/integrations/:integrationId/sync-configs/:configId', authenticateRequest, async (c) => {
    const userId = c.get('session').user.id;
    const integrationId = c.req.param('integrationId');
    const configId = c.req.param('configId');

    const integration = await calendarIntegrationsDAO.findByOwnerAndIdDecrypted(integrationId, userId);
    if (!integration) {
        return c.json({ error: 'Integration not found' }, 404);
    }
    const revokedBody = revokedIntegrationBody(integration);
    if (revokedBody) {
        return c.json(revokedBody, 410);
    }

    const config = await calendarSyncConfigsDAO.findByOwnerAndId(configId, userId);
    if (!config || config.integrationId !== integrationId) {
        return c.json({ error: 'Sync config not found' }, 404);
    }

    const body = await c.req.json<{ enabled?: unknown; isDefault?: unknown; displayName?: unknown }>();
    const updates: Partial<CalendarSyncConfigInterface> = { updatedTs: dayjs().toISOString() };

    const enablingWatch = typeof body.enabled === 'boolean' && body.enabled && !config.enabled;
    const disablingWatch = typeof body.enabled === 'boolean' && !body.enabled && config.enabled;

    if (typeof body.enabled === 'boolean') {
        updates.enabled = body.enabled;
    }
    if (typeof body.displayName === 'string') {
        updates.displayName = body.displayName;
    }

    await calendarSyncConfigsDAO.updateOne({ _id: configId, user: userId } as never, { $set: updates });

    if (body.isDefault === true) {
        await calendarSyncConfigsDAO.setDefault(configId, integrationId);
    } else if (disablingWatch) {
        // Disabling the current default would strand the integration without one — promote another enabled config.
        await calendarSyncConfigsDAO.ensureDefaultExists(integrationId);
    }

    // Manage webhook channel lifecycle when enabled state changes.
    const provider = buildProvider(integration, userId);
    if (enablingWatch) {
        await setupWatch(config, provider, integration._id).catch((err) => {
            console.error(`[calendar] setupWatch failed for config ${configId}:`, err);
        });
    } else if (disablingWatch) {
        await teardownWatch(config, provider, integration._id).catch((err) => {
            console.error(`[calendar] teardownWatch failed for config ${configId}:`, err);
        });
    }

    const updated = await calendarSyncConfigsDAO.findByOwnerAndId(configId, userId);
    return c.json(updated);
});

calendarRoutes.delete('/integrations/:integrationId/sync-configs/:configId', authenticateRequest, async (c) => {
    const userId = c.get('session').user.id;
    const integrationId = c.req.param('integrationId');
    const configId = c.req.param('configId');

    const integration = await calendarIntegrationsDAO.findByOwnerAndIdDecrypted(integrationId, userId);
    if (!integration) {
        return c.json({ error: 'Integration not found' }, 404);
    }

    const config = await calendarSyncConfigsDAO.findByOwnerAndId(configId, userId);
    if (!config || config.integrationId !== integrationId) {
        return c.json({ error: 'Sync config not found' }, 404);
    }

    const now = dayjs().toISOString();

    // Stop the webhook channel before deleting the config so Google stops sending notifications.
    const provider = buildProvider(integration, userId);
    await teardownWatch(config, provider, integration._id).catch((err) => {
        console.error(`[calendar] teardownWatch failed for config ${configId}:`, err);
    });

    // Clear calendarSyncConfigId from items and routines that reference this config
    // so they don't hold orphaned foreign keys after the config is deleted.
    await clearSyncConfigReferences(userId, configId, now);

    await calendarSyncConfigsDAO.deleteByOwner(configId, userId);
    // Removing the default leaves the integration defaultless — promote a remaining enabled config.
    await calendarSyncConfigsDAO.ensureDefaultExists(integrationId);
    return c.json({ ok: true });
});

/** Clears `calendarSyncConfigId` from items and routines referencing the given config, and records operations. */
async function clearSyncConfigReferences(userId: string, configId: string, now: string): Promise<void> {
    // Collect IDs before the update — the filter references calendarSyncConfigId which the write clears.
    const [itemsBefore, routinesBefore] = await Promise.all([
        itemsDAO.findArray({ user: userId, calendarSyncConfigId: configId }),
        routinesDAO.findArray({ user: userId, calendarSyncConfigId: configId }),
    ]);

    const itemIds = itemsBefore.map((item) => item._id).filter((id): id is string => Boolean(id));
    const routineIds = routinesBefore.map((r) => r._id);

    await Promise.all([
        writeManyStamped(itemsDAO, { filter: { user: userId, calendarSyncConfigId: configId }, unset: ['calendarSyncConfigId'], clock: now }),
        writeManyStamped(routinesDAO, { filter: { user: userId, calendarSyncConfigId: configId }, unset: ['calendarSyncConfigId'], clock: now }),
    ]);

    // Re-fetch by stable IDs so operation snapshots reflect the persisted post-write state.
    const [updatedItems, updatedRoutines] = await Promise.all([
        hasAtLeastOne(itemIds) ? itemsDAO.findArray({ _id: { $in: itemIds }, user: userId }) : Promise.resolve([]),
        hasAtLeastOne(routineIds) ? routinesDAO.findArray({ _id: { $in: routineIds }, user: userId }) : Promise.resolve([]),
    ]);

    const itemOps = updatedItems.flatMap((item) => {
        const itemId = item._id;
        if (!itemId) {
            return [];
        }
        return [recordOperation(userId, { entityType: 'item' as const, entityId: itemId, snapshot: item, opType: 'update', now })];
    });
    const routineOps = updatedRoutines.map((r) =>
        recordOperation(userId, { entityType: 'routine' as const, entityId: r._id, snapshot: r, opType: 'update', now }),
    );
    await Promise.all([...itemOps, ...routineOps]);
}

// ── Routine linking ───────────────────────────────────────────────────────────

type CreateEventResult = { ok: true; calendarEventId: string } | { ok: false; error: unknown };

async function tryCreateRecurringEvent(
    provider: GoogleCalendarProvider,
    routine: RoutineInterface,
    calendarId: string,
    timeZone: string,
    integrationId: string,
): Promise<CreateEventResult> {
    try {
        const calendarEventId = await withAuthFailureHandling(integrationId, () => provider.createRecurringEvent(routine, calendarId, timeZone));
        return { ok: true, calendarEventId };
    } catch (error) {
        return { ok: false, error };
    }
}

calendarRoutes.post('/integrations/:id/link-routine/:routineId', authenticateRequest, async (c) => {
    const userId = c.get('session').user.id;
    const integrationId = c.req.param('id');
    const routineId = c.req.param('routineId');

    const [integration, routine] = await Promise.all([
        calendarIntegrationsDAO.findByOwnerAndIdDecrypted(integrationId, userId),
        routinesDAO.findByOwnerAndId(routineId, userId),
    ]);

    if (!integration) {
        return c.json({ error: 'Integration not found' }, 404);
    }
    if (!routine) {
        return c.json({ error: 'Routine not found' }, 404);
    }
    if (routine.routineType !== 'calendar') {
        return c.json({ error: 'Only calendar routines can be linked' }, 400);
    }
    const revokedBody = revokedIntegrationBody(integration);
    if (revokedBody) {
        return c.json(revokedBody, 410);
    }

    // Resolve the target calendar from the integration's default sync config — Step 2 deprecates
    // `integration.calendarId`, so new integrations only have it on the sync config. Falls back to
    // the legacy field for pre-Step-2 rows still in the DB.
    const targetCalendarId = await resolveDefaultCalendarId(integrationId, integration);
    if (!targetCalendarId) {
        return c.json({ error: 'Integration has no default calendar selected' }, 400);
    }

    const provider = buildProvider(integration, userId);
    const timeZone = await withAuthFailureHandling(integration._id, () => resolveTimeZoneForIntegration(integrationId, provider, targetCalendarId));
    const createResult = await tryCreateRecurringEvent(provider, routine, targetCalendarId, timeZone, integration._id);
    if (!createResult.ok) {
        console.error(`[calendar] createRecurringEvent failed for integration ${integrationId}:`, createResult.error);
        return c.json({ error: 'Failed to create Google Calendar event', code: GOOGLE_CALENDAR_UNAVAILABLE }, 503);
    }
    // Defensive normalization: a freshly-created GCal event should already have a bare master id,
    // but `normalizeMasterEventId` is idempotent on bare ids and protects against provider quirks.
    const calendarEventId = normalizeMasterEventId(createResult.calendarEventId);

    const now = dayjs().toISOString();
    // Seed lastSyncedNotes with the exact HTML we just pushed so the next sync doesn't mistake
    // our own description for an inbound change and doesn't synthesize spurious instance exceptions
    // (buildModifiedException compares each instance description against this baseline).
    const pushedDescription = routine.template.notes !== undefined ? markdownToHtml(routine.template.notes) : undefined;
    // Only the link fields: the routine was read before the Google call above, and an edit that
    // landed meanwhile must survive in the row and in the op every device pulls.
    const linkedRoutine = await writeStamped(routinesDAO, {
        filter: { _id: routineId, user: userId },
        set: { calendarEventId, calendarIntegrationId: integrationId, ...(pushedDescription !== undefined ? { lastSyncedNotes: pushedDescription } : {}) },
        clock: now,
    });
    if (!linkedRoutine) {
        return c.json({ error: 'Routine not found' }, 404);
    }

    // Record as an operation so other devices sync the calendarEventId update.
    await recordOperation(userId, { entityType: 'routine', entityId: routineId, snapshot: linkedRoutine, opType: 'update', now });

    return c.json({ calendarEventId }, 201);
});

// ── Sync (pull GCal exceptions → app) ────────────────────────────────────────

/** What `POST /integrations/:id/sync` reports about one run. */
type IntegrationSyncOutcome = Awaited<ReturnType<typeof syncStoredIntegration>>;

/**
 * Every open tab and device asks for a sync on its own cadence, and a run costs seconds of Google and
 * database reads. Run one after another they piled up behind each other until requests hit the 300 s
 * limit, so concurrent requests for an integration share runs.
 */
const integrationSyncRuns = new SharedRuns<IntegrationSyncOutcome>();

/**
 * How often background requests (`trigger=background`: an app opening, resuming, reconnecting) may start
 * a run. Webhooks already deliver Google's changes as they happen; the periodic run only repairs.
 */
const BACKGROUND_SYNC_MIN_GAP_MS = 5 * 60_000;

/** The account the request names with `expectUserId` (any signed in on this device), or the active one. */
function resolveRequestedAccount(c: Context<{ Variables: AuthVariables }>) {
    return resolveDeviceAccount(c.req.raw.headers, c.get('session').user.id, c.req.query('expectUserId'));
}

// Returns HTTP 410 Gone when the integration is `'revoked'` so the client can clear local sync
// state and prompt for reconnect. `'suspended'` integrations still attempt the sync — the call-site
// `withAuthFailureHandling` re-escalates on persistent failure and revokes after the 24h grace.
calendarRoutes.post('/integrations/:id/sync', authenticateRequest, async (c) => {
    const userId = await resolveRequestedAccount(c);
    if (!userId) {
        return c.json({ error: 'session_user_mismatch' }, 412);
    }
    const integrationId = c.req.param('id');

    // Before joining any run: a run in progress must not answer for someone else's integration.
    const { refusal } = await loadSyncableIntegration(integrationId, userId);
    if (refusal) {
        return c.json(refusal.body, refusal.status);
    }

    const run = () => syncStoredIntegration(integrationId, userId);
    try {
        const outcome =
            c.req.query('trigger') === 'background'
                ? await integrationSyncRuns.runIfDue(integrationId, run, BACKGROUND_SYNC_MIN_GAP_MS)
                : await integrationSyncRuns.runFresh(integrationId, run);
        if (outcome?.refusal) {
            return c.json(outcome.refusal.body, outcome.refusal.status);
        }
        return c.json(outcome?.report ?? { ok: true, skipped: 'recently_synced' });
    } catch (err) {
        console.error(`[calendar] sync failed for integration ${integrationId}:`, err);
        return c.json({ error: 'Calendar sync failed', code: CALENDAR_SYNC_FAILED }, 503);
    }
});

/** The caller's integration, or why it cannot be synced. */
async function loadSyncableIntegration(integrationId: string, userId: string) {
    const integration = await calendarIntegrationsDAO.findByOwnerAndIdDecrypted(integrationId, userId);
    if (!integration) {
        return { refusal: { body: { error: 'Integration not found' }, status: 404 as const } };
    }
    const revokedBody = revokedIntegrationBody(integration);
    return revokedBody ? { refusal: { body: revokedBody, status: 410 as const } } : { integration };
}

/**
 * Reads the integration when the run starts, not when it was requested: a queued run also serves
 * requests made after a reconnect replaced the tokens, and the old ones would suspend it again.
 */
async function syncStoredIntegration(integrationId: string, userId: string) {
    const { integration, refusal } = await loadSyncableIntegration(integrationId, userId);
    return refusal ? { refusal } : { report: await runIntegrationSync(integration, userId) };
}

async function runIntegrationSync(integration: CalendarIntegrationInterface, userId: string) {
    const integrationId = integration._id;
    const provider = buildProvider(integration, userId);
    const configs = await calendarSyncConfigsDAO.findEnabledByIntegration(integrationId);
    // Aggregate ops across configs so a single SSE notify covers the whole manual sync —
    // mirrors the webhook path's behavior so the calling client always learns to pull.
    const ops: OperationInterface[] = [];

    // Sync each enabled calendar independently — each has its own lastSyncedTs cursor.
    // Sequential to avoid overwhelming Google's API with parallel requests per-account.
    const { synced: syncResults, inboundStartedAt } = await configs.reduce(
        async (prevPromise, config) => {
            const prev = await prevPromise;
            // Acquire-and-await the per-calendar lock so this manual sync serializes behind any in-flight
            // webhook sync (and vice-versa) instead of racing it — the caller still gets a fresh result.
            // `startedAt` is stamped by withSyncLock on acquisition — see its doc for why not earlier.
            const run = await withSyncLock(config, async (startedAt) => {
                const count = await withAuthFailureHandling(integration._id, () =>
                    syncSingleCalendar(config, integration, provider, { userId, now: startedAt, ops }),
                );
                return { count, startedAt };
            });
            // Keep webhook channel alive — renew if expired or expiring soon.
            await renewWebhookIfExpired(config, provider, integration._id).catch((err) => {
                console.error(`[calendar] renewWebhookIfExpired failed for config ${config._id}:`, err);
            });
            return { synced: prev.synced + run.count, inboundStartedAt: prev.inboundStartedAt ?? run.startedAt };
        },
        Promise.resolve<{ synced: number; inboundStartedAt?: string }>({ synced: 0 }),
    );
    // Fence for the missed-push sweep below (`before: now`): the earliest inbound stamp, so rows the
    // inbound pass wrote (updatedTs >= their run's stamp) fail the sweep's `updatedTs < before` test.
    // The outbound backfill after this stamps its own, later clock, so its rows fail it too. No
    // enabled config → nothing inbound ran, and a fresh stamp is a correct fence.
    const now = inboundStartedAt ?? dayjs().toISOString();

    // Outbound backfill: push app-created calendar items / routines that have never been
    // linked to a GCal event. Without this, "Sync now" is one-way (Google → app); a user who
    // creates calendar entities before connecting Google never sees them on their calendar.
    // Scoped to the default config because that's where new entities normally land — see
    // resolveDefaultPushContext semantics in calendarPushback.ts. The default config's
    // timeZone is refreshed in-place by syncSingleCalendar above, so the `?? 'UTC'` fallback
    // is unreachable in practice — kept for defensive narrowing.
    const defaultConfig = configs.find((cfg) => cfg.isDefault);
    const backfill = defaultConfig
        ? await runOutboundBackfill(
              {
                  integration,
                  config: defaultConfig,
                  provider,
                  timeZone: defaultConfig.timeZone ?? 'UTC',
              },
              userId,
          )
        : { pushedItems: 0, pushedRoutines: 0, relinkedRoutines: 0, recordedOps: [] };

    // Both the inbound import path and the backfill path produce ops via recordOperation; we
    // need both fed into the SSE + web push fan-out so live tabs refresh AND closed-tab
    // devices learn to pull. Mirrors the documented "single notification fan-out covers both"
    // contract in api-server/CLAUDE.md (Public API conventions).
    const allOps = [...ops, ...backfill.recordedOps];
    if (allOps.length > 0) {
        console.log(
            `[calendar] manual sync produced ops — notifying SSE + push | userId=${userId} inboundOps=${ops.length} pushedItems=${backfill.pushedItems} pushedRoutines=${backfill.pushedRoutines} relinkedRoutines=${backfill.relinkedRoutines}`,
        );
        notifyUserViaSse(userId, { type: 'update', ts: now });
        await notifyViaWebPush(userId, null, allOps, now).catch((err) => {
            console.error(`[calendar] web push failed for user ${userId}:`, err);
        });
    }

    // Missed-push sweep: re-push linked entities whose local edits never reached Google —
    // pushback drops ops while the integration is suspended/revoked, and until this sweep
    // nothing ever retried them, leaving GCal permanently stale (the moved-while-revoked
    // routine-instance bug). Runs after the inbound pass so the sync anchors are fresh, and
    // after the notify fan-out so a repair-path failure can never suppress notifications for
    // an inbound sync that already succeeded. `before: now` (stamped before the inbound pass)
    // fences the sweep off from rows the sync itself just wrote — inbound applies, relinks,
    // and heals all carry updatedTs >= now. Best-effort: a sweep failure must not 502 the sync.
    const missedPushes = await runMissedPushSweep({ userId, integrationId, before: now }, buildProvider).catch((err) => {
        console.error(`[calendar] missed-push sweep failed for integration ${integrationId}:`, err);
        return { repushedItems: 0 };
    });
    // Same repair for routine series: a pause cap, resume or rename that never reached Google
    // (rate limit, outage) is re-sent here, so the two sides converge without a manual Retry.
    const missedSeries = await runRoutineSeriesSweep({ userId, integrationId, before: now }, buildProvider).catch((err) => {
        console.error('[calendar] routine series sweep failed', { integrationId, err });
        return { repushedRoutines: 0 };
    });

    return {
        ok: true,
        syncedRoutines: syncResults,
        syncedCalendars: configs.length,
        pushedItems: backfill.pushedItems,
        pushedRoutines: backfill.pushedRoutines,
        relinkedRoutines: backfill.relinkedRoutines,
        repushedItems: missedPushes.repushedItems,
        repushedRoutines: missedSeries.repushedRoutines,
    };
}

/** Inter-call pacing for backfill push loops. ~7 req/s sustained, well under GCal's 600/min/user. */
const BACKFILL_PACE_MS = 150;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface BackfillResult {
    pushedItems: number;
    pushedRoutines: number;
    relinkedRoutines: number;
    recordedOps: OperationInterface[];
}

/**
 * Runs the outbound backfill: push app-created calendar items + routines that have never been
 * linked to a GCal event. Returns counts and the recorded ops for downstream notification.
 */
async function runOutboundBackfill(ctx: PushContext, userId: string): Promise<BackfillResult> {
    // The `routineId: { $exists: false }` exclusion mirrors the guard in handleItemPush —
    // routine-generated items don't have their own GCal event; their presence is the routine's
    // recurring series. The `calendarEventId: { $exists: false }` filter is also the idempotency
    // gate: entities already linked from a previous run are skipped without a Google round-trip.
    const [items, routines] = await Promise.all([
        itemsDAO.findArray({
            user: userId,
            status: 'calendar',
            calendarEventId: { $exists: false },
            routineId: { $exists: false },
            // Belt-and-suspenders: a disconnect-kept entity carries a `lastKnownCalendarEventId` marker and
            // must NOT be pushed outbound — that mints a `gtd*` clone master alongside the real one it should
            // relink to. The per-entity pushback guard already skips these; excluding them here makes the
            // backfill structurally incapable of pushing them even if that guard regresses.
            lastKnownCalendarEventId: { $exists: false },
            // An unlinked item stamped with a DIFFERENT integration id is claimed by that calendar's
            // op-driven push (e.g. the create leg of a cross-account reassign, which stamps the
            // user's chosen target calendar). Backfilling it here would override the stamped target
            // with THIS calendar. Items stamped with this very integration are still eligible —
            // that lets Sync-now retry a failed reassign push.
            $or: [{ calendarIntegrationId: { $exists: false } }, { calendarIntegrationId: ctx.integration._id }],
        }),
        routinesDAO.findArray({
            user: userId,
            routineType: 'calendar',
            calendarEventId: { $exists: false },
            // Eligibility MUST match relinkRoutineToEvent's conditional `$set` filter (which requires
            // BOTH calendarEventId and calendarIntegrationId absent). A routine with a dangling
            // calendarIntegrationId (eventId absent, integrationId present) would otherwise pass the
            // twin match but fail the relink `$set` → fall through to a `gtd*` clone create — exactly
            // the duplicate this fix prevents.
            calendarIntegrationId: { $exists: false },
            // Mirror handleRoutinePush's inactive-skip semantics — capped/paused routines don't push.
            active: { $ne: false },
            // Same disconnect-kept guard as the items query above — never push a marker-bearing routine.
            lastKnownCalendarEventId: { $exists: false },
        }),
    ]);
    if (items.length + routines.length === 0) {
        return { pushedItems: 0, pushedRoutines: 0, relinkedRoutines: 0, recordedOps: [] };
    }
    console.log(`[calendar] backfilling | userId=${userId} items=${items.length} routines=${routines.length}`);
    const itemOutcomes = await pushPaced(items, (item) => pushItemToGCalWithContext(item, ctx, userId));

    // Relink-first for routines: before minting a `gtd*` clone for a naked routine, match it against
    // the calendar's full live recurring-master list and relink onto the real twin if one exists.
    // Gated on `routines.length > 0` so the extra full-master fetch is skipped when there's nothing
    // to backfill. See matchExistingMasterForRoutine + docs/plans/gcal-backfill-idempotent-push.md.
    const { outcomes: routineOutcomes, matcherOps } = await backfillRoutines(routines, ctx, userId);

    const all = [...itemOutcomes, ...routineOutcomes];
    const pushedItems = itemOutcomes.filter((o) => o.status === 'created').length;
    const pushedRoutines = routineOutcomes.filter((o) => o.status === 'created').length;
    const relinkedRoutines = routineOutcomes.filter((o) => o.status === 'relinked').length;
    const recordedOps = [...all.flatMap((o) => recordedOpsOf(o)), ...matcherOps];
    console.log(`[calendar] backfill complete | pushedItems=${pushedItems} pushedRoutines=${pushedRoutines} relinkedRoutines=${relinkedRoutines}`);
    return { pushedItems, pushedRoutines, relinkedRoutines, recordedOps };
}

/**
 * The set of bare master ids that already back a linked routine for this integration. Masters in this
 * set are off-limits to the relink matcher — keeps it away from split base/successor pairs. Mirrors
 * the `knownRoutineEventIds` set in importCalendarEvents (stored ids are always bare-master form).
 */
async function loadKnownRoutineEventIds(userId: string, integrationId: string): Promise<Set<string>> {
    const linkedRoutines = await routinesDAO.findArray({ user: userId, calendarIntegrationId: integrationId, calendarEventId: { $exists: true } });
    return new Set(linkedRoutines.map((r) => r.calendarEventId).filter((id): id is string => Boolean(id)));
}

/**
 * Backfills naked routines relink-first. Fetches the default calendar's full recurring-master list
 * once (only reached when ≥1 naked routine exists), then for each routine tries a relink against a
 * live twin; on no match, creates as before via `pushRoutineToGCalWithContext`. Ops recorded by the
 * matcher (relinks) are returned separately so the caller can fold them into the notify fan-out —
 * `relinkRoutineToEvent` records into the local `SyncContext`, not into the `PushOutcome`.
 */
async function backfillRoutines(
    routines: RoutineInterface[],
    ctx: PushContext,
    userId: string,
): Promise<{ outcomes: PushOutcome[]; matcherOps: OperationInterface[] }> {
    if (!hasAtLeastOne(routines)) {
        return { outcomes: [], matcherOps: [] };
    }
    const timeMin = startOfTodayInTz(dayjs().toISOString(), ctx.timeZone);
    const masters = (await fullSyncFrom(ctx.provider, ctx.config.calendarId, timeMin)).events;
    const knownRoutineEventIds = await loadKnownRoutineEventIds(userId, ctx.integration._id);

    const syncCtx: SyncContext = { userId, now: dayjs().toISOString(), ops: [], timeZone: ctx.timeZone };
    const source: CalendarSource = { integration: ctx.integration, config: ctx.config };

    const outcomes = await pushPaced(routines, async (routine) => {
        const relinked = await matchExistingMasterForRoutine(routine, masters, knownRoutineEventIds, source, syncCtx);
        if (relinked) {
            return relinked.calendarEventId ? { status: 'relinked', eventId: relinked.calendarEventId } : { status: 'relinked' };
        }
        return pushRoutineToGCalWithContext(routine, ctx, userId);
    });
    return { outcomes, matcherOps: syncCtx.ops };
}

/**
 * E2E/dev seam for the relink-first backfill: runs `matchExistingMasterForRoutine` over a
 * caller-supplied master list (standing in for `provider.listEventsFull`, the same way
 * `reconcileAndApplyRoutineExceptions` stands in for `getExceptions`) so the production
 * disconnect/reconnect repro can be exercised without a live Google account. Only the relink branch
 * runs — a real create needs Google, so callers that want to assert "no clone" check `wouldCreate`.
 * Returns counts plus the recorded ops. Exported solely for the `/dev/calendar/simulate-backfill-relink`
 * route; production goes through `runOutboundBackfill`.
 */
export async function simulateBackfillRelink(
    masters: GCalEvent[],
    source: CalendarSource,
    ctx: SyncContext,
): Promise<{ relinked: number; wouldCreate: number }> {
    const naked = await routinesDAO.findArray({
        user: ctx.userId,
        routineType: 'calendar',
        calendarEventId: { $exists: false },
        calendarIntegrationId: { $exists: false },
        active: { $ne: false },
        lastKnownCalendarEventId: { $exists: false },
    });
    const knownRoutineEventIds = await loadKnownRoutineEventIds(ctx.userId, source.integration._id);

    const results = await Promise.all(naked.map((routine) => matchExistingMasterForRoutine(routine, masters, knownRoutineEventIds, source, ctx)));
    const relinked = results.filter(Boolean).length;
    return { relinked, wouldCreate: naked.length - relinked };
}

/** Sequentially pushes each entity through `push`, sleeping between calls to pace under GCal's rate limit. */
async function pushPaced<T>(entities: T[], push: (entity: T) => Promise<PushOutcome>): Promise<PushOutcome[]> {
    return entities.reduce<Promise<PushOutcome[]>>(async (prevP, entity, i) => {
        const prev = await prevP;
        if (i > 0) {
            await sleep(BACKFILL_PACE_MS);
        }
        const outcome = await push(entity);
        return [...prev, outcome];
    }, Promise.resolve([]));
}

// ── Active relink sweep (stranded lastKnown* markers) ────────────────────────

/** Per-category counts of what the relink sweep did — returned to the maintenance endpoint. */
export interface RelinkSweepResult {
    relinkedItems: number;
    relinkedRoutines: number;
    recreatedEvents: number;
    trashedItems: number;
    deactivatedRoutines: number;
    clearedMarkers: number;
    /** Done items re-linked to the Google event they had lost (`relinkOrphanedDoneItems`). */
    relinkedDoneItems: number;
}

const emptySweepResult = (): RelinkSweepResult => ({
    relinkedItems: 0,
    relinkedRoutines: 0,
    recreatedEvents: 0,
    trashedItems: 0,
    deactivatedRoutines: 0,
    clearedMarkers: 0,
    relinkedDoneItems: 0,
});

/**
 * Sweepable-marker filter: entities whose disconnect-with-keep markers this integration may resolve.
 * Matching on the account email covers markers `reconcileLastKnownMarkers` hasn't rewritten yet;
 * matching on the live integration id covers already-rewritten ones; email-less markers (legacy,
 * pre-stamping) are included best-effort — see `isMarkerProvenanceProven` for how much the sweep is
 * allowed to do with each class. Markers stamped with a DIFFERENT account's email match nothing and
 * are deliberately left untouched — the app has no credentials for their calendar, so they stay
 * unlinked until their own account reconnects.
 */
function sameAccountMarkerFilter(userId: string, integration: CalendarIntegrationInterface) {
    const email = integration.accountEmail?.toLowerCase();
    return {
        user: userId,
        lastKnownCalendarEventId: { $exists: true },
        $or: [
            { lastKnownCalendarIntegrationId: integration._id },
            ...(email ? [{ lastKnownCalendarAccountEmail: email }, { lastKnownCalendarAccountEmail: { $exists: false } }] : []),
        ],
    };
}

/**
 * Whether the marker provably originated on this integration's account (matching origin email, or an
 * integration id the reconcile pass rewrote to the live row). Only proven markers may take the
 * gone-event actions (trash / recreate) — for a legacy email-less marker, a miss on this account's
 * calendars doesn't prove the event is gone (it may live on an account we can't see), so the sweep
 * limits itself to the safe upside: relink when the event IS found, skip when it isn't.
 */
function isMarkerProvenanceProven(
    marker: { lastKnownCalendarAccountEmail?: string; lastKnownCalendarIntegrationId?: string },
    integration: CalendarIntegrationInterface,
): boolean {
    const email = integration.accountEmail?.toLowerCase();
    return (email !== undefined && marker.lastKnownCalendarAccountEmail === email) || marker.lastKnownCalendarIntegrationId === integration._id;
}

/**
 * Resolves a marker's event id against every enabled calendar of the integration (default calendar
 * first — that's where app-pushed events land). Returns the event plus the config it was found on,
 * so the relink binds to the right sync config. `null` means the event is gone from ALL calendars —
 * only then may the caller apply gone-event semantics (a per-calendar 404 alone proves nothing when
 * the user syncs multiple calendars).
 */
async function findMarkerEventAcrossConfigs(
    eventId: string,
    configs: CalendarSyncConfigInterface[],
    provider: CalendarProvider,
    integrationId: string,
): Promise<{ event: GCalEvent; config: CalendarSyncConfigInterface } | null> {
    const ordered = [...configs].sort((a, b) => Number(b.isDefault ?? false) - Number(a.isDefault ?? false));
    for (const config of ordered) {
        const event = await withAuthFailureHandling(integrationId, () => provider.getEvent(config.calendarId, eventId));
        if (event) {
            return { event, config };
        }
    }
    return null;
}

/**
 * The disconnect rename and the reconnect marker-rewrite both bump `updatedTs`, so a raw
 * "local newer" timestamp check would call every marker item locally-edited. Structural content is
 * the reliable local-edit signal: the marker froze the item at the last agreed state, so a field
 * differing from the live event means someone really changed it. Done items compare against the
 * marker-stripped title (the "✓ " prefix lives only on GCal).
 */
function markerItemContentDiffers(item: ItemInterface, event: GCalEvent): boolean {
    const eventTitle = item.status === 'done' ? stripDoneMarker(event.title) : event.title;
    return item.title !== eventTitle || !instantsWithin(item.timeStart, event.timeStart, 1) || !instantsWithin(item.timeEnd, event.timeEnd, 1);
}

/** Last instant the app and GCal provably agreed on this item's state — the gone-event LWW fallback anchor. */
function lastGCalContactTs(item: ItemInterface): string {
    const pushed = item.lastPushedToGCalTs ?? '';
    const synced = item.lastSyncedFromGCalTs ?? '';
    return pushed > synced ? pushed : synced;
}

/** The disconnect-with-keep marker: where a row was linked before its integration went away. */
const LAST_KNOWN_MARKER_FIELDS = [
    'lastKnownCalendarEventId',
    'lastKnownCalendarIntegrationId',
    'lastKnownCalendarSyncConfigId',
    'lastKnownCalendarAccountEmail',
] as const;

/** Clears all four lastKnown* marker fields on an item row and records the op. Returns the cleared snapshot. */
async function clearItemMarkers(item: ItemInterface, ctx: SyncContext, extraSet: Partial<ItemInterface> = {}): Promise<ItemInterface | undefined> {
    const itemId = item._id;
    if (!itemId) {
        return undefined;
    }
    const { updatedTs: _stampedByTheWrite, ...extraFields } = extraSet;
    const cleared = await writeStamped(itemsDAO, {
        filter: { _id: itemId, user: ctx.userId, lastKnownCalendarEventId: { $exists: true } },
        set: extraFields,
        unset: LAST_KNOWN_MARKER_FIELDS,
        clock: ctx.now,
    });
    if (!cleared) {
        return undefined; // concurrent sweep/restore won — nothing left to do
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot: cleared, opType: 'update', now: ctx.now }));
    return cleared;
}

/**
 * Gone-event handling for a marker item, per the agreed hybrid rule:
 *  - `done` items just shed their markers — done is terminal, no event needs recreating.
 *  - a locally-edited item (LWW against the cancellation tombstone; content-anchor fallback on a
 *    hard 404) clearly still matters to the user → recreate the event on GCal.
 *  - anything else mirrors the deletion → trash with the `cancelledByGCal` badge.
 */
async function resolveGoneMarkerItem(
    item: ItemInterface,
    tombstone: GCalEvent | null,
    pushCtx: PushContext,
    ctx: SyncContext,
    result: RelinkSweepResult,
): Promise<void> {
    if (item.status === 'done') {
        await clearItemMarkers(item, ctx);
        result.clearedMarkers += 1;
        return;
    }
    // Hard-404 fallback caveat: the disconnect rename itself bumps `updatedTs`, so an untouched
    // marker item still compares newer than its last contact anchor and lands on `recreate`. That
    // bias is deliberate — with no tombstone timestamp to prove the deletion is the later intent,
    // resurrecting one event beats destroying a possibly-wanted item. Tombstones (the common case;
    // GCal keeps them for a long while) carry `updated` and get a real LWW.
    const localNewer = tombstone?.updated ? !isGCalAtLeastAsRecent(tombstone.updated, item.updatedTs ?? '') : (item.updatedTs ?? '') > lastGCalContactTs(item);
    if (localNewer) {
        const cleared = await clearItemMarkers(item, ctx);
        if (cleared) {
            const outcome = await pushItemToGCalWithContext(cleared, pushCtx, ctx.userId);
            ctx.ops.push(...recordedOpsOf(outcome));
            result.recreatedEvents += 1;
        }
        return;
    }
    const trashed = await clearItemMarkers(item, ctx, { status: 'trash', cancelledByGCal: true });
    if (trashed) {
        result.trashedItems += 1;
    }
}

/**
 * Live-event handling for a marker item: restore the link, then converge the two sides.
 *  - local content changed and GCal didn't (or local is the later edit) → push local state to GCal
 *  - otherwise → apply the event through `updateExistingCalendarItem`, whose own gates handle
 *    the GCal-newer merge AND the content-equal quiet-anchor-advance without op churn.
 * LWW compares the pre-restore `updatedTs` — the restore itself bumps it and must not count.
 */
/** Provider factory shape `maybePushToGCal` expects — parameterized so the dev seam can stub GCal writes. */
type SweepProviderFactory = Parameters<typeof maybePushToGCal>[1];

async function relinkLiveMarkerItem(
    item: ItemInterface,
    event: GCalEvent,
    source: CalendarSource,
    providerFactory: SweepProviderFactory,
    ctx: SyncContext,
    result: RelinkSweepResult,
): Promise<void> {
    const preRestoreUpdatedTs = item.updatedTs ?? '';
    const restored = await tryRestoreFromLastKnownEventId(event, source, ctx);
    if (!restored) {
        return; // concurrent restore won
    }
    result.relinkedItems += 1;
    const gcalChanged = event.updated > lastGCalContactTs(item);
    const localChanged = markerItemContentDiffers(item, event);
    const localWins = localChanged && (!gcalChanged || !isGCalAtLeastAsRecent(event.updated, preRestoreUpdatedTs));
    if (localWins) {
        // The restore recorded an op carrying the linked local snapshot — route it through the
        // standard pushback pipeline so the GCal event picks up the local edits (and the item gets
        // its lastPushedToGCalTs stamp).
        const restoreOp = ctx.ops.filter((op) => op.entityType === 'item' && op.entityId === restored._id).pop();
        if (restoreOp) {
            ctx.ops.push(...(await maybePushToGCal(restoreOp, providerFactory)));
        }
        return;
    }
    await updateExistingCalendarItem(restored, event, source, ctx);
}

/** Runs the item half of the sweep. Sequential — marker sets are small and events.get is paced by the loop. */
async function sweepMarkerItems(
    integration: CalendarIntegrationInterface,
    configs: CalendarSyncConfigInterface[],
    provider: CalendarProvider,
    providerFactory: SweepProviderFactory,
    pushCtx: PushContext,
    ctx: SyncContext,
    result: RelinkSweepResult,
): Promise<void> {
    const markerItems = await itemsDAO.findArray(sameAccountMarkerFilter(ctx.userId, integration));
    const sweepable = markerItems.filter((item) => item.status !== 'trash' && !item.routineId && item.lastKnownCalendarEventId);
    for (const item of sweepable) {
        try {
            const found = await findMarkerEventAcrossConfigs(item.lastKnownCalendarEventId as string, configs, provider, integration._id);
            if (!found || found.event.status === 'cancelled') {
                // Gone-event actions are destructive (trash) or outward-facing (recreate) — only
                // allowed when the marker provably belongs to this account. A legacy email-less
                // marker that doesn't resolve here may simply live on an account we can't see: skip.
                if (isMarkerProvenanceProven(item, integration)) {
                    await resolveGoneMarkerItem(item, found?.event ?? null, pushCtx, ctx, result);
                }
                continue;
            }
            await relinkLiveMarkerItem(item, found.event, { integration, config: found.config }, providerFactory, ctx, result);
        } catch (err) {
            console.error(`[gcal-relink-sweep] item sweep failed | itemId=${item._id} eventId=${item.lastKnownCalendarEventId}:`, err);
        }
    }
}

/** Clears a marker routine's lastKnown* fields (optionally deactivating it) and records the op. */
async function clearRoutineMarkers(routine: RoutineInterface, ctx: SyncContext, deactivate: boolean): Promise<RoutineInterface | undefined> {
    const cleared = await writeStamped(routinesDAO, {
        filter: { _id: routine._id, user: ctx.userId, lastKnownCalendarEventId: { $exists: true } },
        set: deactivate ? { active: false } : {},
        unset: LAST_KNOWN_MARKER_FIELDS,
        clock: ctx.now,
    });
    if (!cleared) {
        return undefined;
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'routine', entityId: routine._id, snapshot: cleared, opType: 'update', now: ctx.now }));
    return cleared;
}

/**
 * Gone-master handling for a marker routine, mirroring the item hybrid:
 *  - active routine whose master's cancellation is older than the routine's last local touch (or a
 *    hard 404) → the user still runs this routine: shed markers and mint a fresh series on GCal.
 *  - otherwise → the deletion wins: deactivate and trash the routine's future generated items.
 */
async function resolveGoneMarkerRoutine(
    routine: RoutineInterface,
    tombstone: GCalEvent | null,
    pushCtx: PushContext,
    ctx: SyncContext,
    result: RelinkSweepResult,
): Promise<void> {
    const localNewer = tombstone?.updated ? !isGCalAtLeastAsRecent(tombstone.updated, routine.updatedTs ?? '') : true;
    if (routine.active && localNewer) {
        const cleared = await clearRoutineMarkers(routine, ctx, false);
        if (cleared) {
            const outcome = await pushRoutineToGCalWithContext(cleared, pushCtx, ctx.userId);
            if (outcome.recordedOp) {
                ctx.ops.push(outcome.recordedOp);
            }
            result.recreatedEvents += 1;
        }
        return;
    }
    const cleared = await clearRoutineMarkers(routine, ctx, routine.active === true);
    if (cleared && routine.active) {
        result.deactivatedRoutines += 1;
        // Trash the future generated items the dead series would otherwise keep showing in the app.
        await trashItemsAndRecordOps(ctx, { user: ctx.userId, routineId: routine._id, status: 'calendar', timeStart: { $gte: ctx.now } });
    } else if (cleared) {
        result.clearedMarkers += 1;
    }
}

/** Shared per-integration plumbing threaded through the routine half of the relink sweep. */
interface RoutineSweepContext {
    integration: CalendarIntegrationInterface;
    configs: CalendarSyncConfigInterface[];
    provider: CalendarProvider;
    pushCtx: PushContext;
    ctx: SyncContext;
    result: RelinkSweepResult;
}

/** Groups marker routines by an event-id key, preserving insertion order. */
function groupMarkerRoutinesBy(routines: RoutineInterface[], eventKey: (routine: RoutineInterface) => string): Map<string, RoutineInterface[]> {
    const groups = new Map<string, RoutineInterface[]>();
    for (const routine of routines) {
        const key = eventKey(routine);
        groups.set(key, [...(groups.get(key) ?? []), routine]);
    }
    return groups;
}

/**
 * Resolves one marker-routine group against a single master event id. A LIVE master feeds the
 * supplied import path, whose strong-key restores relink, reactivate, and regenerate items with all
 * the split/dedup invariants already encoded there. A gone/cancelled/recurrence-less master (no
 * series left to relink to) takes the hybrid recreate/deactivate branch — gated on proven marker
 * provenance, same as the item half: a legacy email-less marker that doesn't resolve here may
 * simply live on an account we can't see.
 */
async function resolveMarkerRoutineGroup(
    eventId: string,
    routines: RoutineInterface[],
    importLiveMaster: (event: GCalEvent, source: CalendarSource) => Promise<void>,
    sweep: RoutineSweepContext,
): Promise<void> {
    const { integration, configs, provider, pushCtx, ctx, result } = sweep;
    try {
        const found = await findMarkerEventAcrossConfigs(eventId, configs, provider, integration._id);
        if (!found || found.event.status === 'cancelled' || !hasAtLeastOne(found.event.recurrence ?? [])) {
            for (const routine of routines.filter((r) => isMarkerProvenanceProven(r, integration))) {
                await resolveGoneMarkerRoutine(routine, found?.event ?? null, pushCtx, ctx, result);
            }
            return;
        }
        const before = ctx.ops.length;
        await importLiveMaster(found.event, { integration, config: found.config });
        if (ctx.ops.length > before) {
            result.relinkedRoutines += 1;
        }
    } catch (err) {
        console.error(`[gcal-relink-sweep] routine sweep failed | eventId=${eventId}:`, err);
    }
}

/** Bare-master import for the sweep: the full ordered inbound path, with the user's linked routines as split-classification context. */
async function importBareMasterForSweep(event: GCalEvent, source: CalendarSource, ctx: SyncContext): Promise<void> {
    const existingLinked = await routinesDAO.findArray({
        user: ctx.userId,
        calendarIntegrationId: source.integration._id,
        calendarEventId: { $exists: true },
    });
    await importRecurringMastersOrdered([event], existingLinked, source, ctx);
}

/**
 * Runs the routine half of the sweep. Base marker routines resolve against their bare
 * `lastKnownCalendarEventId` master. Split successors (`calendarRebasedEventId` set) resolve against
 * their OWN raw `_R<anchor>` rebased master instead: after a "this and all following" split the bare
 * id is the capped stump, so fetching only it can never relink the live successor (the
 * stranded-successor bug) — and a gone bare master must never gone-resolve a successor whose own
 * master is alive. Bases run first, mirroring `importRecurringMastersOrdered`'s phase order, so a
 * same-sweep base restore lands before its successor's reactivation.
 */
async function sweepMarkerRoutines(
    integration: CalendarIntegrationInterface,
    configs: CalendarSyncConfigInterface[],
    provider: CalendarProvider,
    pushCtx: PushContext,
    ctx: SyncContext,
    result: RelinkSweepResult,
): Promise<void> {
    const sweep: RoutineSweepContext = { integration, configs, provider, pushCtx, ctx, result };
    const markerRoutines = (await routinesDAO.findArray(sameAccountMarkerFilter(ctx.userId, integration))).filter((r) => r.lastKnownCalendarEventId);
    const bases = markerRoutines.filter((r) => !r.calendarRebasedEventId);
    const successors = markerRoutines.filter((r) => r.calendarRebasedEventId);
    for (const [eventId, group] of groupMarkerRoutinesBy(bases, (r) => r.lastKnownCalendarEventId as string)) {
        await resolveMarkerRoutineGroup(eventId, group, (event, source) => importBareMasterForSweep(event, source, ctx), sweep);
    }
    for (const [rebasedId, group] of groupMarkerRoutinesBy(successors, (r) => r.calendarRebasedEventId as string)) {
        // Straight into the phase-2 successor path — `tryRestoreSplitSuccessorFromMarkers` is keyed
        // on exactly this (raw rebased id, bare lastKnown marker) pair.
        await resolveMarkerRoutineGroup(
            rebasedId,
            group,
            (event, source) => importRecurringEventAsRoutine(event, source, ctx, { forceSplitSuccessor: true }),
            sweep,
        );
    }
}

// ── Orphaned done-item repair (link lost before the Google create round-tripped) ──

/**
 * How far back the repair looks. Rows older than this were completed long before the carry-forward
 * fix shipped and are unlikely to still matter on Google; the window also keeps the per-full-sync
 * `events.get` probe count bounded for users with a long history of unlinked done items.
 */
const ORPHANED_DONE_REPAIR_WINDOW_DAYS = 60;

/**
 * Done standalone items that may have lost their Google link to the pre-carry-forward
 * `replaceById` wipe: completed in-app (so `timeStart` is still on the row), never linked, never
 * disconnect-kept, not routine-generated, recent. A row stamped with another integration belongs
 * to that calendar's push and is skipped.
 */
function orphanedDoneCandidatesFilter(userId: string, integration: CalendarIntegrationInterface, now: string) {
    // An orphan needs a create AND the link-wiping write, both after this integration existed — so
    // nothing updated before `integration.createdTs` can be one. Without this floor a first connect
    // (or a reconnect, which mints a new integration id) would probe every recent done timed item,
    // each a guaranteed miss since the deterministic id hashes the brand-new integration id.
    const windowFloor = dayjs(now).subtract(ORPHANED_DONE_REPAIR_WINDOW_DAYS, 'day').toISOString();
    const floor = integration.createdTs > windowFloor ? integration.createdTs : windowFloor;
    return {
        user: userId,
        status: 'done' as const,
        calendarEventId: { $exists: false },
        lastKnownCalendarEventId: { $exists: false },
        routineId: { $exists: false },
        // `$type` rather than `$exists`: a snapshot serialized with `timeStart: undefined` lands as null.
        timeStart: { $type: 'string' as const },
        updatedTs: { $gte: floor },
        $or: [{ calendarIntegrationId: { $exists: false } }, { calendarIntegrationId: integration._id }],
    };
}

/** One integration, the Google client reading it, and the factory the pushback pipeline builds its writer from. */
export interface OrphanRepairTarget {
    integration: CalendarIntegrationInterface;
    provider: CalendarProvider;
    providerFactory: SweepProviderFactory;
    /**
     * The calendars to probe. The per-calendar sync pass passes just the calendar it is syncing (the
     * pass runs once per calendar, so probing all of them there would cost candidates × M² calls);
     * the whole-integration callers (maintenance, dev seam) leave it out → every enabled calendar.
     */
    configs?: NonEmptyArray<CalendarSyncConfigInterface>;
}

/**
 * Re-links `done` items whose Google event survived the link loss. Items pushed by the app carry
 * a deterministic event id (`buildDeterministicGCalId(itemId, integrationId)`), so the row can be
 * matched to its event with a single `events.get` per enabled calendar — no title/time guessing,
 * and a hit proves the event is ours. Each relinked row then goes through the regular done push
 * (`handleItemPush`) so the ✓ marker the original completion never delivered lands on Google; a
 * failed ✓ is surfaced on the relink op so SyncIssues Retry re-fires it.
 *
 * Runs on every full sync BEFORE the event import (the import must find the relinked done row and
 * update it, instead of creating a second, open row for the same event) and from the on-demand
 * "Repair sync" sweep. Scope is deliberately `done` only: a `calendar` row re-links through the
 * outbound backfill's 409 path, and a trash row's event is left in place — deleting on inference
 * is outward-facing. Sequential and paced like the backfill. Returns the number of rows relinked.
 */
export async function relinkOrphanedDoneItems(target: OrphanRepairTarget, ctx: SyncContext): Promise<number> {
    const configs = target.configs ?? (await calendarSyncConfigsDAO.findEnabledByIntegration(target.integration._id));
    if (!hasAtLeastOne(configs)) {
        return 0;
    }
    const candidates = await itemsDAO.findArray(orphanedDoneCandidatesFilter(ctx.userId, target.integration, ctx.now));
    // `let` + for-loop (not reduce): the loop must be able to stop early on dead credentials.
    let relinkedCount = 0;
    for (const item of candidates) {
        try {
            relinkedCount += (await repairOneOrphanedDoneItem(item, target, configs, ctx)) ? 1 : 0;
            await sleep(BACKFILL_PACE_MS);
        } catch (err) {
            console.error(`[gcal-relink-sweep] orphaned done-item repair failed | itemId=${item._id}:`, err);
            // Dead credentials fail every probe the same way — stop instead of burning the loop.
            if (isInvalidGrantError(err)) {
                break;
            }
        }
    }
    return relinkedCount;
}

/** Probes, relinks and pushes one candidate. True when the row was relinked. */
async function repairOneOrphanedDoneItem(
    item: ItemInterface,
    target: OrphanRepairTarget,
    configs: NonEmptyArray<CalendarSyncConfigInterface>,
    ctx: SyncContext,
): Promise<boolean> {
    if (!item._id) {
        return false;
    }
    const eventId = buildDeterministicGCalId(item._id, target.integration._id);
    const found = await findMarkerEventAcrossConfigs(eventId, configs, target.provider, target.integration._id);
    if (!found || found.event.status === 'cancelled') {
        return false;
    }
    // Another row already linked to this event (an import that ran before this repair existed) —
    // linking a second row would leave two items on one event; leave it for the duplicate heal.
    const otherOwner = await itemsDAO.findOne({ user: ctx.userId, calendarEventId: eventId, _id: { $ne: item._id } });
    if (otherOwner) {
        console.warn(`[gcal-relink-sweep] orphaned done item skipped — event already linked to another row | itemId=${item._id} ownerId=${otherOwner._id}`);
        return false;
    }
    const relinkOp = await stampRelinkedDoneItem(item._id, { integration: target.integration, config: found.config }, found.event, ctx);
    if (!relinkOp) {
        return false;
    }
    const outcome = await handleItemPush(relinkOp.snapshot as ItemInterface, ctx.userId, target.providerFactory, 'none');
    await surfacePushFailure(relinkOp, outcome);
    ctx.ops.push(...(outcome?.recordedOp ? [outcome.recordedOp] : []));
    return true;
}

/** Writes the link onto the done row (only if still unlinked) and records the op. Returns the op, or undefined when another writer got there first. */
async function stampRelinkedDoneItem(itemId: string, source: CalendarSource, event: GCalEvent, ctx: SyncContext): Promise<OperationInterface | undefined> {
    const relinked = await writeStamped(itemsDAO, {
        filter: { _id: itemId, user: ctx.userId, calendarEventId: { $exists: false } },
        set: {
            calendarEventId: event.id,
            calendarIntegrationId: source.integration._id,
            calendarSyncConfigId: source.config._id,
            ...(event.htmlLink ? { htmlLink: event.htmlLink } : {}),
        },
        clock: ctx.now,
    });
    if (!relinked) {
        return undefined;
    }
    console.log(`[gcal-relink-sweep] relinked orphaned done item | itemId=${itemId} eventId=${event.id}`);
    const op = await recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot: relinked, opType: 'update', now: ctx.now });
    ctx.ops.push(op);
    return op;
}

/**
 * Active relink sweep: resolves every same-account `lastKnown*` marker by fetching its event
 * DIRECTLY by id, instead of hoping the event shows up in a sync window. This is what makes
 * disconnect→reconnect self-healing: a full sync's `timeMin` cutoff and the syncToken's
 * modified-since contract both permanently miss past/unmodified events (the "stranded marker" bug),
 * leaving items unlinked with pushback suppressed — local edits then silently never reach GCal.
 * Runs after every full sync (which includes the reconnect's initial import) and from the
 * `/maintenance/relink-calendar-markers` endpoint. Idempotent: every write is conditional on the
 * marker still existing, so concurrent sweeps and inbound restores race safely.
 */
export async function relinkStrandedMarkers(
    integration: CalendarIntegrationInterface,
    provider: CalendarProvider,
    ctx: SyncContext,
    // The default rebuilds a real Google provider for the pushback pipeline; the dev seam passes a
    // stub factory so e2e runs never touch the network.
    providerFactory: SweepProviderFactory = buildProvider,
): Promise<RelinkSweepResult> {
    const result = emptySweepResult();
    const configs = await calendarSyncConfigsDAO.findEnabledByIntegration(integration._id);
    if (!hasAtLeastOne(configs)) {
        return result;
    }
    const defaultConfig = configs.find((cfg) => cfg.isDefault) ?? configs[0];
    const pushCtx: PushContext = { integration, config: defaultConfig, provider, timeZone: defaultConfig.timeZone ?? 'UTC' };
    await sweepMarkerItems(integration, configs, provider, providerFactory, pushCtx, ctx, result);
    await sweepMarkerRoutines(integration, configs, provider, pushCtx, ctx, result);
    const total = Object.values(result).reduce((a, b) => a + b, 0);
    if (total > 0) {
        console.log(`[gcal-relink-sweep] done | userId=${ctx.userId} integrationId=${integration._id} ${JSON.stringify(result)}`);
    }
    return result;
}

/**
 * On-demand, whole-user relink sweep for the `/maintenance/relink-calendar-markers` endpoint: runs
 * `relinkStrandedMarkers` against every active integration and fans the recorded ops out to SSE +
 * web push (same contract as the manual-sync route) so all the user's devices pull the repairs.
 * Existing stranded entities heal immediately — no disconnect/reconnect cycle needed.
 */
export async function relinkCalendarMarkersForUser(userId: string): Promise<RelinkSweepResult> {
    const integrations = await calendarIntegrationsDAO.findByUserDecrypted(userId);
    const now = dayjs().toISOString();
    const ops: OperationInterface[] = [];
    const totals = emptySweepResult();
    for (const integration of integrations) {
        if (revokedIntegrationBody(integration)) {
            continue; // no usable credentials — its markers stay put until the user reconnects
        }
        const provider = buildProvider(integration, userId);
        const ctx: SyncContext = { userId, now, ops };
        const result = await relinkStrandedMarkers(integration, provider, ctx);
        result.relinkedDoneItems += await relinkOrphanedDoneItems({ integration, provider, providerFactory: buildProvider }, ctx);
        for (const key of Object.keys(totals) as Array<keyof RelinkSweepResult>) {
            totals[key] += result[key];
        }
    }
    if (ops.length > 0) {
        notifyUserViaSse(userId, { type: 'update', ts: now });
        await notifyViaWebPush(userId, null, ops, now).catch((err) => {
            console.error(`[gcal-relink-sweep] web push failed for user ${userId}:`, err);
        });
    }
    return totals;
}

/** Syncs a single calendar config: routine exceptions + event import. Returns the number of routines synced. */
async function syncSingleCalendar(
    config: CalendarSyncConfigInterface,
    integration: CalendarIntegrationInterface,
    provider: GoogleCalendarProvider,
    ctx: SyncContext,
): Promise<number> {
    // Refresh the cached timezone on every sync so changes in Google Calendar are picked up.
    await refreshTimeZone(config, provider);

    const since = config.lastSyncedTs ?? dayjs(0).toISOString();
    const linkedRoutines = await routinesDAO.findArray({
        user: ctx.userId,
        calendarIntegrationId: integration._id,
        calendarEventId: { $exists: true },
        // Inactive routines no longer generate items — skip exception sync to avoid redundant
        // DB writes and prevent overwriting the deactivation state on repeated syncs.
        active: { $ne: false },
        // Include routines explicitly linked to this config, plus legacy routines without a config link.
        $or: [{ calendarSyncConfigId: config._id }, { calendarSyncConfigId: { $exists: false } }],
    });

    const syncCtx: RoutineSyncCtx = {
        userId: ctx.userId,
        since,
        now: ctx.now,
        calendarId: config.calendarId,
        ops: ctx.ops,
        ...(config.timeZone ? { timeZone: config.timeZone } : {}),
    };
    await Promise.all(linkedRoutines.map((routine) => syncRoutineExceptions(routine, provider, syncCtx)));

    const source: CalendarSource = { integration, config };
    const syncResult = await fetchEventsWithSyncToken(config, provider, ctx.now);
    // Before the import, on full syncs only: a done row that lost its link must be re-linked first,
    // or the authoritative snapshot below imports its (deterministic-id) event as a second, open item.
    if (syncResult.fullSyncTimeMin) {
        await relinkOrphanedDoneItems({ integration, provider, providerFactory: buildProvider, configs: [config] }, ctx);
    }
    await importCalendarEvents(source, syncResult.events, ctx, syncResult.fullSyncTimeMin);
    await calendarSyncConfigsDAO.upsertSyncToken(config._id, syncResult.nextSyncToken, ctx.now);

    // A full sync (reconnect's initial import, or a 410 syncToken recovery) is the moment stranded
    // lastKnown* markers must be actively resolved — the window/syncToken contracts above will never
    // surface a past or since-unmodified event, so waiting for it to "arrive" strands the entity
    // forever. Incremental deltas skip this: the sweep is idempotent but costs a Google round-trip
    // per marker, which doesn't belong on the webhook hot path.
    if (syncResult.fullSyncTimeMin) {
        await relinkStrandedMarkers(integration, provider, ctx);
        // After relink so restored routine links participate: re-anchor routines stranded on a
        // capped/deleted link of a GCal split chain, and retire routines whose chain is over. Full
        // syncs only, for the same reason as the relink sweep — a capped-in-the-past master never
        // re-enters any sync window on its own, and chain resolution costs Google round-trips.
        await healSplitChainAnchors(source, provider, ctx);
    }

    return linkedRoutines.length;
}

/**
 * Fetches events using the syncToken if available, falling back to a full sync.
 * On 410 Gone (token expired), clears the token and retries as a full sync.
 */
async function fetchEventsWithSyncToken(config: CalendarSyncConfigInterface, provider: GoogleCalendarProvider, now: string): Promise<EventSyncResult> {
    // Full-sync timeMin uses start-of-today (in the calendar's timezone) so events earlier today
    // are still returned. Without this, GCal's `timeMin=now` filter drops them at the API layer.
    const timeMin = startOfTodayInTz(now, config.timeZone ?? 'UTC');
    if (config.syncToken) {
        try {
            return await provider.listEventsIncremental(config.calendarId, config.syncToken);
        } catch (err) {
            if (err instanceof SyncTokenInvalidError) {
                console.warn(`[calendar] syncToken expired for config ${config._id}, falling back to full sync`);
                await calendarSyncConfigsDAO.upsertSyncToken(config._id, '', config.lastSyncedTs ?? dayjs(0).toISOString());
                return fullSyncFrom(provider, config.calendarId, timeMin);
            }
            throw err;
        }
    }
    return fullSyncFrom(provider, config.calendarId, timeMin);
}

/**
 * Runs a full event sync and stamps `fullSyncTimeMin` on the result, marking the `events` array as
 * an authoritative snapshot of `[timeMin, ∞)`. The importer uses this to drive its reconciliation
 * sweep — see `EventSyncResult.fullSyncTimeMin`.
 */
async function fullSyncFrom(provider: CalendarProvider, calendarId: string, timeMin: string): Promise<EventSyncResult> {
    const result = await provider.listEventsFull(calendarId, timeMin);
    return { ...result, fullSyncTimeMin: timeMin };
}

// ── Calendar event import ─────────────────────────────────────────────────────

/**
 * Imports pre-fetched Google Calendar events as `calendar` items or routines.
 * - Recurring master events (with `recurrence`) are imported as routines.
 * - Events whose id matches an existing routine's calendarEventId are also routed to the
 *   routine path — cancelled master events from incremental sync often lack the `recurrence`
 *   field, but still need to deactivate the corresponding routine.
 * - Instances whose recurringEventId belongs to a linked routine are skipped (managed by exception sync).
 * - All other events are upserted as individual calendar items.
 *
 * When `fullSyncTimeMin` is provided, `events` is an authoritative snapshot of `[fullSyncTimeMin, ∞)`
 * (a full sync), so a reconciliation sweep trashes orphaned local items whose GCal event vanished
 * within that window. It is `undefined` on incremental deltas, which are not snapshots — the sweep
 * must never run on them.
 */
// Exported for unit testing — regression coverage for split-chain convergence drives real inbound
// batches through this importer without mocking the whole Google transport.
export async function importCalendarEvents(source: CalendarSource, events: GCalEvent[], ctx: SyncContext, fullSyncTimeMin?: string): Promise<void> {
    // Fetch existing linked routines so we can also route events that match a known routine
    // calendarEventId — handles cancelled masters that arrive without a `recurrence` field.
    const existingLinkedRoutines = await routinesDAO.findArray({
        user: ctx.userId,
        calendarIntegrationId: source.integration._id,
        calendarEventId: { $exists: true },
    });
    // Stored `calendarEventId` is always the bare master id (normalized at write time by
    // `importRecurringEventAsRoutine`). Inbound ids may still carry the `_R<...>` rebased-master
    // suffix, so normalize on both sides of every comparison below.
    const knownRoutineEventIds = new Set(existingLinkedRoutines.map((r) => r.calendarEventId).filter((id): id is string => Boolean(id)));

    const isRecurringMaster = (e: GCalEvent) => hasAtLeastOne(e.recurrence ?? []) || knownRoutineEventIds.has(normalizeMasterEventId(e.id));
    const recurringMasters = events.filter(isRecurringMaster);
    const regularEvents = events.filter((e) => !isRecurringMaster(e));

    // Import recurring masters as routines, ordered so a GCal "this and all following" split is
    // handled deterministically: the capped base master must pause its routine BEFORE the open-ended
    // `_R<…>` successor inserts its own active routine on the same bare id (else the active-partial
    // unique index would reject the successor). See `classifyRecurringMaster`.
    await importRecurringMastersOrdered(recurringMasters, existingLinkedRoutines, source, ctx);

    // Re-fetch after importing new recurring masters so freshly created routines are included.
    const allLinkedRoutines = await routinesDAO.findArray({
        user: ctx.userId,
        calendarIntegrationId: source.integration._id,
        calendarEventId: { $exists: true },
    });
    const routineEventIds = new Set(allLinkedRoutines.map((r) => r.calendarEventId).filter((id): id is string => Boolean(id)));

    // Detect GCal series splits ("this and all following") and link new routines to their parent.
    await detectAndLinkSplits(existingLinkedRoutines, allLinkedRoutines, recurringMasters, ctx);

    // An instance's `recurringEventId` can also carry the `_R<...>` rebased-master suffix; normalize
    // before lookup so series instances are correctly filtered out (otherwise they'd surface as
    // duplicate standalone items alongside the routine-generated ones).
    const eventsToUpsert = regularEvents.filter((e) => !e.recurringEventId || !routineEventIds.has(normalizeMasterEventId(e.recurringEventId)));
    await Promise.all(eventsToUpsert.map((event) => upsertCalendarItem(event, source, ctx)));

    // On a full sync only, trash local items whose GCal event vanished from the snapshot window.
    // Heals deletions missed while sync was down (expired syncToken, disconnected integration, event
    // aged past `timeMin` before a post-deletion delta arrived) — the reactive cancelled-tombstone
    // path can never fire for those, so without this the orphaned item lingers forever.
    if (fullSyncTimeMin) {
        await reconcileVanishedCalendarItems(source, events, fullSyncTimeMin, ctx);
    }
}

/**
 * Window-scoped reconciliation: trashes non-routine `calendar` items whose `timeStart` falls inside
 * the full-sync window `[timeMin, ∞)` but whose `calendarEventId` was NOT in the returned event set.
 * Such an item's GCal event is provably gone (a full sync with `showDeleted` is an authoritative
 * snapshot of the window), so it is stamped `cancelledByGCal: true` via the same path as a reactive
 * cancellation. Window-bounded by `timeStart >= timeMin` so it never touches items outside the range
 * Google actually returned (e.g. past items, or events on a different sync config).
 */
async function reconcileVanishedCalendarItems(source: CalendarSource, events: GCalEvent[], timeMin: string, ctx: SyncContext): Promise<void> {
    // Normalize the returned ids the same way they're stored, so a rebased `_R<…>` suffix never makes
    // a still-present event look vanished. `listEventsFull` is `singleEvents:false`, so this set holds
    // bare MASTER ids — never per-instance ids.
    const presentEventIds = new Set(events.map((e) => normalizeMasterEventId(e.id)));
    const linkedItems = await itemsDAO.findArray({
        user: ctx.userId,
        status: 'calendar',
        calendarSyncConfigId: source.config._id,
        routineId: { $exists: false },
        calendarEventId: { $exists: true },
    });
    const vanished = linkedItems.filter((item) => isVanishedInWindow(item, presentEventIds, timeMin, ctx.now));
    await Promise.all(
        vanished.map((item) => {
            console.log(`[gcal-sync] reconcile: trashing orphaned calendar item — GCal event vanished | itemId=${item._id} eventId=${item.calendarEventId}`);
            return trashItem(item, ctx, { cancelledByGCal: true });
        }),
    );
}

/**
 * True when a linked calendar item should be trashed by the full-sync reconciliation sweep: its
 * event start is inside the snapshot window AND its master event id is absent from the snapshot AND
 * it isn't still propagating to GCal.
 */
function isVanishedInWindow(item: ItemInterface, presentMasterEventIds: Set<string>, timeMin: string, now: string): boolean {
    // Window check in code with dayjs rather than a Mongo `$gte` on `timeStart`: that field is a
    // UTC-offset ISO datetime for timed events but a bare `YYYY-MM-DD` for all-day ones, so a
    // lexicographic string compare against `timeMin` is unreliable across the two forms.
    const inWindow = Boolean(item.timeStart) && !dayjs(item.timeStart).isBefore(dayjs(timeMin));
    if (!inWindow || !item.calendarEventId) {
        return false;
    }
    // Only bare-master-form ids are comparable against the master-only `listEventsFull` snapshot. An
    // instance-form id (`<master>_<YYYYMMDD[THHMMSSZ]>`) is never returned as its own master, so
    // trashing on its absence would be a false positive — skip it. (Routine-generated instances are
    // already excluded by the `routineId` query filter; this guards a non-routine item that happens
    // to carry an instance-form id.)
    const eventId = normalizeMasterEventId(item.calendarEventId);
    if (isInstanceFormEventId(eventId)) {
        return false;
    }
    // Shield items whose create/update may still be propagating to GCal's list index.
    return !presentMasterEventIds.has(eventId) && !isRecentlyTouchedForReconcile(item, now);
}

/** True when a raw GCal master id carries the `_R<YYYYMMDD[THHMMSS[Z]]>` rebased-master suffix. */
function hasRebasedSuffix(rawId: string): boolean {
    return rawId !== normalizeMasterEventId(rawId);
}

/** True when an rrule string has no UNTIL clause (an open-ended, still-live series). */
function isOpenRrule(rrule: string): boolean {
    return !rrule.includes('UNTIL=');
}

/**
 * Classify an inbound recurring-master event in the context of its sync batch + existing routines.
 *
 * A GCal "this and all following" split produces TWO masters that both normalize to one bare id:
 * the capped base `<id>` (gains a past UNTIL) and an open-ended successor `<id>_R<anchor>`. The
 * unconditional `normalizeMasterEventId` in `importRecurringEventAsRoutine` would collapse the
 * successor onto the base routine and never onboard it as its own live series → the series goes
 * invisible in the app. We must instead route the successor to its own NEW active routine.
 *
 * - `'splitSuccessor'`: an open-ended `_R<…>` event whose series is also represented by a capped/cancelled
 *   master in this batch (the bare base, or an earlier `_R` link when an already-split series is split
 *   AGAIN), OR by an existing routine on the bare id that is capped (UNTIL), inactive, or keyed to a
 *   DIFFERENT `_R` anchor. This is the live tail of a split — onboard it as a distinct routine keyed on
 *   the BARE id (GCal's instance ids use the bare id, so `buildCalendarInstanceEventId` matches → no
 *   duplicate items).
 * - `'reReport'`: everything else, including the case where ONLY the `_R` event arrives with no
 *   capped sibling/routine (Google re-reporting a single master with a rebased id). Keep the existing
 *   normalize-onto-existing behavior — this preserves the duplicate-items fix.
 *
 * Exported for unit testing.
 */
export function classifyRecurringMaster(event: GCalEvent, batch: GCalEvent[], existingRoutines: RoutineInterface[]): 'reReport' | 'splitSuccessor' {
    if (!hasRebasedSuffix(event.id) || event.status !== 'confirmed') {
        return 'reReport';
    }
    const rrule = extractRrule(event.recurrence ?? []);
    if (!rrule || !isOpenRrule(rrule)) {
        return 'reReport';
    }
    const bareId = normalizeMasterEventId(event.id);
    // (4a) A distinct master on the same series in this batch that is itself capped or cancelled. Matched
    // on the NORMALIZED id, not the bare id alone: a re-split of an already-split series caps the previous
    // `_R` link, not the bare base, and that capped link is the only sibling the batch carries.
    const cappedSiblingInBatch = batch.some((e) => {
        if (e.id === event.id || normalizeMasterEventId(e.id) !== bareId) {
            return false;
        }
        if (e.status === 'cancelled') {
            return true;
        }
        const siblingRrule = extractRrule(e.recurrence ?? []);
        return siblingRrule !== null && !isOpenRrule(siblingRrule);
    });
    // (4b) An existing routine on the bare id that is already capped (UNTIL) or paused.
    const cappedExistingRoutine = existingRoutines.some((r) => r.calendarEventId === bareId && (!r.active || !isOpenRrule(r.rrule)));
    // (4c) An existing routine keyed to a DIFFERENT `_R` anchor. Anchors strictly increase per split and
    // only an OPEN `_R` event reaches this point, so this event is a later segment of that routine's
    // series — the shape a Class A chain re-anchor leaves behind (one active row on `_R<n>`) when the
    // series is split again. Without this rule the open `_R<n+1>` falls to phase 1, where the claimed
    // row is excluded and an active lineage-less twin is minted instead.
    const rekeyedSuccessorOnSeries = existingRoutines.some(
        (r) => r.calendarEventId === bareId && Boolean(r.calendarRebasedEventId) && r.calendarRebasedEventId !== event.id,
    );
    return cappedSiblingInBatch || cappedExistingRoutine || rekeyedSuccessorOnSeries ? 'splitSuccessor' : 'reReport';
}

/**
 * Imports recurring masters in an order that makes "this and all following" splits deterministic.
 *  - Phase 1 (sequential): base/capped masters + `reReport` events. Running the capped base FIRST
 *    pauses its routine (active:false) before any successor inserts.
 *  - Phase 2 (sequential per bare-id group): `_R<…>` split successors. Sequencing per bare id avoids
 *    a Promise.all race when GCal split the same series twice (two `_R` masters → one bare id).
 *  - Phase 2b: capped `_R<…>` masters still owned by a successor — the series was ended on its tail.
 *  - Phase 3: reap successors orphaned by a cancelled master.
 */
async function importRecurringMastersOrdered(
    masters: GCalEvent[],
    existingRoutines: RoutineInterface[],
    source: CalendarSource,
    ctx: SyncContext,
): Promise<void> {
    const successors = masters.filter((e) => classifyRecurringMaster(e, masters, existingRoutines) === 'splitSuccessor');
    const ownedCappedTails = masters.filter((e) => isOwnedCappedSplitTail(e, masters, existingRoutines) && hasEndedBy(e, ctx.now));
    const deferredIds = new Set([...successors, ...ownedCappedTails].map((e) => e.id));
    const phaseOne = masters.filter((e) => !deferredIds.has(e.id));

    for (const event of phaseOne) {
        await importRecurringMasterIsolated(event, source, ctx);
    }
    // Group successors by bare id; run each group sequentially so two successors on the same series
    // don't race their inserts. Distinct series run in parallel — safe against the unique active index
    // because its key includes calendarEventId, which differs per group, and all events here share one
    // `source` (single integration). A future multi-integration importCalendarEvents would need to
    // re-check this invariant.
    const byBareId = new Map<string, GCalEvent[]>();
    for (const event of successors) {
        const key = normalizeMasterEventId(event.id);
        byBareId.set(key, [...(byBareId.get(key) ?? []), event]);
    }
    await Promise.all(
        [...byBareId.values()].map(async (group) => {
            for (const event of group) {
                await importRecurringMasterIsolated(event, source, ctx, { forceSplitSuccessor: true });
            }
        }),
    );
    // Phase 2b: after phase 2, so a same-batch re-split has already re-keyed the live successor onto its new
    // anchor — the capped link then owns nothing and is skipped instead of capping the live series.
    for (const tail of ownedCappedTails) {
        await applyCappedSplitTailIsolated(tail, source, ctx);
    }
    // Phase 3: retire successors stranded active on series this batch cancelled. Must run last — see
    // `reapOrphanedSeriesSuccessors` for why sweeping any earlier destroys a live same-batch tail.
    await reapOrphanedSeriesSuccessors(masters, source, ctx);
}

/**
 * A confirmed `_R<anchor>` master carrying an UNTIL whose raw id is the stored rebased key of an existing
 * split successor: the organizer ENDED the live tail of a split series. Google sends no per-occurrence
 * cancellations for that — the UNTIL on this master is the only signal. Phase 1 must not take it: its bare-id
 * resolution prefers the inactive base, which then absorbs the tail's UNTIL while the successor stays open and
 * keeps generating occurrences Google no longer has (every done-marker on them then 400s).
 *
 * Applying it is destructive (pause + trash past the UNTIL), so a batch that also carries an OPEN `_R` master
 * on the same series is a re-split, not an ending: phase 2 re-keys the successor onto that new tail, and the
 * capped link is left alone even if that import fails. Residual risk: a re-split whose cap and new tail land
 * in DIFFERENT deltas caps the successor first; the new tail's arrival reactivates it (`newlyLosesUntil`)
 * but the items trashed in between stay trashed.
 *
 * Exported for unit testing.
 */
export function isOwnedCappedSplitTail(event: GCalEvent, batch: GCalEvent[], existingRoutines: RoutineInterface[]): boolean {
    if (!hasRebasedSuffix(event.id) || event.status !== 'confirmed') {
        return false;
    }
    const rrule = extractRrule(event.recurrence ?? []);
    if (!rrule || isOpenRrule(rrule) || hasOpenSiblingTailInBatch(event, batch)) {
        return false;
    }
    return existingRoutines.some((routine) => routine.calendarRebasedEventId === event.id);
}

/**
 * The master's UNTIL already lies in the past. Phase 2b claims only such tails: pausing a routine trashes
 * ALL its future items, so a tail the organizer ends on a FUTURE date would lose the real meetings still
 * ahead of it. Those stay on the legacy phase-1 path until the date passes.
 */
function hasEndedBy(master: GCalEvent, now: string): boolean {
    const until = extractUntilFromRrule(extractRrule(master.recurrence ?? []) ?? '');
    return until !== null && dayjs(until).isBefore(dayjs(now));
}

function hasOpenSiblingTailInBatch(tail: GCalEvent, batch: GCalEvent[]): boolean {
    const bareId = normalizeMasterEventId(tail.id);
    return batch.some((e) => {
        if (e.id === tail.id || e.status !== 'confirmed' || !hasRebasedSuffix(e.id) || normalizeMasterEventId(e.id) !== bareId) {
            return false;
        }
        const rrule = extractRrule(e.recurrence ?? []);
        return rrule !== null && isOpenRrule(rrule);
    });
}

/** Per-series fault isolation, mirroring `importRecurringMasterIsolated`. */
async function applyCappedSplitTailIsolated(rawEvent: GCalEvent, source: CalendarSource, ctx: SyncContext): Promise<void> {
    try {
        await applyCappedSplitTail(rawEvent, source, ctx);
    } catch (err) {
        console.error('[gcal-sync] capped split-tail import failed — skipping series', { eventId: rawEvent.id, err });
    }
}

/** Applies an ended tail master to the successor routine that still owns its `_R` id (see `isOwnedCappedSplitTail`). */
async function applyCappedSplitTail(rawEvent: GCalEvent, source: CalendarSource, ctx: SyncContext): Promise<void> {
    const owner = await findSplitSuccessorByRebasedId(rawEvent.id, source, ctx);
    const rrule = extractRrule(rawEvent.recurrence ?? []);
    if (!owner || !rrule) {
        return;
    }
    if (owner.lastPushedToGCalTs && isOwnEcho(owner.lastPushedToGCalTs, rawEvent.updated)) {
        return;
    }
    console.log('[gcal-sync] capping split successor from its own ended master', { rebasedId: rawEvent.id, routineId: owner._id });
    // `newlyGainsUntil` inside pauses the routine and trashes its items past the UNTIL — inbound only, no GCal write.
    await updateRoutineFromGCal(owner, { ...rawEvent, id: normalizeMasterEventId(rawEvent.id) }, rrule, source, ctx);
}

/**
 * Per-series fault isolation: one broken recurring series must not abort the whole integration's
 * sync. Pre-isolation, a single routine-import throw here left the syncToken stuck, so every retry
 * replayed the same delta into the same crash — cancellation tombstones for UNRELATED items stayed
 * unapplied for days. The failed series is logged loudly and self-heals on a later delta or full sync.
 */
async function importRecurringMasterIsolated(
    event: GCalEvent,
    source: CalendarSource,
    ctx: SyncContext,
    opts?: { forceSplitSuccessor?: boolean },
): Promise<void> {
    try {
        await importRecurringEventAsRoutine(event, source, ctx, opts);
    } catch (err) {
        console.error(`[gcal-sync] recurring-master import failed — skipping series | eventId=${event.id}`, err);
    }
}

const normalizeTitle = (t: string) => t.trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Pick the most likely parent routine for a newly-imported GCal recurring master that looks like
 * a "this and following" split tail. Google exposes no lineage signal linking the new master to
 * the original, so we stack heuristics: same sync config, tight 0–1 day gap between the
 * original's UNTIL and the tail's first occurrence, and an exact normalized title match.
 * Ties broken by smallest absolute gap, then by _id for determinism.
 *
 * We deliberately do NOT compare BYDAY: the whole point of "this and following" is that the user
 * changed the schedule (often the weekday), so a MO→TU split would be the expected pattern and
 * any disjoint-weekday veto would false-negative exactly the real splits we need to detect.
 *
 * Exported for unit testing.
 */
export function pickSplitParent(args: {
    tail: { title: string; rrule: string; calendarSyncConfigId: string | undefined; tailStart: string };
    candidates: RoutineInterface[];
}): RoutineInterface | null {
    const tailTitleNorm = normalizeTitle(args.tail.title);
    const tailStartDay = dayjs(args.tail.tailStart).startOf('day');

    const passing = args.candidates.flatMap((candidate) => {
        if (candidate.calendarSyncConfigId !== args.tail.calendarSyncConfigId) {
            return [];
        }
        const until = extractUntilFromRrule(candidate.rrule);
        if (!until) {
            return [];
        }
        const gapDays = tailStartDay.diff(dayjs(until).startOf('day'), 'day');
        if (gapDays < 0 || gapDays > 1) {
            return [];
        }
        if (normalizeTitle(candidate.title) !== tailTitleNorm) {
            return [];
        }
        return [{ candidate, gapAbsMs: Math.abs(dayjs(args.tail.tailStart).diff(dayjs(until))) }];
    });

    if (!hasAtLeastOne(passing)) {
        return null;
    }
    passing.sort((a, b) => a.gapAbsMs - b.gapAbsMs || a.candidate._id.localeCompare(b.candidate._id));
    return passing[0].candidate;
}

/**
 * Detect GCal series splits: when "this and all following" is used in GCal, the original series
 * gains UNTIL and a new master is created. Link the new routine to the original via splitFromRoutineId
 * by running pickSplitParent against existing capped candidates.
 */
async function detectAndLinkSplits(
    routinesBeforeImport: RoutineInterface[],
    routinesAfterImport: RoutineInterface[],
    masterEvents: GCalEvent[],
    ctx: SyncContext,
): Promise<void> {
    const existingIds = new Set(routinesBeforeImport.map((r) => r._id));
    const newRoutines = routinesAfterImport.filter((r) => !existingIds.has(r._id));
    if (!hasAtLeastOne(newRoutines)) {
        return;
    }

    const parentCandidates = routinesAfterImport.filter((r) => existingIds.has(r._id) && r.rrule.includes('UNTIL='));

    for (const tail of newRoutines) {
        if (tail.splitFromRoutineId) {
            continue;
        }

        // Match on the normalized master id — `tail.calendarEventId` is stored normalized by
        // `importRecurringEventAsRoutine`, while `masterEvents` carries raw GCal ids that may
        // still bear the `_R<…>` rebased-master suffix.
        const event = masterEvents.find((e) => normalizeMasterEventId(e.id) === tail.calendarEventId);
        if (!event) {
            continue;
        }

        const parent = pickSplitParent({
            tail: { title: tail.title, rrule: tail.rrule, calendarSyncConfigId: tail.calendarSyncConfigId, tailStart: event.timeStart },
            candidates: parentCandidates,
        });
        if (!parent) {
            continue;
        }

        const linked = await writeStamped(routinesDAO, {
            filter: { _id: tail._id, user: ctx.userId },
            set: { splitFromRoutineId: parent._id },
            clock: ctx.now,
        });
        if (linked) {
            ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'routine', entityId: tail._id, snapshot: linked, opType: 'update', now: ctx.now }));
        }
    }
}

// ── Recurring event → routine import ─────────────────────────────────────────

/** Extracts HH:mm in the calendar's IANA timezone from an ISO datetime string.
 *  calendarItemTemplate.timeOfDay stores local time matching the calendar timezone,
 *  so it round-trips correctly through buildDateTime (which re-applies the timezone). */
export function extractLocalTime(isoDatetime: string, timeZone: string): string {
    return dayjs(isoDatetime).tz(timeZone).format('HH:mm');
}

/** Extracts the RRULE string from a GCal recurrence array, stripping the "RRULE:" prefix. */
function extractRrule(recurrence: string[]): string | null {
    const rruleLine = recurrence.find((r) => r.startsWith('RRULE:'));
    return rruleLine ? rruleLine.replace(/^RRULE:/, '') : null;
}

/**
 * Imports a GCal recurring master event as a routine.
 * Creates a new routine if none exists for this calendarEventId, or updates the existing one.
 *
 * `event.id` is normalized via `normalizeMasterEventId` before any persistence or lookup, so a
 * GCal rebased-master id like `<masterId>_R<YYYYMMDDTHHMMSS>` is collapsed to the bare master id.
 * Without this, downstream `buildCalendarInstanceEventId` produces double-anchored instance ids
 * that never match GCal payloads → reconcile orphan-creates a duplicate item per occurrence.
 */
async function importRecurringEventAsRoutine(
    rawEvent: GCalEvent,
    source: CalendarSource,
    ctx: SyncContext,
    opts?: { forceSplitSuccessor?: boolean },
): Promise<void> {
    const event: GCalEvent = { ...rawEvent, id: normalizeMasterEventId(rawEvent.id) };
    const rrule = event.status === 'cancelled' ? null : extractRrule(event.recurrence ?? []);

    const existing = await findExistingRoutineForEvent(event, rrule, source, ctx, rawEvent.id);

    if (existing?.lastPushedToGCalTs && isOwnEcho(existing.lastPushedToGCalTs, event.updated)) {
        return;
    }

    if (event.status === 'cancelled') {
        console.log(`[gcal-sync] deactivating routine | eventId=${event.id}`);
        await deactivateRoutineFromGCal(existing, ctx);
        // A successor stranded on this same bare id is retired by `reapOrphanedSeriesSuccessors`, which
        // runs once the whole batch is imported — see its docstring for why it cannot happen here.
        return;
    }

    if (!rrule) {
        console.warn(`[calendar] recurring master event ${event.id} has no RRULE in recurrence — skipping routine import`);
        return;
    }

    // Split-successor path: the open-ended `_R<…>` tail of a "this and all following" split must become
    // its OWN active routine on the bare id, NOT overwrite the capped (now-inactive) parent that
    // `findExistingRoutineForEvent` resolves to. `event.id` is already the bare id (normalized above), so
    // the new routine + its generated items match GCal's bare-id instance ids — no duplicate items.
    if (opts?.forceSplitSuccessor) {
        // Idempotency on the raw rebased id (`rawEvent.id` still carries the `_R<anchor>` suffix). The
        // SAME successor re-arriving must update the SAME routine, regardless of its active flag — phase 1
        // of the same batch imports the capped base and (because base + successor share a bare
        // calendarEventId) can flip this successor to active:false. Matching on the stable rebased id and
        // reactivating reverses that erroneous cap, so a re-reported split converges instead of minting a
        // fresh routine every webhook fire (the unbounded-chain bug). When the integration-scoped lookup
        // misses because a disconnect renamed the successor's link fields, fall back to a marker-based
        // restore (relink + reactivate) before concluding the successor is new.
        const successor =
            (await findSplitSuccessorByRebasedId(rawEvent.id, source, ctx)) ??
            (await tryRestoreSplitSuccessorFromMarkers(rawEvent.id, event, rrule, source, ctx)) ??
            (await reanchorResplitSuccessor(rawEvent.id, event, source, ctx));
        if (successor) {
            console.log(
                `[gcal-sync] updating split-successor routine (rebased-id match) | rebasedId=${rawEvent.id} routineId=${successor._id} active=${successor.active}`,
            );
            // Pass the successor as-is: when phase 1's base import wrongly capped it (active:false + UNTIL
            // rrule), `updateRoutineFromGCal`'s `newlyLosesUntil` gate reactivates it from the open inbound
            // rrule. Pre-setting active:true here would instead DEFEAT that gate (it requires !existing.active).
            await updateRoutineFromGCal(successor, event, rrule, source, ctx);
            return;
        }
        // The rebased-id lookups miss when the successor predates the rebased-id rollout OR the series
        // was split AGAIN (GCal mints a NEW `_R<anchor>` per split, so the stored key goes stale). In
        // both cases the ACTIVE routine on the bare id IS the live successor — the active-partial unique
        // index guarantees at most one. Update it and re-key it onto the current raw id instead of
        // inserting a colliding twin. (Checking `existing?.active` here is NOT equivalent:
        // `findExistingRoutineForEvent` prefers the capped BASE whenever a rebased-keyed successor
        // exists, so that check is false exactly when the stale-anchor collision happens — the E11000
        // that wedged whole-integration syncing and blocked unrelated cancellation tombstones for days.)
        const activeOnSeries = await findActiveRoutineOnSeries(event.id, source, ctx);
        if (activeOnSeries) {
            console.log(`[gcal-sync] updating split-successor routine (active-series match) | rebasedId=${rawEvent.id} routineId=${activeOnSeries._id}`);
            const rekeyed = await rekeySuccessorRebasedId(activeOnSeries, rawEvent.id, ctx);
            await updateRoutineFromGCal(rekeyed, event, rrule, source, ctx);
            return;
        }
        const parentId = await resolveSplitParentId(event.id, source, ctx);
        console.log(`[gcal-sync] creating split-successor routine | eventId=${event.id} rrule=${rrule} parent=${parentId ?? 'none'}`);
        await createRoutineFromGCal(event, rrule, source, ctx, { rebasedEventId: rawEvent.id, ...(parentId ? { splitFromRoutineId: parentId } : {}) });
        return;
    }

    if (existing) {
        console.log(`[gcal-sync] updating routine | eventId=${event.id} routineId=${existing._id}`);
        await updateRoutineFromGCal(existing, event, rrule, source, ctx);
        return;
    }

    console.log(`[gcal-sync] creating routine | eventId=${event.id} rrule=${rrule}`);
    await createRoutineFromGCal(event, rrule, source, ctx);
}

/** One cancelled master plus the batch-wide liveness signal needed to judge whether its series is dead. */
type SeriesCancellation = { master: GCalEvent; liveBareIdsInBatch: Set<string> };

/**
 * Bare series ids that still have a master PRODUCING OCCURRENCES somewhere in this batch.
 *
 * "Open-ended" is too narrow a test for liveness: a confirmed master capped with a FUTURE `UNTIL` (the user
 * gave the series an end date) keeps generating occurrences for months, and reaping its routine would strand
 * a live series with no active row — unrecoverably, since `newlyLosesUntil` waits for an inbound OPEN rrule
 * that a permanently-capped tail will never send. Only a PAST `UNTIL` — the finished stump a split leaves
 * behind — means the segment can no longer be what keeps the series alive. Erring toward live costs at most
 * one sync cycle of phantom items; erring toward dead costs the series.
 *
 * Exported for unit testing.
 */
export function bareIdsWithLiveMasterInBatch(masters: GCalEvent[], now: string): Set<string> {
    const live = masters.filter((event) => {
        if (event.status === 'cancelled') {
            return false;
        }
        const rrule = extractRrule(event.recurrence ?? []);
        if (!rrule) {
            return false;
        }
        const until = extractUntilFromRrule(rrule);
        return until === null || !dayjs(until).isBefore(dayjs(now));
    });
    return new Set(live.map((event) => normalizeMasterEventId(event.id)));
}

/**
 * Retire routines left stranded ACTIVE on a series GCal just cancelled.
 *
 * A cancelled master kills the WHOLE series, but `importRecurringEventAsRoutine`'s cancelled branch only
 * retires the ONE routine `findExistingRoutineForEvent` resolved to — and that resolver deliberately
 * prefers the non-successor BASE (correct on the update path: it stops a capped master from clobbering the
 * live successor). So a split successor sharing that bare id survives, still active and open-ended, and
 * keeps generating phantom items at the old time forever. Nothing else reclaims it: once GCal re-splits the
 * series onto a brand-new master id, phase 2 never visits this bare id again, and a legacy successor
 * (created before `calendarRebasedEventId` existed) carries no rebased key for phase 2 to match on.
 *
 * Runs AFTER phase 2 by design, NOT inline in the cancelled branch. A cancellation and the live tail's own
 * master routinely arrive in the SAME batch — on every full sync following a base-segment deletion, and
 * whenever "this and all following" is applied to a segment's FIRST occurrence (that empties the segment,
 * so GCal cancels it outright rather than capping it). Sweeping during phase 1 would retire the very
 * routine phase 2 was about to claim, and because phase 2 then finds the unique active slot free it mints
 * a duplicate twin — or, worse, re-anchors the routine it can no longer reactivate, leaving a live series
 * with zero active routines and no recovery path. Running last, phase 2 has already re-anchored the live
 * tail onto its current master, so the rebased-id check below spares it on its own.
 *
 * `importBareMasterForSweep` also routes through `importRecurringMastersOrdered`, so this runs there too —
 * harmless only because `resolveMarkerRoutineGroup` filters cancelled events out before calling it. Revisit
 * if that filter ever changes, or the relink sweep would reap on a single-event batch with no series context.
 */
async function reapOrphanedSeriesSuccessors(masters: GCalEvent[], source: CalendarSource, ctx: SyncContext): Promise<void> {
    const liveBareIdsInBatch = bareIdsWithLiveMasterInBatch(masters, ctx.now);
    for (const master of masters.filter((event) => event.status === 'cancelled')) {
        await reapOrphanedSuccessorIsolated({ master, liveBareIdsInBatch }, source, ctx);
    }
}

/** Per-series fault isolation, mirroring `importRecurringMasterIsolated` — a throw here must not wedge the sync. */
async function reapOrphanedSuccessorIsolated(cancellation: SeriesCancellation, source: CalendarSource, ctx: SyncContext): Promise<void> {
    try {
        await reapOrphanedSuccessor(cancellation, source, ctx);
    } catch (err) {
        console.error(`[gcal-sync] orphaned-successor reap failed — skipping series | eventId=${cancellation.master.id}`, err);
    }
}

async function reapOrphanedSuccessor(cancellation: SeriesCancellation, source: CalendarSource, ctx: SyncContext): Promise<void> {
    const { master, liveBareIdsInBatch } = cancellation;
    const bareEventId = normalizeMasterEventId(master.id);
    // A sibling master in this batch still produces occurrences for the series, so the series is not dead.
    // Phase 2 owns that tail — and if its import threw, leaving the routine alone is still the safe call.
    if (liveBareIdsInBatch.has(bareEventId)) {
        return;
    }
    const successor = await findActiveRoutineOnSeries(bareEventId, source, ctx);
    if (!successor) {
        return;
    }
    // Honour the same echo window phase 1's cancelled branch does. `findActiveRoutineOnSeries` returns ANY
    // active routine on the series — including a plain base with no successor markers that phase 1 just
    // declined to touch — so without this the reap would silently override that decision on a pre-existing
    // path. A genuinely orphaned successor's `lastPushedToGCalTs` is old, so this never blocks the real fix.
    if (successor.lastPushedToGCalTs && isOwnEcho(successor.lastPushedToGCalTs, master.updated)) {
        return;
    }
    // The successor GCal will cancel under its OWN master carries a rebased id naming some other master;
    // deleting just the base segment of an `_R` split must leave that live tail running. An anchor-less
    // successor has no such master to be cancelled by — every full sync since the rebased-id rollout
    // back-fills the anchor via `rekeySuccessorRebasedId` — so a still-anchor-less one is strong evidence
    // its master is gone. Residual risk: an anchor gone stale between syncs spares a dead tail instead,
    // which the next full sync corrects.
    const rebasedId = successor.calendarRebasedEventId;
    if (rebasedId && rebasedId !== master.id) {
        console.log(`[gcal-sync] sparing successor — owns its own rebased master | rebasedId=${rebasedId} routineId=${successor._id}`);
        return;
    }
    console.log(`[gcal-sync] retiring orphaned split successor | eventId=${bareEventId} routineId=${successor._id}`);
    // `dayjs.utc` to match `addUntilToRrule`, which parses this date as UTC — server-local would cap a day
    // late on any host east of UTC during its evening hours.
    await deactivateRoutineFromGCal(successor, ctx, { capRruleFrom: dayjs.utc(ctx.now).format('YYYY-MM-DD') });
}

/**
 * Find a split-successor routine by its stable raw rebased GCal id (`<bareId>_R<anchor>`). This is the
 * idempotency key that lets a re-reported `_R` master re-find the same successor instead of creating a
 * new one — see `RoutineInterface.calendarRebasedEventId`. Matches active OR capped (a same-batch base
 * import may have wrongly capped it); the caller reactivates.
 */
async function findSplitSuccessorByRebasedId(rebasedEventId: string, source: CalendarSource, ctx: SyncContext): Promise<RoutineInterface | undefined> {
    const matches = await routinesDAO.findArray({
        user: ctx.userId,
        calendarRebasedEventId: rebasedEventId,
        calendarIntegrationId: source.integration._id,
    });
    return hasAtLeastOne(matches) ? pickMostRecentlyUpdated(matches) : undefined;
}

/**
 * Resolve the single ACTIVE routine on a bare series id — the live successor/owner of the series,
 * i.e. the routine an insert/activation on that key collides with (E11000). Unlike
 * `findExistingRoutineForEvent`, this deliberately does NOT hide split successors: after a split the
 * active holder IS the successor, and E11000 recovery must update it, not the inactive base.
 * `uniq_active_routine_per_gcal_series` guarantees at most one; `pickMostRecentlyUpdated` is a
 * defensive tiebreak only.
 */
async function findActiveRoutineOnSeries(bareEventId: string, source: CalendarSource, ctx: SyncContext): Promise<RoutineInterface | undefined> {
    const matches = await routinesDAO.findArray({
        user: ctx.userId,
        active: true,
        calendarEventId: bareEventId,
        calendarIntegrationId: source.integration._id,
    });
    return hasAtLeastOne(matches) ? pickMostRecentlyUpdated(matches) : undefined;
}

/**
 * Re-split handling ("this and all following" applied AGAIN to an already-split series) for CAPPED
 * successors: the new open tail arrives with a NEW `_R<anchor>` suffix, so neither the stored
 * `calendarRebasedEventId` (previous anchor) nor the disconnect markers match — yet a successor on the
 * same bare id IS the same logical series. Re-anchor it to the incoming raw id and hand it back as the
 * update target instead of minting a colliding twin. Prefers the active successor (the one actually
 * holding the unique slot — normally caught earlier by `findActiveRoutineOnSeries`, kept here as a
 * defensive preference); falls back to the most recently updated capped one (a same-batch base import
 * may have wrongly capped it — the caller's `newlyLosesUntil` gate reactivates when the slot is free).
 */
async function reanchorResplitSuccessor(
    rebasedEventId: string,
    event: GCalEvent,
    source: CalendarSource,
    ctx: SyncContext,
): Promise<RoutineInterface | undefined> {
    const successors = await routinesDAO.findArray({
        user: ctx.userId,
        calendarEventId: event.id,
        calendarIntegrationId: source.integration._id,
        calendarRebasedEventId: { $exists: true, $ne: rebasedEventId },
    });
    if (!hasAtLeastOne(successors)) {
        return undefined;
    }
    const live = successors.filter((routine) => routine.active);
    const target = pickMostRecentlyUpdated(hasAtLeastOne(live) ? live : successors);
    console.log(
        `[gcal-sync] re-anchoring split successor to new rebased id | routineId=${target._id} oldRebasedId=${target.calendarRebasedEventId} newRebasedId=${rebasedEventId}`,
    );
    return rekeySuccessorRebasedId(target, rebasedEventId, ctx);
}

/**
 * Re-key a live successor routine onto the raw `_R<anchor>` id GCal currently reports, so the next
 * sync's `findSplitSuccessorByRebasedId` finds it directly. Covers legacy successors that never got
 * a `calendarRebasedEventId` and series split a second time (each split mints a new anchor).
 * Targeted `$set` (not replaceById) so `routineExceptions` written earlier in the same sync cycle
 * are preserved.
 */
async function rekeySuccessorRebasedId(routine: RoutineInterface, rebasedEventId: string, ctx: SyncContext): Promise<RoutineInterface> {
    if (routine.calendarRebasedEventId === rebasedEventId) {
        return routine;
    }
    const fresh = await writeStamped(routinesDAO, {
        filter: { _id: routine._id, user: ctx.userId },
        set: { calendarRebasedEventId: rebasedEventId },
        clock: ctx.now,
    });
    if (!fresh) {
        return { ...routine, calendarRebasedEventId: rebasedEventId, updatedTs: ctx.now };
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'routine', entityId: routine._id, snapshot: fresh, opType: 'update', now: ctx.now }));
    return fresh;
}

/**
 * Resolve the capped/paused parent routine for a split successor — the routine sharing the bare
 * `calendarEventId` that is inactive or holds an UNTIL (the segment GCal capped when the user chose
 * "this and all following"). Returns the most-recently-updated such routine's id, or undefined if none
 * (a webhook may deliver the successor before the cap landed; the successor is still created, unlinked).
 */
async function resolveSplitParentId(bareEventId: string, source: CalendarSource, ctx: SyncContext): Promise<string | undefined> {
    const candidates = await routinesDAO.findArray({
        user: ctx.userId,
        calendarEventId: bareEventId,
        calendarIntegrationId: source.integration._id,
    });
    const capped = candidates.filter((r) => !r.active || r.rrule.includes('UNTIL='));
    return hasAtLeastOne(capped) ? pickMostRecentlyUpdated(capped)._id : undefined;
}

// ── Split-chain anchor heal ──────────────────────────────────────────────────

/**
 * Full-sync sweep: resolve each ACTIVE linked routine's split chain (see `splitChainResolution.ts`)
 * and converge on the terminal link. Two failure classes, both invisible to the event-driven import
 * paths (a capped-in-the-past master never re-enters a full sync's `timeMin` window, and an
 * unmodified one never appears in an incremental delta):
 *  - Stale anchor, series alive: the routine points at a capped/deleted link while a LIVE
 *    continuation exists → re-anchor the routine onto the terminal (Class A).
 *  - Chain over: the terminal link itself expired (past UNTIL / exhausted COUNT) → retire the
 *    routine, which otherwise keeps generating phantom items forever with no user-visible signal
 *    (Class B).
 * Runs on full syncs only, next to `relinkStrandedMarkers` — resolution costs Google round-trips
 * that don't belong on the webhook hot path, and fresh splits are already handled live by the
 * phase-2 successor onboarding.
 */
export async function healSplitChainAnchors(source: CalendarSource, provider: ChainProvider, ctx: SyncContext): Promise<void> {
    const routines = await routinesDAO.findArray({
        user: ctx.userId,
        active: true,
        calendarIntegrationId: source.integration._id,
        calendarEventId: { $exists: true },
        // Mirrors syncSingleCalendar's linked-routine scope: explicitly on this config, or legacy config-less.
        $or: [{ calendarSyncConfigId: source.config._id }, { calendarSyncConfigId: { $exists: false } }],
    });
    // Sequential: each resolution costs 1..N Google round-trips; fanning a whole account's routines
    // out in parallel invites the rate-limit 403s this sweep is meant to run quietly beneath.
    for (const routine of routines) {
        await healOneChainAnchorIsolated(routine, source, provider, ctx);
    }
}

/** Per-routine fault isolation, mirroring `importRecurringMasterIsolated` — one broken chain must not wedge the sweep. */
async function healOneChainAnchorIsolated(routine: RoutineInterface, source: CalendarSource, provider: ChainProvider, ctx: SyncContext): Promise<void> {
    try {
        await healOneChainAnchor(routine, source, provider, ctx);
    } catch (err) {
        console.error(`[gcal-chain-heal] chain heal failed — skipping routine | routineId=${routine._id}`, err);
    }
}

async function healOneChainAnchor(routine: RoutineInterface, source: CalendarSource, provider: ChainProvider, ctx: SyncContext): Promise<void> {
    if (!routine.calendarEventId) {
        return;
    }
    const anchorId = routine.calendarRebasedEventId ?? routine.calendarEventId;
    const resolution = await resolveSplitChainTerminal(provider, source.config.calendarId, anchorId, ctx.now);
    if (resolution.status === 'unresolved') {
        // Nothing positively identified — change nothing. A gone series with no tail is the
        // cancellation/vanish machinery's call, not this sweep's.
        return;
    }
    if (resolution.status === 'live') {
        if (resolution.terminal.rawId === anchorId) {
            return; // already anchored at the live terminal
        }
        console.log(`[gcal-chain-heal] chain resolved | routineId=${routine._id} status=live hops=${resolution.hops}`);
        await reanchorRoutineToChainTerminal(routine, resolution.terminal, source, ctx);
        return;
    }
    console.log(`[gcal-chain-heal] chain resolved | routineId=${routine._id} status=over hops=${resolution.hops}`);
    await retireRoutineOnDeadChain(routine, resolution.terminal, ctx);
}

/**
 * Class A heal — re-anchor an active routine onto its chain's live terminal link, IN PLACE.
 *
 * Design decision: this deliberately does NOT mint a successor routine the way phase-2 onboarding
 * does. Phase 2 handles a split happening NOW (capped base + open `_R` successor in one batch),
 * where the two-row model preserves the capped segment beside the new tail. Here the split happened
 * in the PAST and was never onboarded (successor event stranded by a reconnect's syncToken window,
 * or predating the successor machinery): the one existing routine already owns the series' items,
 * exceptions and lineage, so converging IT onto the terminal reaches exactly the state phase 2
 * would have produced. The two paths then meet instead of fighting: stamping
 * `calendarRebasedEventId` with the terminal's raw id makes a later re-report of the terminal
 * master resolve to THIS routine via `findSplitSuccessorByRebasedId` (idempotent update — no twin),
 * and routing the structural write through `updateRoutineFromGCal` applies the usual gates, item
 * propagation, no-op guard and op recording.
 */
async function reanchorRoutineToChainTerminal(routine: RoutineInterface, terminal: ChainTerminal, source: CalendarSource, ctx: SyncContext): Promise<void> {
    const owner = await findSplitSuccessorByRebasedId(terminal.rawId, source, ctx);
    if (owner && owner._id !== routine._id) {
        // The two-row model already holds this tail — the successor routine owns it, and this
        // (stale, still-active) row is the reap/unique-index machinery's to resolve, not ours.
        console.log(
            `[gcal-chain-heal] skipping re-anchor — terminal owned by another routine | routineId=${routine._id} terminal=${terminal.rawId} ownerId=${owner._id}`,
        );
        return;
    }
    console.log(
        `[gcal-chain-heal] re-anchoring routine to chain terminal | routineId=${routine._id} from=${routine.calendarRebasedEventId ?? routine.calendarEventId} to=${terminal.rawId}`,
    );
    const rekeyed = hasRebasedSuffix(terminal.rawId) ? await rekeySuccessorRebasedId(routine, terminal.rawId, ctx) : routine;
    const { gateOpenRoutine, terminalEvent } = buildGateOpenTerminalUpdate(rekeyed, terminal);
    await updateRoutineFromGCal(gateOpenRoutine, terminalEvent, terminal.rrule, source, ctx);
}

/**
 * Builds the (routine, event) pair that lets `updateRoutineFromGCal` apply a chain-walk-proven
 * terminal master:
 *  - The routine copy DROPS `lastSyncedFromGCalTs` to open the structural gate — the stored anchor
 *    was stamped by re-reports of the now-dead base and can post-date the terminal's `updated`
 *    (Google stamps cap + continuation within the same second), which would gate out the very
 *    rrule fix the heal came for. The walk itself is the out-of-band proof the gate exists to demand.
 *  - The event copy is re-keyed to the bare id (storage convention — items key instance ids on it)
 *    and its `updated` is advanced to at least the dropped anchor, so the NEXT stale base re-report
 *    loses the structural comparison instead of re-capping the freshly re-anchored routine.
 */
function buildGateOpenTerminalUpdate(rekeyed: RoutineInterface, terminal: ChainTerminal): { gateOpenRoutine: RoutineInterface; terminalEvent: GCalEvent } {
    const { lastSyncedFromGCalTs: staleAnchor, ...gateOpenRoutine } = rekeyed;
    const updated = staleAnchor && dayjs(staleAnchor).isAfter(dayjs(terminal.event.updated)) ? staleAnchor : terminal.event.updated;
    return { gateOpenRoutine, terminalEvent: { ...terminal.event, id: normalizeMasterEventId(terminal.rawId), updated } };
}

/**
 * Class B heal — the chain's terminal link expired (past UNTIL / exhausted COUNT) with no
 * continuation: the meetings are over on Google's side, but the routine's own rrule never heard and
 * keeps generating phantoms. Retire through the same inbound pause discipline as a cancelled
 * master: `deactivateRoutineFromGCal` caps the local rrule from today (REVERSIBLE — the
 * `newlyLosesUntil` gate revives it if GCal ever uncaps the series), stamps `retiredByGCal` (keeps
 * the /maintenance heals off the row), records the op, and trashes future items.
 *
 * DELIBERATELY NO GCAL WRITE. There is nothing left to cap — and `capRecurringEvent` pins UNTIL to
 * "yesterday", which against a series whose cap already sits further in the past would move the cap
 * FORWARD and resurrect every dead occurrence in between. The skip is structural: this path records
 * server-originated ops (`recordOperation`), which never enter the pushback pipeline
 * (`maybePushToGCal` only runs for client-driven ops) — and `rrulePinnedUntil` itself refuses
 * forward moves as a second line of defense.
 */
async function retireRoutineOnDeadChain(routine: RoutineInterface, terminal: ChainTerminal & { endedAt: string }, ctx: SyncContext): Promise<void> {
    console.log(`[gcal-chain-heal] retiring routine — split chain is over | routineId=${routine._id} terminal=${terminal.rawId} endedAt=${terminal.endedAt}`);
    // The reversibility cap mirrors the reap sweep — but never move a LOCAL cap forward either:
    // `addUntilToRrule` strips any existing UNTIL, so re-capping a routine whose rrule already ended
    // in the past would extend it to "yesterday" (the same resurrection semantics `rrulePinnedUntil`
    // refuses on the GCal side). An already-past cap is left as-is; the retire still deactivates and
    // stamps `retiredByGCal`.
    const localUntil = extractUntilFromRrule(routine.rrule);
    const hasPastLocalCap = localUntil !== null && dayjs(localUntil).isBefore(dayjs(ctx.now));
    await deactivateRoutineFromGCal(routine, ctx, hasPastLocalCap ? undefined : { capRruleFrom: dayjs.utc(ctx.now).format('YYYY-MM-DD') });
    // deactivateRoutineFromGCal trashes items from `now` forward; the chain died at `endedAt`, which
    // can predate now by days — items generated in that gap are phantoms for meetings that never
    // happened. Sweep them too.
    await trashItemsAndRecordOps(ctx, { user: ctx.userId, routineId: routine._id, status: 'calendar', timeStart: { $gt: terminal.endedAt } });
}

/**
 * Whole-user chain resolver for the sync doctor's opt-in calendar-chain checks: maps each routine
 * to its integration's provider + config calendarId and runs `resolveSplitChainTerminal`. Returns
 * `null` for routines whose integration is revoked/config-less — the doctor reports those series as
 * unchecked rather than guessing. `now` is the doctor's single report clock — every resolution in
 * one report judges liveness against the same instant, keeping the report reproducible.
 */
export async function buildRoutineChainResolver(userId: string, now: string): Promise<RoutineChainResolver> {
    const usable = await loadUsableChainProviders(userId);
    return async (routine) => {
        if (!routine.calendarEventId || !routine.calendarIntegrationId) {
            return null;
        }
        const entry = usable.get(routine.calendarIntegrationId);
        const config = entry ? pickChainConfigForRoutine(entry.configs, routine) : undefined;
        if (!entry || !config) {
            return null;
        }
        return resolveSplitChainTerminal(entry.provider, config.calendarId, routine.calendarRebasedEventId ?? routine.calendarEventId, now);
    };
}

/** A user's non-revoked integrations that still have at least one enabled sync config, keyed by integration id. */
type UsableChainProviders = Map<string, { provider: GoogleCalendarProvider; configs: NonEmptyArray<CalendarSyncConfigInterface> }>;

async function loadUsableChainProviders(userId: string): Promise<UsableChainProviders> {
    const integrations = await calendarIntegrationsDAO.findByUserDecrypted(userId);
    const liveIntegrations = integrations.filter((integration) => !revokedIntegrationBody(integration));
    const entries = await Promise.all(
        liveIntegrations.map(async (integration) => {
            const configs = await calendarSyncConfigsDAO.findEnabledByIntegration(integration._id);
            return hasAtLeastOne(configs) ? ([integration._id, { provider: buildProvider(integration, userId), configs }] as const) : null;
        }),
    );
    return new Map(entries.filter((entry) => entry !== null));
}

/** The routine's own config when it names one, else the integration's default, else the first enabled config. */
function pickChainConfigForRoutine(configs: NonEmptyArray<CalendarSyncConfigInterface>, routine: RoutineInterface): CalendarSyncConfigInterface {
    return configs.find((cfg) => cfg._id === routine.calendarSyncConfigId) ?? configs.find((cfg) => cfg.isDefault) ?? configs[0];
}

/**
 * Two-stage routine reconciliation, mirroring `findExistingCalendarItem` for items.
 *  1. Match by (user, calendarEventId, calendarIntegrationId) — strong key.
 *  2. On miss, match a naked active routine — title + rrule + timeOfDay + duration must all
 *     line up — and relink it. Covers reconnect-after-keepLinkedEntities for routines.
 *  Skips the naked search for cancelled events (no rrule available, and there is nothing to relink to).
 */
async function findExistingRoutineForEvent(
    event: GCalEvent,
    rrule: string | null,
    source: CalendarSource,
    ctx: SyncContext,
    // The UN-normalized id GCal reported the event under (`event.id` is already normalized to the
    // bare form). Lets the successor-claim check below tell "the terminal master reporting itself"
    // apart from "the bare base master reporting" — they normalize identically. Defaults to the
    // normalized id for callers with no raw form in hand.
    rawEventId: string = event.id,
): Promise<RoutineInterface | undefined> {
    const byEventId = await routinesDAO.findArray({
        user: ctx.userId,
        calendarEventId: event.id,
        calendarIntegrationId: source.integration._id,
    });
    if (hasAtLeastOne(byEventId)) {
        // A "this and all following" split leaves TWO routines on one bare id: the capped base
        // (no calendarRebasedEventId) and the live successor (carries calendarRebasedEventId). The
        // BARE master must resolve to the base only — the successor is owned exclusively by phase 2's
        // findSplitSuccessorByRebasedId. Without this exclusion, the bare master lands on the live
        // successor and rewrites it with the capped base's rrule/active state; phase 2 then reactivates
        // it, so the routine flip-flops every webhook fire (rrule oscillates bare↔UNTIL) and
        // propagateMasterScheduleChanges trashes+recreates all future items each sync. Prefer the
        // non-successor; fall back only to rows not claimed by a DIFFERENT master (below) when every
        // match is a successor (no base present).
        // A LEGACY successor (pre-rebased-id rollout) carries no calendarRebasedEventId but does carry
        // splitFromRoutineId when sharing the base's bare id — exclude it on that marker too, else the
        // bare capped master caps the live legacy successor and phase 2's active-series fallback then
        // finds no active routine and mints a twin.
        const isSuccessorMarker = (routine: RoutineInterface) => Boolean(routine.calendarRebasedEventId ?? routine.splitFromRoutineId);
        const baseOnly = byEventId.filter((routine) => !isSuccessorMarker(routine));
        // A row whose rebased key names a DIFFERENT master than the one reporting belongs to that
        // master (phase 2 / the chain-anchor heal) and must never be structurally rewritten here.
        // After an in-place chain re-anchor the successor-marked row is the ONLY row on the bare id,
        // and the old unconditional fallback handed a later capped-base re-report straight to it —
        // `newlyGainsUntil` then capped+paused it and trashed all future items, a one-way kill no
        // sweep reclaims (the heal only touches active rows). With claimed rows excluded the capped
        // base resolves to NOTHING and flows to createRoutineFromGCal, which creates capped masters
        // INACTIVE — self-minting the missing base row and converging the series back to the
        // hardened two-row shape. A re-report of the terminal `_R` master itself still matches (its
        // raw id equals the stored rebased key), so benign convergence is unaffected.
        const isClaimedByOtherMaster = (routine: RoutineInterface) => Boolean(routine.calendarRebasedEventId && routine.calendarRebasedEventId !== rawEventId);
        const unclaimed = byEventId.filter((routine) => !isClaimedByOtherMaster(routine));
        const candidates = hasAtLeastOne(baseOnly) ? baseOnly : unclaimed;
        if (!hasAtLeastOne(candidates)) {
            return undefined;
        }
        // When duplicate routines linger on the same series, an inbound master update must land on the
        // live one — never on a paused/replaced dead duplicate. Among live routines (or, if none are
        // live, among all), prefer the most-recently-updated so selection is deterministic.
        const live = candidates.filter((routine) => routine.active);
        return pickMostRecentlyUpdated(hasAtLeastOne(live) ? live : candidates);
    }
    // Skip restore for cancelled masters — there's nothing to restore TO, and the caller will
    // immediately deactivate. Restoring then deactivating would emit a redundant op + flap.
    // Mirrors the naked-search skip below.
    if (event.status === 'cancelled') {
        return undefined;
    }
    // Strong-key restore: a routine whose link was renamed to lastKnown* on disconnect gets atomically
    // restored when the GCal master event re-imports. Mirrors `tryRestoreFromLastKnownEventId` for items.
    const restored = await tryRestoreRoutineFromLastKnownEventId(event, rrule, source, ctx);
    if (restored || !rrule) {
        return restored;
    }
    const naked = await routinesDAO.findArray({
        user: ctx.userId,
        active: true,
        routineType: 'calendar',
        calendarEventId: { $exists: false },
        calendarIntegrationId: { $exists: false },
        title: event.title,
        rrule,
        // All-day-aware: a naked all-day routine's template is { allDay: true } with no timeOfDay/duration,
        // so matching on the timed fields would never find it and the caller would orphan-create a
        // duplicate on reconnect. Mirrors buildCalendarItemTemplate's all-day branch.
        ...buildNakedTemplateMatch(event, source.config.timeZone ?? 'UTC'),
    });
    if (!hasAtLeastOne(naked)) {
        return undefined;
    }
    const best = pickMostRecentlyUpdated(naked);
    return await relinkRoutineToEvent(best, event, source, ctx);
}

/**
 * Restricts a marker restore to markers that ORIGINATED on the syncing integration's Google account.
 * Cross-account markers persist indefinitely (the leave-unlinked decision), so an unscoped event-id
 * match would let a same-id event on the NEW account hijack them — trivially possible for app-minted
 * `gtd*` events, whose ids are deterministic, and for shared calendars visible from both accounts.
 * Legacy markers (stamped before the email field existed) stay restorable — same-account reconnect
 * is by far their likeliest origin, and excluding them would strand every pre-email marker forever.
 */
function markerOriginAccountScope(integration: CalendarIntegrationInterface) {
    const email = integration.accountEmail?.toLowerCase();
    return email ? { $or: [{ lastKnownCalendarAccountEmail: email }, { lastKnownCalendarAccountEmail: { $exists: false } }] } : {};
}

/**
 * Strong-key restore for routines: atomically rebinds a routine whose calendar link was renamed
 * to `lastKnown*` on disconnect (keep AND remove modes both rename), when the matching GCal master
 * event re-imports. Split successors (calendarRebasedEventId set) share the bare id with their capped
 * base but are owned exclusively by the phase-2 rebased-id path (`tryRestoreSplitSuccessorFromMarkers`)
 * — restoring one here would overwrite it with the capped base's rrule/active state (the flip-flop bug).
 */
async function tryRestoreRoutineFromLastKnownEventId(
    event: GCalEvent,
    rrule: string | null,
    source: CalendarSource,
    ctx: SyncContext,
): Promise<RoutineInterface | undefined> {
    const candidates = await routinesDAO.findArray({
        user: ctx.userId,
        lastKnownCalendarEventId: event.id,
        ...markerOriginAccountScope(source.integration),
    });
    const bases = candidates.filter((r) => !r.calendarRebasedEventId);
    if (!hasAtLeastOne(bases)) {
        return undefined;
    }
    return restoreRoutineCalendarLink(pickMostRecentlyUpdated(bases), event, rrule, source, ctx);
}

/**
 * Marker-based restore for a split-successor routine after a disconnect+reconnect cycle: the rename on
 * disconnect strips `calendarIntegrationId`, so `findSplitSuccessorByRebasedId`'s integration-scoped
 * lookup misses. The stable raw rebased id (`calendarRebasedEventId`, never renamed) plus the
 * `lastKnownCalendarEventId` marker re-identify the successor for relink instead of minting a twin.
 */
async function tryRestoreSplitSuccessorFromMarkers(
    rebasedEventId: string,
    event: GCalEvent,
    rrule: string | null,
    source: CalendarSource,
    ctx: SyncContext,
): Promise<RoutineInterface | undefined> {
    const candidates = await routinesDAO.findArray({
        user: ctx.userId,
        calendarRebasedEventId: rebasedEventId,
        lastKnownCalendarEventId: event.id,
        ...markerOriginAccountScope(source.integration),
    });
    if (!hasAtLeastOne(candidates)) {
        return undefined;
    }
    return restoreRoutineCalendarLink(pickMostRecentlyUpdated(candidates), event, rrule, source, ctx);
}

/**
 * Shared restore write: rebinds the candidate to the live integration/config, clears the lastKnown*
 * markers, and reactivates when GCal reports a live OPEN series. TOCTOU-safe via the conditional
 * update on `lastKnownCalendarEventId` — a concurrent restore wins, the loser returns undefined.
 *
 * Reactivation rationale: a remove-mode disconnect deactivates routines while leaving their rrule
 * open, whereas a user pause always caps the series with UNTIL — so inactive + open inbound rrule
 * means the pause was disconnect-inflicted, not user intent. GCal truth (a live uncapped master)
 * wins. A capped inbound rrule (split base / genuinely ended series) stays inactive. Reactivation
 * regenerates the future items that the disconnect cascade trashed.
 *
 * Deliberately does NOT set `lastSyncedFromGCalTs`: the follow-up `updateRoutineFromGCal` must see
 * the inbound payload as structurally newer so it can apply any schedule change GCal made while
 * disconnected — its idempotent delta regen then corrects the rows created here. Setting the anchor
 * would silently disable that follow-up correction.
 */
async function restoreRoutineCalendarLink(
    candidate: RoutineInterface,
    event: GCalEvent,
    rrule: string | null,
    source: CalendarSource,
    ctx: SyncContext,
): Promise<RoutineInterface | undefined> {
    // Never restore a calendar link onto a routine that has since switched type: the type-switch
    // paths drop the lastKnown* markers, but a stale op replay or legacy row can still carry them,
    // and relinking would flip the routine back into the GCal-matched path (rrule reassert churn).
    if (candidate.routineType !== 'calendar') {
        return undefined;
    }
    const reactivate = !candidate.active && rrule !== null && isOpenRrule(rrule);
    const restored = await writeStamped(routinesDAO, {
        filter: { _id: candidate._id, user: ctx.userId, lastKnownCalendarEventId: event.id },
        set: {
            calendarEventId: event.id,
            calendarIntegrationId: source.integration._id,
            calendarSyncConfigId: source.config._id,
            ...(reactivate ? { active: true } : {}),
        },
        unset: LAST_KNOWN_MARKER_FIELDS,
        clock: ctx.now,
    }).catch((err: unknown) => {
        // uniq_active_routine_per_gcal_series: a concurrent sync already activated a routine on this
        // series — treat the race loser as a miss (createRoutineFromGCal has its own duplicate guard).
        if (isDuplicateKeyError(err)) {
            return null;
        }
        throw err;
    });
    if (!restored) {
        return undefined;
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'routine', entityId: candidate._id, snapshot: restored, opType: 'update', now: ctx.now }));
    if (reactivate) {
        // The disconnect cascade trashed every generated item — rebuild the future occurrence set.
        // Idempotent delta regen: if updateRoutineFromGCal later applies a changed schedule, its own
        // regeneration pass reconciles these rows instead of duplicating them.
        ctx.ops.push(...(await regenerateFutureRoutineItems(restored, ctx.userId, ctx.now, source.config.timeZone ?? 'UTC')));
    }
    console.log(`[gcal-sync] restored routine from lastKnownCalendarEventId | routineId=${candidate._id} eventId=${event.id} reactivated=${reactivate}`);
    return restored;
}

/**
 * Conditional relink — same TOCTOU pattern as `relinkBestNakedCandidate` for items. If a concurrent
 * webhook already claimed this routine, our $set matches 0 docs and we return undefined; the caller
 * falls through to `createRoutineFromGCal`. Better duplicate routine than silent overwrite.
 */
async function relinkRoutineToEvent(
    routine: RoutineInterface,
    event: GCalEvent,
    source: CalendarSource,
    ctx: SyncContext,
): Promise<RoutineInterface | undefined> {
    const relinked = await writeStamped(routinesDAO, {
        filter: { _id: routine._id, user: ctx.userId, calendarEventId: { $exists: false }, calendarIntegrationId: { $exists: false } },
        set: { calendarEventId: event.id, calendarIntegrationId: source.integration._id, calendarSyncConfigId: source.config._id },
        clock: ctx.now,
    });
    if (!relinked) {
        return undefined;
    }

    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'routine', entityId: routine._id, snapshot: relinked, opType: 'update', now: ctx.now }));
    console.log(`[gcal-sync] relinked naked routine to GCal event | routineId=${routine._id} eventId=${event.id}`);
    return relinked;
}

/**
 * Backfill-time guard against minting a `gtd*` clone master for a naked routine whose REAL twin
 * already lives on the calendar but wasn't in the sync delta (the disconnect/reconnect incremental
 * case — see docs/plans/gcal-backfill-idempotent-push.md). Matches the naked routine against a
 * pre-fetched full master list using the SAME naked-match keys as `findExistingRoutineForEvent`
 * (title + open rrule + timeOfDay/duration-or-allDay), then relinks instead of creating.
 *
 * Returns the relinked routine, or `undefined` when no live twin exists (caller falls through to
 * `pushRoutineToGCalWithContext`, which creates as before).
 *
 * Safety (mirrors §4 of the plan):
 *  - Only OPEN masters are eligible (`isOpenRrule`) — a capped/historical master has no overlapping
 *    future instances, so creating a fresh series is harmless and correct for a genuine never-synced
 *    routine. Restricting to open masters also keeps relink to a link-only `$set`, dodging the
 *    stale-UNTIL structural merge gate entirely.
 *  - Masters already backing a routine (`knownRoutineEventIds`) are excluded so the matcher never
 *    targets a split base/successor master (no re-trigger of split-churn / convergence bugs).
 *  - `relinkRoutineToEvent` is TOCTOU-safe; an E11000 from the active-partial unique index (a
 *    concurrent webhook claimed it) is swallowed → `undefined` → caller's own create guard runs.
 *
 * The `timeOfDay` match depends on `source.config.timeZone` being the calendar's real timezone. On
 * the manual-sync route this holds because `syncSingleCalendar → refreshTimeZone` mutates it in place
 * before `runOutboundBackfill` runs; the `?? 'UTC'` fallback is therefore unreachable in production
 * but a future caller that skips that refresh would silently fall to UTC and miss matches.
 */
async function matchExistingMasterForRoutine(
    routine: RoutineInterface,
    masters: GCalEvent[],
    knownRoutineEventIds: Set<string>,
    source: CalendarSource,
    ctx: SyncContext,
): Promise<RoutineInterface | undefined> {
    const timeZone = source.config.timeZone ?? 'UTC';
    const twin = masters.find((event) => isLiveTwinForRoutine(event, routine, knownRoutineEventIds, timeZone));
    if (!twin) {
        return undefined;
    }
    // Persist the BARE master id — the rest of the system keys on it (`buildCalendarInstanceEventId`,
    // reconcile sweeps). A raw `_R<…>` rebased suffix is already excluded by `isLiveTwinForRoutine`,
    // so normalize is a no-op here, but make the stored value explicitly bare-form to match the
    // importer (`importRecurringEventAsRoutine`) and guard against provider id quirks.
    const bareTwin: GCalEvent = { ...twin, id: normalizeMasterEventId(twin.id) };
    try {
        return await relinkRoutineToEvent(routine, bareTwin, source, ctx);
    } catch (err) {
        // The active-partial unique index rejected the relink — a concurrent path already claimed this
        // series. Treat as "already linked" and let the caller skip the create.
        if (isDuplicateKeyError(err)) {
            console.warn(`[gcal-sync] matchExistingMasterForRoutine raced E11000 — skipping create | routineId=${routine._id} eventId=${twin.id}`);
            return undefined;
        }
        throw err;
    }
}

/**
 * True when `event` is a live recurring-master twin of the naked `routine`: an open master not
 * already backing another routine, with the same title, the same (UNTIL-normalized) rrule, and a
 * matching template shape (timeOfDay+duration, or all-day). Mirrors the naked-match keys used by
 * `findExistingRoutineForEvent`.
 */
function isLiveTwinForRoutine(event: GCalEvent, routine: RoutineInterface, knownRoutineEventIds: Set<string>, timeZone: string): boolean {
    const rrule = extractRrule(event.recurrence ?? []);
    if (!rrule || !isOpenRrule(rrule)) {
        return false;
    }
    // A `_R<anchor>` rebased master is the live tail of a "this and all following" split — owned
    // exclusively by the split-detection path (findSplitSuccessorByRebasedId). Relinking a naked
    // routine onto it would re-trigger the split-churn/convergence bugs, so it is never a backfill twin.
    if (hasRebasedSuffix(event.id)) {
        return false;
    }
    if (knownRoutineEventIds.has(normalizeMasterEventId(event.id))) {
        return false;
    }
    if (event.title !== routine.title || stripUntil(rrule) !== stripUntil(routine.rrule)) {
        return false;
    }
    return matchesNakedTemplate(event, routine, timeZone);
}

/** Strips a trailing `;UNTIL=…` (or leading `UNTIL=…;`) clause so two open/capped rrules compare on shape alone. */
function stripUntil(rrule: string): string {
    return rrule
        .split(';')
        .filter((part) => !part.startsWith('UNTIL='))
        .join(';');
}

/**
 * True when the GCal master's template shape equals the naked routine's `calendarItemTemplate`.
 * Branches on `event.allDay` for the same reason as `buildNakedTemplateMatch`: an all-day routine
 * stores `{ allDay: true }` (no timeOfDay/duration), so comparing timed fields would never match.
 */
function matchesNakedTemplate(event: GCalEvent, routine: RoutineInterface, timeZone: string): boolean {
    const template = routine.calendarItemTemplate;
    if (event.allDay) {
        return template?.allDay === true;
    }
    if (!template || template.allDay) {
        return false;
    }
    const { timeOfDay, duration } = buildTimedTemplate(event, timeZone);
    return template.timeOfDay === timeOfDay && template.duration === duration;
}

async function createRoutineFromGCal(
    event: GCalEvent,
    rrule: string,
    source: CalendarSource,
    ctx: SyncContext,
    opts?: { splitFromRoutineId?: string; rebasedEventId?: string },
): Promise<void> {
    // All-day routines skip the time/duration extraction — GCal emits `start.date` (YYYY-MM-DD)
    // with no time component, so `extractLocalTime` and the `diff('minute')` math would both yield
    // junk. Downstream item generation reads `template.allDay` to switch to the all-day shape
    // (`routineItemRegeneration.buildCalendarItem` + the client's `buildCalendarItem`).
    const calendarItemTemplate = buildCalendarItemTemplate(event, source.config.timeZone ?? 'UTC');

    // Use the GCal event's start date as createdTs so the rrule DTSTART is anchored
    // to the first occurrence. This is critical for split tails ("this and following"):
    // the new master's start is the split date, not the sync time.
    const createdTs = dayjs(event.timeStart).toISOString();

    const routineId = randomUUID();
    const routine: RoutineInterface = {
        _id: routineId,
        user: ctx.userId,
        title: event.title,
        routineType: 'calendar',
        rrule,
        // A master that arrives already capped (UNTIL in the past or future) is a historical/closed
        // segment, not a live series — create it paused. Only `updateRoutineFromGCal`'s `newlyGainsUntil`
        // path previously enforced this; a freshly-imported capped master (e.g. the base side of a
        // cold-start split where both masters arrive at once) must not become active and then collide
        // with its open-ended successor on the active-partial unique index.
        active: isOpenRrule(rrule),
        calendarEventId: event.id,
        calendarIntegrationId: source.integration._id,
        calendarSyncConfigId: source.config._id,
        calendarItemTemplate,
        template: event.description != null ? { notes: htmlToMarkdown(event.description) } : {},
        ...(event.description != null ? { lastSyncedNotes: event.description } : {}),
        // Mirror the GCal master's organizer/creator/attendees/responseStatus/eventType onto the
        // routine doc. `buildCalendarItem` copies these onto every generated occurrence so the
        // first sync after import already produces meeting-aware items.
        ...pickGCalOwnedFields(event),
        // Record split lineage when this routine is the open-ended tail of a "this and all following"
        // split. The `_R<…>` successor shares the parent's bare calendarEventId, so the gap-window
        // heuristic in `pickSplitParent`/`detectAndLinkSplits` can't reliably pair them when the cap
        // and the first tail occurrence are far apart — the caller passes the parent id directly.
        ...(opts?.splitFromRoutineId ? { splitFromRoutineId: opts.splitFromRoutineId } : {}),
        // Stable per-tail key for split successors (see RoutineInterface.calendarRebasedEventId). Lets a
        // re-reported `_R` master re-find THIS routine instead of minting a new one each sync.
        ...(opts?.rebasedEventId ? { calendarRebasedEventId: opts.rebasedEventId } : {}),
        // Anchor the GCal-truth timestamp on create so the first inbound update's structural gate
        // compares against the real GCal payload, not the self-bumped updatedTs. Mirrors createNewCalendarItem.
        lastSyncedFromGCalTs: event.updated,
        createdTs,
        updatedTs: ctx.now,
    };

    try {
        await routinesDAO.insertOne(routine);
    } catch (err) {
        // The unique partial index (uniq_active_routine_per_gcal_series) makes a second active routine
        // on the same (user, calendarEventId, integration) impossible. A concurrent webhook that already
        // created the live routine makes us the race loser — re-resolve and update that one instead of
        // duplicating. Mirrors the item-side race-loser pattern in createItemForOrphanedException.
        if (isDuplicateKeyError(err)) {
            // The active-partial unique index only rejects when an ACTIVE routine already holds this
            // series — that winner is the live routine, so resolve it directly. `findExistingRoutineForEvent`
            // must not be the first choice: its base-only preference resolves a split pair to the capped
            // base, and updating THAT with an open rrule reactivates it into the very same index
            // violation — a second, uncaught E11000 that used to kill the whole sync. It remains only as
            // a fallback for the narrow window where the winner deactivated between throw and re-resolve
            // (reactivation is then collision-free).
            const winner =
                (await findActiveRoutineOnSeries(event.id, source, ctx)) ??
                (await findExistingRoutineForEvent(event, rrule, source, ctx, opts?.rebasedEventId ?? event.id));
            if (winner) {
                console.warn(`[gcal-sync] createRoutineFromGCal raced E11000 — updating existing routine | eventId=${event.id} routineId=${winner._id}`);
                const target = opts?.rebasedEventId ? await rekeySuccessorRebasedId(winner, opts.rebasedEventId, ctx) : winner;
                await updateRoutineFromGCal(target, event, rrule, source, ctx);
                return;
            }
        }
        throw err;
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'routine', entityId: routineId, snapshot: routine, opType: 'create', now: ctx.now }));

    // The event may have been synced earlier as a one-off item (before its recurrence was visible).
    // Converge that duplicate now, before regeneration mints the canonical per-occurrence items —
    // otherwise it lingers with a live link to the series MASTER and a later done/edit pushback
    // would patch the whole series.
    await absorbStandaloneItemsOnMaster(event.id, source, ctx);

    // Generate the tail's calendar items here. updateRoutineFromGCal regenerates items on schedule
    // change (line ~1048) but a brand-new routine — most importantly the tail of a "this and following"
    // split — never goes through that path. Without this, the tail arrives via sync as a routine with
    // zero items, while the parent's future items have been (correctly) trashed past UNTIL.
    const itemOps = await regenerateFutureRoutineItems(routine, ctx.userId, ctx.now, source.config.timeZone ?? 'UTC');
    ctx.ops.push(...itemOps);
}

/** Extracts the {timeOfDay, duration} pair for a timed routine template. Pulled out of
 * `createRoutineFromGCal` so the all-day branch reads as a clean ternary. */
function buildTimedTemplate(event: GCalEvent, timeZone: string): { timeOfDay: string; duration: number } {
    const timeOfDay = extractLocalTime(event.timeStart, timeZone);
    const duration = dayjs(event.timeEnd).diff(dayjs(event.timeStart), 'minute');
    return { timeOfDay, duration };
}

/**
 * Builds a routine's `calendarItemTemplate` from a GCal master, branching on `event.allDay`.
 * Shared by both the create (`createRoutineFromGCal`) and update (`updateRoutineFromGCal`) paths so
 * an all-day master never gets a `{ timeOfDay, duration }` template — for an all-day event
 * `event.timeStart` is a `YYYY-MM-DD` string, so `extractLocalTime`/`diff` would yield junk
 * (e.g. timeOfDay="03:00" in UTC+3, the all-day banner rendering as 03:00–03:00). The update path
 * previously recomputed the timed template unconditionally, silently clobbering `allDay`.
 */
function buildCalendarItemTemplate(event: GCalEvent, timeZone: string): NonNullable<RoutineInterface['calendarItemTemplate']> {
    return event.allDay ? { allDay: true as const } : buildTimedTemplate(event, timeZone);
}

/**
 * Builds the `calendarItemTemplate.*` sub-document filter used by `findExistingRoutineForEvent` to
 * relink a naked routine to its re-imported GCal master. Branches on `event.allDay` for the same
 * reason as `buildCalendarItemTemplate`: an all-day naked routine stores `{ allDay: true }` (no
 * timeOfDay/duration), so matching on the timed fields derived from a YYYY-MM-DD string would find
 * nothing and the caller would orphan-create a duplicate routine on reconnect.
 */
function buildNakedTemplateMatch(event: GCalEvent, timeZone: string) {
    if (event.allDay) {
        return { 'calendarItemTemplate.allDay': true };
    }
    return {
        'calendarItemTemplate.timeOfDay': extractLocalTime(event.timeStart, timeZone),
        'calendarItemTemplate.duration': dayjs(event.timeEnd).diff(dayjs(event.timeStart), 'minute'),
    };
}

/**
 * Converges standalone items that hold a live link to a routine's MASTER recurring event id.
 * Happens when the event was first synced as a one-off (its `recurrence` not yet visible) and only
 * later imported as a routine: the leftover item keeps `calendarEventId` = the series master, so a
 * later done/edit pushback would PATCH the master and smear the change (most damagingly the ✓ done
 * marker + sage color) across every occurrence for all attendees. Open duplicates are trashed — the
 * routine's generated items replace them; done ones are unlinked instead so the completion record
 * survives. Each change records an op so other devices converge. Integration-scoped to avoid
 * touching another account's representation of the same shared event.
 */
async function absorbStandaloneItemsOnMaster(masterEventId: string, source: CalendarSource, ctx: SyncContext): Promise<void> {
    const duplicates = await itemsDAO.findArray({
        user: ctx.userId,
        calendarIntegrationId: source.integration._id,
        routineId: { $exists: false },
        calendarEventId: normalizeMasterEventId(masterEventId),
        status: { $in: ['calendar', 'done'] },
    });
    await Promise.all(duplicates.map((duplicate) => absorbOneMasterLinkedDuplicate(duplicate, ctx)));
}

/** Converges a single master-linked standalone item: trash if open, unlink-but-keep if done. */
async function absorbOneMasterLinkedDuplicate(duplicate: ItemInterface, ctx: SyncContext): Promise<void> {
    console.log(
        `[gcal-sync] absorbing standalone item linked to routine master | itemId=${duplicate._id} eventId=${duplicate.calendarEventId} status=${duplicate.status}`,
    );
    if (duplicate.status === 'done') {
        await unlinkDoneMasterDuplicate(duplicate, ctx);
        return;
    }
    await trashItem(duplicate, ctx);
}

/**
 * Strips the master link off a done standalone duplicate (instead of trashing it) so the user's
 * completion record survives the routine import while pushback can never reach the master through
 * it again. Keeps the integration link fields — harmless without a `calendarEventId`.
 */
async function unlinkDoneMasterDuplicate(duplicate: ItemInterface, ctx: SyncContext): Promise<void> {
    const itemId = duplicate._id;
    if (!itemId) {
        return;
    }
    const snapshot = await writeStamped(itemsDAO, {
        filter: { _id: itemId, user: ctx.userId },
        unset: ['calendarEventId', 'calendarInstanceEventId'],
        clock: ctx.now,
    });
    if (snapshot) {
        ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot, opType: 'update', now: ctx.now }));
    }
}

async function updateRoutineFromGCal(existing: RoutineInterface, event: GCalEvent, rrule: string, source: CalendarSource, ctx: SyncContext): Promise<void> {
    const routineId = existing._id;

    // Self-healing: absorb any standalone item still linked to this master BEFORE the structural
    // no-op gate below — a routine damaged before the absorb-on-import fix existed converges on the
    // next master re-report even when nothing structural changed.
    await absorbStandaloneItemsOnMaster(event.id, source, ctx);

    // Determine notes update independently of structural fields.
    // For routines, GCal description maps to template.notes (not a top-level notes field).
    const notesUpdate = resolveInboundNotes(event.description, existing.lastSyncedNotes, event.updated, localNotesAnchor(existing));

    // Gate structural changes on `lastSyncedFromGCalTs` (the GCal-side anchor of the last applied
    // master payload), NOT `updatedTs`. Local-only writes and no-op exception churn bump `updatedTs`
    // to "now", which would otherwise make `existing` always look newer than GCal's months-old
    // `event.updated` and permanently lock GCal out of correcting a stale rrule/UNTIL. The epoch
    // fallback makes any real GCal payload win when the anchor is unset (mirrors updateExistingCalendarItem;
    // `dayjs('')` is NaN and would instead let GCal lose every comparison). NOTE the comparison operator
    // differs from updateExistingCalendarItem by design: routines keep their existing `isGCalAtLeastAsRecent`
    // (`>=`, second precision) convention; the item path uses raw string `>` (ms, strict). Only the anchor
    // FIELD is unified across the two paths, not the comparison semantics.
    const structurallyNewer = isGCalAtLeastAsRecent(event.updated, existing.lastSyncedFromGCalTs ?? '1970-01-01T00:00:00.000Z');
    // GCal-owned routine fields (organizer/creator/attendees/responseStatus/eventType) flow through
    // even when the event timestamp is older — these are server-authoritative regardless of LWW so
    // an attendee-only edit on GCal can't be locked out by a stale local update bumping updatedTs.
    const gcalOwnedDelta = hasGCalOwnedRoutineDelta(existing, event);
    if (!structurallyNewer && !notesUpdate && !gcalOwnedDelta) {
        return;
    }
    // GCal-owned-only path: avoids the read→merge→replaceById race for older webhooks. Targets
    // only the GCal-owned keys (GCAL_OWNED_ROUTINE_KEYS) via $set/$unset and bypasses the structural merge.
    if (!structurallyNewer && !notesUpdate) {
        await applyGCalOwnedRoutineDeltaOnly(existing, event, ctx);
        return;
    }

    // All-day-aware: an all-day master must keep `{ allDay: true }`, not be recomputed as a timed
    // `{ timeOfDay, duration }` template (which would render the banner as 03:00–03:00). Mirrors createRoutineFromGCal.
    const calendarItemTemplate = buildCalendarItemTemplate(event, source.config.timeZone ?? 'UTC');
    const newlyGainsUntil = structurallyNewer && !existing.rrule.includes('UNTIL=') && rrule.includes('UNTIL=');
    // Symmetric inverse: GCal removed the UNTIL (series uncapped), so a routine previously capped-and-
    // paused must reactivate. Without this, a routine stranded inactive with a stale past UNTIL stays
    // invisible forever even after GCal re-extends the series. Only fires when the local routine was
    // capped (had UNTIL) and is currently inactive — a user-paused routine on a still-uncapped series
    // is untouched.
    const seriesUncapped = structurallyNewer && existing.rrule.includes('UNTIL=') && !rrule.includes('UNTIL=') && !existing.active;
    // Never reactivate into an occupied active slot: when another routine (typically a split successor)
    // already holds the `uniq_active_routine_per_gcal_series` slot for this series, flipping this one
    // active would E11000 on the replace below and abort the whole sync — the exact failure that jammed
    // staging on a re-split series. The active holder IS the live series; this routine stays paused.
    const newlyLosesUntil = seriesUncapped && !(await isActiveSlotTakenByAnother(existing, ctx));

    // Re-fetch: routineExceptions may have been written by syncRoutineExceptions earlier in the same
    // sync cycle, and the `existing` snapshot we were passed predates that write. Using the stale
    // snapshot as the base for replaceById would drop those exceptions.
    const fresh = (await routinesDAO.findByOwnerAndId(routineId, ctx.userId)) ?? existing;

    // Build the merged routine, then explicitly clear any GCal-owned key absent from the inbound
    // event so a stale local attendee list cannot survive when GCal removes the last attendee.
    const mergedWithGCalOwned: RoutineInterface = {
        ...fresh,
        ...(structurallyNewer
            ? {
                  title: event.title,
                  rrule,
                  calendarSyncConfigId: source.config._id,
                  calendarItemTemplate,
                  // Advance the GCal-truth anchor only on a structurally-newer payload — symmetric with
                  // updateExistingCalendarItem. An out-of-order older payload must not regress it.
                  lastSyncedFromGCalTs: event.updated,
                  // Mirror client-side splitRoutine: capping the parent pauses it so the UI
                  // reflects that the segment is historical. Without this, a capped-in-the-past
                  // routine shows as "Active" even though it no longer generates instances.
                  ...(newlyGainsUntil ? { active: false } : {}),
                  // Inverse: GCal uncapped the series → reactivate a previously capped+paused routine.
                  ...(newlyLosesUntil ? { active: true } : {}),
              }
            : {}),
        ...(notesUpdate
            ? {
                  // Falsy (empty string) means GCal cleared the description — remove template.notes entirely.
                  template: notesUpdate.notes ? { ...fresh.template, notes: notesUpdate.notes } : omitNotes(fresh.template),
                  lastSyncedNotes: notesUpdate.lastSyncedNotes,
              }
            : {}),
        ...pickGCalOwnedFields(event),
    };
    // This function only runs for CONFIRMED masters (the cancelled branch returns earlier), so a
    // structurally-newer payload is GCal itself proving the series alive — any cancellation-retirement
    // marker is stale and must not keep blocking the heal endpoints. Gated on `structurallyNewer` so an
    // out-of-order older payload cannot clear a marker a fresher cancellation just set.
    const merged = structurallyNewer ? clearRetirementMarker(mergedWithGCalOwned) : mergedWithGCalOwned;
    // A Google cap deactivates the routine, and inactive routines skip exception sync — so this is
    // the only inbound write that can shed the exceptions the capped series no longer reaches.
    const updated = withoutExceptionsPastSeriesEnd(clearOmittedGCalOwnedRoutineFields(merged, event));

    // No-op guard: `structurallyNewer` uses `>=` (GCal wins ties within the same second), so an
    // *unchanged* GCal event whose `updated` equals the stored `lastSyncedFromGCalTs` still counts as
    // "structurally newer" and falls through here every webhook fire. Without this, the routine was
    // rewritten with an identical snapshot (only `updatedTs` differs) and a redundant `update` op was
    // emitted each sync — bloating the op log and spamming web push. Skip only the routine-entity
    // write when nothing but `updatedTs` changed; item-side propagation below has its own guards.
    const hasEntityDelta = stableStringify({ ...updated, updatedTs: '' }) !== stableStringify({ ...fresh, updatedTs: '' });
    const persisted = hasEntityDelta ? await writeRoutineGuardingActiveSlot({ read: fresh, merged: updated }, ctx) : updated;
    if (!persisted) {
        // Deleted (or moved to another account) since it was read — nothing left to update or propagate.
        return;
    }
    if (hasEntityDelta) {
        ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'routine', entityId: routineId, snapshot: persisted, opType: 'update', now: ctx.now }));
    }

    // When GCal adds UNTIL (series split via "this and all following"), trash items past the UNTIL date.
    if (newlyGainsUntil) {
        const untilDate = extractUntilFromRrule(rrule);
        if (untilDate) {
            await trashItemsAndRecordOps(ctx, { user: ctx.userId, routineId, status: 'calendar', timeStart: { $gt: untilDate } });
        }
    }

    // Propagate notes change to all future calendar items belonging to this routine.
    if (notesUpdate) {
        const itemOps = await propagateRoutineNotesToItems(routineId, notesUpdate.notes || undefined, ctx.userId, ctx.now);
        ctx.ops.push(...itemOps);
    }

    // Structural changes from GCal master need to reach existing items — GCal expands only a
    // near-term instance window when fetching exceptions, so relying on `syncRoutineExceptions`
    // alone leaves far-future items stuck on the old schedule/title.
    if (structurallyNewer) {
        await propagateMasterScheduleChanges(existing, persisted, source, ctx);
    }
    // GCal-owned master changes (attendee added/removed, organizer changed, eventType flipped) must
    // reach existing items too, independent of schedule/title propagation. Items that already carry
    // a per-instance routine exception (override) keep their per-key override values.
    if (gcalOwnedDelta) {
        await propagateMasterGCalOwnedChangesToItems(persisted, ctx);
    }
}

/**
 * True when a DIFFERENT routine of the same user already holds the active slot of
 * `uniq_active_routine_per_gcal_series` for this routine's series key. Used to veto a reactivation
 * that would collide with a live split successor.
 */
async function isActiveSlotTakenByAnother(routine: RoutineInterface, ctx: SyncContext): Promise<boolean> {
    if (!routine.calendarEventId || !routine.calendarIntegrationId) {
        return false;
    }
    const holders = await routinesDAO.findArray({
        user: ctx.userId,
        calendarEventId: routine.calendarEventId,
        calendarIntegrationId: routine.calendarIntegrationId,
        active: true,
        _id: { $ne: routine._id },
    });
    return hasAtLeastOne(holders);
}

/** A routine as the sync read it, and the row its merge with the Google master produced. */
interface RoutineMerge {
    read: RoutineInterface;
    merged: RoutineInterface;
}

/**
 * Writes the fields the merge changed (never the whole row: an edit that landed on any other field
 * since the read survives) and returns the stored routine, or null when it no longer exists.
 */
function writeRoutineMerge({ read, merged }: RoutineMerge, ctx: SyncContext) {
    return writeStamped(routinesDAO, { filter: { _id: read._id, user: ctx.userId }, ...rowChangeBetween(read, merged), clock: ctx.now });
}

/**
 * Routine write that survives an activation race on `uniq_active_routine_per_gcal_series`:
 * a write flipping `active: true` can still collide when a concurrent sync activated another routine
 * on the same series between the slot check and this write. A duplicate-key abort here used to kill
 * the WHOLE sync — and, because the sync token never advances on failure, every retry died at the
 * same spot. Instead, retry once keeping the routine inactive (the slot holder is the live series);
 * any other error, or an E11000 not caused by our activation, still propagates.
 */
async function writeRoutineGuardingActiveSlot(merge: RoutineMerge, ctx: SyncContext): Promise<RoutineInterface | null> {
    try {
        return await writeRoutineMerge(merge, ctx);
    } catch (err) {
        if (!isDuplicateKeyError(err) || !merge.merged.active || merge.read.active) {
            throw err;
        }
        console.warn(`[gcal-sync] routine reactivation raced E11000 — keeping it inactive | routineId=${merge.read._id}`);
        return await writeRoutineMerge({ read: merge.read, merged: { ...merge.merged, active: false } }, ctx);
    }
}

/**
 * Pushes GCal-owned master changes (attendees, organizer, creator, responseStatus, eventType) onto
 * every generated calendar item for this routine, EXCEPT items whose matching routineException
 * carries a per-key override (those keep their override per RFC 5545 inheritance).
 *
 * Walks items, computes the merged GCal-owned slice (master ∪ per-instance override) for each, and
 * writes the result via per-item `$set`/`$unset` so a removed master attendee actually clears on
 * items that previously inherited it. Each write records an op so other devices converge via pull.
 */
async function propagateMasterGCalOwnedChangesToItems(routine: RoutineInterface, ctx: SyncContext): Promise<void> {
    const items = await itemsDAO.findArray({ user: ctx.userId, routineId: routine._id, status: 'calendar' });
    if (items.length === 0) {
        return;
    }
    const exceptionsByDate = new Map((routine.routineExceptions ?? []).filter((e) => e.type === 'modified').map((e) => [e.date, e]));

    await Promise.all(
        items.map(async (item) => {
            const itemId = item._id;
            if (!itemId) {
                return;
            }
            const occurrenceDate = (item.timeStart ?? '').slice(0, 10);
            const override = exceptionsByDate.get(occurrenceDate);
            // Per-key merge: exception override wins per-key; absent override key ⇒ inherit master.
            // Same responseStatus carve-out as the exception-apply path — a per-instance RSVP must
            // survive a master attendee/organizer change reaching this item.
            const overrideSlice = override ? pickGCalOwnedExceptionFields(override) : {};
            const { merged, clearableKeys } = mergeGCalOwnedForInstance(routine, overrideSlice);
            const ownedFields = pickGCalOwnedRoutineFields(merged);
            if (Object.keys(ownedFields).length === 0 && clearableKeys.length === 0) {
                return;
            }
            // Mirrors applyModifiedExceptionToOne: filter on the snapshot's updatedTs so a
            // concurrent /sync/push edit landing between the find and the write loses cleanly.
            const refreshed = await writeStamped(itemsDAO, {
                filter: { _id: itemId, user: ctx.userId, updatedTs: item.updatedTs },
                // Present merged keys are set; keys carried by neither surface (minus the responseStatus
                // carve-out — see `mergeGCalOwnedForInstance`) are removed so inherited stale values clear.
                set: ownedFields,
                unset: clearableKeys,
                clock: ctx.now,
            });
            if (!refreshed) {
                console.log(`[gcal-sync] propagateMasterGCalOwnedChangesToItems: skipped due to concurrent updatedTs bump | itemId=${itemId}`);
                return;
            }
            ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot: refreshed, opType: 'update', now: ctx.now }));
        }),
    );
}

/**
 * Detects what changed between the pre- and post-update routine snapshots and pushes those
 * changes to the generated items:
 *  - rrule / timeOfDay / duration change → delete future items and regenerate on the new schedule
 *  - title-only change → rename future items in place (preserves IDs and per-instance overrides)
 */
async function propagateMasterScheduleChanges(previous: RoutineInterface, next: RoutineInterface, source: CalendarSource, ctx: SyncContext): Promise<void> {
    const scheduleChanged =
        previous.rrule !== next.rrule ||
        previous.calendarItemTemplate?.timeOfDay !== next.calendarItemTemplate?.timeOfDay ||
        previous.calendarItemTemplate?.duration !== next.calendarItemTemplate?.duration;

    if (scheduleChanged) {
        const itemOps = await regenerateFutureRoutineItems(next, ctx.userId, ctx.now, source.config.timeZone ?? 'UTC');
        ctx.ops.push(...itemOps);
        return;
    }

    if (previous.title !== next.title) {
        const itemOps = await propagateRoutineTitleToItems(next, ctx.userId, ctx.now);
        ctx.ops.push(...itemOps);
    }
}

/** Drops the GCal-cancellation retirement marker — see `RoutineInterface.retiredByGCal`. */
function clearRetirementMarker(routine: RoutineInterface): RoutineInterface {
    const { retiredByGCal: _stale, ...rest } = routine;
    return rest;
}

async function deactivateRoutineFromGCal(existing: RoutineInterface | undefined, ctx: SyncContext, opts?: { capRruleFrom?: string }): Promise<void> {
    if (!existing?.active) {
        return;
    }

    const routineId = existing._id;
    // Re-fetch to pick up any writes from the exception sync that ran earlier in the same cycle.
    const fresh = await routinesDAO.findByOwnerAndId(routineId, ctx.userId);
    const current = fresh ?? existing;
    // `capRruleFrom` keeps the retirement REVERSIBLE. `updateRoutineFromGCal`'s `newlyLosesUntil` gate
    // only revives a routine that is both paused AND capped, so pausing one whose rrule is still open is a
    // one-way door no later GCal report can undo. Callers acting on direct evidence (this master is
    // cancelled) omit it; the heuristic reap sweep passes it so a wrong guess self-heals. The cap also keeps
    // `healSplitSuccessorRoutines` off the reaped row — its `isStrandedSuccessor` requires an OPEN rrule, so
    // without the cap the heal endpoint would revive exactly what the reap just retired, and they'd ping-pong.
    const cappedRrule = opts?.capRruleFrom ? { rrule: addUntilToRrule(current.rrule, opts.capRruleFrom) } : {};
    // `retiredByGCal` records that this deactivation is GCal truth, not an accident of sync — the
    // `/maintenance` heals skip marked rows instead of resurrecting the phantoms this retirement removes.
    const updated = await writeStamped(routinesDAO, {
        filter: { _id: routineId, user: ctx.userId },
        set: { ...cappedRrule, active: false, retiredByGCal: true },
        clock: ctx.now,
    });
    if (!updated) {
        return;
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'routine', entityId: routineId, snapshot: updated, opType: 'update', now: ctx.now }));

    // Trash all future items belonging to this routine — freeing their instance ids so a replacement
    // routine on the same series can regenerate them.
    await trashItemsAndRecordOps(ctx, { user: ctx.userId, routineId, status: 'calendar', timeStart: { $gte: ctx.now } });
}

// ── Notes/description conflict resolution ───────────────────────────────────

/** Returns a copy of the template without the `notes` property (satisfies exactOptionalPropertyTypes). */
function omitNotes(template: RoutineItemTemplate): RoutineItemTemplate {
    const { notes: _, ...rest } = template;
    return rest;
}

/**
 * GCal's `event.updated` is truncated to seconds while local `updatedTs` carries milliseconds.
 * String comparison would drop legitimate GCal edits that land within the same wall-clock second
 * as a local write (e.g. a user editing in GCal right after link-routine wrote locally). Compare
 * at second precision with `>=` so that within the same second, GCal wins.
 */
function isGCalAtLeastAsRecent(gcalUpdated: string, localUpdatedTs: string): boolean {
    return dayjs(gcalUpdated).unix() >= dayjs(localUpdatedTs).unix();
}

/**
 * Determines whether inbound GCal description should overwrite local notes.
 * Returns `{ notes (markdown), lastSyncedNotes (raw HTML) }` when GCal wins,
 * or `null` when local notes stay.
 *
 * `lastSyncedNotes` stores raw GCal HTML (not Markdown) so the change-detection
 * comparison is always apples-to-apples: HTML in vs. HTML stored.
 */
export function resolveInboundNotes(
    gcalDescription: string | undefined,
    lastSyncedNotes: string | undefined,
    gcalUpdated: string,
    /** When the local notes were last edited: `localNotesAnchor(row)`, not the row's `updatedTs`. */
    localNotesEditedTs: string,
): { notes: string; lastSyncedNotes: string } | null {
    // Normalize: treat undefined as empty string for comparison purposes,
    // so that a deleted GCal description (undefined) is detected as a change
    // when we previously synced a non-empty value.
    const effectiveDescription = gcalDescription ?? '';
    const effectiveSynced = lastSyncedNotes ?? '';

    if (effectiveDescription === effectiveSynced) {
        return null; // No change — keep local notes untouched.
    }
    // GCal changed its description. Last-write-wins on timestamp, with same-second going to GCal
    // (see isGCalAtLeastAsRecent for the rationale).
    if (isGCalAtLeastAsRecent(gcalUpdated, localNotesEditedTs)) {
        return {
            notes: effectiveDescription ? htmlToMarkdown(effectiveDescription) : '',
            lastSyncedNotes: effectiveDescription,
        };
    }
    // Local is newer — keep local notes. Next outbound push will correct GCal.
    return null;
}

// ── Single calendar event import ─────────────────────────────────────────────

/**
 * Subset of `GCalEvent` consumed by the inbound upsert/create/update path. Carries the GCal-owned
 * metadata fields (organizer/creator/attendees/responseStatus/eventType) and the `allDay` flag so
 * inbound parsing output can flow through unchanged. Kept as a structural-subset alias rather than
 * `GCalEvent` directly so the import-callsites (which already narrow `status: string`) stay valid.
 */
export type CalendarEvent = {
    id: string;
    title: string;
    timeStart: string;
    timeEnd: string;
    updated: string;
    status: string;
    description?: string;
    allDay?: boolean;
    organizer?: GCalPerson;
    creator?: GCalPerson;
    attendees?: GCalAttendee[];
    responseStatus?: GCalResponseStatus;
    eventType?: GCalEventType;
    meetingLink?: string;
    location?: string;
    htmlLink?: string;
};

/**
 * Builds the GCal-owned slice of a calendar item from an inbound event. Returns the keys present
 * on `event` so the caller can spread the result; missing keys are explicitly cleared via
 * `clearOmittedGCalOwnedFields` on the merge path so a stale local value can't survive when GCal
 * stops emitting the field (e.g. last attendee removed).
 */
function pickGCalOwnedFields(event: CalendarEvent): Partial<Pick<ItemInterface, (typeof GCAL_OWNED_ITEM_KEYS)[number]>> {
    return {
        ...(event.organizer !== undefined ? { organizer: event.organizer } : {}),
        ...(event.creator !== undefined ? { creator: event.creator } : {}),
        ...(event.attendees !== undefined ? { attendees: event.attendees } : {}),
        ...(event.responseStatus !== undefined ? { responseStatus: event.responseStatus } : {}),
        ...(event.eventType !== undefined ? { eventType: event.eventType } : {}),
        ...(event.meetingLink !== undefined ? { meetingLink: event.meetingLink } : {}),
        ...(event.location !== undefined ? { location: event.location } : {}),
        ...(event.htmlLink !== undefined ? { htmlLink: event.htmlLink } : {}),
    };
}

/**
 * Routine-surface mirror of `pickGCalOwnedFields`. Extracts the GCal-owned set from any source
 * carrying the same five optional keys (a routine doc, an exception entry, or another routine
 * write path) so callers can spread it onto a generated item or persisted record. The two surfaces
 * (routine master + per-instance exception) share the exact same key types, so a single helper
 * is enough — drift between them would fail compile via the explicit `Pick<RoutineInterface, K>`.
 */
type GCalOwnedRoutineSource = {
    organizer?: GCalPerson;
    creator?: GCalPerson;
    attendees?: GCalAttendee[];
    responseStatus?: GCalResponseStatus;
    eventType?: GCalEventType;
    meetingLink?: string;
    location?: string;
    htmlLink?: string;
};
function pickGCalOwnedRoutineFields(source: GCalOwnedRoutineSource): Partial<Pick<RoutineInterface, (typeof GCAL_OWNED_ROUTINE_KEYS)[number]>> {
    return {
        ...(source.organizer !== undefined ? { organizer: source.organizer } : {}),
        ...(source.creator !== undefined ? { creator: source.creator } : {}),
        ...(source.attendees !== undefined ? { attendees: source.attendees } : {}),
        ...(source.responseStatus !== undefined ? { responseStatus: source.responseStatus } : {}),
        ...(source.eventType !== undefined ? { eventType: source.eventType } : {}),
        ...(source.meetingLink !== undefined ? { meetingLink: source.meetingLink } : {}),
        ...(source.location !== undefined ? { location: source.location } : {}),
        ...(source.htmlLink !== undefined ? { htmlLink: source.htmlLink } : {}),
    };
}
const pickGCalOwnedExceptionFields = pickGCalOwnedRoutineFields;

/**
 * Field-level merge guard: `itemsDAO.replaceById` is a full-doc replace, so spreading
 * `{ ...existing, organizer: undefined }` would silently keep `existing.organizer`. After the merge
 * computes the next item, any GCal-owned key that isn't present on the inbound event must be
 * explicitly removed from the merged document — otherwise a stale local value (e.g. attendees from
 * a prior sync) survives even though GCal no longer reports it. Chose the explicit-delete strategy
 * over `$set/$unset` to keep the single `replaceById` write path uniform across all inbound branches.
 */
function clearOmittedGCalOwnedFields(merged: ItemInterface, event: CalendarEvent): ItemInterface {
    const next: ItemInterface = { ...merged };
    for (const key of GCAL_OWNED_ITEM_KEYS) {
        if (event[key] === undefined) {
            delete next[key];
        }
    }
    return next;
}

/** Routine-surface twin of `clearOmittedGCalOwnedFields`. Same semantics, RoutineInterface shape. */
function clearOmittedGCalOwnedRoutineFields(merged: RoutineInterface, event: CalendarEvent): RoutineInterface {
    const next: RoutineInterface = { ...merged };
    for (const key of GCAL_OWNED_ROUTINE_KEYS) {
        if (event[key] === undefined) {
            delete next[key];
        }
    }
    return next;
}

/** True iff the inbound event reports a different GCal-owned value on the routine surface. */
function hasGCalOwnedRoutineDelta(existing: RoutineInterface, event: CalendarEvent): boolean {
    return GCAL_OWNED_ROUTINE_KEYS.some((key) => JSON.stringify(existing[key]) !== JSON.stringify(event[key]));
}

/**
 * Applies a GCal-owned-only update to a routine via targeted $set/$unset. Used when GCal's webhook
 * arrives older than the local updatedTs but a GCal-owned field still diverges. Avoids the
 * read→merge→replaceById race window used by the structural-update path: writes only the
 * GCal-owned keys (GCAL_OWNED_ROUTINE_KEYS) (and bumps updatedTs) without touching anything the client owns.
 *
 * Also propagates the new master values onto existing items via `propagateMasterGCalOwnedChangesToItems`.
 */
async function applyGCalOwnedRoutineDeltaOnly(existing: RoutineInterface, event: CalendarEvent, ctx: SyncContext): Promise<void> {
    const routineId = existing._id;
    // Stamp `updatedTs: ctx.now`, NOT `event.updated`. The structural gate anchors on
    // `lastSyncedFromGCalTs` (which this fast-path never writes), so bumping the local clock cannot
    // lock out a future structural event. `event.updated` (seconds-truncated) can be OLDER than the
    // routine's `updatedTs` on other devices — fanning out a backwards `updatedTs` made their `<=`
    // LWW gates reject the op, leaving those devices permanently divergent on the GCal-owned fields.
    // Notes-LWW (`resolveInboundNotes`) is unaffected: it compares the notes anchor, which a stamped
    // write pins where the row stood. The gone-master guard sees this write as a local touch at ctx.now.
    const updated = await writeStamped(routinesDAO, {
        filter: { _id: routineId, user: ctx.userId },
        set: pickGCalOwnedRoutineFields(event),
        unset: GCAL_OWNED_ROUTINE_KEYS.filter((key) => event[key] === undefined),
        clock: ctx.now,
    });
    if (!updated) {
        return;
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'routine', entityId: routineId, snapshot: updated, opType: 'update', now: ctx.now }));
    await propagateMasterGCalOwnedChangesToItems(updated, ctx);
}

/**
 * True iff the inbound event reports a different value (including absent-vs-present) for any
 * GCal-owned key compared to the local item. Used to bypass the structural-newer early-exit so an
 * older payload can still propagate authoritative attendee/organizer/etc. changes.
 *
 * Deep-equality via JSON.stringify is fine here: the inbound parser sorts attendees by email and
 * the GCalPerson/GCalAttendee shapes are flat, deterministic objects.
 */
function hasGCalOwnedDelta(existing: ItemInterface, event: CalendarEvent): boolean {
    return GCAL_OWNED_ITEM_KEYS.some((key) => JSON.stringify(existing[key]) !== JSON.stringify(event[key]));
}

/**
 * True when the structural fields (title / time / all-day) on the incoming event actually differ
 * from the existing local item. Used to distinguish "GCal's `updated` advanced but the synced
 * content is byte-identical" (a content no-op — silently advance the anchor, no op recorded) from
 * a real edit. Without this gate, GCal bumping `event.updated` for non-synced reasons (reminders,
 * ACL changes, our own done-marker echo) re-applies an identical write on every webhook fire,
 * recording an op and firing a web push each time — the staging notification storm.
 *
 * `incomingTitle` is the title after done-marker stripping (the caller's `existing.status === 'done'`
 * normalization), so a done item whose only GCal-side delta is the "✓ " prefix counts as no-change.
 */
function hasStructuralDelta(existing: ItemInterface, event: CalendarEvent, incomingTitle: string): boolean {
    return (
        existing.title !== incomingTitle ||
        existing.timeStart !== event.timeStart ||
        existing.timeEnd !== event.timeEnd ||
        Boolean(existing.allDay) !== Boolean(event.allDay)
    );
}

/**
 * Strong-key lookup: by `calendarEventId` only. Used for echo/cancelled/past-event branches that
 * must operate on a known-linked item. Naked-orphan relink is intentionally NOT done here —
 * relinking only makes sense for live future-confirmed events.
 */
async function findCalendarItemByEventId(event: CalendarEvent, ctx: SyncContext): Promise<ItemInterface | undefined> {
    const [byEventId] = await itemsDAO.findArray({ user: ctx.userId, calendarEventId: event.id });
    return byEventId;
}

/**
 * Strong-key restore: an item whose link fields were renamed to `lastKnown*` on disconnect-with-keep
 * gets atomically restored when the matching GCal event is re-imported. Conditional on
 * `lastKnownCalendarEventId` still being set (TOCTOU-safe — a concurrent restore wins, the loser
 * returns undefined and the caller falls through to title+time fallback or create).
 */
async function tryRestoreFromLastKnownEventId(event: CalendarEvent, source: CalendarSource, ctx: SyncContext): Promise<ItemInterface | undefined> {
    const [candidate] = await itemsDAO.findArray({ user: ctx.userId, lastKnownCalendarEventId: event.id, ...markerOriginAccountScope(source.integration) });
    if (!candidate?._id) {
        return undefined;
    }
    const itemId = candidate._id;
    const restored = await writeStamped(itemsDAO, {
        filter: { _id: itemId, user: ctx.userId, lastKnownCalendarEventId: event.id },
        set: { calendarEventId: event.id, calendarIntegrationId: source.integration._id, calendarSyncConfigId: source.config._id },
        unset: LAST_KNOWN_MARKER_FIELDS,
        clock: ctx.now,
    });
    if (!restored) {
        return undefined;
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot: restored, opType: 'update', now: ctx.now }));
    console.log(`[gcal-sync] restored item from lastKnownCalendarEventId | itemId=${itemId} eventId=${event.id}`);
    return restored;
}

/**
 * Looks for a "naked" candidate — an item previously linked but unlinked by a `keepLinkedEntities`
 * disconnect (or `removeLinkedEntities` for done items, which also unlink) — and atomically relinks
 * it to the inbound event. Returns the relinked item, or `undefined` if no candidate matches OR if
 * a concurrent webhook won the race to claim the candidate first.
 *
 * Match dimensions:
 *  - same user, status in {'calendar', 'done'}, no link fields set
 *  - same time window (±1 minute on each bound, to absorb DST roundtrips and offset normalization)
 *  - title equality OR (`done` candidate whose stored title matches the GCal title with the "✓ "
 *    marker stripped — the app stores done titles unprefixed but pushes them prefixed to GCal).
 *
 * Ordering: this is called only from the live future-confirmed-event branch of `upsertCalendarItem`,
 * AFTER cancelled/past/echo guards. That keeps the side-effecting relink op out of paths where the
 * inbound event will not result in a live local item.
 */
async function tryRelinkNakedCalendarItem(event: CalendarEvent, source: CalendarSource, ctx: SyncContext): Promise<ItemInterface | undefined> {
    // Done items store unprefixed titles; the app prefixes "✓ " only on the GCal push. So the same
    // GCal event title may correspond to either an unprefixed done item or a prefixed open item.
    const titleAlternatives = Array.from(new Set([event.title, stripDoneMarker(event.title)]));
    // Time match is done in JS (after the Mongo query) on instant equality with a 1-minute
    // tolerance — string equality on ISO timestamps would miss legitimate roundtrip variants
    // (DST shifts, +03:00 vs Z normalizations, etc.) that still represent the same instant.
    const candidates = await itemsDAO.findArray({
        user: ctx.userId,
        status: { $in: ['calendar', 'done'] },
        calendarEventId: { $exists: false },
        calendarIntegrationId: { $exists: false },
        title: { $in: titleAlternatives },
    });
    const naked = candidates.filter((item) => instantsWithin(item.timeStart, event.timeStart, 1) && instantsWithin(item.timeEnd, event.timeEnd, 1));
    if (!hasAtLeastOne(naked)) {
        return undefined;
    }
    return await relinkBestNakedCandidate(naked, event, source, ctx);
}

/** True when two ISO timestamps refer to instants within `toleranceMinutes` of each other. */
function instantsWithin(a: string | undefined, b: string, toleranceMinutes: number): boolean {
    if (!a) {
        return false;
    }
    return Math.abs(dayjs(a).diff(dayjs(b), 'minute')) <= toleranceMinutes;
}

/**
 * Picks the most recently updated naked candidate and atomically relinks it. Conditional update on
 * `calendarEventId: { $exists: false }` means a concurrent webhook that already claimed the same
 * candidate causes our update to match zero docs — the loser falls through, and `upsertCalendarItem`
 * will create a fresh item on the next iteration. Better duplicate than silent overwrite.
 */
async function relinkBestNakedCandidate(
    candidates: NonEmptyArray<ItemInterface>,
    event: CalendarEvent,
    source: CalendarSource,
    ctx: SyncContext,
): Promise<ItemInterface | undefined> {
    const best = pickMostRecentlyUpdated(candidates);
    const itemId = best._id;
    if (!itemId) {
        return undefined;
    }
    const relinked = await writeStamped(itemsDAO, {
        filter: { _id: itemId, user: ctx.userId, calendarEventId: { $exists: false }, calendarIntegrationId: { $exists: false } },
        set: { calendarEventId: event.id, calendarIntegrationId: source.integration._id, calendarSyncConfigId: source.config._id },
        clock: ctx.now,
    });
    if (!relinked) {
        return undefined;
    }

    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot: relinked, opType: 'update', now: ctx.now }));
    console.log(`[gcal-sync] relinked naked item to GCal event | itemId=${itemId} eventId=${event.id}`);
    return relinked;
}

/** Returns the entry with the largest `updatedTs` (lexicographic ISO compare). NonEmptyArray-typed so the empty-reduce throw can never fire. */
function pickMostRecentlyUpdated<T extends { updatedTs?: string }>(items: NonEmptyArray<T>): T {
    return items.reduce((acc, cur) => ((cur.updatedTs ?? '') > (acc.updatedTs ?? '') ? cur : acc));
}

export async function upsertCalendarItem(event: CalendarEvent, source: CalendarSource, ctx: SyncContext): Promise<void> {
    let existing = await findCalendarItemByEventId(event, ctx);

    console.log(
        `[debug-gcal-sync][server] upsertCalendarItem | eventId=${event.id} status=${event.status} eventUpdated=${event.updated} existing=${!!existing} existingUpdatedTs=${existing?.updatedTs ?? 'n/a'} existingStatus=${existing?.status ?? 'n/a'} lastPushedToGCalTs=${existing?.lastPushedToGCalTs ?? 'n/a'}`,
    );

    // Echo detection: if the item was recently pushed to GCal by the app, skip re-importing
    // the same change back. The 5-second window catches the typical push→webhook roundtrip.
    if (existing?.lastPushedToGCalTs && isOwnEcho(existing.lastPushedToGCalTs, event.updated)) {
        console.log(`[debug-gcal-sync][server] upsertCalendarItem skipped — own echo | eventId=${event.id}`);
        return;
    }

    if (event.status === 'cancelled') {
        // Skip the strong-key restore for cancelled events: there's nothing to restore TO (the
        // event is gone). Restoring then trashing would emit a redundant op + status flap.
        // Stamp `cancelledByGCal: true` so the trash view can surface a "Cancelled in Calendar"
        // badge — distinguishes a GCal-driven cancellation from a user-initiated trash.
        await trashItem(existing, ctx, { cancelledByGCal: true });
        return;
    }

    // Past-event handling: anything that ended before start-of-today (in the calendar's timezone)
    // is treated as past. New past events (no existing item) are ignored — we don't import history.
    // But an existing item moved into the past is synced like any other update (the user just
    // rescheduled it backwards); see `applyPastEventToExisting`.
    // Routine-managed items are preserved (the routine path owns their lifecycle).
    // Skip strong-key restore for past events: a *new* past event short-circuits to a no-op here, so
    // restoring an item we'd then ignore is a wasted op + flap.
    const cutoffIso = startOfTodayInTz(ctx.now, source.config.timeZone ?? 'UTC');
    if (event.timeStart && isPastEvent(event, cutoffIso)) {
        await applyPastEventToExisting(existing, event, source, ctx);
        return;
    }

    // Strong-key restore from the disconnect-with-keep marker. Runs AFTER the cancelled/past/echo
    // short-circuits so a marker-matching cancelled/past/own-echo event doesn't emit a redundant
    // restore op followed immediately by a trash/no-op.
    if (!existing) {
        existing = await tryRestoreFromLastKnownEventId(event, source, ctx);
    }

    // Revive: a future-confirmed event whose local item was trashed (typically by a prior
    // disconnect that bumped `updatedTs`) must be restored to `status: 'calendar'` regardless
    // of the structural-newer guard — local trash stamps are never authoritative against GCal
    // truth. Past-confirmed events have already short-circuited above.
    if (existing && existing.status === 'trash' && !existing.routineId) {
        await reviveTrashedCalendarItem(existing, event, source, ctx);
        return;
    }

    // Naked-orphan relink: only attempt for live future-confirmed events with no strong-key match.
    // Done above the `createNewCalendarItem` fallback so a previously-unlinked item (post-disconnect)
    // is reused instead of producing a duplicate.
    if (!existing) {
        existing = await tryRelinkNakedCalendarItem(event, source, ctx);
    }

    if (existing) {
        await updateExistingCalendarItem(existing, event, source, ctx);
    } else {
        await createNewCalendarItem(event, source, ctx);
    }
}

async function reviveTrashedCalendarItem(existing: ItemInterface, event: CalendarEvent, source: CalendarSource, ctx: SyncContext): Promise<void> {
    const itemId = existing._id;
    if (!itemId) {
        return;
    }
    // Done-stays-done invariant: a trashed item whose title still bears the "✓ " marker was
    // previously `done` locally. The current disconnect paths never trash a done item (see
    // `trashItemsForIntegration` and `unlinkItems`), so this branch should not fire in normal
    // operation — but if a future code path or manual mongo edit ever produces this state, we
    // preserve the done semantics instead of resurrecting the item as a live calendar entry.
    // Title is also the only persisted signal we have; `lastDoneTs` is not tracked.
    if (existing.title.startsWith(DONE_PREFIX) || (event.title.startsWith(DONE_PREFIX) && existing.title === stripDoneMarker(event.title))) {
        console.warn(`[gcal-sync] refusing to revive trashed item with done marker | itemId=${itemId} eventId=${event.id}`);
        // Same GCal-owned merge as the live-revive path below — done-marker revive is rare but
        // must not leave stale attendees/organizer/etc. behind once they're first-class fields.
        const { cancelledByGCal: _cleared, ...withoutCancelledFlag } = existing;
        const merged: ItemInterface = {
            ...withoutCancelledFlag,
            status: 'done',
            title: stripDoneMarker(existing.title),
            calendarEventId: event.id,
            calendarIntegrationId: source.integration._id,
            calendarSyncConfigId: source.config._id,
            ...pickGCalOwnedFields(event),
            lastSyncedFromGCalTs: event.updated,
        };
        await writeItemMergeAndRecordOp({ read: existing, merged: clearOmittedGCalOwnedFields(merged, event) }, ctx);
        return;
    }
    // On revive, treat GCal's title verbatim (no `stripDoneMarker`) — the item is being restored
    // from trash, so any prior "done" semantics are irrelevant. For notes, pass the epoch as the
    // local anchor so the last-write-wins comparison in resolveInboundNotes always picks GCal
    // (the local trash-stamp `updatedTs` is presumed stale and never authoritative on revive).
    // Note: `dayjs('')` is `NaN` and would make GCal lose every comparison — must use a real timestamp.
    const notesUpdate = resolveInboundNotes(event.description, existing.lastSyncedNotes, event.updated, '1970-01-01T00:00:00.000Z');
    // Revive overwrites every structural + GCal-owned field from GCal verbatim — the local trashed
    // snapshot is presumed stale, so a prior `cancelledByGCal: true` (set when GCal first cancelled
    // the event) must be cleared so the revived item doesn't carry a phantom "Cancelled" badge — and
    // a trashed DONE item's `statusBeforeDone`, which only done rows may hold.
    const { cancelledByGCal: _cleared, statusBeforeDone: _completionRecord, ...withoutCancelledFlag } = existing;
    const merged: ItemInterface = {
        ...withoutCancelledFlag,
        status: 'calendar',
        title: event.title,
        timeStart: event.timeStart,
        timeEnd: event.timeEnd,
        // Re-stamp BOTH link fields — see updateExistingCalendarItem for the disconnect+reconnect rationale.
        calendarIntegrationId: source.integration._id,
        calendarSyncConfigId: source.config._id,
        ...(event.allDay ? { allDay: true } : {}),
        ...pickGCalOwnedFields(event),
        ...notesUpdate,
        lastSyncedFromGCalTs: event.updated,
    };
    // Strip stale GCal-owned values (e.g. attendees removed) — the merge would otherwise preserve them.
    // Also clear `allDay` if GCal no longer marks the event as all-day.
    const updated = clearAllDayIfAbsent(clearOmittedGCalOwnedFields(merged, event), event);
    await writeItemMergeAndRecordOp({ read: existing, merged: updated }, ctx);
}

/** An item as the sync read it, and the row its merge with the Google event produced. */
interface ItemMerge {
    read: ItemInterface;
    merged: ItemInterface;
}

/**
 * Writes the fields the merge changed — never the whole row, so an edit that landed on any other
 * field since the read survives — and records the op from the row as stored.
 *
 * Guarded on the status the merge was decided from: status decides which fields a row may hold, so
 * an item that changed status since the read (completed, clarified out of the calendar, trashed)
 * is left alone rather than given calendar fields its new status forbids. Google does NOT deliver
 * the unchanged event again, so nothing re-runs this merge by itself; what brings the two sides
 * back together is the status change's own op — its pushback writes the row's new state to Google
 * (marks it done, deletes or detaches the event) — and, for a row that stays linked, the
 * missed-push sweep, which re-pushes it while its `updatedTs` is ahead of both anchors.
 */
async function writeItemMergeAndRecordOp({ read, merged }: ItemMerge, ctx: SyncContext): Promise<void> {
    const itemId = read._id;
    if (!itemId) {
        return;
    }
    const stored = await writeStamped(itemsDAO, {
        filter: { _id: itemId, user: ctx.userId, status: read.status },
        ...rowChangeBetween(read, merged),
        clock: ctx.now,
    });
    if (!stored) {
        console.log('[gcal-sync] inbound merge skipped — item changed status or was removed since it was read', { itemId });
        return;
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot: stored, opType: 'update', now: ctx.now }));
}

/** Symmetric to `clearOmittedGCalOwnedFields` for the `allDay` flag — replaceById would otherwise
 * keep a stale `true` after GCal converts a previously-all-day event to a timed one. */
function clearAllDayIfAbsent(merged: ItemInterface, event: CalendarEvent): ItemInterface {
    if (event.allDay) {
        return merged;
    }
    const { allDay: _stale, ...rest } = merged;
    return rest;
}

/**
 * Resolves a past event's effect on the existing local item:
 * - no local item: nothing to do (new past events are not imported)
 * - routine-managed or already-trashed: skip (routine path owns lifecycle / no-op)
 * - any other existing item: normal field-level merge — the user just rescheduled it
 *   backwards, so it's synced like any other GCal update (regardless of status).
 */
async function applyPastEventToExisting(existing: ItemInterface | undefined, event: CalendarEvent, source: CalendarSource, ctx: SyncContext): Promise<void> {
    if (!existing || existing.routineId || existing.status === 'trash') {
        return;
    }
    // An item that already exists in GTD is synced wherever the user moves it on GCal — including
    // into the past. We used to trash a live `calendar` item dragged before today; that surprised
    // users who simply rescheduled an event backwards. New past events (no existing item) are still
    // ignored — that filtering happens in the caller, which only routes through here when `existing`
    // is present.
    await updateExistingCalendarItem(existing, event, source, ctx);
}

/**
 * Idempotently trashes the given item. No-ops on:
 * - missing item, routine-managed item, or already-trashed item.
 * Used by both the cancelled-event path and the moved-to-past path. When `cancelledByGCal` is true
 * the item is stamped so the trash view can surface a "Cancelled in Calendar" badge; the past-event
 * path leaves it unset so a user-driven drag-into-past doesn't masquerade as a GCal cancellation.
 */
async function trashItem(existing: ItemInterface | undefined, ctx: SyncContext, options: { cancelledByGCal?: boolean } = {}): Promise<void> {
    if (!existing || existing.routineId || existing.status === 'trash') {
        return;
    }
    const itemId = existing._id;
    if (!itemId) {
        return;
    }
    // The op carries the row as stored, not `existing` with the new status spread over it: an
    // edit that landed after `existing` was read must reach every device with the trash.
    const trashed = await writeStamped(itemsDAO, {
        filter: { _id: itemId, user: ctx.userId },
        set: { status: 'trash', ...(options.cancelledByGCal ? { cancelledByGCal: true } : {}) },
        clock: ctx.now,
    });
    if (!trashed) {
        return;
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot: trashed, opType: 'update', now: ctx.now }));
}

async function updateExistingCalendarItem(existing: ItemInterface, event: CalendarEvent, source: CalendarSource, ctx: SyncContext): Promise<void> {
    if (existing.routineId) {
        return; // routine-managed; skip
    }
    const itemId = existing._id;
    if (!itemId) {
        return;
    }

    // Determine notes update independently of structural fields (title/time).
    const notesUpdate = resolveInboundNotes(event.description, existing.lastSyncedNotes, event.updated, localNotesAnchor(existing));

    // Structural-newer guard compares against `lastSyncedFromGCalTs` (the GCal-side anchor of the
    // last applied payload), not `updatedTs` — local-only writes (e.g. trash-on-disconnect) bump
    // `updatedTs` and would otherwise lock GCal out of reasserting state.
    const structurallyNewer = event.updated > (existing.lastSyncedFromGCalTs ?? '');
    // GCal-owned fields are always overwritten even when the payload is structurally older — they
    // have no LWW gate (RSVP is the one local-write exception, routed through opType:'rsvp'). The
    // early-exit must therefore also fall through when any owned field differs, otherwise an older
    // payload with newer attendees/organizer/etc. would silently no-op the merge.
    const gcalOwnedChanged = hasGCalOwnedDelta(existing, event);
    if (!structurallyNewer && !notesUpdate && !gcalOwnedChanged) {
        console.log(
            `[debug-gcal-sync][server] updateExistingCalendarItem skipped — not newer | eventId=${event.id} eventUpdated=${event.updated} existingLastSyncedFromGCalTs=${existing.lastSyncedFromGCalTs ?? 'n/a'} structurallyNewer=${structurallyNewer} notesUpdate=${!!notesUpdate} gcalOwnedChanged=${gcalOwnedChanged}`,
        );
        return;
    }

    // Sync layer owns the "✓ " done marker on GCal — strip it on inbound only when this item is
    // already done locally. For an open item, a user-typed "✓ " in GCal must be preserved verbatim.
    const incomingTitle = existing.status === 'done' ? stripDoneMarker(event.title) : event.title;

    // Content no-op: GCal's `updated` advanced (structurallyNewer) but no synced field actually
    // changed. Advancing `lastSyncedFromGCalTs` quietly — without a replaceById op or a ctx.ops
    // entry — re-anchors the echo guard so the next fire short-circuits, and avoids recording an
    // identical-snapshot op that would fan out a web push. This is the primary fix for the staging
    // notification storm (see hasStructuralDelta). Only reachable when structurallyNewer is the
    // sole trigger; notes/owned deltas fall through to the real merge below.
    // `lastSyncedFromGCalTs` is a server-only field (lib/serverOnlyFields.ts): no stamp and no op is
    // the right treatment, not an omission — nothing a device should see has changed.
    if (structurallyNewer && !notesUpdate && !gcalOwnedChanged && !hasStructuralDelta(existing, event, incomingTitle)) {
        console.log(
            `[debug-gcal-sync][server] updateExistingCalendarItem content-noop — advancing anchor only | eventId=${event.id} eventUpdated=${event.updated}`,
        );
        await itemsDAO.updateOne({ _id: itemId, user: ctx.userId }, { $set: { lastSyncedFromGCalTs: event.updated } });
        return;
    }

    console.log(
        `[debug-gcal-sync][server] updateExistingCalendarItem applying | eventId=${event.id} structurallyNewer=${structurallyNewer} notesUpdate=${!!notesUpdate} gcalOwnedChanged=${gcalOwnedChanged}`,
    );

    // Field-level merge:
    //  - Structural fields (title/time/allDay) stay behind the `structurallyNewer` gate.
    //  - GCal-owned fields (organizer/creator/attendees/responseStatus/eventType) are ALWAYS
    //    overwritten — they're authoritative on the GCal side regardless of `event.updated`, and
    //    the only sanctioned local-write into that set (RSVP) routes through a dedicated op type.
    //  - `replaceById` is full-doc replace, so we wrap the merged object through
    //    `clearOmittedGCalOwnedFields` to drop stale values whenever GCal stops emitting a key
    //    (e.g. attendees emptied, eventType reset to default).
    const merged: ItemInterface = {
        ...existing,
        // Always refresh link ids from the live source — symmetric with the always-overwritten
        // gcal-owned fields below. Gating this on `structurallyNewer` would leave a stale
        // `calendarIntegrationId` after a disconnect+reconnect when only notes or gcal-owned
        // fields changed; pushback would then silently no-op in resolvePushContext.
        calendarIntegrationId: source.integration._id,
        calendarSyncConfigId: source.config._id,
        ...(structurallyNewer
            ? {
                  title: incomingTitle,
                  timeStart: event.timeStart,
                  timeEnd: event.timeEnd,
                  ...(event.allDay ? { allDay: true } : {}),
              }
            : {}),
        ...notesUpdate,
        ...pickGCalOwnedFields(event),
        // Only advance the anchor when this payload is structurally newer than the last one we
        // applied. A notes-only update against an older `event.updated` (out-of-order webhook
        // delivery) must not regress the anchor — that would let an even-older subsequent
        // payload overwrite structural fields by passing the guard again.
        ...(structurallyNewer ? { lastSyncedFromGCalTs: event.updated } : {}),
    };
    const withGCalOwnedCleared = clearOmittedGCalOwnedFields(merged, event);
    // Only re-evaluate `allDay` against the inbound event when structural fields are being
    // applied — a non-structural inbound (notes-only / older payload) must not erase the local
    // `allDay` flag, since GCal didn't authorize a structural change.
    const updated = structurallyNewer ? clearAllDayIfAbsent(withGCalOwnedCleared, event) : withGCalOwnedCleared;
    await writeItemMergeAndRecordOp({ read: existing, merged: updated }, ctx);
}

async function createNewCalendarItem(event: CalendarEvent, source: CalendarSource, ctx: SyncContext): Promise<void> {
    const itemId = randomUUID();
    const newItem: ItemInterface = {
        _id: itemId,
        user: ctx.userId,
        status: 'calendar',
        title: event.title,
        timeStart: event.timeStart,
        timeEnd: event.timeEnd,
        calendarEventId: event.id,
        calendarIntegrationId: source.integration._id,
        calendarSyncConfigId: source.config._id,
        ...(event.description != null ? { notes: htmlToMarkdown(event.description), lastSyncedNotes: event.description } : {}),
        // Forward all-day flag + GCal-owned meeting metadata so the new item carries the same
        // surface as a subsequent inbound update. On create no `clearOmitted*` is needed —
        // there's no stale local state to wipe.
        ...(event.allDay ? { allDay: true } : {}),
        ...pickGCalOwnedFields(event),
        lastSyncedFromGCalTs: event.updated,
        createdTs: ctx.now,
        updatedTs: ctx.now,
    };
    try {
        await itemsDAO.insertOne(newItem);
    } catch (err) {
        // The unique partial index (uniq_calendar_item_per_event) makes a second live calendar item on
        // the same (user, calendarEventId) impossible. A concurrent inbound sync (manual racing a
        // webhook) that already created the live item makes us the race loser — re-resolve and merge
        // into that one instead of duplicating. Mirrors the routine-side pattern in createRoutineFromGCal.
        if (isDuplicateKeyError(err)) {
            // Re-resolve the LIVE winner specifically: the conflicting index is partial on
            // status:'calendar', and a trash/done twin legitimately keeps its calendarEventId (for
            // revive). `findCalendarItemByEventId` has no status filter and could return that dead twin,
            // which updateExistingCalendarItem would no-op-merge into — silently dropping this event.
            // Match the index predicate so we only ever merge into the row that actually holds the key.
            const [winner] = await itemsDAO.findArray({ user: ctx.userId, calendarEventId: event.id, status: 'calendar' });
            if (winner) {
                console.warn(`[gcal-sync] createNewCalendarItem raced E11000 — updating existing item | eventId=${event.id} itemId=${winner._id}`);
                await updateExistingCalendarItem(winner, event, source, ctx);
                return;
            }
        }
        throw err;
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot: newItem, opType: 'create', now: ctx.now }));
}

/** Builds a single exception entry from a GCal exception. */
function buildExceptionEntry(ex: GCalException): RoutineException {
    if (ex.type === 'deleted') {
        return { date: ex.originalDate, type: 'skipped' };
    }
    return {
        date: ex.originalDate,
        type: 'modified',
        ...(ex.newTimeStart ? { newTimeStart: ex.newTimeStart } : {}),
        ...(ex.newTimeEnd ? { newTimeEnd: ex.newTimeEnd } : {}),
        ...(ex.title !== undefined ? { title: ex.title } : {}),
        // ex.notes is raw HTML from GCal — convert to markdown for client consumption
        ...(ex.notes !== undefined ? { notes: htmlToMarkdown(ex.notes) } : {}),
        // Per-instance GCal-owned overrides — only set when the parser detected divergence from the master.
        ...(ex.organizer !== undefined ? { organizer: ex.organizer } : {}),
        ...(ex.creator !== undefined ? { creator: ex.creator } : {}),
        ...(ex.attendees !== undefined ? { attendees: ex.attendees } : {}),
        ...(ex.responseStatus !== undefined ? { responseStatus: ex.responseStatus } : {}),
        ...(ex.eventType !== undefined ? { eventType: ex.eventType } : {}),
        ...(ex.meetingLink !== undefined ? { meetingLink: ex.meetingLink } : {}),
        ...(ex.location !== undefined ? { location: ex.location } : {}),
        ...(ex.htmlLink !== undefined ? { htmlLink: ex.htmlLink } : {}),
    };
}

/** Merges an incoming GCal exception into the routine's existing exception list (immutably). */
function mergeExceptions(existing: RoutineException[], ex: GCalException): RoutineException[] {
    const entry = buildExceptionEntry(ex);
    const idx = existing.findIndex((e) => e.date === ex.originalDate);
    if (idx >= 0) {
        return existing.map((e, i) => (i === idx ? entry : e));
    }
    return [...existing, entry];
}

/**
 * Trashes the items matching `filter` and records an operation for each.
 *
 * Frees `calendarInstanceEventId` with the trash so the id no longer occupies the presence-partial
 * `(user, calendarInstanceEventId)` unique index — otherwise a replacement routine on the same GCal
 * series (split successor / reconnect re-import) can't regenerate that occurrence (silent E11000 in
 * insertFreshOccurrence → invisible series).
 *
 * IDs are collected BEFORE the update because `filter` names the status the write changes —
 * re-querying with it afterwards would return nothing. The re-fetch by stable ID makes each op
 * carry the row as stored.
 */
async function trashItemsAndRecordOps(ctx: SyncContext, filter: Filter<ItemInterface>): Promise<void> {
    const before = await itemsDAO.findArray(filter);
    const ids = before.map((item) => item._id).filter((id): id is string => Boolean(id));
    if (!hasAtLeastOne(ids)) {
        return;
    }
    await writeManyStamped(itemsDAO, { filter, set: { status: 'trash' }, unset: ['calendarInstanceEventId'], clock: ctx.now });
    const updated = await itemsDAO.findArray({ _id: { $in: ids }, user: ctx.userId });
    const ops = await Promise.all(
        updated.flatMap((item) => {
            const itemId = item._id;
            if (!itemId) {
                return [];
            }
            return [recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot: item, opType: 'update', now: ctx.now })];
        }),
    );
    ctx.ops.push(...ops);
}

/**
 * Returns true if a `modified` exception's effective date is strictly before today in the
 * calendar's timezone. Used to short-circuit orphan-create for ancient exceptions surfaced by a
 * fresh reconnect.
 *
 * Compares `YYYY-MM-DD` strings rather than parsed timestamps. `ex.originalDate` is a date-only
 * `YYYY-MM-DD` (`dayjs(date)` parses it as `T00:00:00Z` regardless of zone), so an ISO datetime
 * comparison against `startOfDay` for a TZ east of UTC would mis-flag a "today, all-day in TZ"
 * exception as past. `newTimeStart` falls back to `newTimeEnd` so a reschedule that carried only
 * the new end (theoretically possible per the `GCalException` type, even though the current parser
 * always sets both) isn't dropped.
 */
function isExceptionBeforeToday(ex: GCalException, ctx: SyncContext): boolean {
    const tz = ctx.timeZone ?? 'UTC';
    const todayInTz = dayjs(ctx.now).tz(tz).format('YYYY-MM-DD');
    // Both date-only and date-time values normalize to YYYY-MM-DD via `slice(0, 10)` — using
    // `dayjs.format` on a UTC-suffixed datetime would shift the calendar date when the runner's
    // local zone differs. GCal returns instance `start.dateTime` in the event's own offset, so
    // its first 10 chars match the calendar's wall-clock date for that occurrence.
    const effective = ex.newTimeStart ?? ex.newTimeEnd ?? ex.originalDate;
    const effectiveDate = effective.length >= 10 ? effective.slice(0, 10) : effective;
    return effectiveDate < todayInTz;
}

/** Applies a single GCal exception's side effects to the items collection. */
export async function applyExceptionToItems(routine: RoutineInterface, ex: GCalException, ctx: SyncContext): Promise<void> {
    if (!ISO_DATE_RE.test(ex.originalDate)) {
        return;
    }
    const target = await resolveExceptionTarget(routine, ex, ctx);

    if (ex.type === 'deleted') {
        // No create-on-miss for deletes — there's nothing to delete if no item matches. Free the
        // instance id too: the occurrence is gone from GCal, so its id must not keep the index slot.
        await trashItemsAndRecordOps(ctx, target.filter);
        return;
    }

    if (ex.type === 'modified') {
        if (hasAtLeastOne(target.matches)) {
            await applyModifiedExceptionToMatches(target.matches, ex, buildModifiedExceptionPatch(routine, ex), ctx);
            return;
        }
        // Past-cutoff guard: on a fresh reconnect (lastSyncedTs unset), GCal returns every modified
        // instance since 1970 — yearly-birthday routines with old `* […]` exceptions would otherwise
        // materialize as ancient calendar items via the orphan path. Mirrors the
        // `startOfTodayInTz`/`isPastEvent` guard used for standalone events in `upsertCalendarItem`.
        if (isExceptionBeforeToday(ex, ctx)) {
            console.log(`[gcal-sync] applyExceptionToItems: skipped past-cutoff exception | routineId=${routine._id} date=${ex.originalDate}`);
            return;
        }
        // Create-on-miss covers exceptions whose row is genuinely absent (e.g. generated horizon
        // not reached, or trashed remotely). Already-shifted legacy rows are no longer a miss —
        // tier 3 (`resolveByMovedInstant`) claims them — so this no longer duplicates them.
        await createItemForOrphanedException(routine, ex, ctx);
    }
}

interface ExceptionTarget {
    /** Filter that produced `matches` — kept around for `deleted` exceptions which write via filter. */
    filter: Record<string, unknown>;
    matches: ItemInterface[];
}

/**
 * Three-tier lookup for the item(s) an inbound exception should target:
 *
 *  1. Preferred — match by `calendarInstanceEventId`. Works even after a prior exception has
 *     shifted the item's `timeStart`, because the instance id is anchored to the *original*
 *     occurrence date and never changes for the life of the row.
 *  2. Fallback (transitional) — match by `routineId + originalDate` for routine-generated rows
 *     that pre-date the `calendarInstanceEventId` rollout. Remove once the backfill is fully
 *     applied across all production users.
 *  3. Last resort — instant-keyed match against the move target for legacy rows a *prior*
 *     exception already shifted off their `originalDate` (see `resolveByMovedInstant`). Without
 *     it, tier 2 misses those rows and the create-on-miss path inserts a duplicate.
 *
 * Pre-fetches the matching rows so the apply path doesn't re-query (avoids a TOCTOU window where
 * a concurrent delete between two reads would make the apply silently no-op).
 */
async function resolveExceptionTarget(routine: RoutineInterface, ex: GCalException, ctx: SyncContext): Promise<ExceptionTarget> {
    const userId = ctx.userId;
    if (ex.googleEventId) {
        // Scope to `status: 'calendar'` for the same reason as the fallback: `done`/`trash` rows
        // legitimately retain `calendarInstanceEventId` for echo matching and history, but they
        // must not absorb a fresh modified-exception (which would silently revive their times
        // while leaving them invisible in the UI). The squat is resolved downstream in
        // `createItemForOrphanedException` via dead-twin demote when necessary.
        const preferred = { user: userId, calendarInstanceEventId: ex.googleEventId, status: 'calendar' } as const;
        const hits = await itemsDAO.findArray(preferred);
        if (hits.length > 0) {
            return { filter: preferred, matches: hits };
        }
    }
    // Use a date-range query rather than $regex to avoid regex injection from GCal data.
    // Scope to status:'calendar' so we never reanimate a `done` or re-trash a `trash` row that
    // happens to share the originalDate with this routine.
    //
    // When the exception carries an instance id, only LEGACY rows (`calendarInstanceEventId`
    // absent/null) may match by date: a row that already carries an id is anchored to ITS OWN
    // original occurrence and would have hit tier 1 if it were this one. Date-matching it mistakes a
    // DIFFERENT occurrence that GCal moved onto this date for this occurrence — the "ALL HANDS"
    // flip-flop: a cancelled Sept 8 instance date-matched the Sept 1 instance that had been moved to
    // Sept 8, trashed it, and the next sync re-created it as an orphan, forever (~1,600 dead rows).
    // Without an id on the exception there is nothing to compare, so the legacy date match stands.
    // `$exists: false` (not `null`): the key is only ever `$unset`, never written as null.
    const nextDay = dayjs(ex.originalDate).add(1, 'day').format('YYYY-MM-DD');
    const fallbackFilter = {
        user: userId,
        routineId: routine._id,
        status: 'calendar',
        timeStart: { $gte: ex.originalDate, $lt: nextDay },
        ...(ex.googleEventId ? { calendarInstanceEventId: { $exists: false } } : {}),
    } as const;
    const fallbackMatches = await itemsDAO.findArray(fallbackFilter);
    if (fallbackMatches.length > 0) {
        return { filter: fallbackFilter, matches: fallbackMatches };
    }
    return resolveByMovedInstant(routine, ex, ctx);
}

/**
 * Tier-3 lookup — rescues legacy rows (no `calendarInstanceEventId`) that a *prior* exception
 * already shifted off their `originalDate`, so the date-keyed tier 2 misses them. The routine
 * passed through the sync cycle is pre-merge, so its stored exception for this date still carries
 * the previously-applied `newTimeStart` — the instant the row currently sits at. The incoming
 * `ex.newTimeStart` is a candidate too: a re-delivery of the same move (GCal's `getExceptions` is
 * a time-range query and re-reports every override) targets a row already sitting at the new time.
 *
 * Matching is by instant, not string equality — the same moment can be stored as
 * `2026-08-16T04:00:00.000Z` on the row and `2026-08-16T07:00:00+03:00` on the exception (the
 * exact mismatch behind the duplicate-item bug). Rows carrying a *different* instance id belong
 * to a different occurrence and are excluded; a row carrying THIS id would have hit tier 1.
 *
 * Ambiguity guard: exactly one row may match. Two legacy occurrences legitimately sitting at the
 * same instant can't be told apart, and guessing wrong is destructive (a `deleted` exception
 * would trash a live occurrence the user never cancelled). On ambiguity we treat it as a miss —
 * worst case is the pre-fix behavior (recoverable duplicate / lingering row), never data loss.
 */
async function resolveByMovedInstant(routine: RoutineInterface, ex: GCalException, ctx: SyncContext): Promise<ExceptionTarget> {
    const priorMove = routine.routineExceptions?.find((entry) => entry.date === ex.originalDate && entry.type === 'modified')?.newTimeStart;
    const candidateInstants = [priorMove, ex.newTimeStart].filter((time): time is string => Boolean(time)).map((time) => toInstant(time, ctx.timeZone));
    const matches = hasAtLeastOne(candidateInstants) ? await findLegacyRowsAtInstants(routine._id, candidateInstants, ctx) : [];
    if (matches.length > 1) {
        console.warn(
            `[gcal-sync] resolveByMovedInstant: ${matches.length} rows at the same instant, ambiguous — treating as miss | routineId=${routine._id} date=${ex.originalDate}`,
        );
        return { filter: { _id: { $in: [] }, user: ctx.userId }, matches: [] };
    }
    const ids = matches.map((row) => row._id).filter((id): id is string => Boolean(id));
    return { filter: { _id: { $in: ids }, user: ctx.userId }, matches };
}

/** Fetches the routine's live calendar rows and keeps legacy ones (no instance id) sitting exactly at one of the candidate instants. */
async function findLegacyRowsAtInstants(routineId: string, candidateInstants: number[], ctx: SyncContext): Promise<ItemInterface[]> {
    const liveRows = await itemsDAO.findArray({ user: ctx.userId, routineId, status: 'calendar' });
    return liveRows.filter(
        (row) => row.calendarInstanceEventId === undefined && row.timeStart !== undefined && candidateInstants.includes(toInstant(row.timeStart, ctx.timeZone)),
    );
}

/**
 * Field-level payload for applying a `modified` exception onto matched items: the `$set` slice
 * (exception overrides merged over the routine master's GCal-owned mirror) plus the GCal-owned
 * keys carried by neither surface, which must be `$unset` from items still holding a stale value.
 */
interface ModifiedExceptionFieldPatch {
    sharedFields: Omit<Partial<ItemInterface>, 'updatedTs'>;
    absentGCalOwnedKeys: (typeof GCAL_OWNED_ROUTINE_KEYS)[number][];
}

type GCalOwnedSlice = Partial<Pick<RoutineInterface, (typeof GCAL_OWNED_ROUTINE_KEYS)[number]>>;

/**
 * Exception-over-master merge of the GCal-owned slice (RFC 5545 per-key inheritance) with one
 * carve-out: `responseStatus` denormalizes the SELF attendee's response, and a per-instance RSVP —
 * which forks the instance on GCal — legitimately diverges from the series response. The master's
 * value must never inherit onto instances (no inbound parser emits `responseStatus` on exceptions,
 * so plain inheritance would overwrite every per-instance RSVP with the series value on the next
 * sync). It is instead derived from the merged attendee list — the provider's own parse rule — and
 * when underivable the key is excluded from `clearableKeys` too, so a local RSVP is never touched
 * by inheritance. Keys carried by NEITHER surface land in `clearableKeys` for the caller to `$unset`
 * so a real "GCal removed all attendees" edit still propagates.
 */
function mergeGCalOwnedForInstance(
    routine: RoutineInterface,
    override: GCalOwnedSlice,
): { merged: GCalOwnedSlice; clearableKeys: (typeof GCAL_OWNED_ROUTINE_KEYS)[number][] } {
    const { responseStatus: _seriesResponse, ...inheritableMaster } = pickGCalOwnedRoutineFields(routine);
    const base: GCalOwnedSlice = { ...inheritableMaster, ...override };
    const selfResponse = base.responseStatus ?? base.attendees?.find((attendee) => attendee.self)?.responseStatus;
    const merged = { ...base, ...(selfResponse !== undefined ? { responseStatus: selfResponse } : {}) };
    const clearableKeys = GCAL_OWNED_ROUTINE_KEYS.filter((key) => key !== 'responseStatus' && merged[key] === undefined);
    return { merged, clearableKeys };
}

/**
 * Builds the patch for a `modified` exception. GCal-owned keys use `mergeGCalOwnedForInstance` —
 * the same inheritance buildCalendarItem and createItemForOrphanedException implement. Master-backed
 * keys are re-asserted rather than left alone: the previous "absent on exception ⇒ item keeps its
 * value" contract silently stripped attendees, because the unset path cleared inherited keys and
 * the re-mirror it counted on never ran.
 */
function buildModifiedExceptionPatch(routine: RoutineInterface, ex: GCalException): ModifiedExceptionFieldPatch {
    const { merged, clearableKeys } = mergeGCalOwnedForInstance(routine, pickGCalOwnedExceptionFields(ex));
    const sharedFields = {
        ...(ex.newTimeStart ? { timeStart: ex.newTimeStart } : {}),
        ...(ex.newTimeEnd ? { timeEnd: ex.newTimeEnd } : {}),
        // ex.notes is raw HTML from GCal — convert to markdown for storage, keep HTML as lastSyncedNotes
        ...(ex.notes !== undefined ? { notes: htmlToMarkdown(ex.notes), lastSyncedNotes: ex.notes } : {}),
        ...merged,
    };
    return { sharedFields, absentGCalOwnedKeys: clearableKeys };
}

/**
 * Applies a `modified` exception to the already-resolved match set. Writes use an `updateOne`
 * conditional on the row's `updatedTs` matching what we resolved — protects against a concurrent
 * `/sync/push` edit landing between `resolveExceptionTarget` and apply that we would otherwise
 * silently clobber. On match-zero we skip; the next inbound sync re-reads and resolves naturally.
 *
 * NonEmptyArray guarantees at least one match. The previous re-narrowing via `withId.filter` is
 * dead under that invariant — `resolveExceptionTarget` always pre-filters to rows with `_id` set
 * (Mongo populates `_id` on insert) so we go straight to per-item updates.
 */
async function applyModifiedExceptionToMatches(
    matches: NonEmptyArray<ItemInterface>,
    ex: GCalException,
    patch: ModifiedExceptionFieldPatch,
    ctx: SyncContext,
): Promise<void> {
    await Promise.all(matches.map((item) => applyModifiedExceptionToOne(item, ex, patch, ctx)));
}

/**
 * True iff applying `setFields` and removing `unsetFields` leaves the item structurally unchanged
 * (the `updatedTs` and `lastSyncedFromGCalTs` stamps the write adds are bookkeeping — a fresh stamp
 * alone is not a change). Lets the exception-apply path skip the write + op when an inbound
 * modified-exception carries the same values the item already holds — the per-item analogue of the
 * `routineExceptions` deep-equal guard in `syncRoutineExceptions`.
 */
function isItemUpdateNoop(item: ItemInterface, setFields: Partial<ItemInterface>, unsetFields: readonly (keyof ItemInterface)[]): boolean {
    if (unsetFields.length > 0) {
        // An unset only happens when the item currently carries that key (guarded at the call site),
        // so any pending unset is by definition a real change.
        return false;
    }
    return Object.entries(setFields).every(([key, value]) => stableStringify(item[key as keyof ItemInterface]) === stableStringify(value));
}

async function applyModifiedExceptionToOne(item: ItemInterface, ex: GCalException, patch: ModifiedExceptionFieldPatch, ctx: SyncContext): Promise<void> {
    const itemId = item._id;
    if (!itemId) {
        return;
    }
    // The sync layer owns the "✓ " done marker on GCal — strip it on inbound only when the local
    // item is already done (e.g. our own pushback echo). Otherwise a routine-instance round-trip
    // would corrupt the stored title with the marker we ourselves applied.
    const title = ex.title !== undefined && item.status === 'done' ? stripDoneMarker(ex.title) : (ex.title ?? item.title);
    // lastSyncedFromGCalTs is the item-level inbound anchor: with updatedTs and this stamped to the
    // same instant, the missed-push sweep can tell a Google-originated write (anchor == updatedTs,
    // skip) from a genuine local edit (updatedTs newer, re-push). Without it, every inbound instance
    // move left the item permanently "locally newer" and the sweep pushed Google's own edit back.
    // Backfilling `calendarInstanceEventId` onto legacy rows resolved via tier 2/3 makes the next
    // exception for this occurrence hit the tier-1 id lookup instead of re-missing (the
    // duplicate-on-reapply bug: a date/instant fallback can't survive further moves; the id can).
    const backfillInstanceId = ex.googleEventId !== undefined && item.calendarInstanceEventId === undefined;
    const setFields: Omit<Partial<ItemInterface>, 'updatedTs'> = {
        ...patch.sharedFields,
        title,
        ...(backfillInstanceId && ex.googleEventId !== undefined ? { calendarInstanceEventId: ex.googleEventId } : {}),
    };
    // GCal-owned keys carried by neither the exception nor the master (pre-computed by the caller)
    // are cleared so a "GCal removed all attendees" edit propagates. Keys absent on the exception
    // but present on the master are NOT here — they arrive via `sharedFields` with the master value,
    // which also heals items a prior version of this function wrongly stripped.
    const unsetFields = patch.absentGCalOwnedKeys.filter((key) => item[key] !== undefined);
    // No-op guard: `getExceptions` is a time-range (not incremental) query, so every webhook fire
    // re-surfaces the same modified instances. Without this, each fire rewrote the matched item with
    // an identical snapshot (only `updatedTs` differs) and emitted a redundant `update` op — flooding
    // the operations log and spamming web push. Skip when the projected next-state equals the current
    // item ignoring `updatedTs` (the routine `routineExceptions` write has the symmetric guard).
    if (isItemUpdateNoop(item, setFields, unsetFields)) {
        return;
    }
    // Conditional on `updatedTs` — a concurrent /sync/push edit landing between resolve and apply
    // would change `updatedTs`; no row back means we lost the race and must not clobber.
    const refreshed = await writeItemRetryingWithoutBackfill({
        filter: { _id: itemId, user: ctx.userId, updatedTs: item.updatedTs },
        set: setFields,
        unset: unsetFields,
        // The anchor and `updatedTs` must be the SAME instant — see the comment above `setFields`.
        stampedWithUpdatedTs: ['lastSyncedFromGCalTs'],
        clock: ctx.now,
    });
    if (!refreshed) {
        console.log(`[gcal-sync] applyModifiedExceptionToOne: skipped due to concurrent updatedTs bump | itemId=${itemId}`);
        return;
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot: refreshed, opType: 'update', now: ctx.now }));
}

/**
 * Conditional-update wrapper for the instance-id backfill: E11000 from the `(user,
 * calendarInstanceEventId)` unique partial index means ANOTHER row already holds the id — the index
 * is not status-scoped, so a `trash`/`done` dead twin squatting the id triggers this on every sync,
 * not just a rare concurrent-orphan-create race. Retry WITHOUT the backfill so the exception's real
 * payload (the time move) still lands; only the id adoption is skipped until the squat is resolved
 * (dead-twin demote in `handleOrphanInsertDuplicate`, or the squatter's eventual purge).
 */
async function writeItemRetryingWithoutBackfill(write: StampedWrite<ItemInterface>) {
    try {
        return await writeStamped(itemsDAO, write);
    } catch (err) {
        const { calendarInstanceEventId: backfilledInstanceId, ...setWithoutBackfill } = write.set ?? {};
        if (!isDuplicateKeyError(err) || backfilledInstanceId === undefined) {
            throw err;
        }
        console.warn('[gcal-sync] applyModifiedExceptionToOne: instance id already taken, applying move without backfill', { itemId: write.filter._id });
        return await writeStamped(itemsDAO, { ...write, set: setWithoutBackfill });
    }
}

/**
 * Inserts a fresh calendar item for a `modified` exception that matched zero existing rows. The
 * derived `timeStart`/`timeEnd` fall back to the routine's regular schedule when GCal didn't
 * include explicit move times (a pure title/notes edit on a missing item — uncommon but possible).
 *
 * Race protection: two concurrent inbound paths (manual `/calendar/integrations/:id/sync` racing a
 * `webhooks/google` delivery) can both see `resolveExceptionTarget` miss and both reach this code.
 * The `(user, calendarInstanceEventId)` unique partial index forces the loser's `insertOne` to
 * raise E11000 — we re-resolve and apply onto the race winner's row so both callers converge on
 * one item. Without this, you'd see two duplicate items for one exception.
 */
async function createItemForOrphanedException(routine: RoutineInterface, ex: GCalException, ctx: SyncContext): Promise<void> {
    const derived = deriveExceptionItemTimes(routine, ex);
    if (!derived) {
        // No schedule data to fall back to — skip rather than insert a malformed row.
        console.warn(`[gcal-sync] applyExceptionToItems: cannot derive timeStart for orphan exception | routineId=${routine._id} date=${ex.originalDate}`);
        return;
    }
    const itemId = randomUUID();
    // Per-instance overrides (if present) win over the routine's master values; otherwise the
    // master values inherit so the orphan-created item shows the same attendees / organizer / etc.
    // as every other generated occurrence. Same merge as the modified-exception apply path so the
    // next sync sees the row as already up to date — a plain spread inherited the SERIES
    // `responseStatus` over the instance's own attendee response, which made the next apply a
    // guaranteed (redundant) update op on every orphan-created row.
    const { merged: mergedGCalOwned } = mergeGCalOwnedForInstance(routine, pickGCalOwnedExceptionFields(ex));
    // Mirrors the `buildCalendarItem` shape for parity: orphan-create rows carry the routine's
    // calendarIntegrationId + calendarSyncConfigId so UI/audit queries that filter by integration
    // see all routine-generated items uniformly, regardless of which path created them.
    const item: ItemInterface = {
        _id: itemId,
        user: ctx.userId,
        routineId: routine._id,
        status: 'calendar',
        title: ex.title ?? routine.title,
        timeStart: derived.timeStart,
        timeEnd: derived.timeEnd,
        ...(derived.allDay === true ? { allDay: true as const } : {}),
        ...(routine.calendarIntegrationId ? { calendarIntegrationId: routine.calendarIntegrationId } : {}),
        ...(routine.calendarSyncConfigId ? { calendarSyncConfigId: routine.calendarSyncConfigId } : {}),
        ...(ex.googleEventId ? { calendarInstanceEventId: ex.googleEventId } : {}),
        ...(ex.notes !== undefined ? { notes: htmlToMarkdown(ex.notes), lastSyncedNotes: ex.notes } : {}),
        ...mergedGCalOwned,
        createdTs: ctx.now,
        updatedTs: ctx.now,
        // Inbound anchor == updatedTs marks this row as Google-originated, so the missed-push
        // sweep never mirrors Google's own creation back out (see applyModifiedExceptionToOne).
        lastSyncedFromGCalTs: ctx.now,
    };
    try {
        await itemsDAO.insertOne(item);
    } catch (err) {
        if (isDuplicateKeyError(err)) {
            await handleOrphanInsertDuplicate(routine, ex, { item, itemId }, ctx);
            return;
        }
        throw err;
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot: item, opType: 'create', now: ctx.now }));
    console.log(
        `[gcal-sync] applyExceptionToItems: created orphan-exception item | routineId=${routine._id} itemId=${itemId} googleEventId=${ex.googleEventId ?? 'n/a'}`,
    );
}

/**
 * Two scenarios collapse the unique partial index `(user, calendarInstanceEventId)` onto our insert:
 *  1. Live race winner — another inbound sync just inserted a fresh `calendar` row for this instance.
 *     Re-resolve and patch the winner's row so both callers converge.
 *  2. Dead twin on a different routine — a `trash`/`done` row left over from a paused-and-resumed or
 *     disconnect-and-reconnect cycle is still squatting the slot. Demote (strip its
 *     `calendarInstanceEventId`) so the slot frees up, then retry the insert.
 */
async function handleOrphanInsertDuplicate(
    routine: RoutineInterface,
    ex: GCalException,
    pending: { item: ItemInterface; itemId: string },
    ctx: SyncContext,
): Promise<void> {
    if (!ex.googleEventId) {
        // No instance id ⇒ index can't have been the source of the conflict — defer to the existing race-loser path.
        await applyExceptionAfterDuplicate(routine, ex, ctx);
        return;
    }
    const conflicting = await itemsDAO.findOne({ user: ctx.userId, calendarInstanceEventId: ex.googleEventId } as never);
    if (!conflicting || !isDemotableDeadTwin(conflicting, routine._id)) {
        await applyExceptionAfterDuplicate(routine, ex, ctx);
        return;
    }
    await demoteDeadTwinAndRetryInsert(conflicting, pending, ctx);
}

/** A `trash`/`done` row on a foreign routine is stale enough that we can safely strip its instance id to free the slot. */
function isDemotableDeadTwin(conflicting: ItemInterface, currentRoutineId: string): boolean {
    const isDead = conflicting.status === 'trash' || conflicting.status === 'done';
    const isForeignRoutine = conflicting.routineId !== currentRoutineId;
    return isDead && isForeignRoutine;
}

async function demoteDeadTwinAndRetryInsert(conflicting: ItemInterface, pending: { item: ItemInterface; itemId: string }, ctx: SyncContext): Promise<void> {
    const conflictingId = conflicting._id;
    if (!conflictingId) {
        return;
    }
    // The op carries the row as stored; building it locally would leak the stripped id back into the log.
    const refreshed = await writeStamped(itemsDAO, { filter: { _id: conflictingId, user: ctx.userId }, unset: ['calendarInstanceEventId'], clock: ctx.now });
    if (refreshed) {
        ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'item', entityId: conflictingId, snapshot: refreshed, opType: 'update', now: ctx.now }));
    }
    const { item, itemId } = pending;
    try {
        await itemsDAO.insertOne(item);
    } catch (err) {
        if (isDuplicateKeyError(err)) {
            // Another writer raced in between our demote and retry — bail rather than loop. Next sync re-converges.
            console.warn(
                `[gcal-sync] createItemForOrphanedException: second insert raced E11000 | routineId=${item.routineId} eventId=${item.calendarInstanceEventId}`,
            );
            return;
        }
        throw err;
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot: item, opType: 'create', now: ctx.now }));
    console.log(
        `[gcal-sync] applyExceptionToItems: demoted dead twin + created orphan-exception item | routineId=${item.routineId} itemId=${itemId} demotedItemId=${conflictingId}`,
    );
}

/**
 * Race-loser fallthrough: re-resolve the exception target (the race winner's row is now visible)
 * and apply the exception's `sharedFields` onto it via the normal modified-exception path. Keeps
 * the post-write state of the row consistent regardless of which caller actually inserted it.
 */
async function applyExceptionAfterDuplicate(routine: RoutineInterface, ex: GCalException, ctx: SyncContext): Promise<void> {
    const target = await resolveExceptionTarget(routine, ex, ctx);
    if (!hasAtLeastOne(target.matches)) {
        // Index says a row exists with our instance id, but resolve missed — log + bail rather than retry forever.
        console.warn(`[gcal-sync] applyExceptionAfterDuplicate: index hit but re-resolve missed | routineId=${routine._id} eventId=${ex.googleEventId}`);
        return;
    }
    await applyModifiedExceptionToMatches(target.matches, ex, buildModifiedExceptionPatch(routine, ex), ctx);
}

/** Picks `timeStart`/`timeEnd` for an orphan-create from the exception's move times, falling back to the routine's regular schedule. */
function deriveExceptionItemTimes(routine: RoutineInterface, ex: GCalException): { timeStart: string; timeEnd: string; allDay?: boolean } | undefined {
    if (ex.newTimeStart && ex.newTimeEnd) {
        return { timeStart: ex.newTimeStart, timeEnd: ex.newTimeEnd };
    }
    const template = routine.calendarItemTemplate;
    if (!template) {
        return undefined;
    }
    if (template.allDay === true) {
        // All-day fallback: synthesize a single-day range from the rrule date. GCal exclusive-end → +1 day.
        return { timeStart: ex.originalDate, timeEnd: dayjs(ex.originalDate).add(1, 'day').format('YYYY-MM-DD'), allDay: true };
    }
    const { timeOfDay, duration } = template;
    if (timeOfDay === undefined || duration === undefined) {
        // Misconfigured timed template — nothing to fall back to.
        return undefined;
    }
    const timeStart = `${ex.originalDate}T${timeOfDay}:00`;
    const timeEnd = dayjs(timeStart).add(duration, 'minute').format('YYYY-MM-DDTHH:mm:ss');
    return { timeStart, timeEnd };
}

/**
 * Reverts a single routine item back to its master rrule time and clears any per-instance overrides.
 * Called when a `modified` exception is reconciled away (GCal stopped reporting the instance as
 * overridden). Reuses the regular modified-exception apply machinery by synthesizing a bare
 * exception (only `originalDate`): `deriveExceptionItemTimes` then yields the master template time,
 * and `applyModifiedExceptionToOne`'s `isItemUpdateNoop` guard makes it a no-op if already reverted.
 */
async function revertItemToMasterTime(routine: RoutineInterface, date: string, ctx: SyncContext): Promise<void> {
    const bareException: GCalException = { originalDate: date, type: 'modified' };
    const masterTimes = deriveExceptionItemTimes(routine, bareException);
    if (!masterTimes) {
        console.warn(`[gcal-sync] reconcileRemovedExceptions: cannot derive master time to revert | routineId=${routine._id} date=${date}`);
        return;
    }
    const { matches } = await resolveExceptionTarget(routine, bareException, ctx);
    if (!hasAtLeastOne(matches)) {
        return;
    }
    // The bare exception carries no GCal-owned keys, so the patch re-asserts the master's values on
    // the item and unsets only keys the master itself lacks — restoring full master inheritance.
    const patch = buildModifiedExceptionPatch(routine, bareException);
    await applyModifiedExceptionToMatches(matches, bareException, { ...patch, sharedFields: { ...patch.sharedFields, ...masterTimes } }, ctx);
}

/**
 * Removes local `modified` exceptions that GCal no longer reports as overridden instances, reverting
 * each affected item back to its master rrule time. Returns the reconciled exception list (a subset
 * of the routine's current exceptions) for the caller to merge fresh GCal exceptions into.
 *
 * Window: only exceptions whose date falls within `getExceptions`' own query window
 * (`[now-30d, now+1y]`) are eligible for removal. An exception older or further out than that window
 * is never reported by `getExceptions` regardless of whether it's still a real override, so deleting
 * it on absence would wrongly drop a still-valid exception.
 *
 * Scope: only `modified` exceptions that are a pure TIME move (`newTimeStart` set) are reconciled.
 * A time override's absence from `getExceptions` genuinely means the instance is back at master time
 * (the reported bug). A title/notes/owned-only override is deliberately left alone — `getExceptions`
 * suppresses content exceptions that match the master (RFC 5545 inheritance), so absence there is
 * ambiguous and must not trigger a revert that would clobber a still-valid per-instance title/notes.
 * `skipped` (GCal-deleted) instances are out of scope HERE — their symmetric revival reconciliation
 * lives in `reconcileRevivedSkippedExceptions`, which runs immediately after this in `syncRoutineExceptions`.
 */
/**
 * Computes the `calendarInstanceEventId` a revived occurrence should carry, mirroring what the
 * routine generator (`buildCalendarItem`) mints. Returns undefined for an in-app (non-GCal) routine
 * or when the timed-template fields needed to derive the suffix are missing — the revival then
 * proceeds without an instance id (the next inbound sync re-keys it).
 */
function buildRevivedInstanceEventId(routine: RoutineInterface, date: string, timeZone: string): string | undefined {
    if (!routine.calendarEventId) {
        return undefined;
    }
    const template = routine.calendarItemTemplate;
    const occurrenceDate = dayjs.utc(date).toDate();
    if (template?.allDay === true) {
        return buildCalendarInstanceEventId(routine.calendarEventId, occurrenceDate, undefined, timeZone);
    }
    if (template?.timeOfDay === undefined) {
        return undefined;
    }
    return buildCalendarInstanceEventId(routine.calendarEventId, occurrenceDate, template.timeOfDay, timeZone);
}

/**
 * Revives a routine occurrence whose `skipped` exception GCal stopped reporting as cancelled — the
 * inverse of `revertItemToMasterTime`. The occurrence is back on GCal (the cancellation tombstone
 * disappeared), so the local item must return to `status: 'calendar'` at master time.
 *
 * Prefers an in-place flip of the still-present trashed row (preserves the item id + sync history);
 * the trash path `$unset` its `calendarInstanceEventId`, so we re-mint a valid one here to re-key the
 * occurrence and re-occupy the `(user, calendarInstanceEventId)` unique partial index. When no trashed
 * row survives (purged, or its `timeStart` was shifted by a prior move so it no longer sits at the
 * master date), fall back to the orphan-create path, which mints a fresh master-time row and resolves
 * any index collision via the existing dead-twin demote machinery.
 */
async function reviveSkippedOccurrence(routine: RoutineInterface, date: string, ctx: SyncContext): Promise<void> {
    const bareException: GCalException = { originalDate: date, type: 'modified' };
    const masterTimes = deriveExceptionItemTimes(routine, bareException);
    if (!masterTimes) {
        console.warn(`[gcal-sync] reviveSkippedOccurrence: cannot derive master time to revive | routineId=${routine._id} date=${date}`);
        return;
    }
    const nextDay = dayjs(date).add(1, 'day').format('YYYY-MM-DD');
    const trashedFilter = { user: ctx.userId, routineId: routine._id, status: 'trash', timeStart: { $gte: date, $lt: nextDay } } as const;
    const trashed = await itemsDAO.findArray(trashedFilter);
    // First match wins; any stragglers (legacy duplicate-bug residue) stay trashed — harmless.
    const target = trashed.find((item) => Boolean(item._id));
    if (!target?._id) {
        // No trashed row at the master date — recreate from scratch at master time.
        const instanceEventId = buildRevivedInstanceEventId(routine, date, ctx.timeZone ?? 'UTC');
        await createItemForOrphanedException(routine, { ...bareException, ...(instanceEventId ? { googleEventId: instanceEventId } : {}) }, ctx);
        return;
    }
    await reviveTrashedRoutineItemInPlace(routine, { item: target, itemId: target._id }, { masterTimes, date }, ctx);
}

/** The occurrence-specific inputs a revival writes: the rrule date and the master-template times to land on. */
type RevivalTarget = { masterTimes: { timeStart: string; timeEnd: string; allDay?: boolean }; date: string };

/**
 * Flips a single trashed routine item back to `status: 'calendar'` at master time, re-minting its
 * `calendarInstanceEventId` and clearing the `cancelledByGCal` badge. Conditional on the row's
 * `updatedTs` so a concurrent `/sync/push` edit between resolve and write isn't clobbered.
 */
async function reviveTrashedRoutineItemInPlace(
    routine: RoutineInterface,
    pending: { item: ItemInterface; itemId: string },
    revival: RevivalTarget,
    ctx: SyncContext,
): Promise<void> {
    const { item, itemId } = pending;
    const { masterTimes, date } = revival;
    const instanceEventId = buildRevivedInstanceEventId(routine, date, ctx.timeZone ?? 'UTC');
    // Clears the "Cancelled in Calendar" badge a GCal-driven trash may have stamped, a stale all-day
    // flag if the revived master time is timed, and a trashed done occurrence's completion record
    // (only done rows may hold `statusBeforeDone`).
    // Conditional on `updatedTs` — a concurrent /sync/push edit between resolve and apply would change
    // it; no row back means we lost the race and must not clobber. Next sync re-resolves.
    const revive: StampedWrite<ItemInterface> = {
        filter: { _id: itemId, user: ctx.userId, updatedTs: item.updatedTs },
        set: {
            status: 'calendar',
            timeStart: masterTimes.timeStart,
            timeEnd: masterTimes.timeEnd,
            ...(masterTimes.allDay === true ? { allDay: true } : {}),
            ...(instanceEventId ? { calendarInstanceEventId: instanceEventId } : {}),
        },
        unset: ['cancelledByGCal', 'statusBeforeDone', ...(masterTimes.allDay !== true ? (['allDay'] as const) : [])],
        clock: ctx.now,
    };
    const outcome = await writeStamped(itemsDAO, revive).then(
        (stored) => ({ stored }),
        (err: unknown) => {
            if (isDuplicateKeyError(err) && instanceEventId) {
                return { instanceIdTaken: instanceEventId };
            }
            throw err;
        },
    );
    if ('instanceIdTaken' in outcome) {
        // A dead twin (trash/done row from a reconnect/split) still squats the re-minted instance id.
        // The orphan-create path owns the full dead-twin demote machinery — delegate to it.
        console.warn('[gcal-sync] reviveTrashedRoutineItemInPlace: re-mint hit E11000, delegating to orphan-create', {
            itemId,
            instanceId: outcome.instanceIdTaken,
        });
        await createItemForOrphanedException(routine, { originalDate: date, type: 'modified', googleEventId: outcome.instanceIdTaken }, ctx);
        return;
    }
    const refreshed = outcome.stored;
    if (!refreshed) {
        console.log(`[gcal-sync] reviveTrashedRoutineItemInPlace: skipped due to concurrent updatedTs bump | itemId=${itemId}`);
        return;
    }
    ctx.ops.push(await recordOperation(ctx.userId, { entityType: 'item', entityId: itemId, snapshot: refreshed, opType: 'update', now: ctx.now }));
    console.log(
        `[gcal-sync] reviveTrashedRoutineItemInPlace: revived trashed routine item to master time | routineId=${refreshed.routineId} itemId=${itemId} date=${date}`,
    );
}

/**
 * Removes local `skipped` exceptions that GCal no longer reports as cancelled instances, reviving each
 * affected occurrence's item to master time. The symmetric sibling of `reconcileRemovedExceptions`:
 * `getExceptions` (`singleEvents: true, showDeleted: true`) reports a date as `deleted` only while the
 * GCal cancellation tombstone exists; once the user un-deletes / recreates that occurrence the tombstone
 * disappears, so the date's absence from the reported deleted set means "the occurrence is back."
 *
 * Provenance is MOSTLY not a concern: an in-app trash of a routine instance pushes
 * `cancelRecurringInstance` to GCal (`pushRoutineInstanceCancellation`), so a `skipped` exception
 * inside the recurrence corresponds to a real GCal tombstone regardless of whether the user deleted
 * in-app or in GCal, and the tombstone vanishing is the authoritative "back" signal. The one carve-out:
 * the pushback skips occurrences the routine's rule no longer produces — past its UNTIL/COUNT end
 * (`isPastSeriesEnd`) or off-pattern after a rule edit (`isDroppedFromSchedule`); the updated master
 * already dropped them — so such a `skipped` exception has NO tombstone. That is exactly
 * why the `routineGeneratesOccurrenceOnDate` guard below is load-bearing, not belt-and-braces: it is
 * what keeps those tombstone-less dates from being revived as phantoms. Do not relax it.
 *
 * Guards (each mirrors `reconcileRemovedExceptions`, with one addition):
 *  - Window: only `skipped` exceptions inside `getExceptions`' real query window
 *    (`max(since, now-30d) < date < now+1y`, strictly exclusive on both date boundaries to drop the
 *    date-vs-instant truncation slivers) are eligible — an out-of-window date is never reported, so its
 *    absence is meaningless.
 *  - GCal truth: the master rrule must still generate the occurrence. A `skipped` date can also vanish
 *    from `getExceptions` because the master recurrence changed (e.g. capped by UNTIL on pause) so the
 *    occurrence no longer exists at all — reviving it then would resurrect a phantom. `routineGenerates-
 *    OccurrenceOnDate` reads the raw rrule (ignoring exceptions) to confirm the occurrence is real.
 */
async function reconcileRevivedSkippedExceptions(
    routine: RoutineInterface,
    existing: RoutineException[],
    reported: GCalException[],
    since: string,
    ctx: SyncContext,
): Promise<RoutineException[]> {
    if (!hasAtLeastOne(existing)) {
        return existing;
    }
    // Identical window derivation to reconcileRemovedExceptions — see its comment for the
    // strict-exclusive boundary rationale (date-vs-ISO-instant truncation slivers at each edge).
    const floor = dayjs(ctx.now).subtract(30, 'day');
    const floorDate = (dayjs(since).isAfter(floor) ? dayjs(since) : floor).format('YYYY-MM-DD');
    const windowEnd = dayjs(ctx.now).add(1, 'year').format('YYYY-MM-DD');
    const reportedDeletedDates = new Set(reported.filter((ex) => ex.type === 'deleted').map((ex) => ex.originalDate));
    const isInWindow = (d: string) => d > floorDate && d < windowEnd;

    const isRevivable = (ex: RoutineException) =>
        ex.type === 'skipped' && isInWindow(ex.date) && !reportedDeletedDates.has(ex.date) && routineGeneratesOccurrenceOnDate(routine, ex.date);
    const revivable = existing.filter(isRevivable);
    if (!hasAtLeastOne(revivable)) {
        return existing;
    }
    console.log(
        `[gcal-sync] reconcileRevivedSkippedExceptions: reviving ${revivable.length} restored occurrence(s) | routineId=${routine._id} dates=${revivable.map((e) => e.date).join(',')}`,
    );
    await Promise.all(revivable.map((ex) => reviveSkippedOccurrence(routine, ex.date, ctx)));
    const revivedDates = new Set(revivable.map((ex) => ex.date));
    return existing.filter((ex) => !revivedDates.has(ex.date));
}

async function reconcileRemovedExceptions(routine: RoutineInterface, reported: GCalException[], since: string, ctx: SyncContext): Promise<RoutineException[]> {
    const existing = routine.routineExceptions ?? [];
    if (!hasAtLeastOne(existing)) {
        return [];
    }
    // Window MUST mirror GoogleCalendarProvider.getExceptions' actual query bounds, NOT a hardcoded
    // now-30d. Its timeMin is max(since, now-30d): with a recent sync cursor, exceptions dated in
    // [now-30d, since) legitimately aren't returned because they predate the cursor — treating that
    // absence as "removed" would falsely revert + drop a still-valid time override (silent data loss).
    //
    // The provider's timeMin is a full ISO instant; we only have an exception's YYYY-MM-DD. An
    // instance ON the floor's calendar date but earlier-in-day than the floor instant is excluded by
    // the provider yet would round into a date-only window — the same data-loss class, one day wide.
    // Make BOTH bounds STRICTLY EXCLUSIVE of their own date (`floorDate < date < windowEnd`) to drop
    // the ambiguous boundary days at each end — timeMax (now+1y) is also a full instant anchored to
    // the current time-of-day, so an instance ON the now+1y date but later-in-day is excluded by the
    // provider yet would round into an inclusive `<=` window (the symmetric sliver). Cost is nil: the
    // revert bug concerns recent/future moves, not the exact 30-day-ago or 1-year-out boundary days.
    const floor = dayjs(ctx.now).subtract(30, 'day');
    const floorDate = (dayjs(since).isAfter(floor) ? dayjs(since) : floor).format('YYYY-MM-DD');
    const windowEnd = dayjs(ctx.now).add(1, 'year').format('YYYY-MM-DD');
    const reportedDates = new Set(reported.map((ex) => ex.originalDate));
    const isInWindow = (date: string) => date > floorDate && date < windowEnd;

    const isReconcilable = (ex: RoutineException) => ex.type === 'modified' && ex.newTimeStart !== undefined;
    const removable = existing.filter((ex) => isReconcilable(ex) && isInWindow(ex.date) && !reportedDates.has(ex.date));
    if (!hasAtLeastOne(removable)) {
        return existing;
    }
    console.log(
        `[gcal-sync] reconcileRemovedExceptions: reverting ${removable.length} stale modified exception(s) | routineId=${routine._id} dates=${removable.map((e) => e.date).join(',')}`,
    );
    // Revert each orphaned exception's item back to master time before dropping the exception.
    await Promise.all(removable.map((ex) => revertItemToMasterTime(routine, ex.date, ctx)));
    const removedDates = new Set(removable.map((ex) => ex.date));
    return existing.filter((ex) => !(isReconcilable(ex) && removedDates.has(ex.date)));
}

async function syncRoutineExceptions(routine: RoutineInterface, provider: GoogleCalendarProvider, ctx: RoutineSyncCtx): Promise<void> {
    if (!routine.calendarEventId) {
        return;
    }

    // Compare against lastSyncedNotes (raw HTML) since GCal returns HTML descriptions.
    // GCal-owned fields are passed through too so the parser can suppress no-op exception writes
    // when the instance attendee list / organizer / etc. match the master (RFC 5545 inheritance).
    const masterContent = {
        title: routine.title,
        description: routine.lastSyncedNotes ?? '',
        ...(routine.organizer ? { organizer: routine.organizer } : {}),
        ...(routine.creator ? { creator: routine.creator } : {}),
        ...(routine.attendees ? { attendees: routine.attendees } : {}),
        ...(routine.eventType ? { eventType: routine.eventType } : {}),
        ...(routine.meetingLink ? { meetingLink: routine.meetingLink } : {}),
        ...(routine.location ? { location: routine.location } : {}),
        ...(routine.htmlLink ? { htmlLink: routine.htmlLink } : {}),
    };
    const exceptions = await provider.getExceptions(routine.calendarEventId, ctx.calendarId, ctx.since, masterContent);

    console.log(`[gcal-sync] syncing routine exceptions | routineId=${routine._id} exceptionCount=${exceptions.length}`);

    const syncCtx: SyncContext = { userId: ctx.userId, now: ctx.now, ops: ctx.ops, ...(ctx.timeZone ? { timeZone: ctx.timeZone } : {}) };
    await reconcileAndApplyRoutineExceptions(routine, exceptions, ctx.since, syncCtx);
}

/**
 * The provider-agnostic core of `syncRoutineExceptions`: given the `reported` exception set GCal
 * returned for this series, reconcile both removal directions, apply each reported exception's item
 * side-effects, and persist the merged exception list. Exported so the dev-only
 * `/dev/calendar/simulate-routine-exception-sync` endpoint can drive the full reconcile path with a
 * controllable `reported` set (real `getExceptions` needs a live Google account).
 */
export async function reconcileAndApplyRoutineExceptions(routine: RoutineInterface, reported: GCalException[], since: string, ctx: SyncContext): Promise<void> {
    // Reconcile DELETIONS first: a local `modified` exception that GCal no longer reports as an
    // overridden instance (e.g. the user dragged an instance back to its master time, so GCal
    // dropped the override) must be removed and its item reverted to the master rrule time.
    // `getExceptions` only ever ADDS/updates — without this, the stale exception froze the item at
    // the moved time (the "nudged then moved back, app stuck at the old time" bug). Runs even when
    // `reported` is empty, which is exactly the revert-everything case.
    const reconciled = await reconcileRemovedExceptions(routine, reported, since, ctx);

    // Reconcile REVIVALS next (symmetric sibling): a local `skipped` exception that GCal no longer
    // reports as a cancelled instance means the occurrence was un-deleted / recreated on GCal — revive
    // the trashed item to master time and drop the `skipped` exception. Chained on `reconciled` (not
    // the routine) so both reconcilers' removals compose rather than clobber — they touch disjoint
    // exception types (`modified` vs `skipped`), so the merge of fresh exceptions below is unaffected.
    const afterRevival = await reconcileRevivedSkippedExceptions(routine, reconciled, reported, since, ctx);

    // Apply item side-effects in parallel — each exception targets a different date so there
    // are no write conflicts between them.
    const merged = reported.reduce((acc, ex) => mergeExceptions(acc, ex), afterRevival);
    // A capped series keeps no exceptions past its end: Google already dropped those instances,
    // and neither reconciler above removes a stub without newTimeStart or a skipped date.
    const updatedExceptions = exceptionsWithinSeries(routine, merged);
    await Promise.all(reported.map((ex) => applyExceptionToItems(routine, ex, ctx)));

    // Skip the routine write + op when the merged exception set is byte-identical to what's stored.
    // `getExceptions` is a time-range (not incremental) query, so every webhook fire re-surfaces the
    // same exceptions and `mergeExceptions` reproduces an identical list — without this guard each
    // fire rewrote the routine and emitted a redundant `update` op, bloating the operations log (one
    // routine had 3000+ such ops). Item side-effects above are already idempotent on their own guards.
    if (stableStringify(updatedExceptions) === stableStringify(routine.routineExceptions ?? [])) {
        return;
    }

    const updatedRoutine = await writeReconciledExceptions({ routine, reconciled: updatedExceptions }, ctx);
    if (updatedRoutine) {
        ctx.ops.push(
            await recordOperation(ctx.userId, { entityType: 'routine', entityId: routine._id, snapshot: updatedRoutine, opType: 'update', now: ctx.now }),
        );
    }
}

/** A routine as the exception sync read it, and the exception list it reconciled from that read. */
interface ReconciledExceptions {
    routine: RoutineInterface;
    reconciled: RoutineException[];
}

/** A writer landing between the read and the write is rare; three in a row means something is rewriting the routine in a loop. */
const EXCEPTION_WRITE_ATTEMPTS = 3;

/**
 * Stores the reconciled exception list and returns the routine as stored — the snapshot for the op —
 * or null when there was nothing to write.
 *
 * Writes ONLY `routineExceptions`. `routine` was read earlier in the run, so replacing the whole row
 * from it erased any edit that landed in between and moved `updatedTs` back to the pre-edit value,
 * which every device that had pulled the edit then rejected for good.
 *
 * Stamped like every other change a device must see: `routineExceptions` is replicated, and a
 * change that left `updatedTs` alone was invisible to an `(id, updatedTs)` comparison. The stamp
 * does not make the routine's notes look newer than Google's — `resolveInboundNotes` compares the
 * notes anchor, which the stamped write pins where the row stood (`lib/notesAnchor.ts`). The
 * gone-master guard does compare `updatedTs`, but only on a disconnected routine, whose disconnect
 * rename stamped it later than any exception write could.
 */
async function writeReconciledExceptions(reconcile: ReconciledExceptions, ctx: SyncContext): Promise<RoutineInterface | null> {
    for (const _attempt of Array.from({ length: EXCEPTION_WRITE_ATTEMPTS })) {
        const attempt = await attemptExceptionWrite(reconcile, ctx);
        if (attempt.isSettled) {
            return attempt.written;
        }
    }
    console.warn('[gcal-sync] routine exceptions not written — the routine kept changing under the sync; the next run reconciles again', {
        routineId: reconcile.routine._id,
    });
    return null;
}

/** One try at the write: settled with the stored routine (or null: nothing to write), or not settled because the row changed under it. */
type ExceptionWriteAttempt = { isSettled: true; written: RoutineInterface | null } | { isSettled: false };

const NOTHING_TO_WRITE: ExceptionWriteAttempt = { isSettled: true, written: null };

/** Reads the routine as stored, rebases the reconcile onto it, and writes only while the row is still the one just read. */
async function attemptExceptionWrite({ routine, reconciled }: ReconciledExceptions, ctx: SyncContext): Promise<ExceptionWriteAttempt> {
    const stored = await routinesDAO.findByOwnerAndId(routine._id, ctx.userId);
    if (!stored) {
        return NOTHING_TO_WRITE;
    }
    // The list may itself have changed since the read (the user skipped or moved an occurrence).
    const next = rebaseRoutineExceptions({ read: routine.routineExceptions ?? [], reconciled, stored: stored.routineExceptions ?? [] });
    if (stableStringify(next) === stableStringify(stored.routineExceptions ?? [])) {
        return NOTHING_TO_WRITE;
    }
    // Only while the row still stands as just read, so the rebase above is never applied to a list it did not see.
    const written = await writeStamped(routinesDAO, {
        filter: { _id: routine._id, user: ctx.userId, updatedTs: stored.updatedTs, routineExceptions: stored.routineExceptions ?? { $exists: false } },
        set: { routineExceptions: next },
        clock: ctx.now,
    });
    return written ? { isSettled: true, written } : { isSettled: false };
}

// ── RSVP endpoint (online fast-path) ─────────────────────────────────────────
//
// Online clients hit this synchronously so the optimistic UI can commit only after GCal accepts
// the change. Offline clients queue an `opType: 'rsvp'` op locally and replay through the standard
// sync flush on reconnect — the replay path (added in Phase 4) calls into the same helper
// (`applyRsvpToItem`) so the on-wire behavior is identical.

/** Google Calendar scopes that authorize attendee writes (RSVP is an attendee mutation). The full
 * scope appears only on legacy grants; new consents carry `calendar.events` — keep both entries. */
const CALENDAR_WRITE_SCOPES = ['https://www.googleapis.com/auth/calendar', 'https://www.googleapis.com/auth/calendar.events'] as const;

/** Allowed `responseStatus` values for the RSVP body — `needsAction` is the absence of a response, not a request. */
const RSVP_RESPONSE_STATUSES = ['accepted', 'declined', 'tentative'] as const;
type RsvpResponseStatus = (typeof RSVP_RESPONSE_STATUSES)[number];

/** Type guard for the RSVP body. Strict: we reject 400 when the shape doesn't match. */
function parseRsvpBody(raw: unknown): { responseStatus: RsvpResponseStatus } | null {
    if (typeof raw !== 'object' || raw === null) {
        return null;
    }
    const status = (raw as { responseStatus?: unknown }).responseStatus;
    if (typeof status !== 'string' || !(RSVP_RESPONSE_STATUSES as readonly string[]).includes(status)) {
        return null;
    }
    return { responseStatus: status as RsvpResponseStatus };
}

/**
 * Returns true when the integration's grantedScopes allow attendee writes. Permissive when
 * grantedScopes is undefined (legacy rows from before scope persistence) — those users authorized
 * the full `auth/calendar` scope in practice.
 */
function hasCalendarWriteScope(integration: CalendarIntegrationInterface): boolean {
    if (!integration.grantedScopes) {
        return true;
    }
    return integration.grantedScopes.some((s) => (CALENDAR_WRITE_SCOPES as readonly string[]).includes(s));
}

/** Builds the OAuth re-consent URL surfaced when `grantedScopes` lacks calendar write. */
function buildReconsentUrl(loginHint: string | undefined): string {
    const apiBase = process.env.BETTER_AUTH_URL ?? 'http://localhost:4000';
    const params = new URLSearchParams({ intent: 'rsvp' });
    if (loginHint) {
        params.set('login_hint', loginHint);
    }
    return `${apiBase}/calendar/auth/google?${params.toString()}`;
}

calendarRoutes.post('/items/:itemId/rsvp', authenticateRequest, async (c) => {
    const userId = c.get('session').user.id;
    const itemId = c.req.param('itemId');

    const body = parseRsvpBody(await c.req.json().catch(() => null));
    if (!body) {
        return c.json({ error: 'responseStatus must be one of: accepted, declined, tentative' }, 400);
    }

    const item = await itemsDAO.findByOwnerAndId(itemId, userId);
    if (!item) {
        return c.json({ error: 'Item not found' }, 404);
    }
    // RSVP targets one specific GCal event. For single events that's item.calendarEventId; for
    // routine-generated instances it's item.calendarInstanceEventId (master id lives on the routine,
    // the instance id pins the per-occurrence event GCal returns in `instances.list`).
    const rsvpEventId = item.calendarEventId ?? item.calendarInstanceEventId;
    if (item.status !== 'calendar' || !rsvpEventId || !item.calendarIntegrationId) {
        return c.json({ error: 'Item is not a linked calendar event' }, 400);
    }

    const integration = await calendarIntegrationsDAO.findByOwnerAndIdDecrypted(item.calendarIntegrationId, userId);
    if (!integration) {
        return c.json({ error: 'Calendar integration not found' }, 404);
    }
    if (!hasCalendarWriteScope(integration)) {
        // Pass the active session email as login_hint so the popup pre-selects the right Google
        // account. The OAuth start endpoint doesn't currently honor `intent`; we surface it for the
        // UI's bookkeeping (post-popup it can confirm the reconnect was actually for RSVP).
        const reconsentUrl = buildReconsentUrl(c.get('session').user.email);
        return c.json({ error: 'scope_missing', reconsentUrl }, 403);
    }

    const config = await resolveSyncConfigForItem(item, integration._id, userId);
    if (!config) {
        return c.json({ error: 'No sync config found for this calendar' }, 404);
    }

    const provider = buildProvider(integration, userId);
    const myEmail = await provider.getMyEmail();
    const nextAttendees = applyRsvpToAttendees(item.attendees ?? [], myEmail, body.responseStatus);

    // Stamp `lastPushedToGCalTs` BEFORE the GCal PATCH so the echo guard at line 88 anchors on
    // the moment we initiated the push. If we stamped after the await, slow PATCH/Pub-Sub
    // latency could push the diff past ECHO_WINDOW_SECONDS and the webhook-arrived inbound
    // would be mis-classified as an external change and re-applied to the local item.
    const now = dayjs().toISOString();
    try {
        // sendUpdates:'all' so the organizer sees the response change. Per plan, RSVPs always notify.
        // patchEventAttendees replaces the entire attendees array on GCal — if the organizer added a
        // new attendee between our last pull and this PATCH, we will inadvertently drop them. The plan
        // accepts this race for v1; the next inbound pull from GCal restores the missing attendee
        // because GCal-owned fields are always overwritten regardless of event.updated ordering.
        await provider.patchEventAttendees(config.calendarId, rsvpEventId, nextAttendees, { sendUpdates: 'all' });
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Unknown error';
        return c.json({ error: 'rsvp_push_failed', message }, 500);
    }

    // Only the fields the RSVP changes: `item` was read before the Google call above, and an edit
    // that landed meanwhile must not be overwritten — nor stamped under.
    const updated = await writeStamped(itemsDAO, {
        filter: { _id: itemId, user: userId },
        set: { attendees: nextAttendees, responseStatus: body.responseStatus, lastPushedToGCalTs: now },
        clock: now,
    });
    if (!updated) {
        return c.json({ error: 'Item not found' }, 404);
    }

    await recordOperation(userId, {
        entityType: 'item',
        entityId: itemId,
        snapshot: null,
        opType: 'rsvp',
        rsvp: {
            itemId,
            calendarEventId: rsvpEventId,
            calendarIntegrationId: integration._id,
            responseStatus: body.responseStatus,
        },
        now,
    });
    await publishRsvpWrite(userId, updated);

    return c.json(rowForDevice(updated));
});

// ── Webhook watch management ─────────────────────────────────────────────────

/**
 * Stops a channel on Google's side, best-effort. Does NOT touch the config row — callers decide
 * whether to clear (teardown) or overwrite (re-register) the stored webhook fields. Extracted so
 * `setupWatch` can stop a stale channel before minting a new one without clearing fields it's about
 * to rewrite.
 */
async function stopChannelOnGoogle(
    channelId: string | undefined,
    resourceId: string | undefined,
    provider: GoogleCalendarProvider,
    integrationId: string,
): Promise<void> {
    if (!channelId || !resourceId) {
        return;
    }
    // Best-effort — the channel may have already expired or been invalidated.
    await withAuthFailureHandling(integrationId, () => provider.stopWatch(channelId, resourceId)).catch(() => {});
}

/**
 * Sets up a Google push notification channel for the given sync config. Stores webhook fields on
 * success. Idempotent: if the config already carries a channel (e.g. an enable→disable→enable
 * cycle, or a config row that survived a disconnect+reconnect), that channel is stopped on Google's
 * side first. Without this, each setup minted a fresh channel while leaving the old one live —
 * Google then delivered every change once per orphaned channel, multiplying webhook fan-out (the
 * orphaned-channel leak behind the staging notification storm).
 */
async function setupWatch(config: CalendarSyncConfigInterface, provider: GoogleCalendarProvider, integrationId: string): Promise<void> {
    // Webhook feature is opt-in: no-op when CALENDAR_WEBHOOK_URL is not configured.
    const webhookUrl = process.env.CALENDAR_WEBHOOK_URL;
    if (!webhookUrl) {
        return;
    }
    // Stop any pre-existing channel for this config before registering a new one, so a re-setup
    // never strands the previous channel as an orphan that keeps firing.
    if (config.webhookChannelId) {
        console.log(`[calendar-webhook] stopping stale channel before re-setup | config=${config._id} staleChannelId=${config.webhookChannelId}`);
        await stopChannelOnGoogle(config.webhookChannelId, config.webhookResourceId, provider, integrationId);
    }
    const channelId = randomUUID();
    const { resourceId, expiration } = await withAuthFailureHandling(integrationId, () => provider.watchEvents(config.calendarId, webhookUrl, channelId));
    await calendarSyncConfigsDAO.upsertWebhookFields(config._id, channelId, resourceId, expiration);
}

/** Stops the existing push notification channel for the given sync config. Clears webhook fields regardless of whether the stop call succeeds. */
async function teardownWatch(config: CalendarSyncConfigInterface, provider: GoogleCalendarProvider, integrationId: string): Promise<void> {
    await stopChannelOnGoogle(config.webhookChannelId, config.webhookResourceId, provider, integrationId);
    await calendarSyncConfigsDAO.clearWebhookFields(config._id);
}

/**
 * Renewal outcome. `'renewedAfterLapse'` means the previous channel was already expired (or never
 * existed) — a notification gap existed, so callers that own periodic sweeps must drain it with a
 * catch-up sync. `'renewed'` is a proactive renewal of a still-live channel (no gap).
 */
type WebhookRenewalOutcome = 'noop' | 'renewed' | 'renewedAfterLapse';

/** Re-registers the webhook channel if it is expired or expiring within 1 day. */
async function renewWebhookIfExpired(
    config: CalendarSyncConfigInterface,
    provider: GoogleCalendarProvider,
    integrationId: string,
): Promise<WebhookRenewalOutcome> {
    if (!process.env.CALENDAR_WEBHOOK_URL) {
        return 'noop';
    }

    const hadLapsed = !config.webhookExpiry || dayjs(config.webhookExpiry).isBefore(dayjs());
    const needsRenewal = hadLapsed || dayjs(config.webhookExpiry).isBefore(dayjs().add(1, 'day'));
    if (!needsRenewal) {
        return 'noop';
    }

    // setupWatch now stops any stale channel itself, so a separate teardown is no longer needed —
    // the config still carries the old channel ids when we call it, and setupWatch stops them.
    await setupWatch(config, provider, integrationId);
    console.log(`[calendar-webhook] renewed watch for config ${config._id}${hadLapsed ? ' (previous channel had lapsed)' : ''}`);
    return hadLapsed ? 'renewedAfterLapse' : 'renewed';
}

/**
 * Renewal entry point for the periodic sweeps (hourly in-process timer + Cloud Scheduler endpoint).
 * When the previous channel had already lapsed, every GCal change during the dead window fired no
 * webhook — re-registering the watch alone would leave those changes stranded until the next
 * organic edit on that calendar (forever, on a quiet one). Drain the gap with one catch-up sync:
 * the surviving syncToken makes it a cheap incremental fetch, and an expired token self-heals via
 * the 410 → full-sync + reconcile path inside syncSingleCalendar.
 */
async function renewWebhookAndCatchUp(
    config: CalendarSyncConfigInterface,
    integration: CalendarIntegrationInterface,
    provider: GoogleCalendarProvider,
): Promise<void> {
    const outcome = await renewWebhookIfExpired(config, provider, integration._id);
    if (outcome !== 'renewedAfterLapse') {
        return;
    }
    // Re-read the config: setupWatch just persisted a fresh webhookChannelId, and the sync mutex is
    // keyed on it (syncKeyFor). Locking on the stale in-memory copy would use a different key than a
    // concurrent webhook delivery arriving on the new channel — the two syncs would run unserialized.
    const fresh = await calendarSyncConfigsDAO.findOne({ _id: config._id });
    if (!fresh) {
        return;
    }
    console.log(`[calendar-webhook] channel had lapsed — running catch-up sync | configId=${fresh._id}`);
    // Serialize against concurrent webhook/manual syncs for the same calendar — see withSyncLock,
    // which also supplies the clock stamp for the SyncContext.
    const ctx = await withSyncLock(fresh, (startedAt) => runLockedSync(fresh, integration, provider, startedAt));
    console.log(`[calendar-webhook] catch-up sync complete | configId=${fresh._id} ops=${ctx.ops.length}`);
    await notifyDevicesOfSyncOps(fresh.user, ctx.ops, ctx.now);
}

/** Runs one calendar's inbound sync under a fresh SyncContext stamped at `startedAt`; returns the context (ops + stamp). */
async function runLockedSync(
    config: CalendarSyncConfigInterface,
    integration: CalendarIntegrationInterface,
    provider: GoogleCalendarProvider,
    startedAt: string,
): Promise<SyncContext> {
    const ctx: SyncContext = { userId: config.user, now: startedAt, ops: [] };
    await withAuthFailureHandling(integration._id, () => syncSingleCalendar(config, integration, provider, ctx));
    return ctx;
}

export { buildProvider, renewWebhookAndCatchUp };

// ── Per-calendar sync serialization ──────────────────────────────────────────

// ── Webhook receiver ─────────────────────────────────────────────────────────

// Coalesce concurrent webhook deliveries per channel. Google can fire multiple notifications
// for back-to-back edits, and Cloud Run can deliver them faster than syncSingleCalendar finishes.
// State per channel: 'idle' = no sync in flight, 'running' = a sync is running, 'queued' =
// a sync is running and another delivery arrived (the running one will re-run when it finishes).
type WebhookState = 'running' | 'queued';
const channelStates = new Map<string, WebhookState>();

/** Returns true if a sync should start now. Returns false if one is already running (which marks 'queued' so it re-runs after). */
function tryStartWebhookSync(channelId: string): boolean {
    const state = channelStates.get(channelId);
    if (state === 'running' || state === 'queued') {
        channelStates.set(channelId, 'queued');
        return false;
    }
    channelStates.set(channelId, 'running');
    return true;
}

/** Called when a sync finishes. Returns true if another run is queued. */
function finishWebhookSync(channelId: string): boolean {
    const wasQueued = channelStates.get(channelId) === 'queued';
    if (wasQueued) {
        channelStates.set(channelId, 'running');
    } else {
        channelStates.delete(channelId);
    }
    return wasQueued;
}

// No authenticateRequest — Google sends these webhooks directly.
// Security: verified by looking up the channel ID in our database.
calendarRoutes.post('/webhooks/google', async (c) => {
    const channelId = c.req.header('x-goog-channel-id');
    const resourceId = c.req.header('x-goog-resource-id');
    const resourceState = c.req.header('x-goog-resource-state');

    if (!channelId || !resourceId) {
        return c.text('Missing required headers', 400);
    }

    // Google sends a 'sync' notification when the watch is first established — just acknowledge it.
    if (resourceState === 'sync') {
        return c.text('OK', 200);
    }

    const config = await calendarSyncConfigsDAO.findByWebhookChannelId(channelId);
    if (!config || config.webhookResourceId !== resourceId) {
        console.warn(`[debug-gcal-sync][server] webhook rejected — unknown channel | channelId=${channelId} resourceId=${resourceId} configFound=${!!config}`);
        return c.text('Unknown channel', 404);
    }

    // Respond immediately — Google expects a fast 200. Sync runs asynchronously.
    const response = c.text('OK', 200);

    console.log(`[gcal-webhook] received | channelId=${channelId} resourceId=${resourceId} state=${resourceState} configId=${config._id}`);

    const shouldStart = tryStartWebhookSync(channelId);
    if (!shouldStart) {
        console.log(`[gcal-webhook] coalesced — sync already running, queued re-run | channelId=${channelId}`);
    } else {
        // Fire-and-forget: run the sync in the background so we don't block the webhook response.
        runWebhookSyncLoop(config, channelId).catch((err) => {
            console.error(`[calendar-webhook] sync failed for config ${config._id}:`, err);
        });
    }

    return response;
});

/** Runs runWebhookSync, then re-runs while another delivery has been queued during the current run. */
async function runWebhookSyncLoop(config: CalendarSyncConfigInterface, channelId: string): Promise<void> {
    while (true) {
        // If runWebhookSync throws, we must clear `channelStates` (or it stays stuck and every future
        // delivery for this channel coalesces into a re-run that never fires for the lifetime of the
        // process). We also stop the loop on error: a queued re-run would just re-trigger the same
        // failure tightly; the next genuine webhook delivery will retry once the lock is free.
        try {
            await runWebhookSync(config);
        } catch (err) {
            // Hard delete rather than finishWebhookSync: if a delivery was queued during the throwing
            // sync, finishWebhookSync would leave state at 'running' with no live runner — the next
            // webhook would then coalesce into 'queued' and still not start a sync.
            channelStates.delete(channelId);
            throw err;
        }
        const hasQueuedRerun = finishWebhookSync(channelId);
        if (!hasQueuedRerun) {
            return;
        }
        console.log(`[gcal-webhook] running coalesced re-sync | channelId=${channelId}`);
    }
}

/** Runs an incremental sync for a single calendar config, triggered by a webhook notification. */
async function runWebhookSync(config: CalendarSyncConfigInterface): Promise<void> {
    console.log(`[gcal-webhook-sync] starting | configId=${config._id}`);
    const integration = await calendarIntegrationsDAO.findByOwnerAndIdDecrypted(config.integrationId, config.user);
    if (!integration) {
        console.warn(`[calendar-webhook] integration ${config.integrationId} not found for config ${config._id} — skipping sync`);
        return;
    }
    // Skip suspended/revoked integrations — the auth-escalation flow owns their lifecycle and any
    // provider call here would just re-trigger the same `invalid_grant` on every webhook delivery.
    if (integrationStatus(integration) !== 'active') {
        console.log(`[calendar-webhook] skipping ${integrationStatus(integration)} integration ${integration._id}`);
        return;
    }
    const provider = buildProvider(integration, config.user);
    // Serialize against a concurrent manual sync for the same calendar — see withSyncLock, which also
    // supplies the clock stamp for the SyncContext.
    const ctx = await withSyncLock(config, (startedAt) => runLockedSync(config, integration, provider, startedAt));
    console.log(`[gcal-webhook-sync] sync complete | configId=${config._id} ops=${ctx.ops.length}`);
    // Keep webhook channel alive — renew if close to expiring so the next change also triggers a webhook.
    await renewWebhookIfExpired(config, provider, integration._id).catch((err) => {
        console.error(`[calendar-webhook] renewWebhookIfExpired failed for config ${config._id}:`, err);
    });
    await notifyDevicesOfSyncOps(config.user, ctx.ops, ctx.now);
}

/**
 * Notifies devices (SSE for live tabs, web push for closed ones) after a server-initiated sync.
 * Only fires when the sync actually produced operations. A 0-op sync (GCal fired but nothing
 * changed locally — echo, content no-op, or a change on another calendar) must not buzz every
 * device: SSE wakes idle tabs into a needless pull, and web push surfaces a phone notification
 * for nothing. This was a major contributor to the staging notification storm.
 */
async function notifyDevicesOfSyncOps(userId: string, ops: OperationInterface[], now: string): Promise<void> {
    if (!ops.length) {
        console.log(`[gcal-webhook-sync] no ops — skipping SSE + push | userId=${userId}`);
        return;
    }
    console.log(`[gcal-webhook-sync] notifying SSE + push | userId=${userId} ops=${ops.length}`);
    notifyUserViaSse(userId, { type: 'update', ts: now });
    // Web Push for devices without an open SSE connection (app closed / backgrounded).
    await notifyViaWebPush(userId, null, ops, now).catch((err) => {
        console.error(`[calendar-webhook] web push failed for user ${userId}:`, err);
    });
}

// ── Webhook renewal ──────────────────────────────────────────────────────────

// Secured by the shared cron secret so only the Cloud Scheduler job can trigger renewal.
calendarRoutes.post('/webhooks/renew', requireCronSecret(), async (c) => c.json(await renewAllExpiring()));

export { calendarRoutes };
