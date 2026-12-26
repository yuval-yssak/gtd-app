---
name: added-query-param-defeats-e2e-route-glob
description: Playwright route globs match the full URL including the query, so adding a query param to an endpoint silently un-intercepts every glob that ends at the path
metadata:
  type: project
---

`page.route('**/x/*/sync')` does not match `/x/1/sync?a=b`. Seen 2026-12-26 when calendar sync gained `?expectUserId=&trigger=` and all three calendar-sync-chip specs stopped throttling.

**Why:** nothing fails at the route call; the spec either misses its window or passes without testing the failure it stages.

**How to apply:** when a diff adds query params to a client request, grep `e2e/` for globs on that path. Also check specs that count failed requests ("first N fail"): a new parallel request can use up the budget so the path under test never fails.
