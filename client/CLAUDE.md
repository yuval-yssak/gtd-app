# Client Architecture

Repo-wide commands, coding standards and the post-change checklist live in the root [`CLAUDE.md`](../CLAUDE.md) — this file adds only what is specific to `client/`.

## Router Context

TanStack Router is used with file-based routing. The router context carries only the IndexedDB instance — created once in `main.tsx` and injected at router level so every route can read/write IDB without prop-drilling.

```ts
// types/routerContext.ts
interface RouterContext {
    db: IDBPDatabase<MyDB>;
}
```

`App.tsx` creates the router as a module-level singleton (inside the module, not inside the component — recreating it on render would reset all router state) and passes `db` as the context value. Inside any route, access the db via `Route.useRouteContext()`.

## App Data Context

`contexts/AppDataProvider.tsx` is the shared-state layer for authenticated routes, owned by `_authenticated.tsx` and consumed via the `useAppData()` hook. It holds the active account, the logged-in account list, and every synced entity list read from IndexedDB — `items`, `workContexts`, `people`, `routines`, `reviewInboxes`, `itemBriefs` — each with a `refresh*()` and an `all*` variant.

**The `all*` lists are cross-account; the unprefixed lists are scoped to visible accounts.** Multiple OAuth accounts live in one IDB database at once, so pick deliberately: a list view wants the scoped list, a lookup by id may need the `all*` one.

`withActiveAccountSession` / `withOwnerSession` pin the API-origin Better Auth session to the right account for the duration of a task. **The app's active account lives in IDB, while the API origin has its own session cookie; they can diverge.** Any call that must act as a specific user has to go through these wrappers, or it silently runs as whoever the cookie says.

**Mutation pattern in routes:**
```ts
const { db } = Route.useRouteContext();
const { account, items, refreshItems } = useAppData();

await collectItem(db, account.id, title);  // writes IDB + queues sync op
await refreshItems();                       // re-reads IDB → React state
```

Routes never write directly to React state — they write to IDB and call a refresh. This keeps IDB as the single source of truth.

## Note on TanStack Query

This project does **not** use TanStack Query. Server state is managed manually:
- All data lives in IndexedDB, not in a query cache.
- Fetches happen explicitly (`pullFromServer`, `bootstrapFromServer`, `flushSyncQueue`).
- Real-time updates come via SSE and push notifications (see below).

The offline-first, last-write-wins model doesn't fit TanStack Query's server-state lifecycle, so a custom sync queue is used instead.

## IndexedDB Schema

Database name: `gtd-app`. Schema and upgrade path in `db/indexedDB.ts`, typed via `types/MyDB.ts` — read those for the current version and store list rather than trusting a copy here.

A second, separate database — `gtd-replica-check` — belongs to the replica check (see below); it is not part of this schema and has its own version.

Shape: `accounts` (keyed by account `id`, unique `email` index) and the singleton `activeAccount` hold auth state; every synced entity store (`items`, `routines`, `people`, `workContexts`, `reviewInboxes`, `itemBriefs`) is keyed by `_id` and **indexed by `userId`**, so one database holds several OAuth accounts at once; `syncOperations` (auto-increment) is the offline mutation queue; `deviceMeta` / `syncCursors` / `drafts` are device-local.

**Adding a synced entity means a schema bump plus a `case` arm in `db/syncHelpers.ts`** — the default branch warns and skips, so a missing arm silently drops those ops.

**Adding any store that holds user rows also means adding it to `wipeUserData` in `db/accountHelpers.ts`** (the per-account wipe used by sign-out AND by account evaporation after a server-side deletion) **and to the local snapshot in `db/exportRecoveryData.ts`.** Nothing enforces this on the client — the server-side inventory (`api-server/src/lib/userDataInventory.ts`) is the enforced half; keep the two in step. Generated content (briefs) counts: it must be wiped with the account.

**Always open through `withAppDB`, never a bare long-lived `openAppDB`.** A connection left open holds the schema version and blocks the next upgrade in every other tab — a v7→v8 upgrade deadlocked on a stale tab and rendered a blank page with no error. The Service Worker outlives individual events, so this matters most there.

