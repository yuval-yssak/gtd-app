---
name: route-only-item-invariants
description: Item invariants added only to PATCH /v1/items (e.g. invalid_all_day_times, 2026-12-01) are bypassed by /v1/operations/batch (done_batch) and /sync/push; must not be moved into the strict op schema
metadata:
  type: project
---

Cross-field item invariants (first seen: the all-day flag vs date-only timeStart/timeEnd check, `invalid_all_day_times`, feat/all-day-mcp-and-toggle 2026-12-01) tend to land only in the `PATCH /v1/items/:id` handler. `done_batch` → `/v1/operations/batch` and client `/sync/push` write full snapshots and skip them.

**Why:** putting the rule into `schemas/operations/item.ts` would 400 a whole `/sync/push` batch on any legacy inconsistent row and jam the client's queue (see CLAUDE.md "op snapshot schemas must stay a strict superset"). So the route-only placement is deliberate, but MCP/doc copy often overclaims ("the API refuses …").

**How to apply:** when a review adds an item invariant to the PATCH route, check (1) tool descriptions/docs scope the claim to done_update_item / PATCH, (2) whether `/v1/operations/batch` should enforce it for item ops (route-level, not schema), (3) the "legacy row untouched" gate has a test for its false branch. Related: [[public-api-writes-bypass-gcal-invariants]].
