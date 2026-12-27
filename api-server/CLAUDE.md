# CLAUDE.md

Guidance for the API server. Repo-wide commands, coding standards and the post-change checklist live in the root [`CLAUDE.md`](../CLAUDE.md) — this file adds only what is specific to `api-server/`.

Endpoint-by-endpoint reference, collection/index inventory and the full `.env` list: [`README.md`](README.md). Data model: [`../docs/DATA_MODEL.md`](../docs/DATA_MODEL.md). Public API: [`../docs/PUBLIC_API.md`](../docs/PUBLIC_API.md).

## Commands

Run a single test file: `npx vitest run src/tests/auth.test.ts`

Tests need a local Mongo that is a replica set — transactions do not run on a standalone: `../scripts/start-test-mongo.sh` (single-node `gtd-test-mongo`; the suite checks before it starts and names the fix). Do not export staging/prod `MONGO_DB_*` vars into the shell you run tests in — dotenv will not override them and vitest will silently hit the remote DB.

The sync-audit suite is separate and hits a real account: `npm run test:sync-audit:setup` then `npm run test:sync-audit`.

### Test harness (`vitest.config.ts`, `src/tests/setup.ts`)

- **Files run in parallel, each in its own database** — `gtd_test_<name>_p<run pid>_w<worker>_f<file hash>` (`mainLoader.namespaceTestDB`); `globalTeardown.ts` drops them after the run. Never rely on data another file wrote.
- **Worker processes are reused** across files (the `shared` project) so `node_modules` load once per worker; `setup.ts` resets vitest's module registry after each file so `src/` singletons are still fresh per file. A file that calls `vi.mock` is auto-assigned to the `isolated` project (own process) because mocks would leak into the next file.
- **No outbound HTTP.** `setup.ts` aborts `http.request` / `https.request` (`AbortError`, which gaxios does not retry). An unmocked `GoogleCalendarProvider` method therefore rejects immediately instead of reaching Google's token endpoint — mock the method the test exercises.
- **`CALENDAR_WEBHOOK_URL` is stripped** at setup; tests that exercise webhook registration set it themselves and delete it in `finally`.
- Two rules the reuse depends on, because breaking either surfaces as a flake in some *other* file: call `loadDataAccess` only inside `beforeAll` (the per-file id is stamped there; earlier calls throw), and restore every raw `process.env` write you make (vitest does not reset `process.env` between files — use `vi.stubEnv`, or delete in `afterAll`/`finally`).
- `calendar.test.ts` was split into `calendar.*.test.ts` files sharing `calendarTestKit.ts` (fixtures + `useCalendarTestLifecycle()`); add calendar tests to the topical file, not a new mega-file.

## Architecture

### Request Lifecycle
`index.ts` calls `loadDataAccess()` (connects MongoDB, inits DAOs, creates `auth`) → starts `@hono/node-server` on `process.env.PORT` (default 4000).

The Hono app is built directly in `index.ts` (no separate `app.ts`). `AppType` is exported from `index.ts` for Hono RPC client type-safety.

Cloud Run runs `--max-instances=1` and scales to zero, so **no in-process timers or intervals**. Anything periodic is a Cloud Scheduler job POSTing an endpoint guarded by `requireCronSecret` (`auth/cronSecret.ts`, header `x-cron-secret`, value `CRON_SECRET`).

### DAO Pattern
`abstractDAO.ts` is a generic MongoDB wrapper. One DAO per collection under `src/dataAccess/`, each exported as a **singleton** whose `.init(client, dbName)` is called once in `loaders/mainLoader.ts` before use. Each DAO declares its own indexes in `init`.

`UsersDAO` no longer exists — Better Auth manages users natively in its own MongoDB collections (`user`, `session`, `account`, `verification`).

Unique indexes are created with `partialFilterExpression` where in-app rows legitimately share a null field — `createIndexes` rejects and **crashes boot** if pre-existing data already violates a new unique index.

