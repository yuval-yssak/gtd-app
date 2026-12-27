# Done — API Server

Backend for **Done**, a productivity app built around the [Getting Things Done](https://gettingthingsdone.com/) method. Built with **Hono**, **MongoDB**, and **TypeScript**.

## Quick Start

```bash
cp .env.example .env   # fill in required values (see Environment Variables below)
npm install
npm run dev            # starts on http://localhost:4000 with hot reload
```

Or with Docker:

```bash
docker compose up      # MongoDB on :27017 (a single-node replica set), API on :4000
```

MongoDB must be a **replica set**, locally too: synced rows are going to be committed in transactions (§ The commit door), which a standalone `mongod` refuses. For tests and e2e, `../scripts/start-test-mongo.sh` starts a single-node one in the `gtd-test-mongo` container; both suites check for it before they start and name the fix.

## Commands

```bash
npm run dev          # tsx watch — hot reload on port 4000
npm run build        # tsrs -p tsconfig.build.json → build/ (tests left out)
npm start            # node build/index.js (production)
npm test             # run Vitest tests
npm run lint         # Biome lint check
npm run lint:fix     # auto-fix lint + format
npm run typecheck    # tsrs --noEmit — source and src/tests
```

## Architecture

### Request Lifecycle

1. `index.ts` calls `loadDataAccess()` — connects MongoDB, initializes all DAOs, creates the Better Auth instance
2. Hono app is built in `index.ts` (no separate `app.ts`), routes registered
3. `@hono/node-server` starts listening on `PORT` (default 4000)

### Directory Layout

```
src/
├── index.ts                       # Hono app, route registration, server start
├── config.ts                      # Centralized config (MongoDB, client URL)
├── env.d.ts                       # Environment variable type declarations
├── auth/
│   ├── betterAuth.ts              # Better Auth OAuth config (Google + GitHub)
│   ├── middleware.ts              # authenticateRequest — session → Hono context
│   ├── apiTokens.ts               # Public-API token issuance + bearer resolver (sha256 storage)
│   ├── bearerMiddleware.ts        # authenticateBearer — Authorization: Bearer gtd_… → c.var.apiAuth
│   └── constants.ts               # Cookie name constant
├── routes/
│   ├── sync.ts                    # Sync endpoints (bootstrap, push, pull, SSE)
│   ├── v1/                        # Public REST API — split per entity (items, people, work-contexts) + projections
│   ├── push.ts                    # Web Push subscription management
│   ├── calendar.ts                # Google Calendar OAuth + management
│   └── devLogin.ts                # Dev-only login + token mint (non-production)
├── dataAccess/
│   ├── abstractDAO.ts             # Generic MongoDB wrapper (CRUD, bulk, aggregation)
│   ├── itemsDAO.ts                # Items collection (incl. externalId / contentHash indexes)
│   ├── operationsDAO.ts           # Sync operation log
│   ├── apiTokensDAO.ts            # Personal API tokens (hashed plaintext)
│   ├── routinesDAO.ts             # Recurring task templates
│   ├── peopleDAO.ts               # Contacts
│   ├── workContextsDAO.ts         # Context tags
│   ├── deviceSyncStateDAO.ts      # Per-device sync cursors
│   ├── userSyncStateDAO.ts        # Per-account revision counter (commit door)
│   ├── entityTombstonesDAO.ts     # What the commit door removed, and at which revision
│   ├── pushSubscriptionsDAO.ts    # Web Push endpoints
│   ├── calendarIntegrationsDAO.ts # OAuth tokens (encrypted at rest)
│   └── calendarSyncConfigsDAO.ts  # Per-calendar sync state + webhooks
├── calendarProviders/
│   ├── CalendarProvider.ts        # Provider interface
│   └── GoogleCalendarProvider.ts  # Google Calendar API implementation
├── lib/
│   ├── sseConnections.ts          # In-memory SSE connection registry
│   ├── webPush.ts                 # Web Push notification sender
│   ├── operationHelpers.ts        # Operation recording utilities
│   ├── calendarPushback.ts        # Push app changes to Google Calendar
│   ├── tokenEncryption.ts         # AES-256-GCM encryption for OAuth tokens
│   └── typeUtils.ts               # Utility type guards
├── types/
│   ├── entities.ts                # Core entity interfaces (Item, Routine, etc.)
│   └── authTypes.ts               # Hono context types for auth
├── loaders/
│   └── mainLoader.ts              # MongoDB connection + DAO initialization
└── tests/
    ├── sync.test.ts               # Sync endpoint tests
    ├── auth.test.ts               # Authentication tests
    ├── calendar.test.ts           # Calendar integration tests
    ├── tokenEncryption.test.ts    # Encryption tests
    ├── v1Items.test.ts            # Public /v1 API tests (bearer auth, dedupe, pagination, complete)
    └── helpers.ts                 # Test utilities (oauthLogin, authenticatedRequest)
```

## API Endpoints

### Operational

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/health` | No | `200 { status: 'ok' }` while a 2 s-bounded Mongo `ping` succeeds, else `503 { status: 'unavailable' }` — the Cloud Run startup probe target (`deploy-api.yml`) and what an uptime check should hit |
| `GET` | `/version` | No | `{ commitHash }` of the running build — process-up only, says nothing about the database |

### Auth (Better Auth)

| Method | Path | Description |
|--------|------|-------------|
| `*` | `/auth/*` | All OAuth flows handled by Better Auth (Google, GitHub) |

### Account lifecycle (`routes/account.ts`)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/auth/user-status?userId=<id>` | No (IP rate-limited, 120/min) | `{ status: 'active' }`, `{ status: 'deleted', deletedAt }` (from the permanent `deletedUsers` tombstone) or `{ status: 'unknown' }`. Unauthenticated so a device whose session expired while offline can still learn its account is gone; the client treats any non-200 as `unknown` (fail-open). |
| `DELETE` | `/auth/me?expectedUserId=<id>` | Yes | Self-service deletion via `lib/deleteUserCompletely.ts`: stops GCal webhook channels, revokes the Google grants, hard-deletes every collection in `lib/userDataInventory.ts`, writes the tombstone, deletes the `user` row last, sends SSE `account-deleted` and closes the user's streams. `expectedUserId` is required (400 without it) and answers `409 session_mismatch` when the cookie's session is a different account (multi-account cookie/IDB drift). Sessions and tokens are cut first, in-flight calendar syncs are drained, and a second sweep catches rows written into the gap; a device shared with another account keeps its push subscription. |
| `GET` | `/export?expectedUserId=<id>` | Yes | "Download my data": JSON attachment built from the same inventory — tokens, hashes, push keys and webhook secrets stripped; `operations` listed under `omitted` with the reason. Same required `expectedUserId` guard. |

The admin equivalent is `npx tsx --env-file=.env src/scripts/deleteUser.ts --email <addr> [--dry-run] [--yes]` (see Scripts).

### Sync

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/sync/bootstrap?expectUserId=<user id>` | Yes | Full snapshot of all entities for new/re-syncing devices (`expectUserId` is required: 400 without it, 412 on a session for another account) |
| `GET` | `/sync/pull?expectUserId=<user id>&since=<ISO>&sinceId=<id>&deviceId=<UUID>&limit=<n>` | Yes | Incremental — operations after the `(ts, _id)` cursor; with `limit`, one page plus `hasMore` |
| `POST` | `/sync/push` | Yes | Client pushes `{ deviceId, ops[] }` — last-write-wins. Answers `{ ok: true, restamped }`: the rows stored under another `updatedTs` than the one pushed |
| `GET` | `/sync/digest?expectUserId=<user id>&deviceId=<UUID>&types=<csv>&localDigest=<16 hex>` | Yes | The replica check's fingerprint: 256 bucket hashes over `(type, id, updatedTs)` of the account's rows of the named types, an overall `digest`, `rowCount`, the `types` the server serves, and `matched` (the device's own digest equalled it — the server then stamps the device row `lastVerifiedTs`). Reads the `(user, updatedTs, _id)` index only |
| `POST` | `/sync/digest/rows` | Yes | `{ expectUserId, types, buckets[≤64] }` → `{ rows: [{ entityType, entityId, version }] }` for those buckets |
| `POST` | `/sync/rows` | Yes | `{ expectUserId, refs[≤200] }` → `{ rows: [{ entityType, row }], absent }`. Rows leave through `rowForDevice`, as on pull and bootstrap |
| `POST` | `/sync/digest/report` | Yes | `{ expectUserId, deviceId, outcome: matched\|healed\|unresolved\|blocked, rows[≤200], rowsOmitted, rowsNotCompared?, oldestUnsentAt? }` — what a device's check found and repaired. Logged as one `[sync-drift]` JSON line with ids and versions only; stamps the device row (`lastVerifiedTs` unless `unresolved`, `blocked`, or `healed` with `rowsNotCompared > 0`; `rowsRepaired`, `lastRepairTs`) |
| `GET` | `/sync/events` | Yes | SSE stream — real-time change notifications |
| `GET` | `/sync/config` | No | Returns `{ vapidPublicKey }` for Web Push |
| `GET` | `/sync/issues` | Yes | Ops whose GCal side-effect failed (`syncFailed`), with entity title + `failureReason` — backs the SyncIssuesPanel. Each row names its snapshot's `updatedTs` (`snapshotUpdatedTs`, absent for a snapshot-less op); the panel shows ops that agree on entity, op type, reason and that value as one row (one push received twice), and its Retry / Dismiss call the endpoints below for each of them |
| `POST` | `/sync/issues/:opId/retry` | Yes | Clears the op's failure markers (which also claims the retry — a concurrent second retry gets 400), awaits the re-fired pushback (`maybePushToGCal`, or `replayRsvpOp` for `rsvp` ops), and answers `{ ok: false, failureReason }` when the retry re-marked it `syncFailed`. The op row is never deleted, copied or moved in the log |
| `POST` | `/sync/issues/:opId/dismiss` | Yes | Clears the op's failure markers (owner-scoped) so it leaves the list; nothing is retried. The op stays in the log — devices that have not pulled it yet still need it — and a quarantined op keeps `notApplied`, so it stays out of every pull. 404 when the op is not a current issue |

### Web Push

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/push/subscribe` | Yes | Register push subscription `{ deviceId, endpoint, keys }` |
| `DELETE` | `/push/subscribe` | Yes | Unregister push subscription `{ deviceId }` |

### Calendar

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/calendar/integrations` | Yes | List user's calendar integrations (tokens redacted) |
| `GET` | `/calendar/auth/google` | Yes | Start Google OAuth flow (HMAC-signed state) |
| `GET` | `/calendar/auth/google/callback` | No | OAuth callback — exchanges code for tokens |
| `PATCH` | `/calendar/integrations/:id` | Yes | Update integration (e.g. change target calendar) |
| `DELETE` | `/calendar/integrations/:id?action=...` | Yes | Unlink integration (`keepEvents`, `deleteEvents`, `deleteAll`) |
| `POST` | `/calendar/integrations/:id/sync` | Yes | Inbound pull per enabled calendar → outbound backfill of never-linked entities → missed-push sweep (see below). Called by the client for every integration after each full sync, and by the Settings "Sync now" button. Concurrent requests share runs, and `trigger=background` is skipped (`{ ok, skipped: 'recently_synced' }`) within 5 minutes of the last successful run (`lib/sharedRuns.ts`). `410` when the integration is `revoked` |

Repair endpoints for calendar state (`/maintenance/relink-calendar-markers`, `heal-duplicate-calendar-items`, `heal-stuck-gcal-routines`, `heal-split-successor-routines`, `sync-doctor`) live in `src/routes/maintenance.ts`; the Settings "Repair sync" button calls the relink one. Besides `lastKnown*` markers, the repair also covers `done` items orphaned by the pre-carry-forward link loss (`relinkOrphanedDoneItems`): for each recent, timed, never-linked, non-routine done row it asks Google for the deterministic event id (`buildDeterministicGCalId(itemId, integrationId)`), relinks a live hit (unless another row already owns the event), records the op and pushes the ✓ marker — a failed ✓ is marked on that op for Retry; result field `relinkedDoneItems`. On a full sync it runs **before** the event import, scoped to the calendar being synced, so the import updates the relinked done row instead of creating a second open item for the same event. Candidates are also floored at the integration's `createdTs` — a fresh connect or reconnect mints a new integration id, so nothing older can carry its deterministic event id and probing it would be wasted Google calls on the onboarding sync. `calendar` rows re-link through the outbound backfill's 409 path instead, and trash rows are left alone.

### Public API (`/v1/*`)

External integrations and the local MCP server. All endpoints take `Authorization: Bearer gtd_<token>`. Full contract: [`docs/PUBLIC_API.md`](../docs/PUBLIC_API.md).

| Method | Path | Scope |
|--------|------|-------|
| `POST` | `/v1/items` | `items.capture` |
| `POST` | `/v1/items/bulk` | `items.capture` |
| `GET` | `/v1/items` | `items.read` |
| `GET` | `/v1/items/:id` | `items.read` |
| `PATCH` | `/v1/items/:id` | `items.write` |
| `POST` | `/v1/items/:id/complete` | `items.write` |
| `POST/GET/PATCH/DELETE` | `/v1/routines[…]` | `routines.read` / `routines.write` |
| `POST` | `/v1/routines/:id/{pause,resume,split}` | `routines.write` |
| `POST/GET/PATCH/DELETE` | `/v1/people[…]` | `people.read` / `people.write` |
| `POST/GET/PATCH/DELETE` | `/v1/work-contexts[…]` | `contexts.read` / `contexts.write` |
| `POST` | `/v1/reassign` | `reassign` (caller) + `reassign.accept` (recipient via `X-Reassign-Recipient-Token`) |
| `POST` | `/v1/operations/batch` | every scope required by any op in the batch |
| `POST/GET/DELETE` | `/v1/webhooks[…]` | `webhooks.manage` |
| `GET` | `/v1/me` | any minted scope |

Public-API mutations record an `OperationInterface` with `deviceId="api:<tokenId>"` and reuse the same SSE / web-push / GCal pushback / webhook pipeline as `/sync/push` — first-party clients see public-API writes live without any extra wiring. `/v1/reassign` is the bearer-token analog of the in-app device-multi-session check: the caller's `reassign`-scoped token signs the request and the recipient's `reassign.accept`-scoped token rides along in `X-Reassign-Recipient-Token`. Without both, the route refuses.

#### Local MCP server

`mcp-server/` exposes the entire `/v1` surface as MCP tools (`done_capture`, `done_list_items`, `done_reassign`, …) for use from Claude Desktop / Claude Code. It supports multiple accounts in one session via numbered env vars:

```jsonc
{
  "mcpServers": {
    "gtd": {
      "command": "node",
      "args": ["/path/to/gtd/mcp-server/dist/index.js"],
      "env": {
        "GTD_API_BASE": "http://localhost:4000",
        "GTD_API_TOKEN": "gtd_…",      // default account
        "GTD_API_TOKEN_WORK": "gtd_…"  // addressable as account="work"
      }
    }
  }
}
```

See [`mcp-server/README.md`](../mcp-server/README.md) for tool inventory and the cross-account `done_reassign` worked example.

### Dev (non-production only)

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/dev/login` | Upserts user by email, returns session cookie |
| `POST` | `/dev/api-tokens` | Mint an API token for the logged-in user (returns plaintext once). Capped at 50/user. |
| `DELETE` | `/dev/reset` | Wipes all collections (test cleanup) |
| `POST` | `/dev/delete-user` | `{ email }` → runs `deleteUserCompletely` — the e2e suite's stand-in for an admin running `scripts/deleteUser.ts` |

## Authentication

Two parallel auth modes share the same user identity space.

### Better Auth (cookie sessions) — first-party client

- **Providers:** Google and GitHub. Accounts with the same email are automatically linked to one user.
- **Session:** Stored in MongoDB (`session` collection). HTTP-only cookie `better-auth.session_token`.
- **Middleware:** `authenticateRequest` calls `auth.api.getSession()`, attaches session to the Hono context.
- **User ID:** Access via `c.get('session').user.id` — a UUID string (not ObjectId).
- **Collections managed by Better Auth:** `user`, `session`, `account`, `verification`.
- **Sign-in tokens encrypted at rest:** `account.encryptOAuthTokens` is on (`auth/betterAuth.ts`), so the Google/GitHub `accessToken` + `refreshToken` on `account` rows are ciphertext keyed by `BETTER_AUTH_SECRET`. Better Auth reads mixed rows, so rows written before the flag stay valid; `scripts/encryptBetterAuthTokens.ts` converts them. `idToken` (the OpenID profile JWT) is NOT covered by Better Auth 1.5.6 and stays plaintext. **Rotating `BETTER_AUTH_SECRET` therefore invalidates every stored sign-in token as well as every session** — users sign in again; nothing else breaks.

In production, cookies are `Secure` with `SameSite=none` for cross-domain API access.

### Bearer tokens (`gtd_<random>`) — public `/v1/*` API

- **Issuance:** `issueApiToken(userId, label)` in `src/auth/apiTokens.ts`. The plaintext is returned once and never stored — only its sha256 hash lives in the `apiTokens` collection.
- **Resolution:** `resolveBearerToken(authorizationHeader)` looks up by `tokenHash`, rejects revoked rows.
- **Middleware:** `authenticateBearer` (`src/auth/bearerMiddleware.ts`) parses `Authorization: Bearer gtd_<…>` and sets `c.var.apiAuth = { userId, tokenId }`. Bumps `lastUsedTs` fire-and-forget.
- **Token mint:** `POST /dev/api-tokens` is the only mint route today. A production-safe `POST /account/tokens` plus a settings-page UI is tracked in [issue #19](https://github.com/yuval-yssak/gtd-app/issues/19); without it, staging and production are deployed-but-inert (every `/v1/*` call returns 401).

A bearer-authenticated request and a cookie-authenticated request resolve to the same `user.id`. The two modes do not coexist on a single endpoint — `/v1/*` is bearer-only; everything else is cookie-only.

## Sync Architecture

The sync system uses three channels to keep all devices up to date:

### 1. Operations Log (conflict-free merge)

Every mutation to any entity is recorded as an `OperationInterface` document storing a **full entity snapshot** (not a diff). Conflict resolution is last-write-wins by `updatedTs`.

**Client push flow:**
1. Client sends `{ deviceId, ops[] }` to `POST /sync/push`
2. Server applies each op: compares incoming `updatedTs` vs current DB state. Ops for different rows run in parallel; ops for the **same** row run one after another in batch order, each against the row its predecessor stored, and their Google Calendar pushes go out in that order, one at a time per row
3. If incoming is newer (or level) → write the entity + record the operation. The write is conditional on the row the decision was made from (`lib/applyOpToStoredRow.ts`): a create inserts, an update replaces only while the row is unchanged since the read, and when another writer got in between (a calendar link stamp, a sync run, another push) the op is re-read and re-decided — a server-written field is never overwritten unseen and `updatedTs` never moves backwards. An update never creates a row, and an id owned by another account is never taken over (`skipped_duplicate_key`)
4. Notifies other devices via SSE + Web Push
5. Answers `{ ok: true, restamped: [{ entityType, entityId, pushedUpdatedTs, updatedTs }] }` — one entry per row whose pushed `updatedTs` was ahead of the server's clock and was clamped (`lib/restampedRows.ts`). Only applied ops are named, and a row deleted later in the same batch is left out. The pushing device adopts the stored value; without that, a device with a fast clock keeps a future timestamp and rejects later edits from other devices. The field is additive — older clients ignore it.

**Client pull flow:**
1. Client calls `GET /sync/pull?since=<ts>&sinceId=<id>&limit=<n>` with its compound cursor
2. Server returns up to `limit` operations after `(since, sinceId)` in `(ts, _id)` order (capped at `PULL_PAGE_MAX`, `lib/pullPaging.ts`), the next cursor (`serverTs`/`serverId`) and `hasMore`
3. Client applies the page locally (last-write-wins), stores the cursor, and repeats while `hasMore`

Without `limit` (clients built before paging) the route returns every op since the cursor in one response and omits `hasMore`. The next cursor never enters the holdback window. A page cut off inside that window carries every remaining op in the window (so `limit` is a soft cap there — the window holds a few seconds of writes), holds the cursor back and ends paging (`hasMore: false`); its fresh ops are re-delivered by the next pull. Acknowledged ops are purged once per catch-up, on its last page.

`/sync/pull` and `/sync/bootstrap` also take `expectUserId` — the account the client is syncing. `/sync/pull` serves that account whenever it is signed in on the device (its multi-session cookie is present, `lib/deviceAccount.ts`), whichever account the active cookie points at; so do `GET /calendar/integrations` and `POST /calendar/integrations/:id/sync`. When the account is not signed in here — or, for `/sync/bootstrap`, is not the active one — the route answers `412 { error: 'session_user_mismatch' }` before reading or writing any sync data; the client retries on its next pass. `expectUserId` is **required** on `/sync/pull` and `/sync/bootstrap`: a missing or empty value is a `400 { error: 'expectUserId is required' }`, answered before any sync read, device-row write or acknowledgement — a request that names no account would be served as whichever account the cookie points at. Every client since 9a3767c sends it (30 days of production logs, 2026-11-26 to 2026-12-26, show no request without it). `/sync/events` and the calendar routes still fall back to the active session when it is absent.

### 1b. The replica check (verify and heal)

Pull delivers the history a device has not seen; nothing in it can show that a device *differs* from the server after the history was delivered (an op applied wrongly, a row lost locally, a server write that recorded no op). The replica check closes that: the device computes a fingerprint of `(type, id, updatedTs)` for every row it holds of one account and asks `GET /sync/digest` for the server's. Equal means verified — one request. Otherwise it narrows to the differing buckets (`POST /sync/digest/rows`), pulls, looks again, and repairs only what differed identically in both looks by fetching the server's rows (`POST /sync/rows`); then it reports (`POST /sync/digest/report`). Client side: `client/src/db/verifyReplica.ts`; design and races: `docs/plans/sync-convergence.md` § 5 Phase 1.

- All four routes require `expectUserId` (400 without, 412 for an account not signed in on the device), exactly like pull. None reads or moves the pull cursor.
- Inputs are bounded before they are read: 256 KB body limit (413), ≤ 32 type names, ≤ 64 buckets, ≤ 200 row refs, ≤ 200 report rows, `deviceId` ≤ 128 characters (query and body alike).
- The fingerprint code is duplicated in `src/lib/replicaDigest.ts` and `client/src/lib/replicaDigest.ts`; the two `replicaDigest.test.ts` files pin the same literal fixtures, so a change to one side fails the other.
- **Reading the log.** A report with differences is ONE log entry: a single line of JSON carrying its own `severity` (like `lib/v1Logger.ts`), `message` starting `[sync-drift]`, then account, device, build, counts per kind, `repaired`, `rowsNotCompared`, and up to 200 `(type, id, versions)` — never content. The line is kept under 64 KB (Cloud Logging caps an entry at 256 KB); rows that would not fit are counted in `rowsNotLogged`. Severity: `INFO` while the device has **never matched** (no `lastVerifiedTs`) and its first report is under 7 days old — it is clearing drift from before the check existed — and for a device the server has no row for; `ERROR` otherwise: real drift after the device was level, or a device that cannot get level. A `notSticking` row (the same row repaired three times in 24 hours) is always an error.
- **Flood limit.** One logged drift report a minute per device (`lastDriftLogTs`, claimed atomically). A report inside the minute is still answered 200 and its repairs counted, but not logged; `driftReportsNotLogged` counts them and the next logged line reports the number as `reportsNotLogged`. A report holding a `notSticking` row competes for its own line (`lastNotStickingLogTs`, same interval), so it is logged even when an ordinary report was logged a moment earlier. The logged report takes exactly the number it printed off the counter instead of writing zero, so reports arriving together are all counted. A match stamped by `GET /sync/digest` does not start the minute. A device **without a row** cannot be limited this way (there is nowhere to keep the claim), so its entry carries the counts and no rows (`rowsNotLogged` = all of them): a made-up `deviceId` writes a few hundred bytes per request, not 64 KB.
- **`blocked`.** A device whose unsent changes are a day old and were refused by the server (a 4xx other than 401 — not offline, not a 5xx) cannot be checked and says so; logged as an error once a day per device (`lastBlockedReportTs`), with `oldestUnsentAt` (an ISO datetime, 400 otherwise). Nothing is stamped but `lastBlockedReportTs` — not `lastCheckReportTs`, not `firstCheckReportTs`: nothing was compared. From a device without a row it is information.
- A build that does not know the routes never calls them; a client against a server without them gets 404 and makes no "verified" claim beyond "a pull landed".

### 1c. The commit door (transactions; no writer uses it yet)

`lib/commitEntityChanges.ts` is the one function every write to a synced row is going to pass through (docs/plans/sync-convergence.md §4.1; Phase 2 moves the writers once the speed test below has passed on staging). `commitEntityChanges(userId, origin, changes)` runs **one MongoDB transaction** that reads the rows, applies each caller-supplied pure `change` to the row as it is, and commits together: the rows, the account's revision counter (`userSyncState.head`), a tombstone per removed row (`entityTombstones`), and one op per change. The door assigns `rev` (one number of the counter per change), `updatedTs` (strictly past the stored one, by the rule of `lib/monotonicStamp.ts`) and the op; `'unchanged'` commits nothing. `commitOwnerMove` does the same over two accounts.

- **Round trips:** read, counter, row write, op insert, commit — five for one row and five for two hundred rows of one collection. A commit that names a row the account does not hold (a create) makes one more read, which fetches that row's tombstone and the account's `deletedUsers` row together, and so does the commit that creates the account's counter (its first); at most nine when a batch creates, changes and deletes at once. Pinned by `tests/commitEntityChanges.test.ts`.
- **A row that comes back** after a delete (or after a move away) is stamped past the `updatedTs` it last had — the tombstone keeps it as `lastUpdatedTs` — so a device still holding the old row takes the new one for newer.
- **Time.** Ops are stamped inside the transaction and become visible at the commit, and the pull skips for good what appears more than `CURSOR_HOLDBACK_SECONDS` (5 s, `lib/pullHoldback.ts`) behind its cursor. So one run of a transaction may take 2 s (every operation carries what is left as its driver timeout; a run past it is aborted and run again with new stamps, never committed), no commit is sent or re-sent more than 4 s after its run began, and a call gives up after 10 s — the account's queue is free again then, whatever the connection did. A commit that still came back later than the holdback, or whose result stayed unknown, is logged as an error with the op ids (`[commit] … later than the pull holdback`, `[commit] the result of a commit is unknown`): devices that pulled in between have skipped those ops, and get the rows from the replica check instead.
- **Deleted accounts.** A commit that adds a row reads `deletedUsers` in its transaction and is refused with `AccountDeletedError` once the deletion is recorded. A commit already past that read is stopped by `closeAccountToCommits`, which `deleteUserCompletely` calls after writing the tombstone and before its last sweep: it writes the account's counter, which conflicts with any commit that has not committed yet, and removes it — a later commit that would create it again reads `deletedUsers` and is refused, also when it only changes rows the sweep has not reached. The call is bounded (5 s); when it fails the deletion logs `[delete-user] could not close the account to commits` with the user id and goes on. A commit that was running just then may have left rows behind; the remedy is to run the deletion again for that id — `npx tsx --env-file=.env src/scripts/deleteUser.ts --user-id <id>` accepts an id that is already deleted, closes the account and sweeps once more.
- **Conflicts:** MongoDB does not queue one transaction behind another; the later one fails and the door runs it again on the newer rows (`lib/transactionRetry.ts`: up to 25 runs, about a second). Commits of one account inside one server instance queue in memory instead, so the only real conflicts are a second instance during a deploy, and writers that have not moved to the door yet. A commit whose answer was lost is retried as a commit only, never re-run.
- **After the commit:** Google calls, SSE, web push and webhooks are the caller's, from the returned ops. Nothing external happens inside the transaction.
- **`rev` is the server's own for now.** No device receives it (`rowForDevice`), every op snapshot schema accepts it and drops a value from outside, and nothing reads it: until every writer has moved, a row written outside the door keeps a stale `rev` or loses it. `tests/revFloor.test.ts` pins that.

### 2. Real-time Notifications

- **SSE** (`GET /sync/events`) — for open tabs, immediate updates
- **Web Push** — for closed tabs, Service Worker wakes up and syncs

**Gotcha:** The SSE registry is in-memory (single process). Multi-instance deploys (e.g. multiple Cloud Run instances) would need Redis pub/sub for cross-instance broadcasts.

### 3. Operation Purging

Operations older than `min(lastSyncedTs)` across all of a user's devices are purged after each sync push. This prevents unbounded growth. A device that falls behind can always call `/sync/bootstrap` to get a fresh snapshot.

## Calendar Integration

### OAuth Flow

1. User clicks "Connect Google Calendar" in the client
2. `GET /calendar/auth/google` redirects to Google OAuth with an HMAC-signed state parameter (CSRF protection)
3. Google redirects back to `/calendar/auth/google/callback`
4. Server exchanges the authorization code for access + refresh tokens
5. Tokens are encrypted with AES-256-GCM (`CALENDAR_ENCRYPTION_KEY`) and stored in `calendarIntegrations`
6. Disconnecting (`DELETE /calendar/integrations/:id`) stops the webhook channels, then best-effort revokes the grant at Google (`lib/googleTokenRevoke.ts`) before deleting our rows — except when another GTD user has an integration on the same Google account (Google revokes per client + account, so their refresh token would die too), and never on the callback's partial-grant rejection path (it would kill a working integration's refresh token on a same-account re-consent).

### Sync Strategy

- **Incremental sync:** Uses Google's `syncToken` to fetch only changed events
- **Full re-sync:** If `syncToken` expires (410 Gone), fetches all events from `timeMin`
- **Webhook notifications:** Registers push channels with Google for real-time event changes
- **Echo avoidance:** Tracks `lastPushedToGCalTs` to skip the app's own changes coming back via webhook

### Calendar Pushback

When items change in the app, `notifyChange` fires `maybePushToGCal` (`src/lib/calendarPushback.ts`) fire-and-forget — it never blocks the sync response. What reaches Google depends on the entity and the status transition:

| App Action | Google Calendar Effect |
|---|---|
| Create `calendar` item | Create Google event |
| Edit `calendar` item | Update Google event (title/time/description/attendees; `colorId: null` clears a prior done colour) |
| Complete standalone `calendar` item | Event **kept**, title prefixed `✓ `, `colorId` set to sage (`DONE_COLOR_ID`, `src/lib/doneMarker.ts`). The stored title stays clean. Reopen reverts both |
| Complete / reopen / edit a standalone item on a Gmail-created event (`eventType: 'fromGmail'`) | `colorId` only — sage on done, `null` otherwise. Google answers 400 to any patch touching summary, times or description of these events, so there is no `✓ ` prefix and title/notes edits stay local. Trash and detach delete the event as for any other |
| Trash standalone `calendar` item | Delete Google event (`events.delete` with no `sendUpdates` parameter — Google's default applies) |
| Complete routine-generated item | Per-instance override on the series: `✓ ` title + sage colour on that occurrence only. Never touches the master. Skipped when the occurrence lies past the series end (`UNTIL` or `COUNT`) |
| Trash routine-generated item | Cancel that single occurrence (`status: 'cancelled'` on the instance, always `sendUpdates: 'none'`). Skipped when the routine is inactive or its current rule no longer produces the occurrence (past `UNTIL`/`COUNT`, or off-pattern after a rule edit) |
| `calendar` → `inbox`/`nextAction`/`waitingFor`/`somedayMaybe` | Event deleted (or occurrence cancelled) using the op's `detachedCalendar` sidecar — the client strips the link fields off the snapshot, so `calendarRowDetachedBy` captures the pre-update row onto the op before `applyEntityOp` overwrites it |
| Create / edit / pause / resume `calendar` routine | Create or patch the recurring series (RRULE); pause caps the master with `UNTIL`, resume clears it. An edit while the routine is inactive is a no-op |
| Delete `calendar` routine | Trash the generated items, then delete the whole series (`deleteRecurringEvent`) |

**The link stamp and the pre-pull window.** A successful `events.insert` is followed by `stampItemCalendarLink`: the item row gets `calendarEventId` / `calendarIntegrationId` / `calendarSyncConfigId` / `htmlLink` / `lastPushedToGCalTs` with a server `updatedTs`, and an op is recorded. `maybePushToGCal` resolves to that op and `notifyChange` fans it out to **every** device, the originating one included (it is a server op, not an echo). Until a device has pulled it, any snapshot it pushes for the item lacks the link — so the apply pipeline runs `carryForwardOntoItemOp` (`src/lib/itemCarryForward.ts`) before `applyEntityOp`. It carries the calendar link group and sync anchors (`carryForwardCalendarLink`, `src/lib/calendarLinkCarryForward.ts`, status-gated, described below) and the priority `rank` (`RANK_CARRIED_FIELDS`, `src/lib/rankCarryForward.ts`, every status): an item snapshot in `calendar`/`done`/`trash` that lacks the link group, or any sync anchor (`calendarInstanceEventId`, `lastPushedToGCalTs`, `lastSyncedNotes`, `lastSyncedFromGCalTs`), inherits it from the stored row, in the collection, in the op log and in what pushback reads. Detach statuses are excluded (the client strips the link there on purpose), and the link group is not carried onto a snapshot that names a different event or integration. The client mirrors this with a field-level merge of the same fields into a newer local row (`client/src/db/calendarLinkMerge.ts`). The window *during* the insert is closed from the other side: after the stamp, `pushStateReachedDuringCreate` compares the row with the snapshot the create was built from and, if an op applied meanwhile, pushes the row's current state (done → ✓, edit → update, trash → delete, detach → delete again and clear the link); a failure there surfaces on the create op, whose Retry re-enters through the already-linked branch. (A hard `delete` op in that window is the one shape still not covered: the stamp matches no row and the delete's hydrated snapshot carries no link, so the event stays — rare, since the first-party client trashes rather than deletes.) Before this, completing a calendar item ~30 s after creating it erased the link (2026-09-27 production incident), the done op matched no branch, and the Google event stayed unmarked forever.

Instance pushes patch the stored `calendarInstanceEventId` directly (a date-window `events.instances` lookup misses already-modified occurrences). An item that points at a routine's **master** id is rerouted to a single-instance override — a master patch would smear the ✓ across every attendee's series. `sendUpdates` on **item** creates and updates (standalone and instance overrides) comes from the op's `gcalMeta` (the SendUpdatesDialog choice) and defaults to `'none'`; deletes, cancellations and every routine-series push ignore `gcalMeta.sendUpdates`. Google removal fires only on the move **into** trash: `carryForwardOntoItemOp` stamps `rowAlreadyTrash` on a trash update whose stored row was already trash (an edit of a trashed item), and pushback sends nothing for it. A routine-occurrence trash op carrying `gcalMeta.keepGoogleEvent: true` (the client's "missed occurrence" disposal) also skips Google — no instance cancellation — so a past occurrence the user never attended stays in Google as history. Standalone items ignore the flag: their live event would revive the trashed row on the next inbound sync. A pause's trash ops also carry `gcalMeta.seriesCapped: true` (client pause and `POST /v1/routines/:id/pause` alike): the hydrator drops the row's `calendarInstanceEventId` instead of carrying it forward, so the resume's regeneration can claim the same instances on the presence-partial `(user, calendarInstanceEventId)` unique index — without it every insert collides, is swallowed, and Google runs the resumed series while Done skips those dates. The regeneration **revives** such a released trashed row (same id, rewritten to the schedule, relinked) instead of inserting a fresh one beside it, so a later restore from the trash cannot give a date a second row; a trashed row still holding its id is a user's skip and is never revived. Rows trashed by a pause from a build before the flag kept their ids, so after a **successful** resume series push `pushRoutineResume` reads the series' live occurrences once (`listLiveInstanceIds`, `events.instances`) and frees the id on each trashed occurrence Google still shows (`lib/resumeInstanceRelease.ts`); one Google has cancelled — a user's skip, or an occurrence the old pause did cancel — keeps its id and stays trashed. Done follows Google here: a skip whose cancellation never reached Google comes back with the resume. A failed Google read only logs; those rows then stay trashed. A routine op that changes only `rank` and/or `lastGeneratedDate` (a reorder, or the generator's stamp right after a save) pushes nothing (`isGoogleInvisibleRoutineChange`).

**Failure surfacing.** Each push branch is wrapped by `captureFailedOutcome`; anything it throws (a Google error, or a config/timezone lookup failure) is bucketed by `src/lib/gcalErrorCategorization.ts` into an `OpFailureReason` and recorded on the op via `markOpFailed` (`syncFailed`, `failureReason`, `failureDetail`, `failedTs`). There is no retry loop in pushback itself. The apply pipeline (`markOpNotApplied` in `lib/applyOperation.ts`) stamps the same markers plus `notApplied` when `applyEntityOp` reports that an op could not land: `entity_missing` (target row gone) or `entity_conflict` (the snapshot claims a unique key — `calendarEventId`, `calendarInstanceEventId` — another row owns). Quarantined ops are excluded from `/sync/pull` and from the GCal/webhook fan-out; ops that merely lost last-write-wins are delivered but skip the GCal leg. `GET /sync/issues` lists these rows for the SyncIssuesPanel: `transient_exhausted`, `scope_missing`, `edit_conflict` and `calendar_missing` rows get Retry + Dismiss, `terminal`, `entity_missing` and `entity_conflict` rows Dismiss only. There is no in-panel Reconnect — for `scope_missing` the user reconnects in Settings, then presses Retry.

**Suspended / revoked integrations.** When the integration is not `active`, `resolvePushContext` logs `[calendar-pushback] skipping <status> integration <id>` and returns `null`, and every push branch returns without marking the op: no `syncFailed`, no panel row, no retry. Routine deletion is the exception — it trashes the generated items before resolving the context, so that part still happens. Done/trash markers made in that window reach Google only if the missed-push sweep below picks the row up after reconnect; entities created in that window (no `calendarEventId`) are repaired by the outbound backfill instead.

### Missed-push sweep ("Sync now")

`POST /calendar/integrations/:id/sync` is the only place that repairs pushes dropped earlier; nothing server-side (webhook, OAuth callback, cron) runs it, but the client calls it for every integration after each full sync (mount, back online and PWA resume as `trigger=background`; user actions such as saving a routine unthrottled) as well as from the Settings "Sync now" button. It runs, in order: the inbound pull for every enabled calendar (under the per-calendar sync lock) → `runOutboundBackfill` (on the default calendar only: creates events/series for app-created entities that have no Google link, matching a routine onto an existing Google master instead of cloning it; rows carrying `lastKnown*` markers are excluded) → SSE + web-push fan-out → `runMissedPushSweep` → `runRoutineSeriesSweep`.

The sweep re-pushes linked rows whose local edit post-dates every sync anchor: `isMissedPush` is `updatedTs > max(lastPushedToGCalTs, lastSyncedFromGCalTs, fallback)`, fenced by `updatedTs < before` (the inbound pass's start stamp) so rows the sync itself just wrote are never pushed back out. Candidates:

- standalone linked items with status `calendar` or `done` (not `trash`);
- routine-generated items only when the routine holds a `modified` `routineException` carrying `itemId` — which the client writes on an in-app move and inbound sync never writes. A routine occurrence that was completed or trashed but never moved in-app is not a candidate, and neither is any trash row, so those markers stay missing on Google after a reconnect.

`pushRoutineInstanceOverride` always sends `timeStart`/`timeEnd`, so a sweep re-push of a row whose Google instance moved afterwards moves it back to the app's time.

Pushes are paced at `MISSED_PUSH_PACE_MS` (150 ms) and every success stamps `lastPushedToGCalTs` so the row leaves the candidate set. A re-push Google rejects outright (400, 404 or 410) is stamped the same way, provided the row was not edited while the push was in flight, because resending the same state can never succeed and the sweep runs on every client sync — the row is retried only after its next edit. Every other failure stays a candidate and is retried on the next sweep, 403s included: unlike the SyncIssuesPanel's `terminal` bucket, a quota or missing-scope 403 clears on its own, and the sweep has no panel row to show the user.

**Routine series (`runRoutineSeriesSweep`).** The same repair for a routine's series, keyed on **recorded failures**, never on timestamps: candidates are the routine ops marked `syncFailed` with a retryable reason (the rows the SyncIssuesPanel offers Retry for — a rate-limited pause cap, resume, rename or schedule edit), grouped per routine, oldest first, only routines linked through **this** integration (filtered before the limit, so a dead connection's leftovers can't crowd it out), at most `ROUTINE_SERIES_SWEEP_LIMIT` (20) routines per run. A partial index on `{ user, syncFailed }` keeps the query cheap. An inactive routine whose `updatedTs` is newer than its last push is not evidence of a lost pause — demoted duplicates, `retiredByGCal` routines and server bookkeeping all look like that, and capping "their" series would end a live one.

`repushRoutineSeries` re-sends the routine as stored now. An active one gets the full series patch with its notes bookkeeping (`lastSyncedNotes`, notes onto generated items). A paused one is capped at the day before its failed pause — the paused **snapshot's** `updatedTs` (the first after the last failed active snapshot, so an undone earlier pause doesn't count), never the op's `ts`, which a Retry republishes, nor the routine's `updatedTs`, which a later rename moves — but only while Google still runs the series open-ended; a series Google already ends is left as is and counts as converged. Google accepting (or already matching) clears the failure fields on the routine's failed ops, so the panel rows disappear. It refuses — marking the rows `terminal` (Dismiss-only) — whatever could hit a series that is not this routine's alone: for a paused routine, any other routine linked to the same event id (a cap ends the series for all of them); for an active one, another *active* routine on it (a demoted inactive copy does not block repairing the live routine); a `retiredByGCal` routine, a master Google deleted, a link whose integration or calendar config is gone (never the default-calendar fallback). A 400/404/410 from Google is `terminal` too; a rate limit or outage leaves the rows for the next sweep. The SyncIssuesPanel Retry of a linked routine's op goes through the same re-push (`retryRoutineOp`), because replaying the op diffs it against the op before it — a retried pause after another paused op saw no transition and never capped Google. Retry of a routine that is gone or disconnected (`lastKnown*`) settles without a Google call; a never-linked one replays its creation from the current row; a suspended integration re-marks the row `scope_missing`.

### `invalid_grant` escalation

When Google rejects a refresh token (revoke, password change, idle, admin policy), the integration is escalated through a 24-hour, time-based state machine in `src/lib/calendarAuthEscalation.ts`:

1. First detected `invalid_grant` → status flips `active` → `suspended`, warning email sent. The client-driven `POST /calendar/integrations/:id/sync` and other user-driven routes (calendar listing, routine linking) still call Google (the failure may have been transient), while **webhook deliveries, the renew cron and outbound pushback all skip**: `resolvePushContext` treats any non-`active` status as a no-op and logs `[calendar-pushback] skipping suspended integration …` without marking the op (no `syncFailed`) — see "Suspended / revoked integrations" under Calendar Pushback.
2. Still failing 24 h after `suspendedAt` → status flips `suspended` → `revoked`, final email sent. Sync and pushback both skip; the sync endpoint returns HTTP 410 Gone with `{ error: 'integration_revoked', integrationId, suspendedAt, revokedAt }`.
3. Reconnect via OAuth (`upsertEncrypted`) clears status back to `active` and unsets all escalation timestamps. Dropped pushes are replayed only by the outbound backfill + missed-push sweep inside `POST /calendar/integrations/:id/sync`, which the client runs on its next sync cycle (or the user triggers with "Sync now").

`integrationStatus()` (`src/lib/calendarIntegrationStatus.ts`) coerces a missing `status` to `active`; use it rather than reading the field directly.

The grace window can be shortened for dev/tests via `CALENDAR_AUTH_GRACE_MS` (milliseconds; default 24 h). Detection is centralized in `isInvalidGrantError` (`src/calendarProviders/GoogleCalendarProvider.ts`) and applied at provider call sites with `withAuthFailureHandling(integrationId, () => provider.*)`.

## Public API (`/v1/*`)

A bearer-token-authenticated REST surface for external integrations and the local MCP server in `mcp-server/`. Distinct from `/sync/*`, which is the internal offline-first protocol used by the first-party client. The full contract — request/response shapes, scope matrix, the status×field rules for items, idempotency, and the cross-account reassign two-token gesture — lives in [`docs/PUBLIC_API.md`](../docs/PUBLIC_API.md). This section just highlights the design tenets that aren't re-stated there.

### Design tenets

1. **Reuse the sync pipeline, don't bypass it.** Every public-API mutation flows through `applyAndPublishOperation` — the same shared pipeline that backs `/sync/push` — so validation, persistence, the operations log, and the SSE / web-push / GCal pushback / webhook fan-out all happen exactly once per write. `/v1/reassign` is now no exception: each move publishes a delete on the source user and a create on the target user, both fanning out, so external webhook subscribers see cross-account moves at parity with all other writes.
2. **`deviceId="api:<tokenId>"`** distinguishes public-API ops from real-device ops in the operations log, without polluting the `deviceSyncState` per-device-cursor table. Stale-device purging continues to work normally.
3. **Allowlist response projection.** `presentItem` returns a `Pick<>`-narrowed view of `ItemInterface` so internal sync-anchor fields (`contentHash`, `lastPushedToGCalTs`, `lastSyncedFromGCalTs`, `lastSyncedNotes`) cannot leak into the public schema even if a future field is added without thinking about it. The same allowlist discipline applies to routines, people, and workContexts.

### Token mint surface

Tokens are minted from the **Settings → Personal API tokens** UI in the client, which calls `POST /account/tokens` (cookie-authed, per-user cap of 20 active personal tokens, plaintext returned exactly once). `GET /account/tokens` lists personal tokens only — the hourly `oauth_access` rows a connected MCP client mints are left out of both the list and the cap — `DELETE /account/tokens/:id` revokes — see `routes/tokens.ts`. The legacy `POST /dev/api-tokens` (gated by `NODE_ENV !== 'production'`) is the dev convenience shortcut and is intentionally absent from production deploys.

## Account deletion & data export

GDPR erasure + portability, promised by the privacy policy. Endpoints are in the Account lifecycle table above; the shared implementation is `src/lib/deleteUserCompletely.ts` and `src/lib/exportUserData.ts`, both driven by **`src/lib/userDataInventory.ts`** so the two cannot drift.

**Deletion order** (`deleteUserCompletely(userId, { dryRun })`):

1. Read what the Google side effects need (integration tokens decrypted per row — an undecryptable row forfeits its side effects but never blocks the deletion; Better Auth sign-in tokens via `lib/betterAuthTokenCrypto.ts`).
2. Cut access: `session`, `apiTokens`, `oauthRefreshTokens`, `oauthAuthCodes` go first.
3. Stop every live Google webhook channel; revoke the Google grants (calendar + sign-in) — skipped when another GTD user has an integration on the same Google account, since Google revokes per client + account. Each call is bounded (5 s) and best-effort.
4. Wait (bounded) for in-flight calendar syncs (`lib/calendarSyncLock.ts`).
5. Delete every `USER_DATA_COLLECTIONS` row. Push subscriptions are per device: dropped only when no other account remains on the device, otherwise handed over to a remaining account.
6. Write the `deletedUsers` tombstone (`{ _id, deletedAt }`, no email, `$setOnInsert` so re-runs keep the first), THEN delete the `user` row — a crash in between leaves a recoverable user row, never a vanished user without a tombstone.
7. Second sweep for rows a writer that was already past authentication landed in the gap.
8. SSE `account-deleted` to the user's live tabs, then close those streams.

`dryRun` reports per-collection counts and makes no change (no Google calls). The report tallies webhook stops and revocations as `attempted / succeeded / failed / skipped`.

**Export** (`GET /export?expectedUserId=`): `{ format: 'done-export/1', exportedAt, user, collections, omitted }` — every inventory collection per its policy; `omitted` names what was left out and why, with the row count.

**Scope rule for future changes.** Any new collection or field pertinent to the user — their content first of all, but also metadata about them and content derived from their data (briefs are generated, yet they are still deleted with the account) — must be covered: new collection → inventory entry (+ fixture in `tests/userDataFixtures.ts`), new secret-bearing field → the collection's `redacted` list, new client IDB store → `wipeUserData` + `exportRecoveryData` on the client. `tests/userDataInventory.test.ts` enforces the server side.

**Clients.** `GET /auth/user-status` lets a device whose session expired while offline learn the account is gone from the tombstone alone; the client probes it before sync (throttled), evaporates only that account's IndexedDB rows, and broadcasts to its other tabs. Reconnect of a tab whose SSE stream the deletion closed answers 401 and triggers the same probe.

## Email (stub)

Outbound email is currently a stub. `src/lib/emailStub.ts` exposes `sendEmail(...)`, which (a) writes a row to the `sentEmails` MongoDB collection and (b) logs `[email-stub] kind=... to=... subject=...`. No external email provider is wired up.

Callers today:
- Calendar OAuth escalation (warning + final email when a Google integration is suspended/revoked due to `invalid_grant`).

The collection schema is `SentEmailInterface` in `src/types/entities.ts`. To wire a real provider later, replace the body of `sendEmail` while keeping its signature and the `sentEmails` audit log so prior sends remain queryable.

## Data Access Layer

All DAOs extend `AbstractDAO<T>`, a generic MongoDB wrapper providing:

- `findOne`, `findArray`, `findSequence` (async generator)
- `insertOne/Many`, `updateOne/Many`, `deleteOne/Many`
- `bulkWrite`, `aggregateArray/Sequence`
- `findByOwnerAndId(entityId, userId)` — scoped reads
- `replaceById(entityId, doc)` — upsert by `_id`

DAOs are initialized as singletons in `loadDataAccess()` before the server starts.

### Collections & Indexes

| DAO | Collection | Key Indexes |
|---|---|---|
| ItemsDAO | `items` | `user`, `user+status`, `user+expectedBy`, `user+timeStart`, `user+updatedTs+_id`, `user+rank` (Next Actions priority mint: lowest key per user, binary order), `user+externalId` (unique sparse, public-API dedupe), `user+status+contentHash+createdTs` (public-API content dedupe) |
| OperationsDAO | `operations` | `user+ts`, `user+entityType+entityId+ts` |
| ApiTokensDAO | `apiTokens` | `tokenHash` (unique), `user`, `expiresAt` TTL (BSON Date, OAuth access tokens only) |
| RoutinesDAO | `routines` | `user`, `user+updatedTs+_id` |
| PeopleDAO | `people` | `user`, `user+updatedTs+_id` |
| WorkContextsDAO | `workContexts` | `user`, `user+updatedTs+_id` |
| DeviceSyncStateDAO | `deviceSyncState` | `user` |
| UserSyncStateDAO | `userSyncState` | — (`_id` is the user id; one row per account: the revision counter `head`) |
| EntityTombstonesDAO | `entityTombstones` | `user+rev` (`_id` is `user::entityType::entityId`) |
| PushSubscriptionsDAO | `pushSubscriptions` | `user` |
| CalendarIntegrationsDAO | `calendarIntegrations` | `user`, `user+provider` (unique) |
| CalendarSyncConfigsDAO | `calendarSyncConfigs` | `user`, `integrationId+calendarId` (unique), `webhookChannelId` |
| ItemBriefsDAO | `itemBriefs` | `user`, `user+sourceHash`, `user+updatedTs+_id` |
| UserPreferencesDAO | `userPreferences` | `user` (unique) — one row per user: the default brief display length |
| BriefBatchesDAO | `briefBatches` | `status`, `expiresAt` TTL (BSON Date, +90 d) — one Anthropic Message Batch per row; server-only, not user-scoped |
| BriefBatchRequestsDAO | `briefBatchRequests` | `batchId`, `user`, `expiresAt` TTL (BSON Date, +48 h backstop) — custom_id → user/item/sourceHash, deleted on harvest |
| DeletedUsersDAO | `deletedUsers` | `_id` = deleted user id — permanent tombstone read by `GET /auth/user-status`; never purged |

**`user+updatedTs+_id` (`REPLICA_VERSION_INDEX` in `abstractDAO.ts`) is on all seven synced collections** (also `reviewInboxes` and `claudeAsks`): it covers the replica check's digest query, so a fingerprint reads index keys and no documents (`tests/replicaRows.test.ts` proves it from `explain`: `totalDocsExamined: 0`). It replaced `user+updatedTs`, of which it is a superset. Measured on Mongo 8.0 with 20,000 rows of ~1.1 KB: 1.2 MB per collection (≈ 61 bytes per row; 12.2 MB at 200,000 rows) against 0.4 MB for the two-key index; built on existing rows in 49 ms (226 ms at 200,000). Indexes are created by each DAO's `init` at boot, before the server listens: `createIndex` on an index that exists is a no-op (6–10 ms), and on a live database the first boot of this build builds the new one while the previous revision still serves. **The old `user+updatedTs` index is not dropped by the code** — after the deploy it remains in each environment as a redundant prefix until removed by hand (`db.<collection>.dropIndex('user_1_updatedTs_1')` on `items`, `routines`, `people`, `workContexts`, `reviewInboxes`); leaving it costs ~0.4 MB per 20,000 rows and one extra index write per row write, nothing else. A rollback needs no index step: the old build's `createIndex` finds its own index still there (or rebuilds it at boot if it was dropped), and ignores the new one.

**Every user-scoped collection must be listed in `src/lib/userDataInventory.ts`** (owner filter + export policy) or declared there as not user-scoped — `tests/userDataInventory.test.ts` enumerates the DAOs and fails otherwise. Account deletion and the data export are both driven from that list.

## Environment Variables

```bash
# Database
MONGO_DB_URL=mongodb+srv://user:pass@cluster/...
MONGO_DB_NAME=gtd

# Server
PORT=4000
NODE_ENV=production|development|test

# Better Auth
BETTER_AUTH_URL=https://api.getting-things-done.app   # public base URL
BETTER_AUTH_SECRET=<64+ char random string>             # signs sessions AND encrypts stored sign-in tokens — rotating it signs everyone out
CLIENT_URL=https://getting-things-done.app             # trusted CORS origin

# Google OAuth
GOOGLE_OAUTH_APP_CLIENT_ID=...
GOOGLE_OAUTH_APP_CLIENT_SECRET=...

# GitHub OAuth
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...

# Calendar Integration
CALENDAR_ENCRYPTION_KEY=<128 hex chars>       # AES-256 key for token encryption
CALENDAR_WEBHOOK_URL=https://...              # public URL for Google push notifications

# Cloud Scheduler (webhook renewal + brief sweep) — header `x-cron-secret`
CRON_SECRET=<random string>

# Web Push (VAPID)
VAPID_PUBLIC_KEY=...
VAPID_PRIVATE_KEY=...
VAPID_SUBJECT=mailto:admin@example.com

# Item briefs
ANTHROPIC_API_KEY=sk-ant-api03-...            # Anthropic API key (see "Anthropic API key setup" below)

# Ask Claude — test-only; never set in a deployed environment
# CLAUDE_ROUTINE_FAKE=1                       # fake Claude routine sessions instead of calling Anthropic (e2e); production refuses to boot with it
```

**Dev defaults** (applied when `NODE_ENV !== 'production'`):
- `BETTER_AUTH_SECRET` — dev placeholder
- `BETTER_AUTH_URL` — `http://localhost:4000`
- `CLIENT_URL` — `http://localhost:4173`
- `CALENDAR_ENCRYPTION_KEY` — zeros (insecure, dev only)
- Web Push keys — optional; warnings if missing
- `ANTHROPIC_API_KEY` — none; brief generation answers `503 agent_unavailable` until it is set (the rest of the server runs fine without it)
- "Ask Claude" needs no server key: each user stores their own Claude routine id + token in Settings (encrypted with `CALENDAR_ENCRYPTION_KEY`), and runs bill to that user's Claude subscription

## Anthropic API key setup

Item-brief generation (the sweep and `POST /v1/items/:id/brief/generate`) calls the Anthropic API, which is **billed separately from any Claude Pro/Max subscription** — there is no free quota from a subscription; the API is prepaid, pay-per-token.

1. Sign in at **console.anthropic.com** (the developer console, distinct from claude.ai).
2. Create an **Organization**, then (recommended) a **Workspace** per environment (prod / staging / dev) so each has its own key and its own spend cap.
3. **Billing → add a payment method and buy credits** (the API is prepaid; enable auto-reload for production so calls don't stall when the balance runs low).
4. **Billing → Limits**: set a monthly spend cap + an 80% alert email on the workspace.
5. **API Keys → Create Key** (e.g. `gtd-api-prod`). Copy it immediately — it's shown once.
6. Set it as `ANTHROPIC_API_KEY` (Cloud Run secret in prod/staging; `.env` for local dev).

**Cost & limits:**
- Model is `BRIEF_MODEL` (`lib/brief/briefPrompt.ts`, Haiku). A brief is a fraction of a cent; the sweep uses the Message Batches API at half price.
- Guardrails stack: per-request `max_tokens`; the per-user on-demand cap (`BRIEF_GENERATE_PER_10MIN`); and the workspace monthly cap in the Anthropic console.
- Anthropic enforces **tiered rate limits** (RPM / input-TPM / output-TPM) that grow with cumulative spend; new accounts start at Tier 1. Hitting one returns `429` with `retry-after` (the SDK auto-retries once).
- Pricing and tier thresholds change over time — confirm current figures on the console before budgeting seriously.

## Testing

**Framework:** Vitest with a dedicated `gtd_test` MongoDB database, on a single-node **replica set**: `../scripts/start-test-mongo.sh` (from the repo root: `./scripts/start-test-mongo.sh`). The suite checks the deployment before the first test (`tests/globalTeardown.ts`) and stops with the command to run when it finds a standalone. Majority-acknowledged writes on the replica set make the suite about 15% slower than it was on a standalone.

```bash
npm test                          # all tests
npx vitest run src/tests/sync.test.ts   # single file
```

Tests run sequentially (`fileParallelism: false`) because they share MongoDB collections. Each test clears all collections in `beforeEach`.

**Test utilities** (`tests/helpers.ts`):
- `oauthLogin(app, provider)` — simulates OAuth flow with mocked JWT
- `authenticatedRequest(app, cookie, method, path, body)` — makes requests with session cookie

## Deployment

- **Runtime:** Google Cloud Run (Node 24 Alpine)
- **Build:** Multi-stage Dockerfile — builder compiles TS, runtime copies `build/` + production deps only
- **Exposed port:** 8080 (Cloud Run default)
- **Trigger:** Push to `staging` or `production` branch, or manual via `./scripts/deploy.sh api staging|production`
- **Images:** Pushed to Google Artifact Registry

## Scripts

One-shot maintenance scripts live in `src/scripts/`. Run them via `tsx`, against the same `.env` the server uses.

### Commit speed test (`commitSpeedTest.ts`)

Measures the commit door on a given MongoDB next to the way the same rows are written today — the gate before the writers move to it. It creates collections named `zz_commit_speed_test_<run>_…`, works only in those, and drops them when it ends, fails or is stopped with Ctrl+C or SIGTERM; it refuses a database named like production and has no default database; the connection string is read from the environment and never printed.

**The cluster is shared with production.** Staging and production are two databases on one Atlas cluster of the free shared tier (`docs/gcp-deploy-plan.md`), so a run against `gtd_staging` takes capacity from production's users although it writes nothing of theirs. A free cluster takes 100 read and write operations a second from everybody on it together, and makes a connection that goes over wait one second (MongoDB Atlas documentation, "Atlas Free Cluster Limits"). The page does not say whether an operation is a command or a document, so the run counts a command as one and every document it writes or brings back as one more, and paces on that. It is small and paced by default, and does not start until it is told you know this (`--confirm-shared-cluster`, or the database name typed at its prompt):

| | Default run |
|---|---|
| Load | about 6,400 document operations in about 1,500 commands (the numbers it prints before it starts come from `plannedLoad`; what it really sent is printed with the report) |
| Pace | after every step it waits for as long as what the step sent takes at 20 operations a second, against the 100 of the tier — no credit for time that went by earlier; `--ops-per-second` changes it, and more than 50 is refused on a shared cluster |
| Booking | from the driver's command events, as they happen; the waits are taken one at a time, also while two committers write side by side. The client must be created with `monitorCommands: true` — the run refuses one that is not, since nothing would be booked and it would go unpaced |
| Worst case | about 11,600 document operations, about 10 minutes next to the database (`worstCaseLoad`, printed before the run starts). A commit of a single committer gets **one run** (`maxAttempts: 1`): one that stalls or conflicts is not sent again by the door's own retry, it fails and ends the run. Only the two committers of one account keep the door's retries — that is what `concurrent` measures — and the worst case is every one of their 30 commits needing all 25 runs, plus every commit command sent three times for a lost answer |
| Largest burst | one 200-row commit through the door: 603 operations, what a full `/sync/push` page costs. Seeding goes in 20 rows at a time, and rows written one by one are spread over the pace row by row |
| Duration | about 6 minutes next to the database, about 8 from a laptop 100 ms away |
| First | a few rows created and deleted, twice (`churn`): the commit with the door's `$documents` + `$lookup` read and its tombstones. An operation the tier **refuses** is reported by its name and is a FAIL of its own, from any distance. Atlas answers many things with one catch-all code (8000, `AtlasError`): such an answer is reported as "refused by Atlas", and counted against an operation of the door only when its message names an operator — a quota is a failed commit, not a refused operation |
| Not run | 200 rows written one by one (600 round trips a commit) — extrapolated from the 50-row batch, row for row, and marked `today*` |
| Stops by itself | at the first commit that fails (a single committer's commit that stalls fails: it has one run); at a scenario's first commit that is over the scenario's own limit with its round trips taken off; at a commit that takes half a second longer than the ones before it; when two commits in a row take more than double; when the later commits of a scenario are much slower than its earlier ones; when the plain round trip (a ping before every commit) doubles. Verdict INCONCLUSIVE, the scenario marked `cut short`, later scenarios not run |

**When a commit is held up.** A commit that takes about a second longer (0.8 to 2.5 s) than the median of at least two commits before it is **consistent with** the tier's limiter, and the 200-row commit (603 operations in one burst) is the likely place — possibly already the 50-row one. It is not proof: one such delay can also be a stall of the network or of the cluster for another reason, and a second run held up at the same size is what makes it likely. The report says so under `WHAT HAPPENED, AND WHAT IT MEANS FOR THE GATE`: which commit, how large, the documented limit, which scenarios ran clean before it (their numbers stand), and that — if it was the limiter — a commit of that size cannot meet its limit on this tier however its rows are written, to be settled by a decision about the tier or about the size of a commit, not by changing the door. A slow commit outside that pattern (a shorter or a much longer delay) stops the run without that explanation. A run that ends at a scenario's very first commit has no median to compare with; when that commit alone sends more than a second's allowance, the report says that this is what the limiter would look like, that it is not proven, and that a repeat run would likely end the same way. A first commit is never compared with its round trips alone: 200 rows are work, and a first 200-row commit of 600 ms is inside its limit of 1,000 ms and the run goes on.

```bash
cd api-server
export COMMIT_SPEED_TEST_MONGO_URL='…connection string of the cluster to measure…'
npx tsx src/scripts/commitSpeedTest.ts --database gtd_staging --confirm-shared-cluster   # measure, print the verdict
npx tsx src/scripts/commitSpeedTest.ts --database gtd_staging --cleanup-only             # only drop what a killed run left

# The local container, which nobody else uses: no pacing needed.
COMMIT_SPEED_TEST_MONGO_URL=mongodb://localhost:27017 npx tsx src/scripts/commitSpeedTest.ts --database gtd_commit_speed_test --own-cluster --ops-per-second 100000 --in-region
```

**What the verdict is worth from a laptop.** The API runs next to the database; a laptop does not, so every commit it measures is mostly network. The script re-prices each round trip, and because it cannot know what each of a commit's round trips really took, it gives two numbers: the estimate with this machine's round trips counted at their **fastest** ping (an upper bound: the gate passes only on this one) and at their slowest (a lower bound: the gate fails only on this one). In between the verdict is **INCONCLUSIVE**. The distance between the two — five round trips times the unevenness of the ping — is printed per scenario before the run starts. At 100 ms or more of round trip that is typically tens of milliseconds, more than the single-row limit of 40 ms: **a laptop then cannot give a trustworthy verdict on the single-row commit, and the run says so.** A PASS from afar also rests on `--in-region-rtt-ms` (default 2), which is an assumption until measured. For the upper bound the round trips are taken off only as often as every commit of the scenario certainly made them (its smallest count: five through the door), not at the scenario's average, which a commit with fewer round trips never made. A commit that **failed** is a FAIL only in a run made with `--in-region`; from afar it may have been the network, and the verdict is INCONCLUSIVE. `--quick` is a smoke run and never a PASS.

**The trustworthy run: next to the database.** The same script as a one-off Cloud Run job in `us-central1`, from the staging image, with `--in-region` (the measurements are then judged as they are, and the first line of its output is the real in-region round trip). The flag is not taken on trust: when the fastest ping of the run is above 15 ms the run was not made next to the database, and its verdict is INCONCLUSIVE. The image holds the script once a commit containing `src/scripts/commitSpeedTest.ts` has been deployed to staging: the Dockerfile compiles all of `src/` except the tests, so it is `build/scripts/commitSpeedTest.js` and needs no `tsx`. The connection string is the `MONGO_DB_URL` the deploy workflow puts in the service's environment (it is a plain environment variable there, not a Secret Manager secret), copied without being shown:

```bash
REGION=us-central1
SERVICE=gtd-api-staging
IMAGE=$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(spec.template.spec.containers[0].image)')

# The connection string, from the service's own configuration into a file only you can read (JSON is valid YAML).
( umask 077
  gcloud run services describe "$SERVICE" --region "$REGION" --format=json \
    | jq '{COMMIT_SPEED_TEST_MONGO_URL: (.spec.template.spec.containers[0].env[] | select(.name == "MONGO_DB_URL") | .value)}' \
    > /tmp/commit-speed-test-env.yaml )

# --max-retries 0: FAIL and INCONCLUSIVE exit non-zero, and a retry would put the load on the cluster again.
gcloud run jobs create commit-speed-test --region "$REGION" --image "$IMAGE" \
    --env-vars-file /tmp/commit-speed-test-env.yaml \
    --command node \
    --args build/scripts/commitSpeedTest.js,--database,gtd_staging,--in-region,--confirm-shared-cluster \
    --max-retries 0 --task-timeout 20m --tasks 1
rm /tmp/commit-speed-test-env.yaml

gcloud run jobs execute commit-speed-test --region "$REGION" --wait
gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="commit-speed-test"' \
    --freshness 30m --order asc --format 'value(textPayload)'

# Only if the output does not end with a VERDICT line (the task was killed before it could clean up):
gcloud run jobs execute commit-speed-test --region "$REGION" --wait \
    --args build/scripts/commitSpeedTest.js,--database,gtd_staging,--cleanup-only

gcloud run jobs delete commit-speed-test --region "$REGION" --quiet
```

**Network and identity.** The deploy workflow (`.github/workflows/deploy-api.yml`) passes no VPC connector, no egress setting and no service account to `gcloud run deploy`, and reads no secret from Secret Manager — so a job created as above reaches Atlas the way the service does (public egress from Cloud Run's own addresses, which the cluster's IP access list therefore already admits) and needs no extra role. `gcloud run deploy` keeps settings of earlier revisions that the workflow does not name, though, so check once that nobody set one by hand, and give the job the same flags if so:

```bash
gcloud run services describe "$SERVICE" --region "$REGION" --format=json \
    | jq '{serviceAccount: .spec.template.spec.serviceAccountName, network: (.spec.template.metadata.annotations | with_entries(select(.key | test("vpc|network"))))}'
# a connector or an egress setting there → add --vpc-connector / --vpc-egress (or --network / --subnet) to `jobs create`;
# a service account other than the default → add --service-account
```

The job's configuration holds the connection string for as long as the job exists, exactly as the service's does; deleting the job removes it. An execution that ends FAIL or INCONCLUSIVE is shown as failed by Cloud Run: that is the exit code, not a crash. These commands were written from the Dockerfile and the deploy workflow and have not been run.

**The in-region round trip, without the job.** `GET /health` round-trips a `ping` to the database but answers `{ "status": "ok" }` with no timing, so the number cannot be read from its body. Cloud Run's request log of a `/health` request does carry `httpRequest.latency`: the ping plus the handler's own overhead, so an upper bound on the round trip — good enough to check that the default of 2 ms is not too low (`gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="gtd-api-staging" AND httpRequest.requestUrl:"/health"' --freshness 1d --limit 20 --format 'value(httpRequest.latency)'`, after requesting the route a few times; startup-probe requests are not logged). Not checked against the live service.

It prints what it sent, what it measured and — unless `--in-region` — the estimate for the API with both bounds and the resolution. Limits and their reasoning: `GATE_LIMITS` in `scripts/commitSpeedTestReport.ts`. A commit that fails ends the run; it is counted and its cause is printed (scrubbed). Exit code 0 PASS, 1 FAIL, 3 INCONCLUSIVE, 2 refused or failed to run (a failed clean-up names `--cleanup-only`), 130 stopped.

### Delete a user (`deleteUser.ts`)

```bash
cd api-server
npx tsx --env-file=.env src/scripts/deleteUser.ts --email <user-email> --dry-run   # per-collection counts, no changes
npx tsx --env-file=.env src/scripts/deleteUser.ts --email <user-email>             # prompts: type the email to confirm
npx tsx --env-file=.env src/scripts/deleteUser.ts --user-id <id> --yes             # no prompt (scripted)
```

Thin wrapper over `lib/deleteUserCompletely.ts` — the same function behind `DELETE /auth/me`. Prints the deletion report: rows per collection, webhook-stop and Google-revocation tallies (a Google grant another GTD user also relies on is skipped, not revoked), tombstone confirmation, SSE streams closed. Two steps are in-process and therefore inert when run from the CLI's own process: the wait for in-flight calendar syncs (the final sweep covers late rows) and the SSE `account-deleted` broadcast (live tabs learn of the deletion when their next request 401s and `GET /auth/user-status` answers `deleted`).

### Encrypt pre-flag Better Auth sign-in tokens (`encryptBetterAuthTokens.ts`)

```bash
cd api-server
npx tsx --env-file=.env src/scripts/encryptBetterAuthTokens.ts [--dry-run]
```

`account.encryptOAuthTokens` (`auth/betterAuth.ts`) encrypts new `accessToken`/`refreshToken` values with `BETTER_AUTH_SECRET`; Better Auth reads mixed rows, so this one-off is hygiene for rows written before the flag. Idempotent — already-encrypted values are skipped. `idToken` is not covered by Better Auth 1.5.6 and is left alone.

### Backfill the Next Actions priority order (`backfillItemRanks.ts`)

```bash
cd api-server
npx tsx --env-file=.env src/scripts/backfillItemRanks.ts --user-email <user-email> --dry-run   # prints the planned ranks, writes nothing
npx tsx --env-file=.env src/scripts/backfillItemRanks.ts --user-email <user-email>             # ranks + publishes one update op per nextAction row
npx tsx --env-file=.env src/scripts/backfillItemRanks.ts [--timezone <IANA>] [--force]         # every user; default timezone Asia/Jerusalem
```

One-off rollout step for `ItemInterface.rank` (docs/plans/next-actions-rank.md), run **after** the API and client that understand `rank` are deployed. Per user: a focused undated `nextAction` row is stamped `expectedBy = today` in `--timezone` (or its later `ignoreBefore`); every `nextAction` row is ranked in the old display order (focus first, dated before undated, date asc, newest first) and loses `focus`; done/trash rows and routine templates lose `focus` with **no ops** (the op schema still accepts the flag and `stampSnapshot` strips stragglers). Rank-only rows keep their `updatedTs` so a device's older unpushed edit still wins on push while every device applies the rank (ties go to the incoming snapshot; the apply pipeline's rank carry-forward preserves it). Idempotent: a user with ANY ranked `nextAction` row is skipped unless `--force` (a single unranked straggler is re-keyed by the app on its first drag rather than turning a rerun into an N-op re-key); `--force` re-keys preserving the existing rank order inside each tier, without bumping `updatedTs`. Writes are guarded on the planned row's `updatedTs` and status, so a row edited or completed meanwhile keeps its own state and gets no op.

It also ranks the **open lists** that gained a manual order (Inbox, Someday / Maybe, Waiting For): rows with no `rank` (captured before the rollout) are keyed **after** every ranked row of their status, in their old order (Inbox and Someday newest first; Waiting For by expected date, undated first), so an untouched list looks as before and a fresh capture, minted at the top, stays on top. Ranked rows are never re-keyed, so this pass runs on every user (no `--force`) and a rerun finds nothing to do. Until it has run, a pre-rollout unranked row shows at the TOP of its list (unranked sorts first). Like the next-action pass it publishes one `update` op per row — so one webhook delivery per op for a subscribed user, and an imported Someday list can mean hundreds (accepted for a one-off). If an op insert fails, the open rows of that batch and every later one get their new key taken back (guarded on still holding it), so a rerun plans and publishes them again; a malformed stored key in an open list is re-keyed too.

## Gotchas

- **SSE is single-process:** The connection registry is in-memory. Scaling to multiple instances requires a shared pub/sub layer (e.g. Redis).
- **`skipLibCheck: true`** in tsconfig — required because Better Auth's `.d.mts` files have unresolved Bun/Cloudflare/Zod type dependencies.
- **`noPropertyAccessFromIndexSignature`** — add new env vars to `src/env.d.ts` to use dot notation on `process.env`. Never use bracket notation.
- **A queued Google push cannot hang.** Each of its HTTP requests is aborted after 20 s (`GCAL_PUSH_REQUEST_TIMEOUT_MS`) and the push then shows in the SyncIssuesPanel as a retryable issue. If Google had already created the event, the next push of the row relinks it (same deterministic id) and brings it up to date.
- **Calendar pushback is fire-and-forget** — it never blocks the sync response. Provider errors land on the op as `syncFailed` + `failureReason` and show in the SyncIssuesPanel; a push skipped because the integration is `suspended`/`revoked` is logged only (`grep 'skipping suspended integration'`), so check server logs when done/trash markers made around an auth failure are missing on Google.
- **Operation purging** — once ops are purged, a device that hasn't synced must use `/sync/bootstrap` instead of `/sync/pull`. The server handles this transparently.
- **Token encryption key rotation** — changing `CALENDAR_ENCRYPTION_KEY` invalidates all stored OAuth tokens. Users would need to re-authorize their calendar integrations.
