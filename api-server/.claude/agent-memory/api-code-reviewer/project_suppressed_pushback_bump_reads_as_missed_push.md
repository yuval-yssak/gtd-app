---
name: suppressed-pushback-bump-reads-as-missed-push
description: Server-side writes that bump updatedTs on GCal-linked items with suppressGCalPushback still get re-pushed by the missed-push sweep on the next sync cycle
metadata:
  type: project
---

Server-originated item rewrites that are "Done-side only" (person/context reference cascades in
`referenceCascades.ts`, the 2026-12-19 person merge in `personMerge.ts`) bump `updatedTs` and pass
`suppressGCalPushback: true`, believing Google is left alone. But `collectStandaloneMissedPushes`
(calendarPushback.ts) re-pushes any linked `calendar`/`done` item whose `updatedTs` > max(lastPushedToGCalTs,
lastSyncedFromGCalTs) — and the client runs that sweep every sync cycle. So suppression only delays the
push; on done fromGmail events it re-hits the colorId 400 path, and a Google edit not yet pulled can be
clobbered (inbound sees app-newer).

**Why:** suppression and the missed-push anchor are two separate mechanisms; nothing ties them together.

**How to apply:** on any diff that bumps updatedTs with suppressGCalPushback on items that can be linked
(any status incl. done), ask whether the sync anchor should advance too (stamp lastPushedToGCalTs only when
the item was in sync before the write, i.e. `!isMissedPush(item)`), and ask for a test asserting the item
is not a missed push afterwards. Related: [[project_gcal_terminal_bucket_too_wide_for_stamping]].
