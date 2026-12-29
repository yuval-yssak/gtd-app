# GTD Public API (v1)

A small, stable HTTP surface for external integrations and the local MCP server. Distinct from `/sync/*`, which is the internal offline-first protocol used by the first-party client.

## Audience

- **External integrations**: iOS Shortcuts, Raycast, Zapier/n8n, email-to-inbox, custom scripts.
- **Local MCP server**: lets Claude (or another LLM) capture, search, and complete items conversationally.
- **One-off migration scripts** (future): bulk-import from a legacy app.

## Base URL

| Environment | Base URL |
|---|---|
| Production | `https://api.getting-things-done.app/v1` |
| Staging | `https://api-staging.getting-things-done.app/v1` |
| Local dev | `http://localhost:4000/v1` |

## Authentication

All requests must carry a personal API token:

```
Authorization: Bearer gtd_<random>
```

Tokens are user-scoped — every authenticated request resolves to the issuing user, identical to a Better Auth session. Each token is shown **exactly once** at creation; only its SHA-256 hash is persisted.

### Mint, list, revoke (Settings UI)

In any environment (production, staging, local dev), sign in to the app and open **Settings → Personal API tokens**:

1. Click **Create token**, give it a label (e.g. `iOS Shortcut`, `Local MCP`), and click **Create**.
2. Copy the plaintext value from the reveal dialog. **This is the only time it is shown.**
3. To revoke: click **Revoke** on the row. Any integration using that token immediately starts returning `401`.

The list shows each token's label, creation date, and last-used time, plus revocation status for any tokens you have revoked.

A per-user cap of **20 active personal tokens** is enforced (the short-lived access tokens a connected Claude client obtains through OAuth do not count); revoke unused ones before creating new ones. Hitting the cap returns `429 token_cap_reached` from the underlying `POST /account/tokens` endpoint.

### Mint, list, revoke (HTTP)

The Settings UI calls these endpoints under `/account/tokens` (Better Auth session-cookie required):

| Method | Path | Body | Notes |
|---|---|---|---|
| `POST` | `/account/tokens` | `{ "label": "..." }` | Returns `{ id, label, createdTs, plaintext }`. |
| `GET` | `/account/tokens` | — | Returns `{ tokens: [...] }` — personal tokens only, active and revoked (no plaintext, no hash). |
| `DELETE` | `/account/tokens/:id` | — | Idempotent: revoking an already-revoked token still returns `200`. |

### Local development shortcut

For convenience in local dev, `POST /dev/api-tokens` accepts a session cookie and returns a token without going through the UI. It is gated behind `NODE_ENV !== 'production'` (the `/dev/*` namespace is removed from the app entirely in staging and prod):

```bash
curl -X POST http://localhost:4000/dev/api-tokens \
    -H 'Content-Type: application/json' \
    -H "Cookie: better-auth.session_token=<copy-from-devtools>" \
    -d '{"label": "Local MCP"}'
# → { "id": "...", "label": "Local MCP", "createdTs": "...", "plaintext": "gtd_..." }
```

Use the Settings UI (above) for staging and production.

### Token scopes

Each token carries a `scopes` array — the capabilities it is permitted to exercise. Issuing tokens with the smallest scope set is the right hygiene. The Settings UI lets you tick the capabilities at mint time; the HTTP endpoint accepts a `scopes` field on `POST /account/tokens`.

| Scope | Allows |
|---|---|
| `items.capture` | `POST /v1/items`, `POST /v1/items/bulk` |
| `items.read` | `GET /v1/items`, `GET /v1/items/:id` |
| `items.write` | `POST /v1/items` with a `status` other than `inbox` (on top of `items.capture`), `PATCH /v1/items/:id`, `POST /v1/items/:id/complete`, `POST /v1/items/:id/trash`, `POST /v1/items/:id/move` |
| `routines.read` | `GET /v1/routines`, `GET /v1/routines/:id` |
| `routines.write` | `POST /v1/routines`, `PATCH /v1/routines/:id`, `DELETE /v1/routines/:id`, plus the composite gestures (`/pause`, `/resume`, `/split`) |
| `people.read` | `GET /v1/people`, `GET /v1/people/:id` |
| `people.write` | `POST /v1/people`, `PATCH /v1/people/:id`, `DELETE /v1/people/:id`, `POST /v1/people/:id/merge` |
| `contexts.read` | `GET /v1/work-contexts`, `GET /v1/work-contexts/:id` |
| `contexts.write` | `POST /v1/work-contexts`, `PATCH /v1/work-contexts/:id`, `DELETE /v1/work-contexts/:id` |
| `reassign` | `POST /v1/reassign` — moves entities OUT of this user to another. |
| `reassign.accept` | Authorises another user's `reassign`-scoped token to move entities INTO this user. Sent in `X-Reassign-Recipient-Token`; never carried by the calling bearer. |
| `webhooks.manage` | `POST /v1/webhooks`, `GET /v1/webhooks`, `DELETE /v1/webhooks/:id` |

Default scopes when omitted: `['items.capture', 'items.read']` (capture-and-list — the minimum useful set for an inbox-only Raycast/iOS Shortcut style integration).

`POST /v1/operations/batch` requires the **union** of scopes for every op in the batch. Missing any returns `403` with `code: forbidden_scope` and the offending `requiredScope` named in the response — no partial writes.

A request hitting an endpoint that the token's scopes do not cover returns `403` with `code: forbidden_scope`. Pre-scopes tokens (issued before this surface shipped) are backfilled to the default set on first authenticated use.

### Token lifecycle

| Action | Effect |
|---|---|
| Create | Generates a new token, returns the plaintext value once. Caller stores it. |
| Use | Each authenticated call updates `lastUsedTs` (best-effort, async). |
| Revoke | Sets `revokedTs`. Subsequent requests return `401`. The token cannot be re-enabled. |

If you lose a token, revoke it and create a new one. There is no recovery path.

### Failure modes

| Status | Reason |
|---|---|
| `401 Unauthorized` | Missing header, malformed token, unknown token, or token is revoked. |
| `403 Forbidden` | Token is valid but the action is out of scope. The response includes `code: forbidden_scope` and the `requiredScope` that was missing. |
| `429 Too Many Requests` | Per-token rate limit exceeded. The response carries a `Retry-After: <seconds>` header — back off and retry after that interval. |

### Rate limits

Each token has two independent buckets that refill continuously over a one-minute window:

| Bucket | Endpoints | Capacity |
|---|---|---|
| Write | Every write endpoint under `/v1/*` — `POST` / `PATCH` / `DELETE` / `PUT` on items (including `complete`, `trash`, `brief`), routines, people, work-contexts, composite gestures, reassign, operations/batch, `claude-asks/:id/result` | **60 / minute** |
| Read | All `GET` under `/v1/*` (items, routines, people, work-contexts) | **600 / minute** |
| Brief generation | `POST /v1/items/:id/brief/generate` — **per user** (not per token), on top of the write bucket; charged only when a model call is made (skip-rule hits are free) | **30 / 10 minutes** (`BRIEF_GENERATE_PER_10MIN`) |

A separate **30 / minute per-IP** bucket caps unauthenticated traffic so a flood of bad-credential calls cannot exhaust server resources before reaching the auth check.

Hitting a bucket returns:

```json
{ "error": "Rate limit exceeded. Slow down and retry after a brief pause.", "code": "rate_limited" }
```

with `Retry-After: <seconds>` in the response headers. Read and write buckets are independent — a hot read loop will not starve writes from the same token.

## Conventions

- **Content type**: `application/json` for both request and response bodies. UTF-8.
- **Timestamps**: ISO 8601 datetime strings (e.g. `2026-05-04T14:23:00.000Z`). Always UTC.
- **IDs**: client-supplied UUID v4 strings. The server accepts a client-provided `_id` on create; if omitted, the server generates one.
- **Errors**: `{ "error": "<human message>", "code": "<machine slug>" }` with the appropriate HTTP status. The API never answers `502` or `504` itself (since 2026-10-04): the Cloudflare proxy in front of it replaces those with an HTML page. If you do see a `502`/`504`, it is an infrastructure failure, not an API error — retry.
- **Versioning**: this document describes `v1`. Breaking changes ship as `/v2`. Additive changes (new optional fields, new endpoints) may appear in `v1` without a version bump.

## Item shape

The full item shape is `ItemInterface` in `api-server/src/types/entities.ts`. The fields the public API reads or writes:

