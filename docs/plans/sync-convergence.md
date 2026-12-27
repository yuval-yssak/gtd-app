# Sync convergence: devices that cannot silently drift

Status: **approved** (2026-12-26), with the corrections in §9. Phases are built in order on one pull request, with no approval per commit. The owner tests on staging and deploys to production.
Phases stay separate commits, so each can ship alone: `staging`, then `production`.

## 1. The goal

> When a device has no unsent edits and says "synced", every row it holds is identical to the server's.
> If that is ever false, the device finds out and repairs itself without the user doing anything.

Two halves, and both are needed:

- **Prevent:** remove the mechanisms that create drift (phases 0, 2, 3, 4).
- **Verify and heal:** compare and repair, whatever the cause (phase 1). This half covers the bugs
  nobody has found yet, and it measures whether the prevention works.

## 2. Evidence (production, 2026-12-23)

One Chrome device was compared row by row with the server.

| Finding | What it shows |
|---|---|
| Work item `3da45a02-e83f-49c9-bf16-727d58bd6c44`: server `done` at 2026-11-10T12:37:04, device still `waitingFor` from 08:30:47. The only stale item of 10,654. | A change was skipped and its op later purged. The device pulled for 43 days without recovering. |
| Personal account: 18 stale briefs, exactly the unbroken run 2026-10-21T07:30:56.466 to 07:31:15.194. Neighbours on both sides arrived. | The cursor jumped over a time range. |
| Personal item `c17a2526-fc2d-41d5-a068-6aecc418974e` (created 2026-10-15) missing on the device. | Same signature. |
| Personal routine `956af2fe-0528-4433-be50-c07cbe0a2b61`: device `updatedTs` 17:46:31.600, server 17:46:26.408, queue empty. Happened 2026-12-23, on current code. | The server moved a row's timestamp backwards, so the device rejects the server's version for good. |
| About 360 `412 session_user_mismatch` answers in 8 days. | Sync requests regularly go out under the wrong account. Before `9a3767c` (2026-11-17) those were answered with the other account's data. |

**Confidence.** The routine case is proven from the Cloud Run logs. For the skipped ranges, the cursor
jump is proven by the data. That the wrong-account pull caused it is the best explanation, not a
proven one: the November logs have expired. The plan does not depend on it being right.

## 3. Root causes

**R1. Delivery is assumed, never checked.** One cursor means "I have everything before this", and the
op log is purged on that claim. A single wrong advance is permanent, and the device still marks the
account as verified.

**R2. Every device re-decides who wins, using wall clocks.** The server has already picked the winner.
The device then compares `updatedTs` again and may disagree. Any backwards or skewed timestamp becomes
permanent drift.

**R3. There is no single way to write a row on the server.** 72 call sites in 15 files write synced
collections directly (37 in `routes/calendar.ts`), next to the shared pipeline. Each one
handles its own timestamp, op and stale reads. Row and op are separate writes, so a crash between them
leaves a change no device hears about.

**R4. A refused push leaves the device wrong.** `skipped_stale`, `skipped_duplicate_key` and
`skipped_missing` all answer `200 {ok: true}`. The device removes the op and keeps showing an edit the
server refused. Quarantined ops are excluded from the pull, so no correction follows.

**R5. Local writes are not atomic.** `putItem` and `queueSyncOp` are separate IndexedDB transactions.
A tab killed in between keeps a change that is never sent.

**R6. "Which account?" is ambient state.** The session cookie is shared by every tab and pivoted back
and forth. R1's wrong-account pull is one symptom; the session gate, the pivots, the restore logic
and the 412s all exist to manage it.

**R7. A fast device clock poisons its own row.** The server clamps a future `updatedTs`, but the device
keeps its own. The client's poisoned-watermark escape starts at 5 minutes, so a device 2 minutes fast can
reject a server edit for good.

## 4. Target design

### 4.1 The server numbers every change

- Each user has a counter, `head`. Each committed change to a synced row takes the next number and
  stores it on the row as **`rev`**.
- `rev` answers "which version is newer". `updatedTs` goes back to being information for people, with
  one exception (§4.3).
- Counter, row, tombstone and op commit in **one Mongo transaction**. The counter document serializes
  a user's commits, so a reader that sees `head = 120` can rely on everything up to 120 being visible.
  This replaces the 5-second holdback, which only assumes it.
- **Owner moves** commit both accounts in one transaction, and the moved row and the source tombstone take
  `max(headA, headB) + 1`, which becomes both accounts' `head`. An entity's `rev` therefore never goes
  down when it changes owner.
- Transactions work on our Atlas tier (a read-only one was tested on production).

### 4.2 Pull returns rows, not history

`GET /sync/changes?since=<rev>` reads `head` first, then returns the current rows and tombstones with
`since < rev <= head`, in one `rev` order across all collections, and `head`.

- **Rows are never purged, so a slow device cannot lose one.** Only tombstones expire.
- Ten edits to one row are delivered once.
- `since=0` is the bootstrap. There is one code path instead of two.
- When `head === since`, the answer costs one small read.
- The new cursor is that `head`, or the last row's `rev` while more pages remain. A row changed mid-read
  is above `head`, so the next pull delivers it.
- **The upper bound is required.** The collections are read at different moments. Without it a page could
  miss item 125, include routine 126, and move the cursor past 125 for good. A page never splits the rows
  of one `rev`.

The op log stays for Google pushback, webhooks and audit. It no longer delivers anything, so purging or
dismissing an op can no longer cost a device a change.

### 4.3 Conflicts are settled once, on the server

A pushed op carries `baseRev`, the version the edit was made on, `clientOpId`, a UUID, and `editedTs`, the
device's time of the edit. The row stores the `editedTs` of the edit it holds, clamped to server time.
`updatedTs` is the commit time and is never compared: an edit made at 10:00 and pushed at 12:00 must not
beat one made at 11:00 and pushed at 12:05.

