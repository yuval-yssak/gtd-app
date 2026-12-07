---
name: inactive-routine-not-proof-of-pause
description: routine.active===false is not proof of a user pause, and routine updatedTs>anchors is not proof of an unpushed edit — any repair that caps/patches Google from those signals can hit a LIVE series
metadata:
  type: project
---

Inactive routines sharing `calendarEventId` AND `calendarIntegrationId` with a live routine are allowed
(`uniq_active_routine_per_gcal_series` is partial on active:true) and are produced by: the boot duplicate
demotion (`routineDuplicateMigration`, sets updatedTs=now, no anchor bump), the keepInactive E11000 race,
`retiredByGCal` retirements/reaps, split bases. Routine `updatedTs` is also bumped without any push or
anchor stamp by: client rank reorders (`isRankOnlyRoutineChange` skips the push), sync-config deletion
(`clearSyncConfigReferences` unsets calendarSyncConfigId only), marker clears, rebased-id rekeys.

Raised in the 2026-12-06 review of `runRoutineSeriesSweep` / `retryRoutineOp` (branch
fix/gcal-series-convergence): a paused-path cap keyed on `!active && isMissedPush` would cap the live
series behind a demoted duplicate; integration scoping alone does not exclude same-integration twins.

**Why:** capping a live series in Google makes inbound `newlyGainsUntil` pause the live routine and trash its items.
**How to apply:** for any outbound routine repair, ask "who else holds this calendarEventId?" and "which
writers bump updatedTs without pushing?". Related: [[gcal-series-collision-family]], [[pushback-not-transition-aware]].

Also: `POST /sync/issues/:opId/retry` republishes the op under a FRESH (ts, _id), so `op.ts` of a retried (or once-retried, re-failed) op is the retry moment, not the original edit. Derive "when did the user do X" from `op.snapshot.updatedTs`, which survives the republish.
