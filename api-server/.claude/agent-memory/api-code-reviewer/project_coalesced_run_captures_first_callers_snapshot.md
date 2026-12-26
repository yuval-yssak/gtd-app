---
name: coalesced-run-captures-first-callers-snapshot
description: When requests share a queued run (SharedRuns), the run closure must reload rows itself, not capture the first waiter's snapshot
metadata:
  type: project
---

A queued shared run uses the FIRST waiter's closure. Anything read before queueing (a decrypted calendar integration, its tokens, its status) is served to every later waiter, even one that arrived after the row changed.

**Why:** Calendar reconnect keeps the integration `_id` (`upsertEncrypted`), so a post-reconnect sync could join a run holding pre-reconnect credentials: 503, and `handleAuthFailure` can suspend the healthy integration. Found in the fast-open-sync review, 2026-12-26.

**How to apply:** For any coalescing or dedupe, check what the task closure captures and that rows are read inside the task.
