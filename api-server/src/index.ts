import { execSync } from 'node:child_process';
import 'dotenv/config';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { dualAuthCors, publicCors, strictCors } from './auth/corsProfiles.js';
import {
    assertBriefFakeModelNotInProduction,
    assertClaudeRoutineFakeNotInProduction,
    assertSessionSecretConfiguredInProduction,
    shouldStartWebhookRenewalTimer,
} from './config.js';
import { noStoreCache } from './lib/noStoreCache.js';
import { v1RequestLogger } from './lib/v1Logger.js';
import { auth, loadDataAccess } from './loaders/mainLoader.js';
import { accountRoutes, exportRoutes } from './routes/account.js';
import { briefPreferencesRoutes } from './routes/briefPreferences.js';
import { calendarRoutes } from './routes/calendar.js';
import { claudeRoutineRoutes } from './routes/claudeRoutine.js';
import { deviceRoutes } from './routes/devices.js';
import { createHealthRoutes } from './routes/health.js';
import { maintenanceRoutes } from './routes/maintenance.js';
import { mcpPrivateRoutes, mcpRoutes } from './routes/mcp.js';
import { authorizationServerMetadata, mcpOAuthRoutes, protectedResourceMetadata } from './routes/mcpOAuth.js';
import { pushRoutes } from './routes/push.js';
import { syncRoutes } from './routes/sync.js';
import { syncReplicaRoutes } from './routes/syncReplica.js';
import { tokensRoutes } from './routes/tokens.js';
import { v1Routes } from './routes/v1/index.js';
import { v1BriefGenerateRoutes } from './routes/v1/itemBriefGenerate.js';
import { webhookRoutes } from './routes/webhooks.js';

function resolveCommitHash() {
    try {
        return execSync('git rev-parse --short HEAD').toString().trim();
    } catch {
        return 'unknown';
    }
}

const COMMIT_HASH = process.env.COMMIT_HASH ?? resolveCommitHash();

// CORS is applied per-router rather than globally (issue #19 step 4): cookie-authed routes get
// the strict profile (origin = clientUrl in prod), and the bearer-authed /v1 router gets the
// public profile (origin = '*'). See `auth/corsProfiles.ts` for the rationale.
const app = new Hono()
    // Global: forbid browser HTTP caching of any API response (see lib/noStoreCache.ts).
    .use('*', noStoreCache())
    // auth is a live ESM binding — assigned in loadDataAccess() before serve() is called, so it's safe to reference lazily here.
    // CORS for /auth/* must come before the handler so OPTIONS preflight is answered correctly.
    .use('/auth/*', strictCors())
    // Account lifecycle (GET /auth/user-status, DELETE /auth/me) — mounted BEFORE the Better Auth
    // catch-all so its exact paths win; everything else under /auth still reaches Better Auth.
    .route('/auth', accountRoutes)
    .on(['GET', 'POST'], '/auth/*', (c) => auth.handler(c.req.raw))
    // "Download my data" — cookie-authed, so the strict profile.
    .use('/export', strictCors())
    .route('/export', exportRoutes)
    .use('/sync/*', strictCors())
    .route('/sync', syncRoutes)
    .route('/sync', syncReplicaRoutes)
    .use('/push/*', strictCors())
    .route('/push', pushRoutes)
    .use('/devices/*', strictCors())
    .route('/devices', deviceRoutes)
    .use('/maintenance/*', strictCors())
    .route('/maintenance', maintenanceRoutes)
    .use('/calendar/*', strictCors())
    .route('/calendar', calendarRoutes)
    // /v1/items/:id/brief/generate — the ONE cookie-authed exception under /v1 (dual-auth: bearer
    // OR first-party session cookie, behind the in-app "Generate brief" button). Mounted SEPARATELY
    // and BEFORE v1Routes: Hono runs a sibling sub-router's catch-all `.use('*')` for any matching
    // path, so leaving it inside v1Routes would let v1ItemsRoutes' bearer-only middleware 401 a
    // session request before the dual-auth ran (see routes/v1/index.ts). It gets the credentialed
    // dualAuthCors profile (pinned origin + Allow-Credentials) instead of the relaxed publicCors
    // below, plus the shared v1 request logger; the exact path pattern keeps every other /v1/items
    // route on the bearer-only publicCors.
    .use('/v1/items/:id/brief/generate', dualAuthCors())
    .use('/v1/items/:id/brief/generate', v1RequestLogger())
    .route('/v1', v1BriefGenerateRoutes)
    // /v1 is the public bearer-authed surface — relaxed CORS so external integrations can call it
    // from any origin. The bearer token is the auth gate.
    .use('/v1/*', publicCors())
    // v1RequestLogger emits one structured JSON line per /v1/* request. Mounted before the
    // routers so it captures durations across auth, rate-limit, and the handler.
    .use('/v1/*', v1RequestLogger())
    .route('/v1', v1Routes)
    .route('/v1/webhooks', webhookRoutes)
    // /account/tokens lives outside /v1 because it is session-authed (cookie), not bearer-authed.
    // Bearer-only token mint would be a chicken-and-egg.
    .use('/account/tokens/*', strictCors())
    .route('/account/tokens', tokensRoutes)
    // Session-authed like /account/tokens: Settings stores the Claude routine token, and the item
    // editor starts it. Bearer callers never reach these.
    .use('/account/claude-routine/*', strictCors())
    .route('/account/claude-routine', claudeRoutineRoutes)
    // Session-authed: Settings → Briefs stores the default brief display length here.
    .use('/account/brief-preferences/*', strictCors())
    .route('/account/brief-preferences', briefPreferencesRoutes)
    // Remote MCP server (OAuth 2.1 + Streamable HTTP). Mounted top-level, OUTSIDE /v1, so the Claude
    // client's well-known discovery paths resolve at the API origin and the bearer model is distinct
    // from the public REST surface. See routes/mcpOAuth.ts + routes/mcp.ts.
    //
    // OAuth Authorization Server + Protected Resource metadata (RFC 8414 / 9728). The `/mcp`-suffixed
    // protected-resource path is what `WWW-Authenticate` points clients at.
    .get('/.well-known/oauth-authorization-server', (c) => c.json(authorizationServerMetadata()))
    .get('/.well-known/oauth-protected-resource', (c) => c.json(protectedResourceMetadata()))
    .get('/.well-known/oauth-protected-resource/mcp', (c) => c.json(protectedResourceMetadata()))
    .get('/.well-known/oauth-protected-resource/mcp/private', (c) => c.json(protectedResourceMetadata('/mcp/private')))
    // OAuth endpoints. /register + /token are XHR'd cross-origin by the client (publicCors, PKCE-gated);
    // /authorize + its login/decision POSTs are top-level browser navigations (CORS irrelevant).
    .use('/mcp-oauth/*', publicCors())
    .route('/mcp-oauth', mcpOAuthRoutes)
    // The MCP resource endpoint itself — bearer-gated (OAuth access token OR personal token).
    .use('/mcp', publicCors())
    .route('/mcp', mcpRoutes)
    // The same tools without the destructive flag; open to any account, but not in the connector directory.
    .use('/mcp/private', publicCors())
    .route('/mcp/private', mcpPrivateRoutes)
    // Startup-probe / uptime target: 200 only while Mongo answers a bounded ping (see routes/health.ts).
    .route('/health', createHealthRoutes())
    .get('/version', (c) => c.json({ commitHash: COMMIT_HASH }));

