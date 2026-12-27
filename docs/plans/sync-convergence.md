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
- One number per **change**, not per commit: a commit of 200 rows takes 200 consecutive numbers, in the
  order its changes were given, and an owner move of *k* rows takes `max(headA, headB) + 1 … + k`.
  A commit in which nothing changes takes none and leaves `head` alone.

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
  first, Mongo refuses this transaction and the door runs it again on the new row (Mongo itself does
  not retry, and does not queue one transaction behind another: see Phase 2, "as built"). A stale
  overwrite cannot be expressed.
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

1. **Test setup (built):** transactions need a replica set. `scripts/start-test-mongo.sh` starts — or
   restarts, or refuses with the command that replaces — the single-node `gtd-test-mongo` container;
   CI runs the same script in a step (service containers cannot pass `--replSet`), and
   `api-server/docker-compose.yml` initiates its own. The member is named `127.0.0.1:<port>`, and
   mongod listens on that port inside the container too, so the address the set advertises is one the
   host can reach. The api suite and the e2e global setup check the deployment before anything runs and
   stop with one line naming the fix (`lib/mongoDeployment.ts`). Cost: the api suite takes about 15 %
   longer (majority-acknowledged writes); no write-concern shortcut was added, so tests run what
   production runs.
2. **The door (built, no caller yet):** `lib/commitEntityChanges.ts` (`commitEntityChanges`,
   `commitOwnerMove`) over the pure `lib/commitPlan.ts` and the retry loop `lib/transactionRetry.ts`;
   `userSyncState` (`head`) and `entityTombstones` are registered in `userDataInventory.ts` with
   fixtures. See "Steps 1 to 3 as built" below for what it does and the rules that hold until step 6.
3. **Speed test (built; the run on staging is the gate):** `scripts/commitSpeedTest.ts` runs the real
   door in throwaway collections. **Gate:** if its verdict on the staging Atlas tier is not PASS, stop
   and revisit before migrating anything. Command and limits below.
4. Move writers in this order, one commit each: apply pipeline and owner moves; cascades, person merge
   and briefs; routine regeneration; pushback, heals and RSVP; `routes/calendar.ts`.
5. Backfill `rev` on existing rows, **after** the last writer of step 4 is deployed and no older
   instance is running. It renumbers **every** row of an account (and sets `head` to the last number),
   not only rows without a `rev`: until step 4 is complete a row can carry a stale one (see the interim
   rule below), and a stale `rev` cannot be told from a current one. Renumbering is safe because no
   device holds a `rev` before Phase 3. The script is re-runnable and has tested pure functions.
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

#### Steps 1 to 3 as built (2026-12-27)

**What one commit does.** In one transaction (snapshot read concern, majority write concern): one
`find` per collection for the rows named; when one of them is not there, one more read for its
tombstone and the account's `deletedUsers` row (both in one command; the same read, for `deletedUsers`
alone, when the commit turns out to have created the account's counter); the pure plan (each `change` applied to the row as read,
changes to one row chained in order); if anything changed, one `findOneAndUpdate` raising `head` by the
number of changes; one bulk write per collection; one for the tombstones if any; one `insertMany` for
the ops; commit. Five round trips for one changed row and five for 200 rows of one collection; six for a
create and for an account's first commit; nine at most when one batch creates, changes and deletes. A commit that changes nothing is the read alone.
The door forces `_id` and `user` on what a change returns, ignores any `rev` or `updatedTs` in it, and
stamps by `nextUpdatedTs` with the same following anchors as `stampedUpdatePipeline` (a parity test
runs both). The op of an update or create carries the stored row; the op of a delete carries the row
that went. A row that reappears (recreated, or moved back) loses its tombstone in the same commit
and is stamped strictly past the `updatedTs` it had when it went (the tombstone keeps that as
`lastUpdatedTs`; within one commit the chain carries it), also when that stamp is ahead of the clock.
A value that is not plain data (a `Date`, an `ObjectId`, a `Binary` on a stored row) passes through
the door as it is and is compared by value.
A unique-key refusal (an id another account holds, a second live row for one Google event) ends the
commit with `EntityKeyConflictError` and nothing stored; whether a batch goes on without that change
is the caller's decision in step 4. One commit takes at most 1,000 changes.

