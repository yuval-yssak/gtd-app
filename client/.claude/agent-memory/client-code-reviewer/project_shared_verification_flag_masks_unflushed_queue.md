---
name: shared-verification-flag-masks-unflushed-queue
description: A pull that runs beside the full sync marks accounts verified, so the supervisor's "caught up" check goes green while the push failed and nothing retries the queue
metadata:
  type: project
---

`isVerifiedWithNetwork` is set by ANY landed pull. The connection supervisor uses it as "the device is caught up", which was only sound while every pull ran after that account's flush. A pull path that runs without a flush (the 2026-12-26 quick refresh) turns a failed push into "repaired": queued offline edits wait for the next edit or resume.

**Why:** one flag stands for both "read the server" and "server read us". iOS has no Background Sync to cover the gap.

**How to apply:** for any new pull path, ask which retry relied on `isVerified` staying false. Also check what a gated pull used to serialize for free: cursor-less accounts during bootstrap, non-active accounts' 401/409 routing (bootstrap asserts the active account), and passes joining a pull that read before their own flush. Related: [[supervisor-health-predicate-loops]], [[pull-inflight-gate-pending-deadlock]].
