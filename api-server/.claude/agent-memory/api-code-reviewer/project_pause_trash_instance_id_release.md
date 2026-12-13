---
name: project-pause-trash-instance-id-release
description: Pause-trashed routine occurrences must free calendarInstanceEventId (gcalMeta.seriesCapped, 2026-12-13); rows paused before that fix still hold ids, so resuming them still silently skips dates
metadata:
  type: project
---

Fix reviewed 2026-12-13 (branch fix/resume-revives-paused-occurrences): `GCalOpMeta.seriesCapped` makes `hydrateItemCarryForwards` drop `calendarInstanceEventId` from a pause's trash op, so resume regeneration is not blocked by the presence-partial `(user, calendarInstanceEventId)` unique index (inserts E11000 and are swallowed by `insertFreshOccurrence`). The only regeneration veto for a user-skipped (trashed) occurrence IS that unique index — `dateSetClaimedByDisposedItems` excludes trash — so freeing ids must stay limited to pause trashes.

**Why:** the fix only changes how NEW pause ops land. Every routine paused before it (client pause, any era) holds trashed rows with ids and will still resume with silent gaps; pause-trash vs user-skip trash rows are indistinguishable on the row (no trashReason), only via op-log gcalMeta / matching updatedTs.

**How to apply:** when reviewing follow-ups in this area, ask whether legacy paused routines got a heal/backfill; flag any change that frees instance ids on trash rows without proving they were pause-trashed (would resurrect user skips). Related: [[project-trash-status-overloaded]], [[project-gcal-split-chain-convergence]] (same "legacy backfill gap" shape).

Decision 2026-12-13: legacy heal deliberately NOT shipped with the fix (documented in api-server README Calendar pushback); proposed follow-up is a Google-as-truth heal at resume (free ids only on trashed rows whose Google instance is live), not op-log inference. If that follow-up lands, check it never frees a user-skip whose instance Google still shows (a skip cancels the instance, so live = pause-trashed is the premise to verify).

Follow-up reviewed 2026-12-13: regeneration now REVIVES id-less future trash rows (same _id) instead of inserting, and resume frees ids on trash rows Google lists live (`listLiveInstanceIds`). Watch for: revive via upsert `replaceById` read-then-write without a status/updatedTs guard (can overwrite a concurrent device edit or resurrect a hard-deleted row); instance-id matching against Google ids fails safe (no release) for _R split masters / tz drift.