## API Client

All `fetch()` calls live in `src/api/`. Files with a test seam have a paired `.mock.ts` companion and a `"imports"` alias in `package.json`:

| Alias | Module | Mock |
|---|---|---|
| `#api/syncClient` | `src/api/syncClient.ts` | `src/api/syncClient.mock.ts` |
| `#api/syncApi` | `src/api/syncApi.ts` | `src/api/syncApi.mock.ts` |

```json
"#api/syncClient": {
    "test": "./src/api/syncClient.mock.ts",
    "default": "./src/api/syncClient.ts"
}
```

In test files, `vi.mock` intercepts the alias before imports run:
```ts
vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));
import { fetchSyncOps } from '#api/syncClient'; // gets vi.fn() from mock
```

Tests make no network requests: `src/tests/setup.ts` replaces `fetch` with one that rejects, so code that reaches the auth client or the sync orchestrator fails as it does with no server running instead of talking to a dev server on port 4000. A test that needs an answer stubs `fetch` (`vi.stubGlobal`).

The mock companion exports `vi.fn()` instances. Tests configure per-test behaviour with `vi.mocked(fetchSyncOps).mockResolvedValueOnce(...)` and reset call history with `vi.clearAllMocks()` in `afterEach`.

## Sync Architecture

### Bootstrap (first-run)

When `_authenticated.tsx` mounts and no sync cursor exists for the account, `bootstrapFromServer()` runs:

1. `GET /sync/bootstrap` → server returns full snapshots of all entities
2. Bulk-insert into IDB stores
3. Write the sync cursor from the snapshot's high-water mark

After bootstrap, incremental pulls start from that cursor, so no old ops are replayed. The cursor must come from the snapshot's high-water mark, **not from "now"** — a concurrent server-side import writing ops at an earlier `ts` would otherwise never be pulled, leaving rows in the DB that the app never shows.

### SSE (real-time tab updates)

`db/sseClient.ts` holds a module-level `EventSource` singleton. `_authenticated.tsx` opens it when the device is online and closes it on unmount or offline.

When another device pushes a change to the server, the server broadcasts an SSE message. The client's listener syncs just that account (`db/announcedAccountSync.ts`; one that never bootstrapped here waits for a sync pass instead):
1. `flushSyncQueue()` — sends any locally queued ops first
2. `pullFromServer()` — fetches ops newer than the cursor, applies to IDB (last-write-wins on `updatedTs`; a losing item snapshot still hands its server-owned calendar fields to the newer local row — same owner, same event only; `db/calendarLinkMerge.ts`)
3. `refreshItems()` / `refreshPeople()` / etc. — re-reads IDB → React state

EventSource reconnects automatically on error. A channel's first connect, and a reconnect after an outage longer than a scheduled stream rotation (`ROTATION_RECONNECT_WINDOW_MS`), fire `onConnected`, which runs one coalesced catch-up pull for all channels (deferred into the running pass's own catch-up when a sync is in flight) — a change broadcast while a channel was connecting reached no one, and the review-start brief sweep writes exactly in that window after a page load. **Be careful adding per-message refetches** — an SSE fan-out that triggers a per-tab pull that triggers another fetch has previously burned the Cloudflare Worker free-tier daily request limit from the user's own open tabs alone.

### Opening and resuming

Three passes, fastest first, so the screen never waits for slow work:

1. **Quick refresh** (`db/refreshAccounts.ts`) — one `/sync/pull` per account, all at once, repainting as each lands. A pull names its account (`expectUserId`) and the server serves any account signed in on the device, so pulls take **neither the session gate nor a cookie pivot**. Bootstrap and push still need the pivot.
2. **Full sync** (`runFullSync`) — account by account under the session gate: push the queue, pull or bootstrap, recovery paths, routine seeding. The supervisor retries it until the latest one succeeded, because the quick refresh can look current while a push still fails.
3. **Calendar sync** (`syncCalendars`) — never awaited by the other two; a run can take minutes. Boot, resume and reconnect send `trigger=background`, which the server skips within 5 minutes of the last run; `syncAndRefresh()` (user actions) always runs.

