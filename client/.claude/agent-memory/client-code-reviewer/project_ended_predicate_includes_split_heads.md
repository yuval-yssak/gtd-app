---
name: ended-predicate-includes-split-heads
description: isEndedCalendarRoutine is true for every "this and following" split head the moment it is split; unlocking any ended-routine control (Ends, resume) lets the user re-open a head that overlaps its live tail.
metadata:
  type: project
---

`isEndedCalendarRoutine` (no occurrence after now) also matches the capped HEAD of a split — splitRoutine writes UNTIL = day before the next occurrence + active:false, so the head is "ended" immediately and sits in the Paused list. Any change that makes ended routines editable/resumable (2026-12-05: Ends left unlocked to continue a bug-capped birthday) lets the head be extended in place → every occurrence from the split date on is generated twice (head + tail), and for a linked head the master's UNTIL is lifted → duplicate Google series. Verified by a scratch fake-indexeddb run.

**Why:** "ended" conflates "series genuinely over" with "superseded by a successor (splitFromRoutineId)".
**How to apply:** when reviewing anything gated on the ended predicate, ask whether a routine with a successor (`routines.some(r => r.splitFromRoutineId === id)`) must stay locked, and demand a test with a split head. Related: [[routine-split-gesture]].