**Every new DAO/collection is a deletion + export decision.** Add it to `src/lib/userDataInventory.ts` — `USER_DATA_COLLECTIONS` (owner filter + export policy: `full` for the user's own content, `redacted` naming every credential/hash/secret field, `omitted` with a user-visible reason only for derived or transient data) or `NOT_USER_SCOPED_COLLECTIONS` with a reason — plus a fixture row in `tests/userDataFixtures.ts`. `tests/userDataInventory.test.ts` fails until you do. Generated content (briefs) must still be **deleted** with the account even when its export value is low. A new secret-bearing field on an existing collection goes into that collection's `redacted` list. The push-subscription row is per DEVICE, not per user — see the `sharedDevicePushSubscription` strategy before adding any other device-shared collection.

### Auth

Two parallel auth modes share the same user identity space.

**Better Auth (cookie sessions)** — first-party client + dev tooling.
- Implementation: `src/auth/betterAuth.ts`. `createAuth(db)` runs in `loadDataAccess()` and the result is exported as a live ESM binding (`auth`) from `mainLoader.ts`.
- All OAuth routes go to Better Auth: `GET|POST /auth/*` → `auth.handler(c.req.raw)` in `index.ts`.
- Providers: Google and GitHub OAuth. Accounts with the same email are linked automatically to one user.
- Session: stored in MongoDB (`session` collection). HTTP-only cookie `better-auth.session_token`.
- Middleware: `authenticateRequest` (`src/auth/middleware.ts`) calls `auth.api.getSession({ headers: c.req.raw.headers })` and attaches `session` to the Hono context via `c.set('session', session)`. Read with `c.get('session').user.id` — a string UUID (not `ObjectId`).

**Bearer tokens (`gtd_<random>`)** — public `/v1/*` API used by external integrations and the MCP server.
- Issuance: `issueApiToken(userId, label, scopes?)` in `src/auth/apiTokens.ts`. Plaintext is shown to the caller exactly once; only the sha256 hash is persisted in the `apiTokens` collection.
- Resolution: `resolveBearerToken(authorizationHeader)` looks up by `tokenHash` and rejects revoked rows.
- Middleware: `authenticateBearer` (`src/auth/bearerMiddleware.ts`) parses `Authorization: Bearer gtd_<…>` and sets `c.var.apiAuth = { userId, tokenId, scopes }`. Bumps `lastUsedTs` fire-and-forget. On failed auth, consumes from the IP-keyed anon rate-limit bucket so a flood of bad credentials cannot exhaust tokenHash lookups.
- Production token-mint UI lives at `Settings → Personal API tokens`. Cap of `PROD_TOKEN_CAP_PER_USER` (20) active tokens; dev's `POST /dev/api-tokens` has its own higher cap (50) — **the two caps are deliberately not a shared constant**.
- **Scopes** (`ApiTokenScope` in `types/entities.ts`): `items.capture|read|write`, `routines.read|write`, `people.read|write`, `contexts.read|write`, `reassign`, `reassign.accept`, `webhooks.manage`. Default-mint is `DEFAULT_API_TOKEN_SCOPES` = `[items.capture, items.read]`. Pre-scopes tokens are lazily backfilled on first authenticated use.

The brief-generate endpoint is dual-auth (`authenticateBearerOrSessionWith`, `auth/dualAuthMiddleware.ts`) — reached both by the SPA's cookie and by bearer callers.

> ⚠️ **Do not add an in-process token cache** in `apiTokens.ts` or `bearerMiddleware.ts` without
> also wiring an invalidation channel (SSE/Redis pub-sub). Revocation today goes straight to
> Mongo; the next request that authenticates re-reads the row, so `DELETE /account/tokens/:id`
> propagates within milliseconds. A cache without invalidation lets revoked tokens linger,
> and on multi-instance deploys the divergence is unbounded.

A user identified by Better Auth and a user identified by a bearer token resolve to the same `user.id` — both auth paths converge on Better Auth's UUIDs.

### CORS

Three per-router profiles in `src/auth/corsProfiles.ts`, applied per-route rather than globally — pick deliberately when mounting a new router:
- `strictCors()` — cookie-authenticated routes. Origin pinned to `clientUrl` in production, `credentials: true`.
- `publicCors()` — bearer-only `/v1/*`. `origin: '*'`, `credentials: false` (the bearer token is the auth gate).
- `dualAuthCors()` — credentialed `/v1` routes (brief generate). Origin pinned to `clientUrl`; a wildcard is illegal alongside credentials and would let a malicious origin ride the victim's `sameSite: 'none'` session cookie.

### Adding New Routes
1. Create a router in `src/routes/<feature>.ts`
2. Register it in `index.ts` with `.route('/feature', featureRouter)` plus the right CORS profile

Currently mounted:
- `/sync` — offline-first batch sync (the first-party client's only mutation surface — see "Sync Architecture"); `routes/syncReplica.ts` is mounted on the same prefix (the replica check: `/sync/digest`, `/sync/digest/rows`, `/sync/rows`, `/sync/digest/report`)
- `/v1` — public REST API (`routes/v1/`); bearer-auth, idempotent create + list/search + composites + reassign + batch. Documented in `../docs/PUBLIC_API.md`. Reuses `recordOperation` + SSE/web-push/GCal pushback so public-API writes flow through the same fan-out as `/sync`.
- `/v1/items/:id/brief/generate` — on-demand brief generation; mounted **before** the `/v1/*` catch-all so its `dualAuthCors` + logger win
- `/v1/webhooks` — outbound webhook subscriptions
- `/push` — web push subscriptions
- `/devices` — device-side session list (which accounts a device hosts) + device management
- `/maintenance` — session- or cron-authed repair/purge endpoints (op-log purge + dedup, GCal relink/heal, brief sweep)
- `/calendar` — Google Calendar OAuth + management + webhook receiver/renewal
- `/account/tokens` — personal API token mint/list/revoke UI backend
- `/mcp` + `/mcp-oauth` — remote MCP transport and its OAuth 2.1 authorization server
- `/mcp/private` — the same tools with `destructiveHint: false` on all of them, for any account that connects to it (unlisted, not restricted). The public `/mcp` is in Claude's connector directory, so its hints must stay accurate
- `/auth/*` — Better Auth handler. `routes/account.ts` is mounted on `/auth` **before** it (`GET /auth/user-status`, `DELETE /auth/me`) — Hono runs the first matching handler.
- `/export` — "Download my data" (cookie-authed JSON attachment)
- `/dev` — dev-only login/reset/token-mint, mounted only when `NODE_ENV !== 'production'`

**Mount order matters on `/v1`.** Hono's `.use('/v1/*', …)` is a catch-all; a sub-router needing its own CORS or auth profile must be mounted before it.

When adding a new route under `/v1/*`, mount `authenticateBearer` via `.use('*', authenticateBearer)` on the sub-router and read `c.var.apiAuth.userId` instead of `c.get('session').user.id`.

`DELETE /dev/reset` with `{ emails: [] }` scopes deletion to those users; **without a body it wipes the entire dev database.** The e2e helper `resetServerForEmails` always sends the scoped form.

## Environment Variables (`.env`)

Required to boot:

```
MONGO_DB_URL=
MONGO_DB_NAME=
GOOGLE_OAUTH_APP_CLIENT_ID=
GOOGLE_OAUTH_APP_CLIENT_SECRET=
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
BETTER_AUTH_URL=http://localhost:4000
BETTER_AUTH_SECRET=
CLIENT_URL=http://localhost:4173
PORT=4000
```

Every supported variable is declared with a doc comment in `src/env.d.ts` — that file is the inventory (calendar encryption + webhooks, `CRON_SECRET`, VAPID, `ANTHROPIC_API_KEY`, the `BRIEF_*` flags, the `MCP_OAUTH_*` settings). `README.md` § Environment Variables groups them for operators.

## TypeScript

**`noPropertyAccessFromIndexSignature`** — satisfy this rule via explicit property declarations in a `.d.ts` file, not bracket notation. For `process.env`, add the variable to `src/env.d.ts` and access it with dot notation (`process.env.MY_VAR`). See `src/env.d.ts` for the existing pattern.

## Key Types

Entity interfaces and their fields live in `src/types/entities.ts` and are documented in `../docs/DATA_MODEL.md`. The context/auth types worth knowing:

- `AuthVariables` (`src/types/authTypes.ts`) — Hono context variables `{ session: Session }` for typed `c.get('session')` on cookie-authenticated routes.
- `BearerVariables` (`src/auth/bearerMiddleware.ts`) — `{ apiAuth: { userId, tokenId, scopes } }` for typed `c.var.apiAuth` on bearer-authenticated routes.
- `Session` — inferred from Better Auth via `Auth['$Infer']['Session']`.

`ItemInterface.user` is a `string` UUID (Better Auth id, **not** `ObjectId`), and the owner field on `items` is `user` — not `userId`. Querying by `userId` silently returns 0 rows; verify the owner field per collection. `src/lib/userDataInventory.ts` is the authoritative owner-field list: **every new collection must be added there** (deletion + export policy) or declared not user-scoped, or `tests/userDataInventory.test.ts` fails. Better Auth rows (`user._id`, `session.userId`, `account.userId`) are a string|ObjectId mix — use `betterAuthIdFilter`.

Public-API-only item fields: `externalId` (caller dedupe key, sparse-unique on `(user, externalId)`) and `contentHash` (sha256 of `${title}\n${notes}` for 24h content-dedupe — internal, never returned via the public API).

## Public API conventions (`/v1/*`)

Mutation flow is intentionally identical to `/sync/push` so a single notification fan-out covers both:

1. Persist the entity (`itemsDAO.insertOne` / `replaceById`).
2. `recordOperation(userId, { ..., deviceId: 'api:<tokenId>' })` — server-originated op with the token's pseudo-device id, so other devices learn about the change on their next pull. The `api:` prefix distinguishes public-API writes from the existing `'server'` marker (calendar webhook, routine generator, brief writer) without polluting the real `deviceSyncState` table.
3. `notifyChange(op, tokenId)` — fans out to SSE (live tabs), web push (closed tabs), and GCal pushback (best-effort, fire-and-forget).

Idempotency:
- `externalId` provided → strict, enforced by sparse-unique partial index `(user, externalId)`. The `POST /v1/items` handler catches E11000 from concurrent inserts and returns the race-winner with `X-Idempotent-Replay: true`.
- `externalId` omitted → best-effort: 24h content-hash lookup. No unique index (one would block legitimate recurring captures). Documented in `../docs/PUBLIC_API.md`.

Public response shape:
- `presentItem` (`routes/v1/projections/item.ts`) is an **allowlist** projection — internal sync-anchor fields (`contentHash`, `lastPushedToGCalTs`, `lastSyncedFromGCalTs`, `lastSyncedNotes`) must never leak. When you add a new public field, extend `PUBLIC_FIELDS`; when you add a new internal field, do nothing — the allowlist hides it by default.

## Operations log

Op snapshot schemas in `src/schemas/operations/` must be a **strict superset** of the corresponding entity interface. A schema narrower than the interface 400s the whole `/sync/push` batch and permanently jams the originating client's push queue until the schema is widened.

Op identity is stamped at insert time, not at handler entry — a run-start timestamp makes late ops look stale and lets a pull cursor skip them.

**A row's `updatedTs` never goes backwards.** Devices drop a snapshot older than the row they hold and each op is delivered once, so a backwards stamp is a permanent divergence. Any server-side write to a synced row outside the LWW apply pipeline (calendar sync, pushback link stamps, cascades, merges, regeneration) goes through `lib/monotonicStamp.ts` — `writeStamped` / `writeManyStamped` — never a hand-written `$set: { updatedTs: now }` and never a `replaceById` of a row read earlier. They stamp `nextUpdatedTs(stored, clock)` inside the update itself, change only the fields named (use `rowChangeBetween(read, merged)` to derive them), never upsert, and return the stored row: **record the op from that row**, not from the snapshot you computed. The stamp is **strict** — `stored < clock ? clock : stored + 1 ms` — so no two server writes leave a row with the same `updatedTs` (the replica check compares `(id, updatedTs)`); a sync anchor that was level with the stored `updatedTs` (`LEVEL_ANCHOR_FIELDS`) moves with it unless the write sets it, or the row would read as a missed push.

**A change a device should see moves `updatedTs` and records an op; a server-only write does neither.** `lib/serverOnlyFields.ts` lists the fields devices and the replica check ignore (the Google sync anchors, `notesEditedTs`, `briefStale`, `contentHash`). `tests/syncedRowWrites.test.ts` is the inventory of every write to the seven synced collections: a new write site fails it until it is classified (`stamped`, `applied`, `wholeRowWithOp`, `serverOnly`, …), and a `serverOnly` site may only name listed fields. The scan is inverted: every mention of a DAO write method (or a raw collection write) in `src/` — called, bound, indexed by string, on any receiver expression — is a site unless its receiver is a plain name ending in a non-synced DAO, so a write through an alias, a lookup table or a helper cannot slip past; a receiver the scan cannot read fails the test. The two `unstampedReplicated` entries (the link heal and the legacy instance-id backfill, each recording an op at the unchanged `updatedTs`) are named exceptions, not a pattern to copy.

**The replica check reads `(user, updatedTs, _id)` and nothing else.** `routes/syncReplica.ts` serves the fingerprint (`GET /sync/digest`), the versions behind chosen buckets, the rows behind chosen ids, and takes the device's report; client half in `client/src/db/verifyReplica.ts`. Rules: every one of the seven synced DAOs declares `REPLICA_VERSION_INDEX` and a new synced collection must too (the digest query is hinted to it and `tests/replicaRows.test.ts` fails on a `FETCH`); row bodies leave through `rowForDevice` like every other device exit; the routes require `expectUserId` and never touch the pull cursor; `lib/replicaDigest.ts` is mirrored in the client and the two `replicaDigest.test.ts` files share their fixtures — change both or neither. A drift report is logged with ids and versions only (`logRedaction.test.ts` applies), as information until the device has first matched (at most 7 days from its first report), as an error afterwards and always for a repair that does not stick; because the fingerprint is `(id, updatedTs)`, a server write that changes replicated content without moving `updatedTs` is drift the check cannot see — which is why the two `unstampedReplicated` exceptions must not grow.

**Inbound Google notes compare against `notesEditedTs`, not `updatedTs`** (`lib/notesAnchor.ts`). The apply pipeline moves it when a pushed snapshot changes the notes (a client-sent value is ignored); stamped writes pin it to the pre-write `updatedTs` when absent; an owner move drops it (`lib/ownerMove.ts`: the row is new under its new owner); a row without it falls back to `updatedTs`. A value from outside is never kept: `stampSnapshot` drops it from every pushed, `/v1` and MCP snapshot before the apply decides its own. It never reaches a device — `rowForDevice` / `opForDevice` strip it on bootstrap, pull (the snapshot and the pre-detach row an op carries), the RSVP response and webhook payloads. A new exit for item or routine rows must strip it too. **Rollback floor:** the oldest build this one can be rolled back to is commit `20c280e`, which accepts the field in op schemas, drops it on every apply and every stamped write, and strips it at the same exits. Anything older has strict schemas that refuse the stored rows and op snapshots; going below the floor needs the `$unset` steps in `docs/plans/sync-convergence.md` § 7 first.

**The apply pipeline writes a row only as it read it.** `applyOpToStoredRow` (`lib/applyOpToStoredRow.ts`) reads the stored row once per attempt, runs every pre-apply step on that read (delete and calendar-detach hydration, `carryForwardOntoItemOp`, the LWW decision), then replaces the row with a compare-and-set (`replaceWhere`, never an upsert) on `updatedTs` plus the server-written fields that change without a stamp (`ITEM_UNSTAMPED_FIELDS`: the Google link, the sync anchors, `rank`, `status`). A miss means another writer got in between — a pushback link stamp, a calendar sync, another push — and the op is re-read, carried forward and re-decided, at most `APPLY_ATTEMPTS` times, then the push fails for the client to retry. A create of a missing row is an `insertOne`: an id another account holds ends as `skipped_duplicate_key` (quarantined `entity_conflict`), never a takeover and never a raw E11000. A new server-written field that changes without moving `updatedTs` joins `ITEM_UNSTAMPED_FIELDS`, or the apply can overwrite it unseen.

**Ops for one row are applied in batch order.** `applyAndPublishOperations` groups a batch by `(entityType, entityId)`: rows in parallel, a row's ops one after another, each seeing the row its predecessor stored. The op log is inserted after the apply, with identities stamped in batch order, so a pull replays a row's ops in the order they were applied. Do not hand same-row ops to anything that runs them concurrently. The Google leg keeps that order too: `notifyChange` / `notifyChanges` queue each op's `maybePushToGCal` on a per-row `KeyedMutex`, taken synchronously and before the awaited web push, so a row's pushes reach Google one at a time in apply order (two quick requests included) while other rows proceed. The SyncIssues Retry calls `maybePushToGCal` directly and is not queued.

**A batch that fails part-way still publishes what settled.** When one row's apply throws, `applyAndPublishOperations` logs the settled ops, runs their fan-out (SSE, web push, Google pushback, webhooks) and reference cascades, and only then rethrows. The client re-pushes the whole batch, but a re-pushed delete finds no row — no Google link to remove, nothing to cascade from — so the first attempt is the only chance. RSVP replays are the exception: they wait for the retry, because replaying twice can notify the organizer twice. An RSVP that changed the item (online or replayed, and the revert after a failed replay) records an `update` op from the stored row (`publishRsvpWrite`), with the Google pushback and the webhook fan-out suppressed (`suppressWebhooks`: the op republishes the row, it is not an `item.completed`).

An op is never deleted or re-inserted to change its sync-issue state: `clearOpFailure` (`lib/opFailure.ts`) unsets the markers in place, and a Retry whose replay throws puts them back (`restoreOpFailure`) so the issue stays visible and retryable. Removing an op takes a change away from every device that has not pulled it yet.

## The commit door (`lib/commitEntityChanges.ts`)

No writer uses it yet (docs/plans/sync-convergence.md, Phase 2 step 4 moves them); these rules hold from the first one that does.

- **`change` is pure and decides from the row it is given.** It runs again on a conflict and on a run that ran out of time, and again on the caller's own retry after an unknown outcome — a replay must come out `'unchanged'`.
- **Nothing external inside, nothing external on doubt.** Google calls, SSE, web push and webhooks come after the commit, from the returned ops. On `TransactionOutcomeUnknownError` none of them runs, no cursor or sync token is advanced, and the request answers 503; the rule per kind of caller is in the plan (§ Steps 1 to 3 as built).
- **Pass the time on.** Every Mongo operation inside the transaction takes `inRun(transaction)` — the session and what the run has left as `timeoutMS`. An operation without it can stall the account's queue and commit ops later than the pull holdback (`lib/pullHoldback.ts`); the limits in `lib/transactionRetry.ts` are set against that number, so change them together. A `timeoutMS` of zero or less means *no limit* to the driver: never pass one computed without checking it is at least 1.
- **`AccountDeletedError` is an expected outcome**, not a failure: answer it like a missing account and do not error-log it. Anything that deletes an account's rows outside the door calls `closeAccountToCommits` after recording the deletion and before its last sweep — bounded (`timeoutMS`), and going on with the sweep when it fails. The commit that creates an account's counter reads `deletedUsers`: keep that read, or a closed account's rows can still be changed until the sweep.
- **`$unionWith` does not run in a transaction;** the door's one cross-collection read is a `$lookup` from `$documents`.

## Calendar pushback

Endpoint tables, the status→Google-effect matrix and the escalation state machine live in [`README.md`](README.md) § Calendar Integration. Rules to keep when touching `src/lib/calendarPushback.ts` or the inbound exception pipeline in `src/routes/calendar.ts`:

- **A queued push must not hang, and a timer around it is not the fix.** The queued pushes build their provider with `buildQueuedPushProvider`, which gives the HTTP client a 20 s request timeout (`GCAL_PUSH_REQUEST_TIMEOUT_MS`, on the auth client's transport so the token refresh is covered): the client aborts the request and the push fails as a retryable `transient_exhausted` issue. Do not wrap a push in `withTimeout` instead — that frees the row's queue while the request is still running, and the old edit can land after the next one. Every other Google call (sync runs, Retry, RSVP replay) is still unbounded.
- A create that collides with its own deterministic id (409) relinks the event an earlier attempt left on Google, and then pushes the row's **current** state (`bringRelinkedEventUpToDate`): that event holds what the row said at the first attempt, and the refused insert delivered nothing. The relink stamps both anchors at the row's `updatedTs` as read (`anchorsOfLinkStamp`), below the stamp it writes, so a catch-up push that fails leaves a missed push for Retry and the sweep, and the inbound sync does not take the older event as news. Items only — the routine create path relinks without a catch-up.
- `maybePushToGCal` is fire-and-forget from `lib/notifyChange.ts`. Every branch of `handleItemPush` / `handleRoutinePush` is wrapped by `captureFailedOutcome`; a provider error must end as `markOpFailed(opId, reason, detail)` (`lib/opFailure.ts`, reason from `lib/gcalErrorCategorization.ts`). A branch that returns `undefined` on a condition it cannot satisfy is a **silent drop** — the user gets no SyncIssuesPanel row and nothing retries. `resolvePushContext` does exactly this for a `suspended`/`revoked` integration: it logs `skipping <status> integration` and returns `null`, and every caller returns `undefined` without marking the op.
- The apply replaces the whole document, and a client that has not pulled a server-written field yet sends a snapshot without it — so server-owned item fields survive client snapshots only because `carryForwardOntoItemOp` (`lib/itemCarryForward.ts`) carries them forward: the calendar link + sync anchors through `carryForwardCalendarLink` (`lib/calendarLinkCarryForward.ts`, status-gated, mirrored by `client/src/db/calendarLinkMerge.ts`) and the priority `rank` through `RANK_CARRIED_FIELDS` (`lib/rankCarryForward.ts`, every status, mirrored by `client/src/db/rankMerge.ts`). A new server-written item field that must not be erased by the next client edit joins whichever list matches its gating **and** that list's client mirror. The inverse case — a server path that builds snapshots from the stored rows and omits one of those fields on purpose (the routine pause freeing `calendarInstanceEventId`) — passes `skipCalendarLinkCarryForward: true` to the apply pipeline, or the hydrator restores the field. Pushback reads `op.snapshot` after that hydration, so it sees the merged row; a push that records an op server-side (the link stamp, the mid-flight follow-up) must return it from `maybePushToGCal` so `notifyChange` fans it out to every device (`tryHealStaleLink`'s heal op predates this rule and is not yet routed). After a create, `pushStateReachedDuringCreate` re-pushes a row that moved on while `events.insert` was in flight — keep it, or a done op in that window leaves Google unmarked with no SyncIssues row.
- Never patch or delete a series **master** from an item push — reroute to a single-instance override. Instance pushes pass `instanceEventId: item.calendarInstanceEventId`; the date-window `events.instances` fallback exists only for legacy rows without one.
- Done keeps the event (`applyDoneMarker` + `DONE_COLOR_ID` in `lib/doneMarker.ts`); trash deletes/cancels. Item creates and updates (standalone and instance overrides) take `sendUpdates` from `op.gcalMeta` (default `'none'`); instance cancellations always send `'none'`, standalone deletes send no `sendUpdates` parameter at all, sweep re-pushes hard-code `'none'`, and routine-series pushes never read `gcalMeta`.
- `pushRoutineInstanceOverride` always sends `timeStart`/`timeEnd`. Re-pushing a stale row (e.g. from a sweep) moves the Google occurrence back — only send times when the row was locally moved.
- The missed-push sweep (`runMissedPushSweep`) runs **only** inside `POST /calendar/integrations/:id/sync` (which the client calls after every full sync, not just from "Sync now"; background calls are skipped within 5 minutes of a run), after the inbound pass, fenced by `before: <inbound start>`. Candidates must satisfy `isMissedPush` (an anchor is required — an anchor-less row gives no evidence of which side is newer). Every successful push must stamp `lastPushedToGCalTs` or the row re-runs on every sync. Instance pushes also stamp on a 404 because `patchInstanceById` swallows it; a standalone `updateEvent` 404 throws, lands as `failed`, is not stamped, and the row is re-pushed on every sweep.
- Inbound exception targeting (`resolveExceptionTarget`) matches `status: 'calendar'` rows only, in all three tiers, so a Google move or cancellation of an already-`done` occurrence is ignored: the move (unless dated before today, which `isExceptionBeforeToday` drops earlier) falls through to `createItemForOrphanedException`, whose insert collides with the presence-partial `(user, calendarInstanceEventId)` index held by the done row; when that row belongs to the **same** routine the handler bails, when it belongs to a different routine (split successor, re-import) `isDemotableDeadTwin` strips its instance id and a new live row is inserted. The cancellation's `trashItemsAndRecordOps` finds zero ids. Tiers 2/3 are date/instant heuristics and must never claim a done row; only tier 1 (instance id) is a safe key for one.