| Case | Result |
|---|---|
| `baseRev` equals the row's `rev` | Applied. No clocks involved. |
| `baseRev` is older (someone else edited meanwhile) | The later `editedTs` wins, as today. This is the only remaining use of clocks. |
| Row was deleted | Deletion wins, as today. |
| `clientOpId` already processed | Not applied again; the current row is returned. |

**The answer to a push is the current server row, or "deleted", for every op, whether it was accepted
or refused.** The device stores that answer in the same IndexedDB transaction that removes the op. When the
op was accepted, that transaction also moves `baseRev` of later queued ops for the same row to the new
`rev`, so a device never conflicts with itself. Ops for one row inside a single batch are chained the same
way on the server.

### 4.4 The device rule becomes one line

> If the entity has an unsent local op, keep the local row. Otherwise store the server's row when its
> `rev` is higher.

- The skipped row is not lost: the pending push's answer brings the current one.
- A local write saves the row and its op in one IndexedDB transaction.
- `incomingWinsLww`, the poisoned-watermark escape, `unconfirmedDeletes`, `calendarLinkMerge` and
  `rankMerge` become unnecessary on the device.

### 4.5 One door for server writes

```ts
commitEntityChanges(userId, origin, [{ entityType, entityId, change: (current) => next | 'delete' | 'unchanged' }])
```

- `change` is a pure function of the row **as it is inside the transaction**. If someone else commits
  first, Mongo retries it on the new row. A stale overwrite cannot be expressed.
- The door assigns `rev`, `updatedTs` (never lower than the stored one), the tombstone and the op.
- Owner moves use a sibling, `commitOwnerMove(fromUserId, toUserId, …)`, because one `userId` cannot
  express them (§4.1).
- Google calls and notifications run after the commit, never inside it.
- `unchanged` commits nothing, which also ends no-op churn.
- Bookkeeping fields such as `briefStale` and `lastPushedToGCalTs` move behind a separate
  `updateServerOnlyFields`, and are stripped from what devices receive. Today they make 798 items on
  the audited device differ from the server without anyone noticing.

### 4.6 Every device can prove it is in sync

- **Fingerprint:** rows are split into 256 buckets by a hash of their id. Each bucket's hash covers the
  `(id, version)` pairs in it. The version is `updatedTs` in phase 1 and `rev` from phase 3.
- **Check:** compare buckets, list ids only for buckets that differ, refetch only the rows that differ.
  Row contents are never compared or logged.
- **Heal:** the server's row replaces the local one **unconditionally**, unless it has an unsent op.
- **Report:** each repair reaches the server as ids, versions and app version. Expected count: zero.
  Any other number is a bug report we get before you see a wrong item.

## 5. Phases

Tests come first in every phase, followed by the usual checklist and both reviewers where relevant. A
phase is committed once its checks pass and the reviewers approve.

### Phase 0: stop the known causes (small)

1. **No backwards timestamps.** Separate the calendar run's start time (time windows, "today") from
   the write stamp. Every sync write that stamps `updatedTs` today stamps
   `max(now, stored updatedTs + 1 ms)`. Where the same write also sets `lastSyncedFromGCalTs` to the run's
   time, both get the **same** value: `isMissedPush` reads a later `updatedTs` as an unsent local edit and
   would push Google's own change back. Anchors holding Google's `event.updated` stay as they are.

   *As implemented* (`api-server/src/lib/monotonicStamp.ts`): the stamp is
   `stored <= clock ? clock : stored + 1 ms`, where `clock` is the run's start, computed inside the Mongo
   update from the row as stored. A row **level with the clock keeps the clock** instead of moving 1 ms
   past it. Why: a run writes some rows twice, and its first write stamped `lastSyncedFromGCalTs` to
   that same instant; lifting the second write by 1 ms would leave `updatedTs` ahead of the anchor,
   which `isMissedPush` reads as an unsent edit. The price is that two writes of one run can leave a
   row with the same `updatedTs` and different content. Devices still converge, because a tie goes to
   the incoming op, but an `(id, updatedTs)` fingerprint cannot see the second write — see the
   Phase 1 prerequisites.

   *Superseded by the Phase 1 prerequisites* (built 2026-12-26): the stamp is now strict,
   `stored < clock ? clock : stored + 1 ms`, so no two server writes leave one `updatedTs`. A row
   level with or ahead of the clock moves 1 ms, and an anchor that was level with the stored
   `updatedTs` (`LEVEL_ANCHOR_FIELDS`) moves with it in the same update, unless that write sets the
   anchor itself.
2. **Exceptions write** (`calendar.ts` ~5775): it replaces the whole routine from an earlier read.
   Change it to set only `routineExceptions`, then record the op from the re-read row. It keeps leaving
   `updatedTs` alone: `resolveInboundNotes` compares it with Google's time, so a bump would reject newer
   notes from Google.