| Field | Type | Notes |
|---|---|---|
| `_id` | string (UUID) | Stable identifier. |
| `status` | `inbox \| nextAction \| calendar \| waitingFor \| somedayMaybe \| done \| trash` | `POST /v1/items` lands in `inbox` unless a `status` is sent; transitions are driven by `PATCH /v1/items/:id` (any matrix-allowed transition except `trash`), `POST /v1/items/:id/complete` (→ `done`), and `POST /v1/items/:id/trash` (→ `trash`, recoverable). |
| `title` | string | Required on create. |
| `notes` | string? | Optional markdown. |
| `createdTs` | string | Server-assigned on create. |
| `updatedTs` | string | Server-assigned on every write. Conflict-resolution anchor. |
| `externalId` | string? | Caller-provided dedupe key. Unique per `(user, externalId)`. |
| `brief` | `{ text, variants?, origin, state, generatedTs } \| null` | Read-only. The item's brief sidecar (see [Item briefs](#item-briefs)); `null` when the item has none. Written through `PUT /v1/items/:id/brief`, never through `PATCH`. |
| `rank` | string? | Read-only on `PATCH` (`400 forbidden_field`). The item's position in the Next Actions priority order inside its expected-day section — a fractional-indexing key compared by code unit, minted by the server when an item is created, re-minted when an inbox item is clarified into `nextAction`, and changed by reordering in the app or through [`POST /v1/items/:id/move`](#post-v1itemsidmove--change-priority-order). To read the order, list with [`sort=priority`](#sort-orders) rather than comparing keys. Absent until minted (`POST /v1/operations/batch` creates are not minted; the app sorts an unranked item to the top of its section). Round-trips through `/v1/operations/batch`. |
| `location` | string? | Read-only. Mirror of the linked Google Calendar event's location, present only on items the calendar sync has linked and whose event names a place. Google-owned: `PATCH` rejects it with `400 forbidden_field` — change it on the Google event and the sync mirrors it back. |
| `statusBeforeDone` | string? | Read-only on `PATCH`. On a `done` item, the open status it was completed from (`inbox`, `nextAction`, `calendar`, `waitingFor`, `somedayMaybe`), recorded on every completion — `POST /complete`, `PATCH` to `done`, `/v1/operations/batch` and the app alike. Present only on `done` items (and trashed done items); a revive clears it. `PATCH` rejects it with `400 forbidden_field`; `/v1/operations/batch` round-trips it (a done snapshot's value is kept, a missing one is filled in from the stored row, and an open snapshot's is dropped). Absent on items completed before the field existed. |

GTD-specific fields (`workContextIds`, `peopleIds`, `energy`, `time`, `urgent`, `expectedBy`, `ignoreBefore`, `timeStart`, `timeEnd`, `waitingForPersonId`, calendar linkage) are now **writable** through `PATCH /v1/items/:id` and `POST /v1/operations/batch` — subject to the status×field matrix (e.g. `expectedBy` / `ignoreBefore` are valid on `nextAction` / `waitingFor` / `somedayMaybe` / `done` / `trash`; `timeStart`/`timeEnd` only on `calendar` / `done` / `trash`; `waitingForPersonId` is optional even on `waitingFor`). Server-managed fields remain off-limits. `PATCH /v1/items/:id` rejects them with `400 forbidden_field` (`_id`, `user`, `createdTs`, `updatedTs`, `routineId`, `contentHash`, `externalId`, `rank`, `statusBeforeDone`, and the sync anchors `lastPushedToGCalTs` / `lastSyncedFromGCalTs` / `lastSyncedNotes`). **Deprecated `focus`** (the former "In focus" flag, replaced by the `rank` priority order) is accepted by `PATCH`, `POST /v1/operations/batch` and the MCP tools and silently dropped — as an assignment and as a `null` clear — so integrations written against the old contract keep working; it is never returned. `POST /v1/operations/batch` takes full snapshots, so its rules differ: server-managed sync-integrity anchors absent from the public read projections (items: `contentHash`, `lastPushedToGCalTs`, `lastSyncedFromGCalTs`, `lastSyncedNotes`, `calendarInstanceEventId`, `cancelledByGCal`, the four `lastKnownCalendar*` markers; routines: the three sync anchors plus `retiredByGCal`, `calendarRebasedEventId`, and the `lastKnownCalendar*` markers — full list in the batch section) are rejected with `400 forbidden_field`; `updatedTs` and `user` are **silently server-overwritten** (callers echo them back from reads); `routineId` and `externalId` stay accepted (trash-replay and create-dedupe flows legitimately carry them).

## Item briefs

A **brief** is a one-sentence, review-oriented condensation of an item's title + notes — *what the commitment is and why it is still open*, never logistics (dates, contexts and people live in the structured fields). The web app shows it in place of the notes preview during the Weekly Review. It is stored as a sidecar entity (`itemBrief`, keyed by the item id) so a server-generated brief can never clobber an offline item edit.

Every item read carries a read-only `brief` object, or `null` when the item has no brief row:

| Field | Type | Notes |
|---|---|---|
| `text` | string \| null | The brief at standard length (one sentence, about 160 characters). `null` on a row that records a decision *not* to write one: `origin: "skipped"` (notes too short to bother condensing) or `origin: "model"` (the model read the notes and judged there was nothing worth condensing — returning `null` is a valid model result, not a failure). |
| `variants` | `{ short, detailed }` (optional) | The same brief at the other two lengths: `short` is a 5–8 word headline, `detailed` runs to about 280 characters. Present only on a `model` brief with text, written by the same model call as `text`; absent on authored and declined rows (one wording at every length) and on model briefs written before 2026-12-17. The web app shows whichever length the user picks. |
| `origin` | `model \| user \| agent \| skipped` | Who produced it. `model` / `skipped` come from the server's generation sweep; `user` is typed in the app; `agent` is written through this API. |
| `state` | `fresh \| declined \| pinnedStale \| none` | Derived against the item's **current** title + notes — you never recompute a hash. `fresh`: the brief matches the current content. `declined`: `text` is `null` on a row recorded against exactly this content — the server deliberately wrote no brief (read `origin` for which reason). `pinnedStale`: a `user`/`agent` brief whose notes changed since (still shown, with a marker). `none`: no usable brief (no row, or a `model`/`skipped` row whose content moved on — the decision lapses with the text it was made about). |
| `generatedTs` | string | ISO datetime the text was produced. |

`user` and `agent` briefs are **pinned**: the generation sweep never overwrites them, and they keep showing after the notes change until they are replaced or cleared. Internal fields (`sourceHash`, `user`, `itemId`, LWW timestamps) are not exposed.

## Endpoints

### `POST /v1/items` — create an item

Creates a single item. It lands in `inbox` unless the body names another open `status`, in which case the item is created already clarified, with its fields, in one call. (Before 2026-12-29 a `status` or clarifying field was ignored here; it is now applied, or refused as listed below.)

**Request body**

```json
{
    "title": "Call dentist about Tuesday rescheduling",
    "notes": "Their voicemail said 9am-noon is best.",
    "externalId": "shortcut-2026-05-04-08-12-44"
}
```