**Conflicts.** Mongo does not make the later of two transactions wait; it fails it at once. The door
runs it again (up to 25 runs, 5 to 50 ms apart, about a second in all), and retries a commit whose
answer was lost as a commit only, three times, before reporting the outcome as unknown. Commits of one
account inside one server instance queue in memory, so with one Cloud Run instance the real conflicts
are a second instance during a deploy and writers not yet moved. Measured locally with two and three
tight loops on one account: 99 % of commits need one run, but the loser of a conflict keeps losing
about three races in four while the other side commits back to back, and single commits needed 12 to
17 runs. That is why the budget is 25 short tries and not the original 8 long ones, and why the speed
test fails a run in which any commit needed more than 12. If step 4 shows this in real traffic, the
remedy is a per-account lease taken before the transaction (one more round trip), not more retries.

**Time (added after review).** The op identities are allocated inside the transaction, and what a
transaction wrote becomes visible when it commits; the pull holds its cursor back five seconds
(`lib/pullHoldback.ts`) and skips for good what appears behind it. So the loop is timed
(`TransactionPolicy`): the body of one run may take 2 s — each of its operations carries what is left
as its driver timeout, so a stalled connection is cut and dropped by the driver — and a run past that
is aborted and run again, with new identities, never committed. The commit is sent, and re-sent while
its result is unknown, only until 4 s after the run began — what is left is read after the wait before
a re-send, and a commit is never sent with less than a millisecond of it (the driver takes a timeout
of zero or less for no limit at all); the whole call gives up after 10 s. The
account's in-memory queue is released in every one of these cases.