// Exported for Hono RPC — client imports this type to get a fully-typed fetch client
export type AppType = typeof app;

async function start() {
    assertBriefFakeModelNotInProduction(process.env);
    assertClaudeRoutineFakeNotInProduction(process.env);
    assertSessionSecretConfiguredInProduction(process.env);
    await loadDataAccess();

    // Dynamic import so the module (and its production guard) is never evaluated in production.
    if (process.env.NODE_ENV !== 'production') {
        const { devLoginRoutes } = await import('./routes/devLogin.js');
        // /dev is hit by the e2e helpers and the dev console; same strict-CORS profile so
        // browser-driven dev login keeps working with credentials cross-origin.
        app.use('/dev/*', strictCors());
        app.route('/dev', devLoginRoutes);
    }

    // Keep Google Calendar webhook channels alive without Cloud Scheduler — local dev, or a deployed
    // environment whose Scheduler job cannot run yet because CRON_SECRET is unset (see config.ts).
    if (shouldStartWebhookRenewalTimer(process.env)) {
        const { startWebhookRenewalTimer } = await import('./lib/webhookRenewal.js');
        startWebhookRenewalTimer();
    } else if (process.env.CALENDAR_WEBHOOK_URL) {
        // CRON_SECRET is shared with the brief sweep, so setting it for that alone silently hands renewal
        // to a Scheduler job that may not exist yet — leave one line to grep for when channels lapse.
        console.log('[boot] webhook renewal timer off — Cloud Scheduler must drive POST /calendar/webhooks/renew');
    }

    // Outbound webhook delivery worker. In dev/test the worker runs by default so e2e can
    // exercise the full delivery pipeline without manual env-var setup. In production the
    // operator must explicitly opt in via WEBHOOKS_ENABLED=true so a misconfigured deploy can't
    // accidentally start delivering against random URLs.
    const webhooksEnabled = process.env.NODE_ENV !== 'production' || process.env.WEBHOOKS_ENABLED === 'true';
    if (webhooksEnabled) {
        const { startWebhookDeliveryWorker } = await import('./lib/webhookDeliveryWorker.js');
        startWebhookDeliveryWorker();
        console.log('[webhooks] delivery worker started');
    }

    const port = Number(process.env.PORT ?? 4000);
    console.log(`Starting server — commit ${COMMIT_HASH}`);
    serve({ fetch: app.fetch, port }, () => console.log(`Listening on port ${port}`));
}

// One prefixed, searchable line for a failed boot (missing secret, unreachable Mongo, migration error):
// Cloud Run's "container failed to start" only says the port never opened, and Node's default
// unhandled-rejection dump has no marker to grep for once the revision's logs are all that is left.
start().catch((error) => {
    console.error('[boot] startup failed', error);
    process.exit(1);
});