**The active pointer during a pass.** The full sync points IndexedDB's `activeAccount` (and the cookie) at each account while it syncs it and puts the user's account back when it ends. Rules that follow:

- Code that asks "which account is the user on?" reads `getIntendedActiveAccount` (or the gated `readSettledActiveAccount`), never a bare `getActiveAccount`. It sees past this page's own pass (`activeAccountChoice`) and past a pass in **another tab**, through the pivot record below.
- **Every pass registers as pivoting, also on a device with one account.** The user's own account is sent under the cookie in place (`sendOwnAccountChanges`), behind the session gate, and only when the cookie can be its own: not while a pass of this page is still pivoting, not — for the first sends — while a pass in another tab is (`isPassPivotingElsewhere`), not when the account is no longer the one the user is on. `syncSingleUser` is for *other* accounts only — it needs a multi-session entry, and a single-account device has none.
- The pivot records the account it left and the account it pointed the device at, in the same transaction (`pivotActiveAccount` writes `activeAccount['beforePivot'] = { userId, toUserId }`). `setActiveAccount` clears it; `recoverInterruptedPivot` in `main.tsx` restores it at startup — a reload or a closed tab in the middle of a pass must not bring the device back on the other account, however much later the app is reopened. The record is believed only while the `active` pointer still names `toUserId`: a build that knows nothing of the record (a rollback) moves the pointer and leaves the record, which then describes a pivot long over. Known gap: such a build switching the user to exactly the account the dead pass was syncing leaves a record that still reads as true. Never move the pointer for a pass with `setActiveAccount`.

**One rule for unsent changes (`db/unsentSends.ts`): while a page is open and online, an account on this device that has unsent changes has a send scheduled.** Every send — a local write's (`dispatchOpFlush`), the SSE path's, the manual check's, a retry — goes through `sendUnsentNow`, and every one ends by looking at the queue: changes left → one timer for the account, none → no timer. The timer is set from the queue, never from the kind of failure, so a new way for a send to give up (a pass in another tab holding the cookie, a pass that outlived the session gate, the flush lock not granted, a 5xx) cannot leave an edit with nothing due to send it. **Do not add a retry anywhere else; do not add a send path that bypasses `sendUnsentNow`.** What the failure decides is only the wait: growing steps (2 s, 5 s, 15 s, 1 min, 5 min, then every 15 min); the slowest step at once for a queue the server refused with a 4xx on a push whose cookie was checked (`unsentSendRefusalOf` — and edits behind a refused queue send nothing: the Cloudflare daily request allowance — for as long as the change that was at its head is still queued; a push answered 400 `session_user_mismatch` is a wrong cookie, not a refusal); and no timer where time does not help, each with its own wake-up — offline (the `online` event), a dead session (the reauth store), a device the server forgot (the recovery store), a page reloading onto a picked account (the next page, or the pick being withdrawn). A sync pass that ends, and a page that starts, look at the queue too. An edit's own send does not ask whose cookie it is (one request per edit); the timer's send and the manual check's do. `AppDataProvider` turns the rule on (`startUnsentSends`); the Service Worker never does.

`lib/refreshStatus.ts` tracks the quick refresh for the phone top bar (`RefreshStatusLabel`): "Updating…", "Can't reach server", "Offline", and nothing once current.

### Account deletion (evaporation)

A deleted account must vanish from every device, including one offline for a year. Three signals, all ending in `db/evaporateUser.ts`:

- **Tombstone probe** — `multiUserSync.ts` asks `GET /auth/user-status` (via `#api/accountApi`) for every logged-in account before the per-user loop, throttled to once per 10 minutes per account (every request is billed through the Cloudflare Worker); a dead session (401, or no multi-session entry) forces the probe. Any non-200 is `unknown` and never evaporates (fail-open).
- **SSE `account-deleted`** — `sseClient.ts` closes the channel and hands the id to the provider.
- **Cross-tab broadcast** — a `storage` event (`contexts/accountEvaporatedEvents.ts`), sent only AFTER the survivor's IDB pointer and session cookie are written, so a tab that reloads on it boots onto a coherent state.

