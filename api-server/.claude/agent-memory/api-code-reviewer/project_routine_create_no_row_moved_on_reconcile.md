---
name: routine-create-no-row-moved-on-reconcile
description: Routine GCal create path lacks the item path's "row moved on during create" reconcile and routines have no link carry-forward; any change that makes routine creates push sooner widens a lost-edit race
metadata:
  type: project
---

`pushRoutineToGCalWithContext` creates the series from the op's snapshot, then stamps the link with an unconditional `$set` on `{_id,user}`. Items have `rowMovedOnDuringCreate` → re-push current state; routines do not. Routines are also NOT covered by `hydrateItemCarryForwards` (items only), so an edit built from a pre-stamp read erases `calendarEventId` and the next push goes down the 409-relink path, which never updates the series content.

Result: an edit landing while a routine create is in flight (in-flight guard → skipped) or before its stamp is read, reaches the DB but never Google. Nothing sweeps routine masters afterwards (missed-push sweep is item/occurrence only).

The unconditional stamp can also overwrite a concurrent backfill relink-first relink (`relinkRoutineToEvent` is conditional, the stamp is not).

**Why:** flagged 2026-12-01 reviewing fix/routine-push-default-calendar. That change made unlinked (MCP/v1) routine creates push on the create op instead of at the next Sync-now backfill, which widened the window. Not fixed in that change.

**How to apply:** when a change adds or speeds up a routine create path, ask whether a follow-up edit (MCP create→update, done_batch) can be lost. Point to the item-side `rowMovedOnDuringCreate` as the pattern to mirror. Related: [[gcal-backfill-relink-first]].
