---
name: anchor-release-vs-link-merge
description: Client writes that deliberately drop a server-owned anchor (calendarInstanceEventId) get it re-added locally by mergeServerOwnedCalendarFields from an older pulled op until the device's own echo lands.
metadata:
  type: project
---

When a client mutation strips a CALENDAR_SYNC_ANCHOR_FIELDS / link field on purpose (e.g. the 2026-12-13 pause fix
freeing `calendarInstanceEventId` with `gcalMeta.seriesCapped`), an older server op pulled before the pause's own echo
loses LWW and `mergeServerOwnedCalendarFields` merges the id back onto the newer local row (no op queued). Only trash
rows outside CALENDAR_DETACH_STATUSES are affected. The own echo (equal/newer updatedTs, `<=` wins) wipes it again.

**Why:** harmless unless a local edit of that row is pushed inside the window — its snapshot then re-sends the id.
Also: `trashFutureItemsFromDate` skips already-trash rows, so rows trashed by a pre-fix pause are never freed by
re-pausing — needs a server heal.

**How to apply:** for any new "release a server-owned field" write, ask whether the merge needs a guard (e.g. skip
anchor merge into a `trash` local row — server carry-forward restores it on revive) and whether old data needs a heal.
Related: [[shared-entityid-collapse-collision]].