Rules that came out of review: never evaporate inside a sync pass (IDB's active pointer is then the account being synced — collect the deleted ids and evaporate after the session restore); every "leave this account" reload goes through `reloadDestination` (`/` while another account remains, else `/login`) so two tabs racing each other agree; `navigator.serviceWorker.ready` never settles without an active worker, so the push unsubscribe is gated on notification permission and bounded. Settings → "Your data" (`components/settings/AccountDataSection.tsx`) runs delete/export through `withActiveAccountSession` and sends `expectedUserId` so a drifted cookie can never delete the wrong account.

### Push Notifications (background sync)

`db/pushSubscription.ts` registers a Web Push subscription so the Service Worker can receive server notifications even when the app tab is closed.

1. On mount (and when online), fetch VAPID public key from `GET /sync/config`
2. Call `PushManager.subscribe()` with the VAPID key
3. `POST /push/subscribe` with the push endpoint + stable device ID
4. Server stores subscription; on any push, broadcasts a Web Push notification
5. `serviceWorker.ts` intercepts the `push` event and pulls **every** account in the background (`db/refreshAccounts.ts`), then tells open tabs to re-read IndexedDB

The notification is shown whatever becomes of the pull: iOS cancels the subscription of an app whose push events show nothing.

Degrades gracefully — returns early if the browser lacks Service Worker or PushManager support.

### Offline Sync Queue

**A local edit has one door: `commitLocalChanges` (`db/localWrite.ts`).** It writes the row(s) and the op(s) that carry them in a single IndexedDB transaction — a row without its op is an edit the server never hears of, and one the replica check would later undo. Build the changes with `rowCreated` / `rowUpdated` / `rowRemoved` / `rsvpRecorded`; pass every row of a multi-row step in one call. Never `db.put` / `db.delete` a synced store or the queue elsewhere: `tests/localWriteDoor.test.ts` lists the few modules that may (server state coming in, the account wipe, recovery) and fails on any other. Inside the helper nothing but the transaction's own requests runs between opening it and `tx.done` (IndexedDB auto-commits an idle transaction): the account is resolved before, the flush dispatched after. A write that finds the connection gone (Safari drops it in the background; `selfHealingDB.ts` retries single requests, not transactions) waits for the reopen and runs once more through `withRetryAfterConnectionLoss`; because the first commit may have landed unseen, every queue row carries the random id of its write (`writeIds`, stripped from the push body like `pushAttempted`): a second run that finds its id writes nothing — rows included, so it cannot go over a newer row another tab wrote meanwhile — and one that finds none skips a delete whose row is already gone with no create queued — together with the same write's earlier ops for that entity, which would otherwise bring the row back (`hasLandedBefore`, `opsAlreadyDone`). Whether a push has carried a queue row is on the row — `pushAttempted`, written by `markPushAttempted` (`db/pushAttempts.ts`) before the request is sent, so every tab and the Service Worker see it; a delete keeps a carried create and goes out behind it. A row without the mark was queued by an earlier build and counts as carried. A gesture whose steps can be planned up front (routine split, routine delete) commits them in one call.

Every mutation appends a `SyncOperation` (`types/MyDB.ts`) carrying `userId`, `entityType`, `entityId`, `opType`, `queuedAt` (ISO, replay order) and the full `snapshot` (`null` for a delete). `userId` is required so a multi-account flush can fan out per user without cross-account leakage.

Redundant ops per entity are collapsed when the op is queued, inside that same transaction (`planQueueWrites`):

| Sequence | Result |
|---|---|
| create → update | merged into a single create with final snapshot |
| create → delete | both dropped — only while no push has carried the create; once one has (acknowledged or not), the create stays and the delete goes out behind it |
| update → delete | single delete |

`POST /sync/push` sends the collapsed ops. Ops are removed from IDB only on a successful response. That response names the rows the server stored under another `updatedTs` than the one pushed (`restamped` — a pushed timestamp ahead of the server's clock is clamped); `settleAcknowledgedPush` adopts the stored value in the **same transaction** that removes the sent ops, and only on a row that still carries the pushed timestamp, and only downwards (the server clamps; a higher value is ignored) — a row edited since keeps its own, and its queued op gets its own answer. Keep it one transaction: ops removed without the adoption leave a future timestamp no later push will ever correct. The one exception is deliberate: when the adoption cannot be written at all (storage full), the acknowledged ops are removed without it and a warning is logged — keeping them would re-push the same batch on every flush and jam the queue behind it. A server-side 400 on any op in the batch jams the queue permanently — see the op-schema warning in the root `CLAUDE.md`.

`flushSyncQueue()` is called:
- In `_authenticated.tsx` on mount and on every `online` event
- From the Service Worker `sync` event (Background Sync API — Chrome/Edge only)

**Cross-context flush lock.** Every context's flush serializes on the `gtd-sync-flush` Web Lock (`db/crossContextLock.ts`): a flush that finds another tab or the Service Worker mid-push **waits** (bounded, `PUSH_TIMEOUT_MS` + 15s) and then drains whatever is left, so a fire-and-forget dispatch from a local write is never silently dropped. The IDB `deviceMeta.flushingTs` marker is only the fallback for browsers without Web Locks — it cannot wait, so it skips while held and self-heals after 30s. `pushSyncOps` carries a 60s deadline (`api/syncPushLimits.ts`) so a hung request cannot pin the lock until Cloudflare's 100s origin timeout (the 2026-10-03 "Mark done pushed ~100s late" incident); batches are capped at `PUSH_BATCH_MAX` ops because `/sync/push` has no idempotency key — an aborted request the server still applied is re-inserted on retry, so the deadline must never race a slow-but-progressing push. Known window: a flush awaited inside `withSessionGate` can outlive the gate's 10s timeout while waiting for the lock; if another pass pivots the cookie meanwhile, the late push hits the server's misroute guard (400, ops stay queued, and the schedule in `db/unsentSends.ts` sends them again). `flushInFlight` is keyed per `userIdFilter` so a waiting flush for one account is never handed to another account's pass.

### The replica check (verify and heal)

A pull delivers changes; it cannot show that the device *differs* from the server once they were delivered. `db/verifyReplica.ts` does: it compares a fingerprint of `(type, id, updatedTs)` over every row of one account with the server's (`GET /sync/digest`; the hashing in `lib/replicaDigest.ts` mirrors `api-server/src/lib/replicaDigest.ts`, pinned by the same fixtures in both test suites) and repairs what differs. Design, races and measurements: `docs/plans/sync-convergence.md` § 5 Phase 1.

- **When and where** (`db/replicaCheckRunner.ts`): after a complete pull or bootstrap (`db/pullCompleted.ts` is the seam; `AppDataProvider` registers the listener), once per page load and then when the account's last check — by any tab, the time is shared — is an hour old; and from Settings → "Check sync now" (`checkReplicaNow`). **Window contexts only**: the Service Worker registers no listener (a push event has seconds, the check waits 8). One check per browser at a time (Web Lock `gtd-replica-verify`); a tab that loads beside one that matched within the last minute adopts that result.
- **The rules that keep an unsent edit safe — do not relax any of them.** The check does not start while the account has queued ops, and sends nothing itself — the schedule in `db/unsentSends.ts` does. Old is not stuck: a queue is stuck when its oldest op is a day old (`QUEUE_STUCK_AFTER_HOURS`) AND the server refused it — a 4xx other than 401 on a push whose cookie was checked (`unsentSendRefusalOf`). Only then does the user see "stuck" in Settings and the server get one `blocked` report per page load; offline, a 5xx, a dead session and "nothing has tried yet" are plain waiting. "Check sync now" sends what is unsent once before it pulls, also a refused queue. A difference is repaired only if it showed identically in two looks 8 s apart (`REPLICA_SETTLE_MS`, longer than the pull cursor's 5 s holdback) with a fresh pull between them. The repair is ONE transaction over the queue, the account and the row's store, and re-reads all three inside it: a row with a queued op, a row that is no longer byte-for-byte the one the check looked at, a row whose account left the device, and a row this device deleted and whose delete echo is outstanding are all left alone. Before that transaction — and **before the `gtd-sync-apply` lock is taken**, so a blocked open of the second database (bounded at 10 s, then `backupFailed`) can never stall pulls or sign-outs — the replaced row is copied to the check's own database; **no copy, no repair** for that row, while repairs that need no copy (a row the device lacks) go on. A copy whose row was then left alone (`unsentOp`, `changedMeanwhile`, account gone) is deleted again. The look after the repairs ignores rows with a queued op and rows this check did not confirm: a healed device with a change in flight ends `repaired` with `notCompared`, which is not a match (`isReplicaMatch`) — no badge, no `lastVerifiedTs`, a re-look in a minute. A check never repairs twice in one run, and a row repaired three times in 24 hours is left and reported (`notSticking`) instead of being repaired for ever.
- **Its own database, `gtd-replica-check`** (`db/replicaCheckStore.ts`): the copies of replaced rows (kept 30 days) and the per-account check state. Deliberately NOT a store of `gtd-app`: a version bump there cannot be rolled back (older code gets a `VersionError`), whereas an older build simply never opens this one. It holds user content, so `wipeUserData` wipes it and the recovery export includes it (both already wired); the runner also drops copies of accounts no longer on the device, which covers a sign-out performed by an older build, and `sweepKeptCopies` does the same at startup (`main.tsx`) without needing a check — the last account signing out mid-check, or a crash in that window, would otherwise leave copies for ever.
- **What the user sees**: the freshness badge's "verified" means the fingerprint matched (`isReplicaVerified` in `lib/syncFreshness.ts`); against a server without the routes (404) the check is skipped quietly and the badge falls back to "a pull landed". After a repair every list is re-read (`onReplicaRepaired` → `triggerAppResourceRefresh('all')`, in this tab and, through a BroadcastChannel, the others); an open editor takes the repaired row the way it takes a pulled remote edit (text being typed is kept and autosaved on top — `e2e/sync-replica-check.spec.ts`). Settings → Sync check says "entries", never "rows"; offers the kept copies as a download when there are any (`downloadReplacedRows`); and tells a failure apart: signed out, server unreachable, server error, or an error in the app (the last two are `console.error`ed).
- **Writing a synced row outside `commitLocalChanges` is now visibly wrong**, not just risky: the next check removes or overwrites it. A test or dev tool that needs a row the server does not hold says so (`__gtd.corruptRow`).

## `_authenticated.tsx` Boot Sequence

This layout route is the central orchestrator for all authenticated state.

**`beforeLoad`** → `authenticatedRouteGuard` (`routes/-authenticatedRouteGuard.tsx`), which runs before render:
- Calls `fetchSessionSafely()` (wraps `authClient.getSession()`, tolerating a network error)
- If offline and device has a cached account → allow through (offline access)
- If online but no session → redirect to `/login`

**On mount**:
1. Reads entities from IDB and seeds React state (instant, no network)
2. If online: the quick refresh and, behind it, the full sync (see "Opening and resuming")
3. Open SSE connection
4. Register push subscription

**Provides:** `AppDataProvider` to all child routes, and `Outlet` inside the app shell (sidebar nav + mobile app bar).

Note that `AppNav` double-mounts, so state that must survive a remount (e.g. the reauth banner) belongs in a module-level store, not component state.

## Directory Orientation

```
client/src/
├── main.tsx / App.tsx           # opens IDB; creates the router and injects db context
├── serviceWorker.ts             # custom Workbox SW: precache, background sync, push
├── routes/                      # file-based routes; _authenticated/ is the protected app
├── contexts/AppDataProvider.tsx # shared authenticated state
├── data/                        # React 19 cached-promise resources (appResource, …)
├── db/                          # IDB schema + per-entity {Helpers,Mutations} + sync machinery
├── api/                         # every fetch() call, plus .mock.ts test seams
├── hooks/ · lib/ · components/  # React hooks · pure logic · UI
├── types/MyDB.ts                # IDB schema types (Stored* interfaces)
└── constants/globals.ts         # API_SERVER URL
```

Per-entity IDB access is split `<entity>Helpers.ts` (reads) / `<entity>Mutations.ts` (writes, always through `commitLocalChanges`). Follow that split when adding an entity.

## Coding Standards

### React

- Prefer co-locating state as close as possible to where it is used; only lift state when two sibling components genuinely need to share it.
- Custom hooks are the extraction unit for reusable stateful logic — not utility functions with `use*` names for logic that doesn't touch React state or refs.
- Avoid `useEffect` for derived state; compute it inline or with `useMemo`.
- Never read from a ref during render — refs are for imperative escape hatches, not rendering logic.
- **Never suppress `useExhaustiveDependencies`** — list every reactive value the effect reads. If exhaustive deps would cause unwanted re-runs, the effect is structured wrong: split it, gate its action with an early return on stable conditions, or move the logic out of an effect entirely; restructure rather than `biome-ignore`. `useState`/`useReducer` setters are stable and may be omitted; props, derived values, `navigate` and refs read via `.current` inside the body must be listed.
- Effects that subscribe — `EventSource`, `addEventListener`, `BroadcastChannel`, observers, Web Locks — must clean up on unmount. A missing cleanup is a defect, not a style issue.
- IndexedDB, read through `useAppData()`, is the source of truth for every synced entity. Never mirror its rows into component `useState`; read the provider's lists and call the matching `refresh*()` after a write. Local `useState` is for UI-only state: open/closed, drafts, pending-row sets.
- No `forwardRef` — React 19 passes `ref` through props. A reusable component's props extend `React.ComponentProps<'…'>` (or the wrapped Base UI part's props) plus its own; an incoming `className` is merged last via `clsx`, never dropped or overridden. Never name a prop `role` — it collides with the ARIA attribute already in `ComponentProps`.

### React 19 & Suspense

- React 19 features are first-class: `<Suspense>`, `use()`, `useTransition`, `useOptimistic`, `useActionState`, `useFormStatus`, `useDeferredValue`, `lazy()`, `cache()`. Reach for them before hand-rolled `useState<boolean>` loading flags or `useEffect`-driven async patterns.
- For data reads: write a cached promise (e.g. `data/appResource.ts`, `data/initialAuthBundle.ts`, `prefetchCalendarOptions` in `hooks/useCalendarOptions.ts`) and `use()` it inside the consumer. Two consumers reading the same key share the same promise — that's how Suspense de-dupes. A `use()` reader over a cache that can return `null` will spin: make sure the miss path populates the cache rather than re-throwing every render.
- Wrap consumers in a Suspense boundary at the right granularity: route-level for the whole-page initial read (`_authenticated.tsx` does this for the `AppData` resource), per-section for hooks that suspend a smaller area, and `<AppErrorBoundary>` (mode `'page'` or `'inline'`) outside every Suspense boundary so a thrown rejection has somewhere to land.
- For background refreshes that should not flash a fallback (sync, SSE, push): drop the cache entry and swap the snapshot in inside `startTransition`. The provider in `data/AppResourceProvider.tsx` does this — it registers its `refresh(scope)` through `registerAppResourceRefreshHandler`, and callers fire it via the module-level `triggerAppResourceRefresh` (`data/appResource.ts`) without importing context.
- For mutation pending state: `useTransition` is the default — its `[isPending, startTransition]` replaces the `useState<boolean>` + manual `try/finally` toggle. Keep a `useRef` alongside if you need to dedupe rapid double-submits (transitions don't dedupe).
- Exception: when a mutation surface needs richer state than a single `isPending` boolean — per-action error messages, per-row pending sets, error/recovery UI — keep `useState`. Examples in this codebase: `useAccounts`'s `pendingAction` enum + `actionError`, `PersonalApiTokens`'s `revokingId` + `actionError` alongside its `useTransition`, the `PendingReassignProvider` overlay map.

### Test IDs

- `data-testid` values are camelCase: `inboxItem`, `clarifyButton`
- Prefer `data-testid` over selecting by text or CSS class — text changes break tests, class names are implementation details
- When a component renders many instances (list rows, chips), disambiguate with a data attribute carrying the entity id (`data-item-id`, as `ROW_ITEM_ATTR` in `hooks/useNextActionsDrag.ts` does) rather than mangling the testid (`inboxItem-<id>`). A testid names a role; the attribute names the instance.

### CSS / Styling

The UI is built from the design system in `src/designSystem/` (Base UI + typed CSS Modules + tokens) — its own [`CLAUDE.md`](src/designSystem/CLAUDE.md) holds the layer contract, the token rules and the component contracts the app relies on. **No MUI, no Emotion**: build from a DS component, or from plain elements styled by a module.

- Use **typed CSS Modules** for all custom styling (`Component.module.css` beside `Component.tsx`; `generate-typed-css-modules` regenerates the committed `.css.d.ts`). No `styled()` / `styled-components`, no Tailwind, no other CSS-in-JS.
- **Static vs dynamic.** Only static styling belongs in the module. A genuinely dynamic value — a prop- or state-driven number, a per-account colour — goes in through `style`, preferably as a custom property the module reads (`style={{ '--account-color': color }}`). Never `style` for appearance a class or a data attribute can express.
- **Design decisions live in the tokens** (`src/designSystem/tokens/variables.css`) and the DS components: colour, type ramp, spacing, radius, z-index. If several modules restate the same value, that's a missing token or a missing DS component — add it there.
- **Variants are data attributes**, never class-name maps: `data-selected={isSelected || undefined}` styled as `&[data-selected]`.
- **Never `!important`, never outspecify.** App modules are unlayered and beat every `@layer gtd.*` rule, so a plain class always wins over a DS component's own styles.
- **`rem`, not `px`**, for sizes and spacing. Hairline borders, outlines and shadows (`1px solid …`) are the accepted `px` case.
- Colours, type sizes and z-indexes come from tokens (`var(--color-divider)`, `var(--type-sm-size)`, `var(--z-app-bar)`) — no raw colour, no literal `font-size`, no bare z-index. `stylelint.config.js` (`npm run lint:css`) enforces this together with logical properties only (`margin-inline-start`, never `margin-left`).
- Never center with the `left: 50%; transform: translateX(-50%)` hack — use flex/grid alignment.
- Global rules (the reset, `.srOnly`) live in `src/designSystem/tokens/base.css`; global custom properties in `tokens/variables.css`.
- **Never concatenate classNames with array `.join(" ")`.** Use `clsx`: `import { clsx } from 'clsx'`.
- **Never use bracket notation for CSS Module classes** (`styles["preview"]`). Use dot notation (`styles.preview`) — `generate-typed-css-modules` ensures all classes are typed and accessible this way.

### Storybook — stories are the visual tests

Stories are how test-first shows up for components (root `CLAUDE.md` § Tests): write the story for a state before or alongside implementing it, not after. They are **not** part of `npm run test` here, so render them (`npm run storybook`, port 6006) to verify a change — don't assert "it looks right" from code alone. The a11y addon reports violations on every story.

- **Every state of every component has its own story**, and the play function must leave the component **in that state** — a state with no story is invisible to review. A collapsible list with scrolling needs separate stories for collapsed, expanded, expanded-and-scrolled-to-the-end, focused, hovered, disabled.
- **Composite components** don't need every state of every inner component — they need a story for **every logical case** of the composite: empty, loading, populated, error, overflow/long content.
- **Per-story arrangement goes in `beforeEach`, not `decorators`** — mocks, module-level state priming (`setRoutineIndicatorStyle('icon')`), permission stubs. `beforeEach` may return a cleanup function, so setup and teardown stay co-located:
  ```ts
  export const ErrorState: Story = {
      beforeEach: () => {
          myMock.mockRejectedValueOnce(new Error('failed'));
          return () => myMock.mockReset();
      },
  };
  ```
  `decorators` wrap the tree in providers (`RouterDecorator`); they do not arrange state.
- **Play function patterns:** query via `within(canvasElement).findByTestId('camelCaseId')`; async assertions via `waitFor(() => expect(…).toBeVisible())`; never `setTimeout`.
- **Bug fixes:** when a fix affects a visible UI state, add a story that reproduces the fixed state — it documents the correct behavior and blocks regression.

### Filters

A page's visibility filter (tickler `ignoreBefore`, archived/visible accounts) must be mirrored by anything that stages items for that page — `reviewFlowState` and the Weekly Review staging in particular. A filter applied on the page but not in staging surfaces items the user has explicitly hidden.