What cannot be closed is the commit command itself. Once it is sent the attempt cannot be restamped:
the only safe thing to do with a commit of unknown result is to send the same commit again. If it is
still unknown at 4 s the door throws `TransactionOutcomeUnknownError` and logs the op ids
(`[commit] the result of a commit is unknown`); if a commit call returns successfully later than the
holdback (an event-loop stall), it logs them too (`[commit] ops committed later than the pull
holdback`). In both cases the server may make those ops visible after a device has pulled past their
timestamps, and that device never gets them as ops. **What remains, and what covers it:** the rows of
such a commit reach the device through the replica check (once per app start, hourly, "Check sync
now"), which compares rows and also removes a row the server no longer holds — so the device converges
within the hour; what it does not get is the op-by-op delivery in between, and nothing server-side
re-reads those ops either (the caller got an error, so its Google leg did not run: the missed-push
sweep and the backfill are what pick that up, as for any failed push). The exposure ends in Phase 3:
a pull by `rev` cannot be overtaken, because an account's commits are serialized on its counter and
their revisions become visible in order.

**`TransactionOutcomeUnknownError`: the rule for step 4, per kind of caller.** The commit may or may
not have happened, and may still happen within seconds. Nothing external is done on it, and it is
never answered as a success:

| Caller | What it does |
|---|---|
| `/sync/push` apply of a device op | Answers 503 for the batch; the device keeps the op and sends it again. Safe because the apply's `change` decides from the row as read: if the first commit landed, the replay finds the row at or past the op and returns `'unchanged'` — no second op. |
| `/v1` and MCP writes | 503 with a retryable error code. An update, delete, trash or complete is idempotent by the same argument. A create must have its id (caller-supplied, or generated) **before** the commit and must be found by that id on the retry — the existing idempotent-replay path — so a retry cannot make a second row. |
| Background writers (calendar inbound sync, routine regeneration, brief sweep, maintenance) | Stop the unit of work, advance no cursor: a Google sync token, a brief batch state or a "last run" stamp is written only after a commit that is known. The next scheduled run derives its changes from the rows as they are, so a commit that did land is a no-op then. |
| Writers with an effect after the commit (Google pushback, web push, SSE, webhooks, the Claude routine start) | The effect is not performed: there are no confirmed ops to fan out. For rows linked to Google the periodic sync's missed-push sweep and backfill re-push what did land; a notification is not sent late. |
| Owner moves | 503; the retry reports `not-owned` for a row the first attempt moved. The caller treats `not-owned` with the row present under the target as done. |
| Account deletion | Not a caller: it writes outside the door and closes the account to commits (below). |

A caller that must know (none does today) can look one of the logged op ids up in `operations` after
the commit budget has passed: present means committed. If step 4 finds such a caller, the door should
hand the ids to it on the error rather than only log them.

**Deleted accounts (added after review).** `deleteUserCompletely` removes rows, writes the
`deletedUsers` row, and sweeps once more for what "a writer that was already past auth" wrote in
between. A transaction is exactly such a writer, and its rows become visible only at its commit —
after a sweep that ran while it was open. Two things close that: a commit that adds a row to an
account reads `deletedUsers` in its transaction (in the read it makes anyway for the tombstone, so no
extra round trip for a create and none for a commit that only changes rows it found, except the one
that creates the account's counter) and is refused with `AccountDeletedError`; and the deletion calls `closeAccountToCommits` after writing the
tombstone and before the sweep — a plain write to the account's counter, which every commit also
writes. A commit that raised the counter first makes that write wait until it has committed, so the
sweep sees its rows; a commit that raises it afterwards gets a write conflict, runs again, and is
refused by the tombstone it now reads. Reading alone would not do: a snapshot read conflicts with
nothing. (A commit that only changes rows it found needs no read while the counter is there: when the sweep
removes those rows its write to them conflicts, and the rerun finds them missing and reads. Between
the closing and the sweep the rows are still there and the counter is not — so the commit that would
bring the counter back reads `deletedUsers` too, which costs an account's first commit one round
trip and nothing after it.) The closing is bounded (5 s, the deletion's time for a best-effort step):
when it cannot get at the counter in that time the deletion logs it with the account's id and goes on
to the user row and the sweep, rather than stop half-way with the user already signed out; what that
can leave is the rows of the one commit that held the counter. The read is a `$lookup` per
collection from a `$documents` stage, since `$unionWith` is refused inside a transaction; whether the
shared Atlas tier accepts `$documents` is what the first scenario of the speed test shows on staging
(it creates rows and deletes them; a refused operator is reported by name, as a FAIL of its own).

**The counter's first row.** Two commits that create an account's counter at once do not need special
handling: under snapshot isolation the loser's insert is refused as a write conflict like any other,
not as a duplicate key, and runs again (probed, and tested with a commit injected between another's
read and write). The branch that turned a duplicate key into a retry could not be reached and is gone.

**The interim rule (from step 4's first commit until step 6).** A writer that has not moved changes a
row without raising `rev`: a whole-row replace (the apply pipeline) drops it, a stamped `$set` keeps
the old one. So until the structural test of step 6 passes, **a row's `rev` is not its version and
nothing may read it** — no query, no comparison, no response. `head` is only an upper bound. The door
and such a writer cannot overwrite each other's change: a write that lands between the door's read
and its write makes Mongo refuse the transaction, and the change runs again on the newer row (tested
with a write injected at exactly that point, and with both hammering one row). What the door cannot
give yet is the reverse: an un-migrated read-then-replace can still overwrite a commit of the door,
exactly as it can overwrite any other writer today. Step 5 then renumbers everything.

**`rev` and the rollback floor.** Checked against `20c280e`: its seven op snapshot schemas are strict
and do not know `rev`, and it strips only `notesEditedTs`, and only from items and routines. A stored
row with a `rev` would therefore jam `/sync/push` on any device that received it and fail `/v1` and MCP
edits of that row. So `rev` must not reach a row while `20c280e` is a possible rollback target. This
build writes none (the door has no caller) and prepares for it: `rev` is in `DEVICE_HIDDEN_FIELDS`, so
bootstrap (all seven lists now), pull, the replica-check rows, webhook payloads and the three routes
that answer with a raw row drop it, and the apply pipeline drops one handed in; all seven schemas
accept it. `tests/revFloor.test.ts` pins this, as `notesAnchorFloor.test.ts` does for the anchor.
**The build that lands steps 1 to 3 is therefore the rollback floor from step 4 on** (see §7).
Devices get `rev` in Phase 3, through the new routes only.

**Running the gate (step 3).** Staging and production are two databases on **one** Atlas cluster of
the free shared tier (`docs/gcp-deploy-plan.md`), so the run takes capacity from production's users
although it writes only throwaway collections in `gtd_staging`. A free cluster takes 100 read and
write operations a second from everybody together and makes a connection that goes over wait one
second (MongoDB Atlas documentation, "Atlas Free Cluster Limits"; it does not say whether an
operation is a command or a document, so the run counts a command as one and each document as one
more). The run is sized for that: about 6,400 document operations in about 1,500 commands; after
every step it waits for what the step really sent — booked from the driver's command events, one
wait at a time also for two committers — at 20 a second; about 6 minutes next to the database, about
8 from a laptop. A commit of a single committer gets one run: the door's own retry would send a
stalled commit again before any stop rule saw it, so those committers run with `maxAttempts: 1` and a
stall is a failed commit that ends the run. Only the two committers of one account keep the retries;
the worst case — all 25 runs for each of their 30 commits, every commit command sent three times —
is about 11,600 operations in about 10 minutes, and is printed before the run starts. The largest burst is one 200-row commit (603 operations, a full
sync-push page); today's 600-round-trip write of 200 rows is never run but extrapolated from the
50-row batch, and the rows that are written one by one are spread over the pace. A ping goes before
every commit, and every commit is looked at as it comes back: the run ends (INCONCLUSIVE) at the
first one that fails, at a scenario's first commit that is over the scenario's own limit (its round
trips taken off — never compared with its round trips alone), at one that takes half a second longer
than the ones before it, and when the ping doubles. It asks for
`--confirm-shared-cluster` (or the database name typed) before it starts.

**If the 200-row commit is held up for a second, that is consistent with the tier's cooldown — not
proof of it.** 603 operations in one burst against an allowance of 100 a second is the likely place
(the 50-row commit, 153, possibly already). The run claims that much only for a commit about a second
(0.8 to 2.5 s) over the median of at least two before it; one such delay can also be the network, and
a second run held up at the same size is what makes it likely. The report then says in plain words
what happened and what it would mean: the scenarios that ran clean before it stand; a commit of that
size could not meet its limit on this tier however its rows are written (one by one they are more
operations, not fewer); and the gate for it would be settled by a decision about the tier, or by
keeping a commit below the allowance, not by changing the door. That decision belongs before step 4 moves the writers of large batches (`/sync/push`
pages, the calendar sync).

```bash
cd api-server
export COMMIT_SPEED_TEST_MONGO_URL='…staging connection string…'   # read from the environment, never printed
npx tsx src/scripts/commitSpeedTest.ts --database gtd_staging --confirm-shared-cluster
```

It creates collections named `zz_commit_speed_test_<run>_…` in that database, reads and writes only
those, drops them when it ends, fails or is stopped (Ctrl+C or SIGTERM), and refuses a database named
like production (`gtd`, anything with `prod` or `live`). `--cleanup-only` drops what a killed run left
and nothing else. It measures, through the real door and next to today's row-by-row write (read,
replace, log: three round trips a row): one row; batches of 10, 50 and 200; and two committers of one
account at once. Before those it creates five rows and deletes them, twice: the commit with the
`$documents` + `$lookup` read and the tombstones. An operation the tier refuses is reported by name
and is a FAIL of its own, from any distance (Atlas's catch-all code 8000 counts as one only when its
message names an operator; otherwise it is "refused by Atlas", a failed commit); a commit that fails for another reason is a FAIL only in
a run made next to the database (from afar it may be the network: INCONCLUSIVE); a `--quick` run is
never a PASS.

**What a laptop can and cannot decide.** From a laptop every commit is mostly network, and the
estimate for the API (each round trip re-priced at `--in-region-rtt-ms`, default 2 ms, an assumption)
is only as good as the round trip is even. The script therefore prints two bounds — this machine's
round trips taken off at the fastest ping seen (the most the commit can take from the API) and at the
slowest — passes only on the first, fails only on the second, and answers **INCONCLUSIVE** in between.
It prints the distance between them per scenario before it starts; at 100 ms or more of round trip
that is usually more than the 40 ms the single-row commit is allowed, and **a laptop then cannot give
a verdict on it**. The run that can is the same script next to the database, with `--in-region`, as a
one-off Cloud Run job from the staging image (a run given `--in-region` whose fastest ping is above
15 ms is INCONCLUSIVE: the flag is checked; the script is in the image as
`build/scripts/commitSpeedTest.js`; commands in `api-server/README.md` § Commit speed test). That job
also prints the real in-region round trip, which the health route does not expose. The limits:

| Scenario | Limit (estimate for the API) | Why |
|---|---|---|
| five rows created, then deleted | p95 ≤ 150 ms | A capture and its trash; in the run mainly for the read of rows that are new and the tombstones. |
| one row | p50 ≤ 40 ms, p95 ≤ 100 ms | The write behind every capture and check-off; about 100 ms still feels instant, and the commit is one part of the request. |
| 10 rows / 50 rows | p95 ≤ 150 ms / 400 ms | Nobody waits on these, but the account's other writes queue behind them. |
| 200 rows | p95 ≤ 1,000 ms, and not slower than today's row-by-row | A background page of a push or a calendar sync; far inside the request timeout, and batching must buy something. |
| two committers | p95 ≤ 250 ms; ≤ 3 runs per commit on average; ≤ 12 for any one | Only a deploy overlap does this; it may cost retries but must converge, with room left in the budget of 25. |
| all | no failed commit, no refused operation | |

A run that stopped itself, or in which the plain round trip or the second half of a scenario became
more than twice as slow, is reported **INCONCLUSIVE** (a throttled tier measures its limiter): read
what it says happened before running it again. Local numbers, single-node container, 4 cores, default plan: one row 6 ms at the
median against 5 ms today; five rows created or deleted 8 ms; 200 rows 33 ms against about 810 ms
extrapolated.

**Left for later, on purpose.** `updateServerOnlyFields` (§4.5) is not built: no writer needs it
before step 4. The door takes no op sidecars (`gcalMeta`, `detachedCalendar`) and one clock per commit;
the apply pipeline needs both, and gets them in step 4. `(user, rev)` indexes on the seven collections
and tombstone expiry belong to Phase 3, which is also where a reader must use majority read concern for
"`head = N` means everything up to N is visible" to hold across a failover. The API does not refuse to
boot on a standalone; the door fails with a message that names the fix, and both test suites check
first. Atlas is always a replica set.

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
   **A tombstone may expire only when no device can still hold the row.** Two things rest on it. The
   device learns from the tombstone that the row went. And the tombstone carries the `updatedTs` the row
   had when it went (`lastUpdatedTs`): a row created again under the same id is stamped past it, and
   without the tombstone the door stamps from the clock alone — at or below what a device still holding
   the old row has, when that stamp was ahead of the clock, and the device then keeps the old row. So
   the expiry must be tied to the devices, not only to a number of days: a tombstone goes when every
   device of the account either has a cursor past the tombstone's `rev` or has itself expired (and
   therefore starts from a full sync, which holds no old row). The 45 days are the upper bound that
   makes this true for a device that never comes back; the purge must check the cursors for the ones
   that do, and must not be shortened below the device expiry.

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
| Rollback | The **rollback floor** is commit `20c280e` (`a5a28f0` plus the notes-anchor floor change `f602f3e` and its test fix); it ships before Phase 1's groundwork. From the floor up, phases 0 to 2 are server-compatible both ways: the floor accepts `notesEditedTs` on item and routine snapshots from every path, never stores or logs a value it is handed, drops the stored one on every write it stamps, and strips it from bootstrap, pull and webhook payloads. A row that passes through the floor therefore comes back without an anchor (compared by `updatedTs`, the pre-anchor behaviour) or with one no write has touched since, never with one older than its notes. **Below the floor** (`a5a28f0` itself or older) the strict op schemas refuse the field: rows and op snapshots written by Phase 1 would jam `/sync/push` and fail `/v1` and MCP edits. To go below it, deploy the floor first, then remove the field (steps below), then deploy the older build. Phase 3's IndexedDB upgrade is one-way, so it runs on staging and one of your devices first. **From Phase 2 step 4 on the floor moves up** to the build that lands Phase 2 steps 1 to 3: it is the first that accepts `rev` on every snapshot and keeps it from devices, and `20c280e` does neither (Phase 2, "as built"). |

**Going below the rollback floor.** With the floor build deployed (it no longer writes the field),
run in mongosh against the database being rolled back, then deploy the older build. Every statement
can be run again.

```js
db.items.updateMany({ notesEditedTs: { $exists: true } }, { $unset: { notesEditedTs: '' } });
db.routines.updateMany({ notesEditedTs: { $exists: true } }, { $unset: { notesEditedTs: '' } });
db.operations.updateMany({ 'snapshot.notesEditedTs': { $exists: true } }, { $unset: { 'snapshot.notesEditedTs': '' } });
db.operations.updateMany({ 'detachedCalendar.notesEditedTs': { $exists: true } }, { $unset: { 'detachedCalendar.notesEditedTs': '' } });
```

**Going below the Phase 2 floor** (only once step 4 has put a `rev` on any row): with the Phase 2
floor build deployed, run the following, then deploy the older build. The two collections are dropped
because an older build's account deletion and export do not know them.

```js
['items', 'routines', 'people', 'workContexts', 'reviewInboxes', 'itemBriefs', 'claudeAsks'].forEach((name) =>
    db.getCollection(name).updateMany({ rev: { $exists: true } }, { $unset: { rev: '' } }),
);
db.operations.updateMany({ 'snapshot.rev': { $exists: true } }, { $unset: { 'snapshot.rev': '' } });
db.operations.updateMany({ 'detachedCalendar.rev': { $exists: true } }, { $unset: { 'detachedCalendar.rev': '' } });
db.userSyncState.drop();
db.entityTombstones.drop();
```

A device never holds either field (no build sends it one), so nothing has to be cleared on devices.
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

## 10. Corrections made on 2026-12-27 (building Phase 2 steps 1 to 3)

All are folded in above.

1. Mongo does not retry a conflicting transaction and does not queue it; the door retries, bounded,
   and one instance queues an account's commits in memory (§4.5, Phase 2 "as built").
2. `rev` is one number per change, not per commit (§4.1).
3. `rev` on a stored row is **not** safe at the rollback floor `20c280e`; the build of steps 1 to 3
   becomes the floor from step 4 on, with its own steps for going below (§7).
4. Until step 6 a row's `rev` can be missing or stale, so the backfill of step 5 renumbers every row and
   runs after step 4 is fully deployed (Phase 2).
5. A recreated or returning row loses its tombstone in the commit that brings it back, so a tombstone
   and a live row never coexist for one id in one account (Phase 2 "as built"; Phase 3 can rely on it).
6. "Everything up to `head` is visible" needs majority read concern on the reader to survive a
   failover; noted for Phase 3.
7. A tombstone may expire only when no device can still hold the row: it tells the device the row went,
   and it holds the stamp a recreated row must pass (Phase 3, step 6).
8. Closing an account to commits removes its counter, so the commit that would create the counter again
   reads `deletedUsers` as well — an account's first commit is six round trips (Phase 2 "as built").
9. The free cluster's allowance (100 operations a second, one second of waiting over it) is a limit on
   the size of a commit as much as on the speed test: a 200-row commit is about 600 operations in one
   burst. The gate reports a hold-up there as a finding about the tier (Phase 2, "Running the gate").
