---
name: gcal-series-master-write-ownership
description: Series master writes moved from events.update to events.patch (2026-12-05) after prod wiped user reminders/Free-Busy; recurrence is still a whole-array overwrite that drops EXDATE/RDATE, unlike capRecurringEvent
metadata:
  type: project
---

Until 2026-12-05, updateRecurringEvent used events.update (full replace), so every Done save of a linked routine wiped user-owned Google settings (reminders, transparency, colorId, location) — seen in production on birthdays. Fix: events.patch via buildRecurringSeriesPatch, sending only summary/start/end/recurrence/description and nulling the other start/end shape's keys.

**Why:** a full replace on any Google object Done only partly owns destroys user state silently; mocked unit tests can't see it, only the real-Google sync-audit can (section E).

**How to apply:** flag any new events.update / full-replace write on a linked event or master. Remaining latent gap: patch still sends `recurrence: [RRULE]` as a whole array, so EXDATE/RDATE lines on the master are dropped on every routine save, while capRecurringEvent deliberately preserves them — inconsistent, pre-existing. Related: [[gcal-owned-field-addition-checklist]].
