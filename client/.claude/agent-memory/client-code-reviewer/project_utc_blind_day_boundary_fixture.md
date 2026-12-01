---
name: utc-blind-day-boundary-fixture
description: Routine fixtures built as dayjs().startOf('day')...toISOString() are sliced to a UTC date by the generator, so "today's occurrence" lands yesterday only in non-UTC zones; regression tests then pass without the fix under TZ=UTC
metadata:
  type: project
---

Calendar-routine regression tests often seed `createdTs: dayjs().startOf('day').subtract(N,'year').toISOString()` and rely on the occurrence being "past". The generator reads the anchor as `slice(0,10)` (a UTC date) and compares UTC-midnight occurrences with LOCAL start-of-day, so the occurrence is yesterday in UTC+ and excluded in UTC- zones, but counts as today in UTC. Confirmed 2026-12-01 (yearly-birthday exhaustion fix): the itemMutations birthday test failed on the old code in Jerusalem/New_York but PASSED on it with TZ=UTC.

**Why:** the authors' machine is UTC+2, so "confirmed failing without the fix" only holds locally. The e2e API runs TZ=UTC.

**How to apply:** for any day-boundary routine/tickler test, check it with `TZ=UTC` against the pre-fix code (temp `git worktree add --detach` at HEAD + symlinked node_modules). Ask for explicit YYYY-MM-DD `startDate` fixtures (e.g. yesterday) plus a pinned clock. Related: [[drag-geometry-reads-own-transform]] (TZ-unpinned date fixtures).