| Field | Required | Notes |
|---|---|---|
| `title` | yes | Non-empty after trim. |
| `notes` | no | Markdown. |
| `status` | no | `inbox` (default), `nextAction`, `calendar`, `waitingFor` or `somedayMaybe`. Anything but `inbox` also requires the `items.write` scope. |
| `workContextIds`, `peopleIds`, `waitingForPersonId`, `energy`, `time`, `urgent`, `expectedBy`, `ignoreBefore`, `timeStart`, `timeEnd`, `allDay` | no | Same meaning and status×field matrix as [`PATCH /v1/items/:id`](#patch-v1itemsid--full-surface-update). `null` means not set. A `calendar` item needs `timeStart` and `timeEnd`. The Google Calendar linkage ids cannot be set here. |
| `externalId` | no | Stable key from the calling system (e.g. an email Message-Id, a Shortcut run UUID, a legacy app ID). Enables exact-match idempotency. |

**Idempotency**

The endpoint is idempotent under two strategies, in this order:

1. **`externalId` provided** — strict idempotency, enforced by a sparse-unique index on `(user, externalId)`. Repeated calls with the same key always return the existing item, even under concurrent posts (the loser is recovered transparently).
2. **`externalId` omitted** — best-effort. The server hashes `(title, notes ?? '')`, plus the clarifying fields when any are sent, and looks up items in the same `status` created within the **last 24 hours** with a matching hash. The same title on another date is therefore a new item. A match returns the existing item; no match creates a new one.

Replays return `201 Created` with the existing item and the response header `X-Idempotent-Replay: true`. New creates return `201` without the header.

The 24h content-dedupe window covers the realistic "double-tap from a Shortcut" / "email retry" case while still letting genuinely recurring captures (e.g. "Take medication" each day) create fresh items. **Caveat:** content-hash dedupe is not collision-proof under concurrent identical posts — there is no unique index, because one would block legitimate recurring captures. If two simultaneous calls with identical `(title, notes)` arrive within milliseconds, you may end up with two rows. Callers that need strict idempotency under concurrency must supply `externalId`.

**Response** — `201 Created`

```json
{
    "_id": "9f2e0a40-7b7b-4f4b-9c3a-3a4f7c8e2b11",
    "user": "0d2a…",
    "status": "inbox",
    "title": "Call dentist about Tuesday rescheduling",
    "notes": "Their voicemail said 9am-noon is best.",
    "externalId": "shortcut-2026-05-04-08-12-44",
    "createdTs": "2026-05-04T14:23:00.000Z",
    "updatedTs": "2026-05-04T14:23:00.000Z"
}
```

**Errors**

| Status | `code` | Meaning |
|---|---|---|
| `400` | `invalid_title` | Title missing or empty after trim. |
| `400` | `invalid_external_id` | `externalId` is not a non-empty string. |
| `400` | `invalid_status` | `status` is not one of the open statuses. |
| `400` | `status_field_violation` | A field the status does not allow; `extra: { status, field }` names it. A clarifying field sent without a `status` is one, since `inbox` allows none. |
| `400` | `invalid_operation` | A clarifying field has the wrong type or format. |
| `400` | `missing_calendar_times` / `invalid_all_day_times` / `invalid_time_range` | A `calendar` item lacks its times, `allDay` and the time shape disagree, or `timeEnd` is before `timeStart`. |
| `403` | `forbidden_scope` | A `status` other than `inbox` without `items.write`. |
| `401` | `unauthorized` | See auth section. |
| `429` | `rate_limited` | See rate limits. |

---

### `GET /v1/items` — list and search

Returns items owned by the authenticated user.

**Query parameters**

| Param | Type | Default | Notes |
|---|---|---|---|
| `q` | string | — | Case-insensitive **literal** substring match against `title` and `notes`. Regex metacharacters are escaped — `q=a.b` matches the literal string "a.b", not "aXb". |
| `status` | `ItemStatus` or comma-separated list | all except `trash` | e.g. `status=inbox` or `status=nextAction,calendar`. |
| `since` | ISO datetime | — | Only items with `updatedTs > since`. Useful for polling. |
| `calendarEventId` | string | — | Exact match on the Google Calendar event id, against both linkage fields (`calendarEventId` for standalone events and series masters, `calendarInstanceEventId` for a recurring occurrence). Finds the item the calendar sync already linked to an event, so an integration annotates it instead of creating a second one. Completed items are included by default (only `trash` is excluded); a blank value is `400 invalid_calendar_event_id`. |
| `workContextId` | comma-separated work-context ids | — | Keeps items whose `workContextIds` hold **any** of the ids (`workContextId=home,anywhere`). Naming no id (`workContextId=` or `workContextId=,`) is `400 invalid_work_context_id`. |
| `personId` | comma-separated person ids | — | Keeps items that name **any** of the people, in `peopleIds` or as `waitingForPersonId` (`personId=dana,gil`) — everything about a person in one read. Done items are included by default; add `status=…,trash` for trashed ones. Naming no id (`personId=` or `personId=,`) is `400 invalid_person_id`. |
| `energy` | comma-separated `low \| medium \| high` | — | Keeps items whose `energy` is **any** of the levels (`energy=low,medium`). Items with no `energy` never match. Empty segments are ignored (`energy=low,`); naming no level, or an unknown one, is `400 invalid_energy`. |
| `maxTime` | number (minutes) | — | Keeps items whose `time` estimate is at most this many minutes (`maxTime=5` for quick tasks). Items with no `time` never match. Plain decimal minutes only (`5`, `2.5`); anything else — blank, negative, `1e2`, `0x10` — is `400 invalid_max_time`. |
| `view` | `full \| compact` | `full` | `compact` returns only `_id`, `status`, `title`, `workContextIds`, `peopleIds`, `waitingForPersonId`, `energy`, `time`, `urgent`, `expectedBy`, `ignoreBefore`, `timeStart`, `timeEnd`, `allDay` (each only when set) — no `notes`, no `brief`. For scanning long lists; fetch a row in full with `GET /v1/items/:id`. Anything else is `400 invalid_view`. |
| `limit` | int | 50 | Max 200. |
| `sort` | `updated \| priority` | `updated` | `updated`: `updatedTs DESC, _id DESC`. `priority`: the order the app shows — see [Sort orders](#sort-orders). Anything else is `400 invalid_sort`. |
| `cursor` | string | — | Opaque cursor from a previous response's `nextCursor`, valid only with the `sort` that issued it (`400 invalid_cursor` otherwise). |
| `briefState` | `none \| declined \| fresh \| pinnedStale` | — | Keep only items whose `brief.state` matches. **Applied per page, after the page is fetched** (the state is derived from a hash of each item's current content, so it cannot be a database predicate): a page can come back short or empty while `nextCursor` is still present. Keep paginating until `nextCursor` disappears. Typical sweep: `briefState=none` to find items that still need a brief — as a *filter*, `none` also excludes any `origin: "skipped"` row (notes too short), including one whose notes have since moved on and which therefore reads as `brief.state: "none"` — such a row is deliberately reachable through **no** `briefState` value, so list unfiltered if you want it. Use `briefState=declined` to list the items whose *current* content the server looked at and deliberately left without a brief. |

**Response** — `200 OK`

```json
{
    "nextCursor": "eyJ1cGRhdGVkVHMiOiIyMDI2L…",
    "total": 137,
    "items": [
        { "_id": "…", "status": "inbox", "title": "…", "createdTs": "…", "updatedTs": "…" }
    ]
}
```

`nextCursor` is present when more results exist. Pass it back verbatim as `cursor=` (with the same `sort` and filters) to fetch the next page. Cursors are opaque: do not parse or build them. `nextCursor` is taken from the **unfiltered** page, so a `briefState` filter never skips rows.

`total` is the number of items matching the filters across all pages (the same on every page). It is left out when `briefState` is set, because that filter drops rows only after a page is read.

The paging fields come **before** `items` on purpose: a reader that truncates long output (a voice assistant's tool results, for one) loses the end of the body, and still has the cursor.

Each item carries its `brief` (fetched in one query per page — see [Item briefs](#item-briefs)).

#### Sort orders

- **`sort=updated`** (default) — `updatedTs DESC, _id DESC`, keyset-paged on that pair. Stable across concurrent writes — newly written items always appear on the first page. Pair it with `since` for polling.
- **`sort=priority`** — items in the order the app presents them, so the position of one item relative to another in the same list is its priority:
  1. lists in the app's navigation order: `inbox`, `nextAction`, `calendar`, `waitingFor`, the **tickler**, `somedayMaybe`, then `done`, `trash`. The tickler holds the `nextAction` / `waitingFor` / `somedayMaybe` items snoozed past the user's local today (`ignoreBefore` after today) — the app hides them from their own lists — earliest `ignoreBefore` first;
  2. `nextAction` / `waitingFor`: by expected day ascending — undated items **last** in `nextAction` (the lowest tier) but **first** in `waitingFor` (the Waiting For page's "By date" view; its default view groups by person instead); a datetime `expectedBy` is read in the user's timezone as last reported by their devices (UTC when none has), a floating one as wall time there — then by priority inside the day;
  3. priority inside a ranked list (`inbox`, `somedayMaybe`, and each `nextAction` / `waitingFor` day): items without a `rank` first (newest `createdTs` first), then `rank` ascending by code unit — the order [`POST /v1/items/:id/move`](#post-v1itemsidmove--change-priority-order) and in-app dragging write;
  4. `calendar`: the Calendar page's order — by day (an all-day `timeStart` as written, a timed one as its local day in the user's timezone), all-day events first by title, then timed events by instant (a `Z`/offset time and a floating one compare correctly), items without a `timeStart` last;
  5. `done` / `trash`: most recently updated first (`updatedTs DESC`);
  6. `_id` ascending breaks every remaining tie.

  The day boundaries depend on the user's timezone, so the order is computed in memory: the sort keys of every matching row are read (a small projection), sorted, and only the page's full items are loaded. Pages are **offsets** into that order: an edit landing between two page reads can move a row across the page boundary (read twice or skipped). Read a snapshot that must be exact in one page (`limit` up to 200, narrowed by `status`).

---

### `GET /v1/items/:id` — fetch one item

**Response** — `200 OK` with the full item (including its `brief`), or `404 Not Found` (`code: not_found`) if the item doesn't exist or belongs to another user. (We deliberately do not distinguish "exists but not yours" from "doesn't exist" — that would leak ID existence.)

---

### `PUT /v1/items/:id/brief` — write or clear the item's brief

Requires the `items.write` scope. Bearer callers are agents by definition, so the row is stored with `origin: "agent"` (pinned — the generation sweep never overwrites it). The sweep is the normal source of briefs and keeps them current as items change; an authored brief is frozen and goes stale as the notes evolve, so write one only when the user asks for specific wording. `{ "brief": null }` hands the item back to the sweep.

**Request body**

```json
{ "brief": "Passport renewal still blocked on photos" }
```

| Field | Type | Notes |
|---|---|---|
| `brief` | string \| null | The brief text, trimmed server-side; must be non-empty after trim and at most 500 characters. `null` deletes the brief. |

The stored brief is hashed against the item's **current** title + notes, so it reads as `state: "fresh"` until the item changes, then `pinnedStale`. Writing again replaces the text in place (`generatedTs` refreshed); `{ "brief": null }` on an item that has no brief is a no-op.

**Response** — `200 OK` with the projected item, whose `brief` reflects the write (`null` after a clear).

**Errors** — `400 invalid_body` (body is not `{ brief }`), `400 invalid_brief` (not a string/null, empty after trim, or over 500 characters), `404 not_found`, `403 forbidden_scope`.

---

### `POST /v1/items/:id/brief/generate` — generate the item's brief with the server's model

Asks the server's model (`claude-haiku-5-5`) to write a `model`-origin brief from the item's **current** title + notes. This is the endpoint behind the in-app "Generate brief" button, so it accepts **either** a bearer token carrying `items.write` **or** the first-party session cookie (browser callers get the credentialed CORS profile pinned to the web app's origin). One call writes the brief at every length: `text` (standard) plus `variants: { short, detailed }`. Which length the web app shows is a display setting, not readable or writable through `/v1`.

**Request body** (optional)

```json
{ "force": true }
```

| Field | Type | Notes |
|---|---|---|
| `force` | boolean | Replace an existing **pinned** (`user` / `agent`) brief. Defaults to `false`, in which case a pinned brief returns `409 brief_pinned` and nothing is called or written. |

**Open items only.** Briefs exist for the Weekly Review, which never shows a `done` or `trash` item, so generation is refused for them with `409 brief_not_applicable` — no model call, nothing written. `force` does **not** override this: a closed item is out of scope, not merely protected. A brief written before the item was closed is kept, and the item becomes generatable again the moment it is revived to an open status.

**Skip rule.** When the notes are empty or under 160 characters after trim, no model is called: a `{ text: null, origin: "skipped" }` marker is recorded instead (so the background sweep does not keep reselecting the item) and the response has `outcome: "skipped"`. Skipped calls do not count against the generation cap.

**Response** — `200 OK`

```json
{
    "outcome": "written",
    "item": { "_id": "…", "title": "Renew passport", "brief": { "text": "…", "variants": { "short": "…", "detailed": "…" }, "origin": "model", "state": "fresh", "generatedTs": "…" }, "…": "…" },
    "brief": { "_id": "…", "user": "…", "itemId": "…", "text": "…", "variants": { "short": "…", "detailed": "…" }, "origin": "model", "model": "claude-haiku-5-5", "sourceHash": "…", "generatedTs": "…", "createdTs": "…", "updatedTs": "…" }
}
```

| `outcome` | Meaning | `brief` |
|---|---|---|
| `written` | A model brief was generated and stored (the model may return `text: null` when the title already says everything). | The stored `itemBrief` row. |
| `skipped` | Notes too short; a `skipped` marker row is stored (or was already current). No model call. | The `skipped` row (`text: null`). |
| `discarded_stale` | The item's title/notes changed while the model was running; the result was thrown away rather than stored against content it does not describe. Retry. | `null` |

`item` is the projected item re-read after the write, so `item.brief` reflects the outcome. `brief` is the full sidecar row (the same shape `/sync` delivers), or `null` when nothing was written.

| Status | `code` | Meaning |
|---|---|---|
| `403` | `forbidden_scope` | Token lacks `items.write`. |
| `404` | `not_found` | Item doesn't exist or isn't owned by the caller. |
| `409` | `brief_not_applicable` | The item is `done` or `trash`. Briefs are only generated for open items; `force` does not override this. |
| `409` | `brief_pinned` | A user/agent-authored brief exists and `force` was not `true`. |
| `429` | `rate_limited` | Per-user generation cap (or the token's write bucket, or an upstream model rate limit) — honour `Retry-After`. |
| `422` | `brief_generation_failed` | The model refused or returned unusable output for this item. (Was `502` before 2026-10-04.) |
| `500` | `brief_generation_failed` | Unexpected failure (connection drop, server bug). Retryable. |
| `503` | `agent_unavailable` | The model service is unavailable (missing key, out of credits, upstream outage). Try later. |

---

### `PUT /v1/claude-asks/:id/result` — report what an "Ask Claude" session did

Requires the `items.write` scope. When a user asks Claude about an item in the Done app, Done starts the user's Claude routine (a Claude Code cloud routine) with a request that names an **ask id**; the session calls this endpoint (MCP `done_report_claude_ask`) when it finishes, and the item's Ask Claude history in the app shows the summary. Reporting again replaces the earlier report.

**Request body**

```json
{ "summary": "Renamed the item from the WINN-1234 ticket; left it in the inbox.", "outcome": "completed" }
```

| Field | Type | Notes |
|---|---|---|
| `summary` | string | One line, trimmed; 1–280 characters. |
| `outcome` | `"completed"` \| `"needsInput"` | Optional, defaults to `completed`. Use `needsInput` when the user must decide or answer before the work can continue. |

**Response** — `200 OK` with the ask: `{ _id, user, itemId, prompt, sessionId, sessionUrl, result: { summary, outcome, reportedTs }, createdTs, updatedTs }`.

**Errors** — `400 validation_failed`, `404 not_found` (no such ask for the caller), `403 forbidden_scope`.

Starting a Claude routine is deliberately **not** on `/v1`: the token that starts sessions on the user's Claude subscription is stored and used only through the session-authed `/account/claude-routine` endpoints the app calls.

---

### `POST /v1/items/bulk` — migration import

Capture many inbox items in one round-trip. Rows always land in `inbox`; `status` and clarifying fields are ignored here. **`externalId` is required on every item** — re-running the import after a partial failure must be idempotent, and that requires a stable per-item key. Items without `externalId` are reported as `failed` but do not abort the batch.

**Request body**

```json
{
  "items": [
    { "title": "Buy oat milk", "externalId": "legacy-42" },
    { "title": "Reply to Sam", "notes": "thread://abc", "externalId": "legacy-43" }
  ],
  "chunkSize": 100
}
```

**Limits**

| Limit | Value | Failure |
|---|---|---|
| Items per request | 5,000 | `413` `too_many_items` |
| Chunk size | clamped to 1–500 (default 100) | silently clamped |

The endpoint counts as a **single write** against the per-token rate limit.

**Response** — always `200 OK` with a per-item result, even when individual items fail validation. Whole-request errors (oversize, missing body) return `4xx`.

```json
{
  "results": [
    { "externalId": "legacy-42", "status": "created", "_id": "uuid-…" },
    { "externalId": "legacy-43", "status": "replayed", "_id": "uuid-…" },
    { "externalId": "legacy-44", "status": "failed", "code": "invalid_title", "error": "title must be a non-empty string" }
  ],
  "counts": { "created": 1, "replayed": 1, "failed": 1 }
}
```

**Idempotency** — re-running the same batch is safe: every successful row in the second run reports `replayed` with the same `_id` as the first.

---

### `PATCH /v1/items/:id` — full-surface update

Updates any user-settable field on an existing item. **Requires the `items.write` scope.**

Allowed fields (all optional except at least one must be present): `title`, `notes`, `status`, `workContextIds`, `peopleIds`, `waitingForPersonId`, `energy`, `time`, `urgent`, `expectedBy`, `ignoreBefore`, `timeStart`, `timeEnd`, `allDay`, `calendarEventId`, `calendarIntegrationId`, `calendarSyncConfigId`. `rank` is read-only here (`400 forbidden_field`) — reorder with [`POST /v1/items/:id/move`](#post-v1itemsidmove--change-priority-order). A transition `inbox` → `nextAction` always mints a fresh key at the top of the item's section (clarifying is when a capture becomes actionable); any other transition into `nextAction` keeps the item's key, minting one only if it has none. The deprecated `focus` is accepted and ignored (a body holding only `focus` is a no-op that returns the current item).

Status transitions are no longer restricted to `inbox` as the source — any matrix-allowed transition is accepted. Field combinations must satisfy the status×field matrix (e.g. `nextAction` + `timeStart` returns `400 status_field_violation`). The matrix is single-source-of-truth in `api-server/src/schemas/operations/item.ts`.

**Two exceptions to the broadened surface:**

- **All-day calendar items:** `allDay: true` with date-only `timeStart`/`timeEnd`, `timeEnd` exclusive (a one-day event on 27 Nov 2027 is `"2027-11-27"` → `"2027-11-28"`). `allDay: null` (or `false`) with date-time values makes it timed again. A patch that writes `allDay`, `timeStart`, `timeEnd` or `status` must leave the item consistent — date-only times without `allDay`, date-time times with it, or an all-day end not after its start are `400 invalid_all_day_times` — so a client can't fake an all-day event as a 00:00–24:00 block. A linked Google event follows the switch.
- `{status: 'trash'}` is rejected with `409 invalid_transition` — trashing has a single dedicated entry point, [`POST /v1/items/:id/trash`](#post-v1itemsidtrash--soft-delete-recoverable) (recoverable soft-delete). Funnelling it through one endpoint keeps the disposal semantics (idempotency, routine advancement) in one place.
- Server-managed fields are rejected up front with `400 forbidden_field`: `_id`, `user`, `createdTs`, `updatedTs`, `routineId`, `contentHash`, `externalId`, and the four sync-anchor fields (`lastPushedToGCalTs`, `lastSyncedFromGCalTs`, `lastSyncedNotes`).

**Google Calendar linkage is not a way to attach an item to an existing event.** When a Google event exists, the calendar sync has already created and linked an item for it — find that item with [`GET /v1/items?calendarEventId=…`](#get-v1items--list-and-search) and update it. Setting `calendarEventId` to an event another `calendar` or `done` item already owns — by either linkage field, so a recurring occurrence's instance id counts — or to an active routine's series (any spelling: master, `_R` successor, or instance id) is refused with `409 calendar_event_linked`; the response's `extra: { ownerType, ownerId }` names the row to edit. The unique index would otherwise have silently rejected the write, and the orphan would linger as a duplicate. Re-sending an item's own `calendarEventId` is a no-op, not a conflict, and a `trash` row on the same standalone id does not block (its event was deleted). If two writers race past the check, the loser still gets the `409` (the index wins), and the refused op is logged quarantined, so it also appears as a Dismiss-only row in the app's sync-issues panel. A write the collection rejected for any other reason (the stored `updatedTs` is ahead of this write, typically a device clock that ran fast) answers `409 stale_write` rather than `200` — re-read the item and retry once the stored timestamp has passed.

**Stale-field sanitization.** When a status transition makes an existing-row field invalid (e.g. moving a calendar item to `inbox` makes its `timeStart` no longer valid), the server strips the *existing* field automatically. Caller-supplied incompatible fields are NOT silently stripped — they surface as `status_field_violation` so client bugs are visible.

**Clearing a field.** PATCH is merge-style — omitting a key leaves it unchanged — so an optional field that has been set is cleared by sending **`null`** for it:

```json
{ "waitingForPersonId": null }
```

unsets the person while the item stays `waitingFor`; `_id`, `createdTs`, and every other field are untouched. Clearable with `null`: `notes`, `workContextIds`, `peopleIds`, `waitingForPersonId`, `energy`, `time`, `urgent`, `expectedBy`, `ignoreBefore`, `timeStart`, `timeEnd`, `allDay` (`focus: null` is accepted and ignored). Not clearable (`400 not_clearable`, `path: [field]`): `title` and `status` (required on every item), and the Google Calendar linkage ids `calendarEventId` / `calendarIntegrationId` / `calendarSyncConfigId` — dropping those while the item stays `calendar` would make the sync layer treat it as never-pushed and create a duplicate event, so detaching an item from its calendar event is done by changing its status (e.g. to `nextAction`), which also removes the event from Google Calendar. An empty string is *not* a clear — it fails the non-empty-string schema with `400 invalid_operation`. `false` and `0` are ordinary assignments, not clears — except `allDay: false`, which is stored as the flag's absence (timed) exactly like `allDay: null`. For the array fields, `[]` stores a present empty array while `null` removes the key; both read back as "no references" in the app, but only `null` yields an absent field on `GET`. Clears and assignments may be mixed in one body, and clearing a field on an archival `done`/`trash` item works the same way (it drops the preserved metadata, so prefer not to).

A clear is a real change for sync purposes: the recorded operation carries the full post-clear snapshot with the key **absent**, the server replaces the stored row wholesale, and devices replace their local copy with the pulled snapshot — so under last-write-wins the cleared state wins over any older local copy rather than being reinstated from it.

**Errors**

| Status | `code` | Meaning |
|---|---|---|
| `400` | `invalid_body` | Request body is not a JSON object. |
| `400` | `empty_body` | Body had no fields. |
| `400` | `forbidden_field` | Body included a server-managed field. |
| `400` | `not_clearable` | Body sent `null` for `title` / `status` (required) or a Google Calendar linkage id (`calendarEventId` / `calendarIntegrationId` / `calendarSyncConfigId` — detach by changing status instead). The response carries `path: [field]`. |
| `400` | `invalid_operation` | Zod schema rejected a field type or shape. The response carries `path: [field]` to pinpoint the offender. |
| `400` | `status_field_violation` | A caller-supplied field is incompatible with the target status under the matrix. The response carries `extra: { status, field }`. |
| `400` | `invalid_all_day_times` | `allDay` and the time shape disagree on a `calendar` item (see the all-day rule above). `path: ['allDay']`. |
| `403` | `forbidden_scope` | Token lacks `items.write`. |
| `404` | `not_found` | Item doesn't exist for this user. |
| `409` | `invalid_transition` | Caller asked for `{status: 'trash'}`. |
| `409` | `calendar_event_linked` | Body set `calendarEventId` to an event another `calendar`/`done` item (by either linkage field) or active routine already owns. `extra: { ownerType, ownerId }` names it — update that row instead. |
| `409` | `stale_write` | The item changed concurrently and the write lost last-write-wins; nothing was applied. Re-read and retry. |

**Response** — `200 OK` with the updated item.

---

### `/v1/people` and `/v1/work-contexts` — full CRUD

Catalogues of the user's contacts and work-context tags. Pagination and `since` semantics mirror `GET /v1/items`. All endpoints scrub the internal `user` field from responses.

Both entity types carry an optional `archived: boolean` (soft retire: the app hides archived entries from pickers and filter rows while existing item references keep rendering). It is writable here and via the batch endpoint, and returned in responses only when set on the stored row.

| Method | Path | Scope | Notes |
|---|---|---|---|
| `POST` | `/v1/people` | `people.write` | Body: `{ name, email?, phone?, externalCalendarId?, notes?, archived? }`. Returns 201. Server-managed fields (`_id`, `user`, `createdTs`, `updatedTs`) rejected with `forbidden_field`. |
| `GET` | `/v1/people` | `people.read` | `?limit=` (default 100, max 500), `?cursor=`, `?since=ISODateTime`. |
| `GET` | `/v1/people/:id` | `people.read` | 404 if missing or not yours. |
| `PATCH` | `/v1/people/:id` | `people.write` | Same allowlist as POST. Empty body → `400 empty_body`. |
| `DELETE` | `/v1/people/:id` | `people.write` | Idempotent: missing row returns 200 with `alreadyDeleted: true`. **Cascades** to referencing items: the id is pulled from `peopleIds` and `waitingForPersonId` is unset, and a `[person removed: <name>]` / `[was waiting for: <name>]` breadcrumb is appended to each affected item's title (one `update` op per item, so other devices pick it up). The cascade is best-effort: a failure is logged server-side and the delete still returns 200, leaving those references dangling. To detach a single item without deleting the person, `PATCH` it with `{ "waitingForPersonId": null }`. To fold a duplicate into another person, use `POST /v1/people/:id/merge` instead. |
| `POST` | `/v1/people/:id/merge` | `people.write` | Body: `{ intoId }`. Folds the duplicate `:id` into the person `intoId`: every item (any status, `done` and `trash` included) naming `:id` in `peopleIds` or `waitingForPersonId`, and every routine whose `template.peopleIds` names it, is repointed to `intoId` (one `update` op per row; titles untouched, no Google Calendar pushback). The kept person gains the `email` / `phone` / `externalCalendarId` it lacks, and the duplicate's `notes` (appended as `From <name>: …` when both have notes); then the duplicate is deleted, with no breadcrumbs since nothing references it any more. Returns 200 with the kept person plus `mergedFrom: { _id, name, itemsUpdated, routinesUpdated }`. Not transactional but retry-safe: the duplicate is deleted last, so a merge that fails part-way is finished by repeating it. `400 invalid_into_id` (no `intoId`), `400 same_person`, `404 not_found` (either person missing or not yours), `409 merge_target_gone` (the person to keep was deleted mid-merge; the duplicate is kept, but references already repointed are left naming the deleted person). Merging into an archived person works and moves the references to a person the app's pickers hide. |
| `POST` | `/v1/work-contexts` | `contexts.write` | Body: `{ name, archived? }`. Otherwise mirrors `/v1/people`. |
| `GET` | `/v1/work-contexts` | `contexts.read` | Same pagination shape. |
| `GET` | `/v1/work-contexts/:id` | `contexts.read` | |
| `PATCH` | `/v1/work-contexts/:id` | `contexts.write` | |
| `DELETE` | `/v1/work-contexts/:id` | `contexts.write` | Idempotent. |

---

### `/v1/routines` — full CRUD plus composite gestures

Routines are recurring task templates. They have a richer shape than items / people / workContexts (RRULE, template, exception list, calendar-link metadata) — the route layer leans on the operations schema (`RoutineSnapshotSchema` in `api-server/src/schemas/operations/routine.ts`) for field-level validation.

| Method | Path | Scope | Notes |
|---|---|---|---|
| `POST` | `/v1/routines` | `routines.write` | Body shape: `{ title, routineType: 'nextAction' \| 'calendar', rrule, recurrenceAnchor?, template: RoutineItemTemplate, active: boolean, ... }`. Returns 201. |
| `GET` | `/v1/routines` | `routines.read` | Standard pagination. |
| `GET` | `/v1/routines/:id` | `routines.read` | |
| `PATCH` | `/v1/routines/:id` | `routines.write` | Writable fields: `title`, `routineType`, `rrule`, `recurrenceAnchor`, `template`, `active`, `startDate`, `calendarItemTemplate` (`{ timeOfDay, duration }` for a timed series, `{ allDay: true }` for an all-day one — the linked Google series and future occurrences follow a switch), `calendarEventId`, `calendarIntegrationId`, `calendarSyncConfigId`. `template` is **merged** into the stored template field by field: a field you send changes, `null` clears it, and a field you leave out is kept (so `{ "template": { "peopleIds": ["p2"] } }` keeps the notes, energy, time and contexts). A `template` that is not an object (`null` included) is `400 invalid_template`. *(Changed December 2026: `template` used to replace the stored template wholesale, so leaving a field out cleared it; send `null` for that now.)* Server-managed fields (`splitFromRoutineId`, `lastGeneratedDate`, `routineExceptions`, `lastPushedToGCalTs`, `lastSyncedNotes`) and deprecated fields (`triggerMode`, `afterCompletionDelayDays`) are rejected with `forbidden_field`. |
| `DELETE` | `/v1/routines/:id` | `routines.write` | Idempotent. The pre-delete snapshot is hydrated from DB and logged so other devices can apply the cascade locally. Trashes every open generated item (both `calendar`- and `nextAction`-status), not just future ones. |
| `POST` | `/v1/routines/:id/pause` | `routines.write` | Composite: trashes future open items + flips `active=false`. GCal cap-with-UNTIL fires downstream. |
| `POST` | `/v1/routines/:id/resume` | `routines.write` | Composite: flips `active=true` and stamps `startDate=tomorrow` so the on-device generator starts a fresh series. |
| `POST` | `/v1/routines/:id/split` | `routines.write` | Composite: caps the head with UNTIL, deletes future calendar items, creates a new tail routine. Body: `{ splitDate: 'YYYY-MM-DD', tailEdits?: { title?, rrule?, ... } }`. `tailEdits.template` is merged into the head's template like a `PATCH` (`null` clears a field; a `template` that is not an object, `null` included, is `400 invalid_tail_edits`). Returns 201 with `{ head, tail }`. |

**Calendar-routine seeding limitation.** The server-side composite split caps the head and creates the tail routine, but does NOT materialize the tail's first calendar items — that lives client-side in `generateCalendarItemsToHorizon`. A pure-API consumer will see new items appear only after a connected client syncs. The GCal master event is still created via the existing `handleRoutinePush` pushback. This matches the in-app split gesture's contract.

**`recurrenceAnchor` — floating vs fixed monthly/weekly recurrence.** Applies only to `nextAction` routines. Two modes:
- `'floating'`: the next occurrence lands N periods after the day the item was actually completed (day-of-month/weekday drifts to match completion date).
- `'fixed'`: the next occurrence is always pinned to a specific day-of-period, regardless of when the previous one was completed.

The field only controls what's written into `rrule` (whether `BYMONTHDAY`/`BYDAY` is present) — `rrule` remains the single source of truth for computation. Omit the field entirely to preserve today's implicit behavior: a bare `FREQ=MONTHLY`/`FREQ=WEEKLY` (no `BYMONTHDAY`/`BYDAY`) floats; a rule with `BYMONTHDAY=N`/`BYDAY=...` is fixed. Note: a floating monthly routine completed on the 31st skips any month with no 31st entirely (e.g. Jan 31 → Mar 31, not Feb) — this is correct RFC 5545 behavior, not a bug.

---

### `POST /v1/reassign` — move an entity to another user

Moves an **item** or **routine** from the calling token's user (`fromUserId`) to a different user. **Two-token consent gesture**: the caller's `reassign`-scoped token signs the request, AND the recipient's `reassign.accept`-scoped token rides along in `X-Reassign-Recipient-Token`. Both tokens must be live, distinct, and the recipient must belong to `toUserId`.

This is the bearer-token analog of `/sync/reassign`'s device-multi-session check. A stolen `reassign` token cannot dump items into an arbitrary account — the attacker would also need a live `reassign.accept` token from the destination user.

**People and workContexts are not reassignable.** When the moved item/routine carries `peopleIds`, `workContextIds`, or `waitingForPersonId`, the server resolves each ref into the recipient's account:

1. Reuse an existing record where it can — person matched email-first then name (both exact, case-sensitive); workContext matched by exact, case-sensitive name.
2. Otherwise, create a new mirror record under the recipient with the source row's display fields (`name` and `archived`, plus `email`/`phone`/`notes`/`externalCalendarId` for people).

The source user's people and workContexts are never modified or deleted by a reassign — they keep their address book and context list intact. Stale ids (refs pointing at records the source user no longer owns) are passed through unchanged.

**Request**

```http
POST /v1/reassign
Authorization: Bearer <A-token>           # scope: reassign
X-Reassign-Recipient-Token: <B-token>     # scope: reassign.accept; user === toUserId
Content-Type: application/json

{
    "entityType": "item",
    "entityId": "uuid-…",
    "toUserId": "<B userId>",
    "editPatch": { "title": "Optional rename ride-along" }
}
```

| Field | Required | Notes |
|---|---|---|
| `entityType` | yes | `item` or `routine`. (`person` / `workContext` are intentionally rejected — see auto-relink above.) |
| `entityId` | yes | Target row, must belong to the calling user. |
| `toUserId` | yes | Must differ from the calling user; must equal `X-Reassign-Recipient-Token`'s user. |
| `editPatch` | no | Whitelisted edits applied atomically (item path); see `ReassignItemEditPatch` in `api-server/src/lib/reassignEntity.ts`. |
| `editRoutinePatch` | no | Routine equivalent. |
| `targetCalendar` | when item is calendar-linked | `{ integrationId, syncConfigId }` for the destination GCal. |

**Errors**

| Status | `code` | Meaning |
|---|---|---|
| `400` | `invalid_entityType` / `invalid_entityId` / `invalid_toUserId` | Body validation. |
| `400` | `same_user` | `toUserId` equals the calling token's user. |
| `400` | `recipient_consent_required` | `X-Reassign-Recipient-Token` header is missing. |
| `400` | `same_token` | Recipient header carries the same token row as the caller. |
| `400` | `validation_failed` | The reassigned snapshot fails strict-mode Zod / status×field validation, OR `entityType` is `person`/`workContext` (these are not reassignable). The source row is preserved (no torn move). |
| `401` | `invalid_recipient_token` | Recipient header value did not resolve to a live token. |
| `403` | `forbidden_scope` | Caller token lacks `reassign`. |
| `403` | `recipient_token_mismatch` | Recipient token's user does not equal `toUserId`. |
| `403` | `recipient_scope_missing` | Recipient token lacks `reassign.accept`. |
| `404` | `reassign_failed` | Entity not owned by the calling user, or routine-generated item (which cannot be reassigned). |

**Fan-out parity.** A reassign now flows through `applyAndPublishOperation` for both legs — a delete on `fromUserId` and a create on `toUserId`. SSE, web push, GCal pushback, and webhook deliveries fire on BOTH user channels, so external integrations see cross-account moves with the same fidelity as any other write. Both ops carry `deviceId: api:<tokenId>` for audit attribution. Strict-mode validation runs ahead of the source delete, so an invalid snapshot can't leave a torn state.

---

### `GET /v1/me` — caller identity

Returns the userId behind the authenticated bearer token, the token's human label, and the user's email. Any minted scope grants access — this exposes nothing beyond what `/v1/items` already implies about the caller.

**Response**

```json
{ "userId": "uuid-…", "label": "iOS Shortcut", "email": "alice@example.com" }
```

`email` is `""` if the underlying user row has been deleted out from under a still-valid token (defensive — should not occur in practice). The primary consumer is the local MCP server, which uses this to translate an account-label slug → userId so the model never has to know raw Better Auth UUIDs (see "Multi-account workflows" below).

| Status | Meaning |
|---|---|
| `200` | Authenticated, identity returned. |
| `401` | Missing / malformed / unknown / revoked token. |

---

### `POST /v1/operations/batch` — heterogeneous batch writes

Submit an array of primitive ops in one request. Use this when an integration needs to land several related changes atomically — e.g. create a workContext and several items that reference it.

**Request body**

```json
{
    "ops": [
        { "entityType": "workContext", "opType": "create", "entityId": "uuid-1", "snapshot": { "_id": "uuid-1", "user": "...", "name": "near phone", "createdTs": "...", "updatedTs": "..." } },
        { "entityType": "item",        "opType": "create", "entityId": "uuid-2", "snapshot": { "_id": "uuid-2", "user": "...", "status": "inbox", "title": "Call mom", "createdTs": "...", "updatedTs": "..." } }
    ]
}
```

Each op carries `entityType`, `opType` (`create` / `update` / `delete`), `entityId`, and a full `snapshot` (or `null` for delete). Before persisting, the server re-stamps `snapshot.user` to the calling token's user and **overwrites `snapshot.updatedTs` with server time** — the public surface has no meaningful client clock, and a stale echoed `updatedTs` would silently lose last-write-wins on every device. (`updatedTs` must still be present and a valid ISO datetime to pass schema validation; its value is simply ignored.) `createdTs` stays caller-supplied but is capped at server time.

Snapshot restrictions:

- Server-managed sync-integrity fields are rejected with `400 forbidden_field` — the set is every anchor field the public read projections never expose (so echoing a read back can never trip it): items — `contentHash`, `lastPushedToGCalTs`, `lastSyncedFromGCalTs`, `lastSyncedNotes`, `calendarInstanceEventId`, `cancelledByGCal`, and the four `lastKnownCalendar*` relink markers; routines — `lastPushedToGCalTs`, `lastSyncedFromGCalTs`, `lastSyncedNotes`, `retiredByGCal`, `calendarRebasedEventId`, and the four `lastKnownCalendar*` markers. Note this is a narrower guarantee than the per-entity routes' closed allowlists: publicly-readable server-managed routine fields (`routineExceptions`, `lastGeneratedDate`, `splitFromRoutineId`) remain writable on this full-snapshot surface (as on `/sync/push`), while `PATCH` rejects them.
- `snapshot._id`, when present, must equal the op's `entityId` — a mismatch is rejected with `400 invalid_op_shape`.
- `rank` (the Next Actions priority key) is **settable here** — the same trust this surface extends to `/sync/push`, and a `done_get_item` → batch-update echo must round-trip it. Batch `create` ops are **not minted a rank**: an unranked item sorts to the top of its expected-day section in the app, where a fresh item lands, and is minted one when it is next reordered or transitions into `nextAction` through `PATCH`. The deprecated `focus` is accepted and dropped.

> **Item hard-delete is not permitted here.** An op of `{ entityType: 'item', opType: 'delete' }` is rejected with `400 invalid_op_shape` because a hard delete physically removes the row and is unrecoverable. To dispose of an item use [`POST /v1/items/:id/trash`](#post-v1itemsidtrash--soft-delete-recoverable) — a recoverable soft-delete. `opType: 'delete'` remains valid for `routine`, `person`, and `workContext` ops (their deletes hydrate a pre-delete snapshot into the op log for cascade replay).

**`itemBrief` ops.** The brief sidecar (see [Item briefs](#item-briefs)) is writable here under `items.write`, with `entityId` = the item id and a snapshot of `{ _id, user, itemId, text, origin, sourceHash, generatedTs, createdTs, updatedTs }` where `_id === itemId === entityId`. Extra rules, all checked before any write: `origin` must be `user` or `agent` — `model` and `skipped` are server-only and return `400 forbidden_origin`; `model`, `variants` and `length` are server-managed fields (`400 forbidden_field`); the referenced item must exist under the caller, or be created by an `item` op earlier in the same batch (`404 not_found` otherwise, with `entityId`). `sourceHash` is the caller's responsibility on this raw surface — prefer [`PUT /v1/items/:id/brief`](#put-v1itemsidbrief--write-or-clear-the-items-brief), which stamps it from the item's current content. `opType: 'delete'` removes the brief and needs no item.

**Atomicity guarantees**

- **Scope:** the route computes the union of scopes the ops need (per `scopeForOp` in `api-server/src/routes/v1/operations.ts`) and rejects with `403 forbidden_scope` *before any write* if any are missing. The response includes `requiredScope` (the first missing) and `allRequiredScopes`.
- **Validation:** every op is validated up-front (Zod + status×field matrix). If any fails, the batch rejects with `400` and the corresponding code (`invalid_operation` / `status_field_violation`) — no partial writes.
- **NOT atomic against mid-flight Mongo failures.** Once validation passes, ops are persisted in parallel; a Mongo outage between two ops can leave the batch half-applied. This is the same caveat that has always existed on `/sync/push` (the same pipeline backs both surfaces).

**Limits.** 500 ops per request (returns `400 too_many_ops` over). Batch counts as a single write against the per-token rate limit.

**Response** — `200 OK` on success, or one of the structured error shapes above:

```json
{
    "ok": true,
    "count": 2,
    "results": [
        { "entityType": "workContext", "entityId": "uuid-1", "opType": "create", "applyStatus": "applied", "updatedTs": "2026-08-27T12:00:00.000Z" },
        { "entityType": "item",        "entityId": "uuid-2", "opType": "update", "applyStatus": "skipped_missing", "updatedTs": null }
    ]
}
```

`results` is index-aligned with the submitted `ops`. `updatedTs` is the authoritative server-stamped value **only when the write landed** — it is `null` for deletes and for every `skipped_*` status (the stored row was not written, so there is no new timestamp to report; never treat a skipped op's echo as current state). `applyStatus` is one of:

| `applyStatus` | Meaning |
|---|---|
| `applied` | The write landed. |
| `skipped_missing` | An `update` targeted a row that no longer exists — the op was quarantined, not applied (the row is **not** resurrected). |
| `skipped_stale` | The snapshot lost last-write-wins to a newer stored row. |
| `skipped_duplicate_key` | The write hit a unique index (e.g. a calendar-item event-id collision) and was dropped. |

---

### `POST /v1/items/:id/complete` — mark as done

Transitions any item to `done` and bumps `updatedTs`. Idempotent: completing an already-`done` item returns `200` and the unchanged item.

**Request body**: empty, or `{ "closingNote": "Paid online." }`. The optional `closingNote` (Markdown) records how the item ended: the server puts it on top of the notes as `**Closed (YYYY-MM-DD):** …`, dated by the user's own calendar day, in the same write as the status change. An item that is already `done` is returned unchanged and the note is not added.

**Response** — `200 OK` with the updated item.

**Errors**

| Status | `code` | Meaning |
|---|---|---|
| `400` | `invalid_closing_note` | `closingNote` is present but not a non-empty string. |
| `404` | `not_found` | Item doesn't exist for this user. |
| `409` | `not_completable` | Item is in `trash` (un-trash via the app first). |

**Side effects**

- For a `calendar` item linked to Google Calendar (`calendarEventId` set), the existing GCal pushback path runs as it would for an in-app completion (the linked event is updated/removed per current routine/calendar rules).
- A `routine`-generated item completing may trigger generation of the next instance, identical to the in-app flow.
- An `OperationInterface` is logged with `deviceId = "api:<tokenId>"` so all the user's devices pull the change on their next sync.

---

### `POST /v1/items/:id/trash` — soft-delete (recoverable)

Moves an item to `status: 'trash'` and bumps `updatedTs`. This is the **only** way to dispose of an item via the public API, and it is **recoverable** — the item stays in the collection and surfaces in the in-app Trash view, where the user can restore it. There is no item hard-delete on the public surface (`/v1/operations/batch` rejects `{entityType:'item', opType:'delete'}`; `PATCH` rejects `{status:'trash'}`). Idempotent: trashing an already-trashed item returns `200` with `X-Idempotent-Replay: true` and the unchanged item.

Requires the `items.write` scope.

**Request body**: empty, or `{ "closingNote": "…" }` — written the same way as on [`/complete`](#post-v1itemsidcomplete--mark-as-done). An item already in the trash is returned unchanged, without the note; trashing a `done` item is a new step, so its note goes above the earlier one.

**Response** — `200 OK` with the updated (trashed) item. When the trash also removes the item from Google Calendar, the body carries one more field next to the item's own:

```json
"googleCalendar": { "effect": "eventDeleted", "notice": "This item was synced with Google Calendar, so its Google Calendar event is being deleted too." }
```

`effect` is one of:

- `eventDeleted` — a linked event is being deleted.
- `occurrenceCancelled` — one occurrence of a Google-linked, active routine is being cancelled; the rest of the series stays.
- `googleSyncPaused` — the item is synced, but its Google Calendar connection is suspended or revoked, so the event stays in Google; the notice tells the user to reconnect or delete it there.

The prediction runs the same guards as the calendar push: absent when nothing in Google changes (an unlinked item, an item pointing at a routine's master event, an occurrence the routine no longer produces, a paused routine, a Gmail-created event) and on an idempotent replay. The push itself runs after the response, so a Google failure still surfaces in the app's sync issues. `notice` is a ready-to-relay sentence for the user — the MCP tool tells assistants to pass it on.

**Errors**

| Status | `code` | Meaning |
|---|---|---|
| `400` | `invalid_closing_note` | `closingNote` is present but not a non-empty string. |
| `404` | `not_found` | Item doesn't exist for this user. |

**Side effects**

- Trashing a Google-synced calendar item deletes its Google event, or cancels that occurrence of a synced routine (see `googleCalendar` above).
- Trashing a `routine`-generated item advances the series (next instance is generated), mirroring the in-app `clarifyToTrash` flow.
- An `OperationInterface` (`opType: 'update'`, not `delete`) is logged with `deviceId = "api:<tokenId>"` so all the user's devices pull the trashed state on their next sync.

---

### `POST /v1/items/:id/move` — change priority order

Moves an item within its ordered list — the API twin of dragging it in the app. Writes only `rank`; never the status or `expectedBy`. Requires the `items.write` scope.

An item is ordered within its **section**: `inbox` and `somedayMaybe` are one list each; `nextAction` and `waitingFor` are one list per expected day (items whose `expectedBy` falls on the same calendar day — a datetime is read in the user's timezone as last reported by their devices, UTC when none has — plus one list of undated items). `calendar`, `done` and `trash` items have no manual order. Tickler-hidden items belong to the section too; the order covers the user's own items only (the app's merged multi-account list has no API equivalent).

**Request body** — exactly one key:

| Body | Effect |
|---|---|
| `{ "position": "top" }` / `{ "position": "bottom" }` | First / last of its section. |
| `{ "before": "<itemId>" }` | Directly above that item (same section). |
| `{ "after": "<itemId>" }` | Directly below that item (same section). |

**Response** — `200 OK` with the item (its new `rank`) plus `placement: { position, total }` — its 1-based place in the section and the section's size. Already in place → no write, `X-Idempotent-Replay: true`.

**Errors**

| Status | `code` | Meaning |
|---|---|---|
| `400` | `invalid_body` | Not exactly one of `position` (`top`/`bottom`), `before`, `after`. |
| `400` | `invalid_anchor` | `before`/`after` names the item itself. |
| `404` | `not_found` | Item doesn't exist for this user. |
| `404` | `anchor_not_found` | The `before`/`after` item doesn't exist for this user. |
| `409` | `not_orderable` | The item is `calendar`, `done` or `trash`. |
| `409` | `different_section` | The anchor is in another status or expected day. Change `expectedBy` with `PATCH` to move across days. |
| `409` | `item_changed` | The item (or a neighbour being re-keyed) changed or vanished while the move ran — a newer edit won. Re-read and retry. |

**Side effects** — one `update` op on the moved item on the happy path. When the neighbours around the slot carry no `rank` yet (batch creates, pre-rollout rows) or equal keys, those neighbours are re-keyed first, one `update` op each, keeping their relative order; when the new key would grow too long, the whole section is re-keyed. Moves of one user run one at a time, so parallel calls never mint equal keys — but the order among parallel calls is not guaranteed; issue them sequentially when it matters.

---

## Webhooks

Subscribe a URL to receive signed POST notifications when items change. Useful for Zapier / n8n / Make integrations that want push events instead of polling. Requires the `webhooks.manage` scope on the calling token.

### Endpoints

| Method | Path | Body | Notes |
|---|---|---|---|
| `POST` | `/v1/webhooks` | `{ url, events: WebhookEvent[] }` | Returns `{ id, url, events, createdTs, secret }`. **Secret is shown exactly once.** |
| `GET` | `/v1/webhooks` | — | Returns `{ subscriptions: [...] }`. Secret is never echoed. |
| `DELETE` | `/v1/webhooks/:id` | — | Hard-deletes the subscription. Already-enqueued deliveries remain in the audit log. |

**Limits**: per-user cap of 10 active subscriptions. Hitting it returns `429 subscription_cap_reached`.

### Event types

| Event | Fires when |
|---|---|
| `item.created` | A new `inbox` item is captured (via `POST /v1/items` or `POST /v1/items/bulk`). An item created straight into another status does not fire it. |
| `item.completed` | An item transitions to `done` (via `POST /v1/items/:id/complete`). May repeat for the same item: any later update op whose snapshot is still `done` fires it again — an edit of a done item, or the server's Google-link stamp landing on an item that was completed while its calendar event was being created. Consumers should treat it as idempotent. |

### Delivery contract

The worker POSTs the payload to the subscribed URL with these headers:

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `X-GTD-Event` | The event name (e.g. `item.created`). |
| `X-GTD-Delivery-Id` | UUID of the delivery — useful for idempotent receivers. |
| `X-GTD-Signature` | `sha256=<hex>`, where hex is `HMAC-SHA256(secret, body)`. |

**Verifying signatures (Node.js example):**

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function isValidSignature(secret, body, signatureHeader) {
    const expected = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    const a = Buffer.from(expected);
    const b = Buffer.from(signatureHeader);
    return a.length === b.length && timingSafeEqual(a, b);
}
```

### Retry & disable policy

- 3 attempts per delivery, with exponential backoff: 1m → 5m → 30m.
- After 3 failed attempts the delivery is abandoned (audit log retained).
- After **7 consecutive abandoned deliveries**, the subscription is auto-disabled. New events are not enqueued for disabled subscriptions; the row stays visible in `GET /v1/webhooks` with `disabledTs` and `disabledReason: "consecutive_failures"` set so the user can see what happened. Delete and re-create to reactivate.

### Production gating

The delivery worker is **off by default in production**. Set `WEBHOOKS_ENABLED=true` on the Cloud Run service to turn it on. In dev/test the worker runs by default.

---

## How the public API relates to `/sync`

Every public-API write is converted into the same `OperationInterface` snapshot the in-app sync layer uses, then handed to the same `applyEntitySnapshotOp` helper (`api-server/src/routes/sync.ts`). Consequences:

- Live clients receive an SSE `update` event immediately.
- Closed clients with web push enabled receive a notification.
- The operation is in the operations log, so every other device pulls it on the next `/sync/pull`.
- Calendar pushback fires for completes on calendar-linked items.

There is no second write path, no risk of the sync log diverging from REST writes, and no special-case purge logic. Public-API ops are subject to the same purge floor as device ops.

## Multi-account workflows

A user with two GTD accounts (e.g. personal + work) can drive cross-account moves via two tokens carried in one request. The caller's `reassign` token does the move; the recipient's `reassign.accept` token authorises the receive. Both must be live and distinct.

**Direct curl**

```bash
# 1. Mint each side's token in its own Settings → Personal API tokens UI:
#      Personal account: scope = reassign       → A_TOKEN
#      Work account:     scope = reassign.accept → B_TOKEN
# 2. Look up the work account's userId (you don't need to copy a UUID — the MCP path below
#    resolves it automatically; this curl shows the underlying request shape).
B_USER_ID=$(curl -sH "Authorization: Bearer $B_TOKEN" https://api.getting-things-done.app/v1/me | jq -r .userId)
# 3. Move the item.
curl -X POST https://api.getting-things-done.app/v1/reassign \
    -H "Authorization: Bearer $A_TOKEN" \
    -H "X-Reassign-Recipient-Token: $B_TOKEN" \
    -H 'Content-Type: application/json' \
    -d "{\"entityType\":\"item\",\"entityId\":\"...\",\"toUserId\":\"$B_USER_ID\"}"
```

**Local MCP equivalent** (the recommended path — no raw UUIDs in your shell history):

```jsonc
// Claude Desktop / Claude Code config
{
  "mcpServers": {
    "gtd": {
      "command": "node",
      "args": ["/path/to/gtd/mcp-server/dist/index.js"],
      "env": {
        "GTD_API_BASE": "http://localhost:4000",
        "GTD_API_TOKEN": "gtd_…",        // personal (default account, scope: reassign)
        "GTD_API_TOKEN_WORK": "gtd_…"    // work    (account label "work", scope: reassign.accept)
      }
    }
  }
}
```

The model then calls `done_reassign` with `fromAccount: "default", toAccount: "work", entityType: "item", entityId: "…"`. The MCP looks up the work account's userId via `GET /v1/me` on the recipient token, attaches both bearers, and posts to `/v1/reassign`.

## Local MCP server

A stdio MCP server lives at [`mcp-server/`](../mcp-server/) and exposes the full `/v1` surface as tools (capture, list, get, update, complete, trash, set-brief and generate-brief for items; full CRUD for routines/people/workContexts; pause/resume/split composites; reassign; batch). Every tool accepts an optional `account` arg that selects which configured token signs the call; `done_reassign` accepts `fromAccount` / `toAccount` to assemble the two-token consent gesture. The token's scopes are enforced server-side, so the MCP layer is a thin shim.

See [`mcp-server/README.md`](../mcp-server/README.md) for the build and Claude Desktop / Claude Code config snippet.

### Field-completeness guidance

The MCP layer (both the stdio binary and the remote `/mcp` endpoint) adds one thing the raw `PATCH /v1/items/:id` does not: after a `done_update_item`, if the stored item is a `nextAction` without `energy` / `time` / `workContextIds`, a `waitingFor` without `expectedBy`, or a Google-linked `calendar` item (one with a `calendarEventId`) without `location`, the tool response carries a `fieldGuidance: { missing, hint }` block telling the model which fields to fill in and how. The server instructions and tool descriptions state the same rule up front. The write itself is unchanged — this is advisory metadata, not validation — and the block is omitted once the fields are set. Details and the per-status table: [`mcp-server/README.md`](../mcp-server/README.md) § Field-completeness guidance.

### Why no item delete tool

There is no `DELETE /v1/items/:id`, and `PATCH` rejects `{status: 'trash'}`. Disposal goes through the dedicated `POST /v1/items/:id/trash` (MCP: `done_trash_item`), which is a recoverable soft-delete — the item stays in the in-app Trash view. A hard delete of an item is refused even inside `done_batch` (`{entityType:'item', opType:'delete'}` is rejected), so an LLM-driven surface can never make a row unrecoverable.


## Implementation notes (for the API server)

These are not part of the public contract, but help reviewers map the docs onto code:

- New router: `api-server/src/routes/v1Items.ts`, mounted in `index.ts` at `.route('/v1', v1Router)` where `v1Router` aggregates item routes (and any future v1 routes).
- New DAO: `apiTokensDAO` for the `apiTokens` collection. Schema: `{ _id, user, tokenHash (sha256 hex), label, createdTs, lastUsedTs, revokedTs? }`. Unique index on `tokenHash`.
- New middleware: `authenticateBearer` parses `Authorization: Bearer gtd_<…>`, hashes, looks up by `tokenHash`, rejects if `revokedTs` set. On success it sets `c.set('session', { user: { id: token.user } })` so handlers can be agnostic about the auth source.
- Content-hash dedupe: `sha256(title + '
- `externalId`: stored as a top-level field on `ItemInterface`. Sparse unique index on `(user, externalId)`. Add to the type with a JSDoc comment noting it is set only via the public API.
- Each public-API mutation builds an `OperationInterface` (`deviceId = "api:<tokenId>"`, server-generated `ts`, full snapshot) and calls `applyEntitySnapshotOp` plus `notifyUserViaSse` / `notifyViaWebPush` / `maybePushToGCal` exactly as `/sync/push` does. The handler does not duplicate that logic — it imports the helpers.