3. **Dismiss and Retry in Sync issues** stop deleting op rows that devices may not have pulled. Clear
   the failure markers instead; the reliable redesign stays in Done item
   [cba00962-a542-4a0f-bf69-66b1ab015744](https://getting-things-done.app/item/cba00962-a542-4a0f-bf69-66b1ab015744).
   Phase 3 makes the deletion harmless.
4. **`expectUserId` becomes required** on pull and bootstrap. First confirm from the logs that no live
   client omits it. Confirmed on 2026-12-26 against the full 30-day log retention (2026-11-26 to
   2026-12-26): 49,231 pulls and 25 bootstraps on production, every one with `expectUserId`, none missing
   or empty. The logs cannot show a device that made no request in those 30 days; such a device, if it
   still runs a build older than 9a3767c, gets a 400 on pull or bootstrap until it reloads into the
   current build. Its queued edits are pushed before the pull and are not lost.
5. **Fast clocks (R7).** When the server clamps a pushed `updatedTs`, the push answer names the row and the
   stored value. The device adopts it if the row still carries the timestamp it pushed. The field is
   additive, so old clients and servers keep working.

6. **Ops for one row apply in order, and only onto the row they read.** Added in review. A pushed
   batch applied its ops in parallel, each a read followed by an unconditional replace: of two edits
   to one row the older could win, a create-then-delete left the row behind, and a write landing
   between the read and the replace (the Google link stamp) was overwritten. Now a batch is grouped by
   row — rows in parallel, a row's ops in batch order — and the write is a compare-and-set on the row
   as read, never an upsert; on a miss the op is re-read and re-decided (`lib/applyOpToStoredRow.ts`).
   The op log is written after the apply, in batch order.
7. **Google pushes for one row go out in order.** Added in review. Each applied op fired its Google
   push concurrently, so Google could end on the older edit and later write it back into Done. Pushes
   are queued per row, in apply order, across requests (`lib/notifyChange.ts`); one failing does not
   block the next.
   - *A push that never answers.* Each HTTP request of a queued push is cut off after 20 s by the HTTP
     client itself (`GCAL_PUSH_REQUEST_TIMEOUT_MS`), which stops waiting — it cannot undo a request
     Google already accepted — and fails the
     ordinary way: a retryable Sync issue on the op. A timer around the whole push was rejected: it
     would free the queue while the request kept running, so the old edit could land after the next
     one. A create that reached Google before it was cut off leaves an event and no link; the next
     push of the row (an edit, Retry, or the backfill of the next sync) hits the same deterministic
     id, relinks that event, stamps the link and now also pushes the row's current state, because the
     event still holds what the row said at the first attempt. The relink stamps both anchors at the
     row's `updatedTs` as read (`anchorsOfLinkStamp`, `rowAsOf`), not at the time of the stamp: the
     link stamp itself moves `updatedTs` past them, so until the catch-up push lands the row stays a
     missed push — Retry and the sweep still send it — and the next inbound sync does not take the
     earlier attempt's event as newer than the row. Before this, a catch-up that failed left Google
     on the old state with nothing to resend it, and the next sync wrote that state back over the
     local edit. *Not covered: routines.* The routine create path (`createOr409Relink` in
     `pushRoutineCreate`) relinks a series the same way and still stamps `lastPushedToGCalTs: now`
     without a catch-up push; a series push has more moving parts (cap, exceptions, shared series)
     and is left to the calendar reconciler. Left: a request Google had already
     accepted when it was cut off can still be applied by Google after a later push, and an
     idempotent request (GET, DELETE) is retried by the client, so one push can take a multiple of
     20 s. Only queued pushes have the limit; every other Google call has none.
   - *Not covered: requests that overlap.* The place in the queue is taken when an op is fanned out,
     which for a batch is after the whole batch has been applied and logged. A second request for the
     same row that applies while an earlier request is still working through the rest of its batch
     is therefore queued first, although it applied second. The window is the rest of the earlier
     batch, not a few milliseconds.
   - *Not covered: pushes that skip the queue.* SyncIssues Retry (`routes/syncIssues.ts`, items and
     `retryRoutineOp`), and inside a calendar sync run the push after a restore from the last known
     event id (`routes/calendar.ts` ~1929), the push after an orphaned done item is relinked (~2227),
     the missed-push sweep and the outbound backfill. Each can run beside a queued push of the same row.
   - *Not covered: an item and its routine.* The queue key is user, entity type and entity id, so a
     routine's series push and the push of one of its occurrences are in different queues although
     both write the same Google series.

   All of these belong to the calendar reconciler's outbox.
8. **A batch that fails part-way still publishes what settled.** Added in review. The settled ops were
   logged but not fanned out or cascaded; the retried delete of a linked item then had no row to read
   the Google link from, and the event stayed. Fan-out and reference cascades now run for the settled
   ops before the error is rethrown. RSVP replays wait for the retry. The cost is that a settled op
   is announced at least once, not exactly once: the retried batch applies it again (same
   `updatedTs`, and a tie goes to the incoming op) and announces it again. So a webhook subscriber
   can receive the same event twice, with a different delivery id, and the Google update is sent
   twice; the second carries the op's `sendUpdates` choice again, so Google may notify the guests a
   second time if it sees a change. A test pins the double push so that it is removed on purpose
   (the outbox) and not by accident.

*Done when:* a test replays the 2026-12-23 sequence (sync starts, API edit, sync writes) and the device
ends up equal to the server. It must fail on today's code.

### Phase 1: verify and heal (medium, the biggest win)

Two prerequisites, before the healer exists:

- **Atomic local writes (R5).** One helper writes row and op in a single IndexedDB transaction, and all 34
  `queueSyncOp` calls go through it, enforced by a test. Otherwise a tab that died between the two writes
  leaves an edit with no op, and the healer would erase it. Rows already in that state cannot be told
  apart, so the first release keeps the replaced local row for 30 days (§7).
- **Exception writes bump `updatedTs`.** The fingerprint cannot see a change that leaves it alone. First
  give inbound notes their own anchor instead of `updatedTs`.
- **Every content change moves `updatedTs`.** Three server writes change a row and are invisible to an
  `(id, updatedTs)` fingerprint; each must be closed before the healer trusts it:
  - *Strict stamps.* Phase 0 keeps a row level with the run's clock at the clock (item 1). Change the
    stamp to `max(clock, stored + 1 ms)`, and move any anchor that is level with `updatedTs`
    (`lastSyncedFromGCalTs` stamped to the run's time) in the same update, so the row does not start
    to look like a missed push.
  - *RSVP writes* (`lib/rsvpReplay.ts`) change the item's attendees and stamp it, but record no
    snapshot op, so no device ever receives the row the server now holds. They must record an op from
    the stored row like every other write; until then the healer would report every RSVP as drift.
  - *The anchor-only write* in `updateExistingCalendarItem` (`routes/calendar.ts` ~4795, the content
    no-op branch) sets `lastSyncedFromGCalTs` alone. Devices hold that field, so either it stops being
    part of the replicated row or the write is stamped and recorded.

**Built 2026-12-26** (the healer itself is not):

- *Atomic local writes.* `client/src/db/localWrite.ts` (`commitLocalChanges`) writes rows and ops in
  one transaction, applies the queue's collapse rules inside it (`planQueueWrites`, pure) and
  dispatches the flush after the commit. `queueSyncOp`, `queueDeleteThenRemove` and the per-entity
  `put*` / `delete*ById` row writers are gone; `tests/localWriteDoor.test.ts` lists every module that
  may still write a synced store or the queue (server state coming in, account wipe, recovery, one
  dev seed, the push-attempt mark) with its write count, and counts a write whose store name is not
  a literal as well. A loop over rows of one gesture step is one transaction. So are the gestures
  whose steps can be planned up front: a routine split (cap, deletions, trashed open item, tail
  create and, for a calendar tail, its items up to the horizon), a routine delete (trashed items,
  the routine) and the undo of clarify-to-routine (the generated items, the routine and the restore
  of the captured item). Two stay several transactions, each leaving row and op consistent:
  seeding a `nextAction` tail's or a new routine's first items (planned from the stored routine; a
  `nextAction` routine is seeded by the boot tick, a new `calendar` one by the next edit of the
  routine) and disposing an occurrence and creating the next one (the next item depends on reads
  made after the disposal and can end in deactivating the routine; the boot tick seeds a
  `nextAction` routine left without an open item).
  The recovery discard (`deleteQueuedOpsForUser`) is one transaction too.
  A write that finds the IndexedDB connection gone (Safari drops it in the background) waits for
  the reopen and runs once more. Its commit may have landed unseen, so every queue row carries the
  random id of the write that queued it (`writeIds`; a create that absorbed a later update carries
  both; never sent to the server). A second run that finds its id wrote everything the first time
  — the transaction is atomic — and writes nothing, so it cannot put its row back over a newer one
  another tab wrote during the reopen. A write whose ops all collapsed away leaves no row to find:
  a delete that annihilated an unsent create is recognised by its row being gone with no create
  queued, and skipped. Not covered: a first run whose ops a flush sent and removed, or another
  tab's delete annihilated, before the second run looked; the second run then repeats the write
  (an update is re-queued with the same snapshot). A commit record per write would close that.
  Whether a push has carried a queue row is on the row (`pushAttempted`), written before the
  request is sent, so a delete in one context cannot annihilate a create that the Service Worker is
  pushing; a row queued by an earlier build has no mark and counts as carried.
- *Notes anchor.* `notesEditedTs` on items and routines (`lib/notesAnchor.ts`): the apply pipeline
  moves it when a pushed snapshot changes the notes; every stamped server write pins it to the
  pre-write `updatedTs` when absent; an owner move drops it (the row is new under its new owner,
  as at the rollback floor); a row without it compares by `updatedTs`, so nothing is
  backfilled. It is server-only and stripped at every device exit (`rowForDevice` / `opForDevice`),
  because a device holding it would send it back to a rolled-back server whose strict op schema
  rejects it. The exception reconciliation now goes through `writeStamped`. The cost: an exception
  write now moves the routine's `updatedTs`, so a routine edit made offline before a Google-side
  change to one occurrence loses to it as a whole under last-write-wins, where before only the
  exception list was at stake.
- *Strict stamps* as described under Phase 0 item 1.
- *RSVP writes* record an `update` op from the stored row (`publishRsvpWrite`), online and replayed,
  and on the revert after a failed replay.
- *Server-only fields.* `lib/serverOnlyFields.ts` is the one list of fields the fingerprint and
  devices must ignore (`lastPushedToGCalTs`, `lastSyncedFromGCalTs`, `lastSyncedNotes`,
  `notesEditedTs`, and on items `briefStale`, `contentHash`). The anchor-only write is classed there.
  `tests/syncedRowWrites.test.ts` holds the inventory of every write to the seven synced collections
  and fails on an unclassified one, or on a `serverOnly` write naming a field outside the list.
- *Still open for the healer to know about:*
  - Two unstamped writes of replicated fields remain, by decision: `persistHealedLink` and the
    legacy `calendarInstanceEventId` backfill in `withInstanceEventId`. Both record an op from the
    stored row at the unchanged `updatedTs` (stamping would let a sweep-time write beat an offline
    edit), so devices learn the fields, but the fingerprint cannot see a device that missed the op.
  - Devices still hold the older anchors (`lastPushedToGCalTs` & co.) from earlier snapshots, and a
    pushed snapshot can carry a stale copy back. The healer must not compare them; Phase 2's door
    should make the stored value win.
  - The two boot migrations (`calendarItemDuplicateMigration`, `routineDuplicateMigration`) stamp
    by hand and record no op: real drift, which the healer repairs.
  - Two devices can push different content for one row with the same `updatedTs` millisecond.

1. `GET /sync/digest`, `POST /sync/digest/rows` (ids and versions for given buckets) and
   `POST /sync/rows` (current rows by id). All require `expectUserId`.
2. Index `(user, updatedTs, _id)` on the seven synced collections so a digest never loads documents.
   Check index size against the 512 MB tier first.
3. Client `db/verifyReplica.ts`, run after a complete pull with an empty queue: once per app start, then
   at most hourly, plus **Settings → Check sync now**.
4. Races, each with a test:
   - A row with an unsent op, or changed since the check began, is left for the next check.
   - A local-only row is removed only if it existed, unsent-op-free, *before* the request and the
     server confirms it is absent.
   - Differences are re-checked after a fresh pull before being reported, so changes in flight are not
     counted as drift.
   - A row that another context (Service Worker, second tab) restored after this device's delete was
     acknowledged is removed; see known gap 2 below.
5. The "verified" badge means the fingerprint matched, not that a pull finished.
6. Drift reports are logged as errors with ids only. Connected devices shows "Last verified" and rows
   repaired.

*Done when:* an e2e test corrupts IndexedDB four ways (stale, missing, extra, local timestamp ahead) and
each heals without a reload. In production, all devices report clean after their first repair.

**From here on you should not see lasting drift, even before the causes are gone.**

*Known gap until this phase ships, 1:* a device's pull can land while its own push is still waiting for
the answer (since `ce0108c` the quick refresh pulls without flushing first, so this needs no slow
answer). The same stale row results when the adoption cannot be written (storage full): the ops are
removed without it. If the server clamped that push (fast clock, Phase 0 item 5), the device still holds its
future `updatedTs` during that pull, so an edit made elsewhere in between is rejected by last-write-wins;
the cursor moves past it and the adoption that follows does not bring it back. The row stays stale on
that device until it is edited again or the healer repairs it.

*Known gap until this phase ships, 2:* the list of deletes that still wait for their echo
(`client/src/db/unconfirmedDeletes.ts`) lives in the memory of one context. A tab that deletes a row
holds back stale ops for it; the Service Worker and other tabs do not know about the delete once its
op has left the queue. A pull they fetched before the delete reached the server and apply after it
puts the row back, until the next pull delivers the delete. Since `ce0108c` the Service Worker
refreshes every account, so this is more exposed than before. It was left alone here because sharing
the list means a new IndexedDB store (schema upgrade, sign-out wipe, recovery export). The healer
needs a test for it: a row another context restored after this device's delete was acknowledged is
removed by the check (the server confirms it is absent), and a row deleted locally with the delete
op still unsent is left alone.

**The check itself, built 2026-12-26** (items 1 to 6):

- *Protocol.* `GET /sync/digest` answers 256 bucket hashes, a digest over them, the row count and
  the entity types the server serves; the device sends its own digest, and when the two are equal
  the server stamps the device verified — a healthy check is **one request**. `POST
  /sync/digest/rows` (≤ 64 buckets) lists `(type, id, updatedTs)`; `POST /sync/rows` (≤ 200 ids)
  returns rows through `rowForDevice`; `POST /sync/digest/report` (≤ 200 rows) is the alarm. All
  require `expectUserId` (400 / 412 as on pull) and none touches the pull cursor. Bucket = FNV-1a of
  the id's UTF-16 code units folded to a byte; bucket hash = first 16 hex of SHA-256 over the sorted
  `type\0id\0version` lines. Server and client implementations are separate files pinned by the same
  literal fixtures (`replicaDigest.test.ts` in both packages).
- *Index.* `(user, updatedTs, _id)` on the seven collections, replacing `(user, updatedTs)`. The
  digest query is hinted and projected; `explain` shows `totalDocsExamined: 0` (asserted in
  `tests/replicaRows.test.ts`, which fails with a `FETCH` stage on the two-key index). Size on Mongo
  8.0, 20,000 rows: 1.2 MB per collection (≈ 61 bytes a row; 12.2 MB at 200,000) against 0.4 MB
  before — for the 512 MB tier, an account would need millions of rows to matter. Built on existing
  rows in 49 ms (20,000) / 226 ms (200,000) at boot, before the new revision serves; a no-op
  afterwards. The old index is left in place by the code and can be dropped by hand.
- *The check* (`client/src/db/verifyReplica.ts`). Not started while the account has queued ops.
  Look 1 (local rows by the `userId` index → fingerprint → differing buckets → server versions);
  wait 8 s; a fresh pull; look 2. A difference counts only when both looks show it with the same
  server version **and** a byte-identical local row, and its entity has no queued op. The server's
  rows are then fetched and each must still be the version the difference was confirmed against (or
  still absent). Repairs run in chunks of 50 under the apply lock: copies first, then one
  transaction over `syncOperations`, `accounts` and the stores, which re-reads the queue, the
  account and every row before writing. The copies are written before the lock is taken (the
  second database's open is bounded at 10 s), and a copy whose row was then not repaired is
  deleted. A third look decides the outcome; there is never a second round of repairs in one
  check. That look counts as unresolved only a row this check confirmed, at the same server
  version, with no queued op — read after the look. Anything else still different is a change in
  flight: the check ends `repaired` with `notCompared`, claims no match (no badge, no
  `lastVerifiedTs`) and looks again in a minute. At most 2,000 repairs per check (the rest wait for the next).
- *Who runs it* (`db/replicaCheckRunner.ts`). Window contexts, after a complete pull or bootstrap:
  once per page load and account, then when the account's last check by any tab is an hour old;
  Settings → "Check sync now" forces it for every account. One at a time per browser (a Web Lock);
  a tab loading beside one that matched within a minute adopts the result. **Never the Service
  Worker**: a push event's budget is seconds, and a check that dies half-way is harmless but
  useless. Failures back off from one minute, doubling, to the hour.

*Decisions, with what was rejected:*

- **Kept copies live in their own IndexedDB database** (`gtd-replica-check`, stores `replacedRows`
  and `checkState`). Rejected: a new store in `gtd-app` — the version bump makes every older build
  fail with `VersionError`, so a client rollback would brick the app; and the `drafts` store, whose
  rows have other lifetimes and are not per-account. Consequences handled: sign-out and account
  evaporation wipe it through `wipeUserData` (a failure there does not block the sign-out; the
  runner drops copies of accounts no longer on the device, which also covers a sign-out done by a
  rolled-back build); the recovery export's local snapshot carries the copies
  (`replacedBySyncCheck`); they expire after 30 days at the first check of a page load; and **a
  repair whose copy cannot be written is not made** (`backupFailed`, outcome `unresolved`) — the
  copy is committed with `durability: 'strict'` before the repair transaction opens. Rejected:
  repairing anyway and logging (loses the only copy of an orphaned edit on a full disk).
- **One transaction, re-reading everything.** The unsent-op test, the row comparison and the
  overwrite share one `readwrite` transaction; IndexedDB orders it against every local write, so an
  edit committed before it is seen and one committed after lands on top. The row comparison is the
  whole row (JSON), not `updatedTs`: a context that rewrites a row at the same timestamp is still
  noticed. Rejected: checking the queue just before the transaction (the window the randomized
  test now hits on purpose).
- **Holdback and in-flight pushes.** The digest reads rows while pull reads ops, and the server
  writes the row before the op, so a look can see a version no pull delivers yet. Hence two looks
  with more than the 5 s holdback between them and a pull in the middle; anything still different
  *and unchanged on both sides* after that is drift. A difference whose server version moved between
  the looks is `pending`: no report, no badge, a timed re-check after a minute (three times, then the
  hourly rhythm). Healing writes rows only — the cursor is never read or moved, which the server
  convergence test asserts.
- **Clamped timestamps (fast clocks).** A push the server clamped leaves the device holding a
  future `updatedTs` until the adoption lands; with the queue empty and the adoption lost (storage
  full) that is real drift of kind `ahead`, and it is repaired like any other. While the op is
  queued, the check does not run.
- **What the fingerprint cannot see.** Equal `updatedTs`, different content: two devices pushing
  the same millisecond; `persistHealedLink` and the legacy instance-id backfill (they record an op at
  the unchanged stamp, so only a device that missed that op differs, invisibly). The boot migrations
  that record no op **do** move `updatedTs` and are repaired — the expected first-check drift. Not
  built, recommended for Phase 3: `rev` closes all of these for free. If something is wanted before
  then, the cheap cover is a second fingerprint over a hash of the replicated fields, run weekly
  rather than hourly: it needs the server to load documents (≈ 20 MB for 20,000 rows, which is why
  it must not ride on the hourly check) and the client to hash rows minus `serverOnlyFields`.
- **Type skew and filters.** The device names the types it knows; the server answers the types it
  serves; only the intersection is compared, and rows of other types are neither compared nor
  touched (a client older or newer than the server therefore stays correct). Bootstrap applies no
  per-entity filter — `itemBriefs` and `claudeAsks` are sent whole — so local stores do not
  legitimately differ from the server. A row the device holds under another account for an id the
  server has under this one is replaced, with a copy.
- **Accounts and sessions.** Each account is checked on its own, naming itself, so several
  signed-in accounts need no cookie pivot. 401, 412 and network errors end the check with nothing
  written and no claim; 404 (a server without the routes, down to the rollback floor) marks the
  check unsupported for the page session, quietly, and the badge keeps its old meaning ("a pull
  landed") rather than showing "Not verified" for ever. A client without the check against the new
  server simply never calls the routes; its device shows "Not verified yet" in Connected devices.
- **A repair that does not stick.** The per-account state keeps, per row, the times it was
  repaired; three repairs in 24 hours and the row is left, reported as `notSticking`, the account
  stays unverified and the server logs an error even on a first report.
- **UI.** After a repair every list is re-read in this tab and, through a BroadcastChannel, the
  others; derived views are computed from those lists (the client has no reminders store). An open
  editor receives the repaired row like a pulled remote edit: the existing live merge keeps fields
  the user has changed and not saved. A row with a *saved* edit has a queued op and is not touched.
- **Expected and unexpected drift.** A device that has never matched logs as information, for at
  most 7 days from its first report; after a match, or after those days, a report with differences
  is an error (§ api-server README). One logged report a minute per device; the rest are counted.
- **A queue that never drains.** The check refuses to run on an account with unsent changes, so a
  device whose queue is stuck was never checked and nobody knew. Built: when the oldest unsent
  change is a day old AND the server refused the queue (a 4xx other than 401, on a push whose
  cookie was checked), Settings says so and the server gets a `blocked` report (an error, once a
  day). Offline, a 5xx, a dead session and a device merely back from a day away are plain waiting.
  The check sends nothing itself: one rule owns every send (`client/src/db/unsentSends.ts` — an
  account with unsent changes always has a send scheduled, with growing backoff, the slowest step
  for a refused queue). The manual check sends once before it pulls. Not built, recommended for Phase 3: checking *around* the queued rows — compare and repair
  every row without a queued op and report the rest as not compared — which needs the fingerprint
  to exclude ids on both sides (a request parameter, bounded) and is better done on `rev`.
- **Text typed into a row the check removes as extra.** The copy is kept 30 days. Built: Settings →
  Sync check offers the copies as a download. Not built: restoring a copy as a new item from that
  list (needs a per-entity "re-create" path and a review UI). The Connected devices list shows "Last verified … · N rows
  repaired".

*Cost.* A healthy check is one `GET` per account per page load and one per hour while the app is in
use: for a user with two devices and two accounts open all day, under 100 requests a day against
Cloudflare's 100,000. At 20,000 rows: the server reads 20,000 index keys in 7 ms (`executionStats`),
answers in 40–50 ms plus ≈ 40 ms of hashing, and the response is 6.3 KB; the device hashes them in
≈ 20 ms (Node WebCrypto). In a real browser (headless Chromium on a shared 4-core machine,
20,000 items of ≈ 1.1 KB) the whole healthy check — pull, read every row from IndexedDB, hash, one
`GET` — takes 1.3 to 2.9 s of wall time, of which reading the rows is ≈ 1.6 s cold: the check has
no index over `(userId, updatedTs)` to read versions from, so it loads the rows. That read is
asynchronous but its result is materialised on the main thread; at the account sizes seen in
production (hundreds to a few thousand rows) it is tens of milliseconds. Phase 3 bumps the
IndexedDB schema anyway and should add that index, after which the check reads keys only. A check
that repairs 500 missing rows took 6.7 s with the settle wait removed (three looks, three row
requests, ten repair transactions). A device missing more than the 2,000-row cap repairs 2,000
per check and ends `unresolved` until a later check finishes the job; at that scale a re-bootstrap
would be the better tool, and the cap is there to bound one check's work, not as a path anyone is
expected to take.

*Tests.* Server: `replicaDigest`, `replicaRows` (explain), `syncReplica` (routes, bounds, 400/412,
log channel and content), `syncConvergence.healing` (12 seeds × 6 rounds of random corruption
through the real routes). Client: `verifyReplica` (every race of item 4 by name),
`verifyReplica.convergence` (20 seeds: random damage heals in one check; an edit made at a random
moment of a check — including the instant before the repair transaction — survives),
`replicaCheckRunner`, `replicaCheckStore`. E2E: `sync-replica-check.spec.ts` corrupts IndexedDB the
four ways and heals from Settings without a reload. `SYNC_CONVERGENCE_SEED=<n>` replays a seed in
either package.

*Not built:* the content fingerprint above; a cross-context list of unconfirmed deletes (known gap
2 — the check now removes the restored row, which is the repair, not the prevention).

### Phase 2: one door for server writes (large, mostly mechanical)

1. **Test setup:** transactions need a replica set. Switch the local test container, CI and e2e to a
   single-node one, and update the docs. CI service containers cannot pass `--replSet`, so CI starts
   Mongo in a step.
2. Build `commitEntityChanges`, `userSyncState` (`head`) and `entityTombstones`. Register both in
   `userDataInventory.ts` with fixtures.
3. Measure commit time on the staging Atlas tier, including a 200-row batch. **Gate:** if it is
   unacceptable, stop and revisit before migrating anything.
4. Move writers in this order, one commit each: apply pipeline and owner moves; cascades, person merge
   and briefs; routine regeneration; pushback, heals and RSVP; `routes/calendar.ts`.
5. Backfill `rev` on existing rows. The script is re-runnable and has tested pure functions.
6. A structural test, in the style of `logRedaction.test.ts`, fails when code outside the door writes a
   synced collection.
7. Routines get what items have: the apply compares the server-written fields that change without a
   stamp, and carries them forward. Today `routineApplier` has `unstampedFields: []` and no
   carry-forward, so a pushed routine snapshot overwrites a healed link (`persistHealedLink`) or a
   fresh `lastPushedToGCalTs` / `lastSyncedNotes` with the device's older copy, also when that write
   landed between the apply's read and its replace. Listing the fields alone would only make the
   apply redo the same overwrite, and the calendar ids are user-editable on a routine, so telling a
   stale copy from a chosen calendar needs the door.

`calendar.ts` keeps its logic; only the write calls change. The reconciler plan deletes much of that
code later, so improving it here would be wasted work.

*Done when:* the structural test passes with no exceptions, and a concurrency test runs a calendar sync
against API edits without losing either.

### Phase 3: revisions end to end (large)

1. `GET /sync/changes` and a new `/sync/push` answer (§4.2, §4.3), served next to the old routes.
2. IndexedDB upgrade: rows get `rev`, queued ops get `baseRev` and `clientOpId`, the cursor becomes a
   number starting at 0. **Queued edits survive the upgrade**; an op without `baseRev` uses the
   edit-time rule.
3. The phase 1 write helper also stamps `baseRev`, `clientOpId` and `editedTs`.
4. The device rule of §4.4 replaces the current apply logic.
5. The fingerprint switches from `updatedTs` to `rev`.
6. Tombstones are kept for 45 days, longer than the 30-day device expiry. A device whose cursor is older
   than the oldest tombstone does a full sync, and the fingerprint removes leftovers.

*Done when:* the convergence test (§6) passes with **healing switched off**.

### Phase 4: requests name their account (medium, independent of 2 and 3)

Partly done on 2026-12-26, in two commits:

- `bcb56c2` (server): `/sync/pull`, `GET /calendar/integrations` and the calendar sync serve the account
  named by `expectUserId` whenever it is signed in on the device (`lib/deviceAccount.ts`), whichever
  account the cookie points at. `/sync/bootstrap` stays strict and `/sync/push` still acts as the
  session's account.
- `ce0108c` (client): a pull takes neither the session gate nor a cookie pivot. Opening, resuming and
  reconnecting pull every account at once (`db/refreshAccounts.ts`), an announced change pulls its
  account directly (`db/announcedAccountSync.ts`), the Service Worker refreshes every account on a push,
  and the calendar sync runs apart from the refresh, naming its account.

Phase 0 was re-read against the merged result: every pull and bootstrap still names its account (the
request types require it and the server answers 400 without it); a push is still sent only for the
account the session authenticates, under the cross-context flush lock, so `settleAcknowledgedPush`
adopts only rows of the account that pushed, in one IndexedDB transaction, whatever other accounts
pull meanwhile; bootstrap still runs only inside a gated, pivoted pass. One thing got more likely: the
quick refresh pulls without flushing first, so the pull-before-push-answer gap listed under Phase 1
is no longer limited to slow answers.

What remains:

1. **Push names its account.** `/sync/push` resolves the account from the ops' `userId` and the
   device's multi-session cookies instead of the active session; the misroute guard becomes that
   resolution. Until then another account's queue is pushed only through a pivot (`syncSingleUser`).
2. **Bootstrap names its account** the same way, so a first sync of a second account needs no pivot.
3. **Per-account requests** (`withAccountSession`: briefs, Ask Claude, calendar settings, export) carry
   the account id. `setActive` is then used only when you actually switch accounts.
4. Remove the pivot/restore code and the session gate where nothing needs them any more.

Since `bcb56c2` a pull answers 412 only for an account not signed in on the device, so the 412 count
no longer measures this phase by itself.

*Done when:* `412` answers fall to zero, and a test syncs two accounts in parallel from two tabs.

### Phase 5: remove the old machinery (medium)

Once no device has used the old routes for 30 days, delete: `/sync/pull`, `/sync/bootstrap`, the cursor
holdback, the purge floor and the 409 recovery it needs, both last-write-wins copies on the client path,
the poisoned-watermark escape, `unconfirmedDeletes`, and the client link and rank merges. The op log is
then trimmed by age. Update `docs/DATA_MODEL.md` and the CLAUDE.md files.

**The fingerprint check stays permanently.**

## 6. The test that guards all of it

A seeded, randomized convergence test with real Mongo and `fake-indexeddb`:

- **Actors:** three devices over two accounts, an API/MCP writer, a calendar sync, the brief sweep.
- **Faults:** lost request, lost answer after commit, duplicate delivery, crash between any two steps,
  clocks wrong by hours in both directions, a request under the wrong account, a device away beyond the
  tombstone limit, deploy overlap (two server instances).
- **Assertion:** once faults stop and queues drain, every device equals the server for every entity, and
  no accepted edit is missing without a newer one having replaced it.

It runs in two modes: healing on with arbitrary corruption (from phase 1), and healing off (from
phase 3). A failure prints its seed, which becomes a permanent regression test. CI runs a short fixed
set; a longer run is available on demand. The six findings in §2 and §3 are its first named cases.

## 7. Rollout, risks and related plans

| Risk | Handling |
|---|---|
| The healer overwrites a real unsent edit | Rows with a queued op are never touched, checked inside the write transaction. In phase 1's first release, a repair saves the replaced local row on the device for 30 days. |
| Atlas M0 throttling | Digest reads only an index and is cached per `head` from phase 3. `/sync/changes` is cheaper than today's pull and bootstrap. |
| Cloudflare daily request limit | One digest request per account per page load, then at most one per hour, and only after a pull landed. A healthy check is that single request. |
| Transaction contention during a big calendar sync | Batch rows per commit; keep Google calls outside; measured at the phase 2 gate. |
| Old tabs after a release | Old routes keep working until phase 5. |
| Rollback | The **rollback floor** is commit `20c280e` (`a5a28f0` plus the notes-anchor floor change `f602f3e` and its test fix); it ships before Phase 1's groundwork. From the floor up, phases 0 to 2 are server-compatible both ways: the floor accepts `notesEditedTs` on item and routine snapshots from every path, never stores or logs a value it is handed, drops the stored one on every write it stamps, and strips it from bootstrap, pull and webhook payloads. A row that passes through the floor therefore comes back without an anchor (compared by `updatedTs`, the pre-anchor behaviour) or with one no write has touched since, never with one older than its notes. **Below the floor** (`a5a28f0` itself or older) the strict op schemas refuse the field: rows and op snapshots written by Phase 1 would jam `/sync/push` and fail `/v1` and MCP edits. To go below it, deploy the floor first, then remove the field (steps below), then deploy the older build. Phase 3's IndexedDB upgrade is one-way, so it runs on staging and one of your devices first. |

**Going below the rollback floor.** With the floor build deployed (it no longer writes the field),
run in mongosh against the database being rolled back, then deploy the older build. Every statement
can be run again.

```js
db.items.updateMany({ notesEditedTs: { $exists: true } }, { $unset: { notesEditedTs: '' } });
db.routines.updateMany({ notesEditedTs: { $exists: true } }, { $unset: { notesEditedTs: '' } });
db.operations.updateMany({ 'snapshot.notesEditedTs': { $exists: true } }, { $unset: { 'snapshot.notesEditedTs': '' } });
db.operations.updateMany({ 'detachedCalendar.notesEditedTs': { $exists: true } }, { $unset: { 'detachedCalendar.notesEditedTs': '' } });
```

A device never holds the field (no build sends it one), so nothing has to be cleared on devices.
The client needs no floor: a queue row's `pushAttempted` mark sits on the op envelope, which the
server does not validate strictly, and the previous client build ignores it.

- **Calendar reconciler** (`plan/gcal-sync-reconciler`): complementary. That plan fixes Done ↔ Google;
  this one fixes server ↔ devices. Do phases 0 to 2 here before its phase 3, so its outbox and
  reconciler write through the door from the start.
  Two known issues in `routes/calendar.ts` are left to that plan, found while reviewing Phase 0 here:
  - *Inbound-update echo.* An inbound update stores Google's `event.updated` in `lastSyncedFromGCalTs`
    and stamps `updatedTs` with the run's time, which is later. `isMissedPush` then reads the row as an
    unsent local edit, and the next missed-push sweep pushes Google's own change back to Google.
  - *Unguarded same-field merge.* The inbound merge writes the fields the sync changed onto the stored
    row. When the user changed the **same** field between the sync's read and its write, the sync's
    value replaces the user's with no comparison; only edits to other fields survive.
- **Scalable bootstrap:** §4.2 replaces its paging work. If devices later hold only a recent window of
  rows, the fingerprint must cover that same window.

## 8. Decisions (recommendations accepted 2026-12-26)

**D1. Do all phases, or stop after phase 1 and measure?**
Recommended: commit to all of them, but look at the drift reports after phase 1. Healing alone hides the
causes, and between a slip and the next check you would still see wrong data.

Answer: Yes, all phases, with a review of the drift reports after phase 1.

**D2. Pull current rows by revision (§4.2), or keep the op log and only add revisions to it?**
Recommended: rows. It removes the purge, holdback and skipped-op problems instead of guarding them.

Answer: Rows.

**D3. Two devices edit the same item offline: keep "the later edit wins the whole item"?**
Recommended: yes, for this plan. Merging field by field (title from one, notes from the other) is
possible later on top of `baseRev`, but it is a separate feature.

Answer: Yes, the later edit wins the whole item, judged by `editedTs` (§4.3).

**D4. When a device repairs itself, should you be told?**
Recommended: no popup. Show it in Settings → Connected devices, and log it as an error on the server.

Answer: No popup. Settings and a server-side error log.

**D5. Order relative to the calendar reconciler?**
Recommended: phases 0 to 2 here first, then alternate as you like.

Answer: Phases 0 to 2 here first.

## 9. Corrections made on 2026-12-26

Found by reading the plan against `main` at `bcb56c2`; all are folded in above.

1. Pull pages are bounded by `head` (§4.2).
2. `rev` never goes down when an entity changes account (§4.1, §4.5).
3. Conflicts compare `editedTs`, not the commit time (§4.3).
4. Atomic local writes come before the healer (phase 1).
5. Write stamps respect the Google anchors and the notes comparison (phases 0 and 1).
6. Fast device clocks are a root cause (R7, phase 0).
