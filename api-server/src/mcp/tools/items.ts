// COPIED from mcp-server/src/tools/items.ts — source of truth. Keep in sync (see mcpToolParity.test.ts).
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ApiClient } from '../apiClient.js';
import { FIELD_COMPLETENESS_GUIDANCE } from './fieldGuidance.js';
import {
    ADDS,
    accountSchema,
    CHANGES,
    CHANGES_IDEMPOTENTLY,
    defineTool,
    idSchema,
    NOTES_DESCRIPTION,
    notesSchema,
    READS,
    registerOne,
    requestOptsFromArgs,
} from './types.js';

/**
 * Tool definitions for the item surface of the GTD /v1 API. Field shapes mirror what the API
 * accepts; the model gets the matrix described in tool descriptions so it can compose
 * status-transition gestures correctly. Validation is enforced server-side either way.
 *
 * Note on deletion: to dispose of an item, use `done_trash_item` (soft-delete → status:'trash',
 * recoverable from the in-app Trash view). There is no item hard-delete on the public API:
 * `done_batch` rejects {entityType:'item', opType:'delete'}, and PATCH rejects {status:'trash'}
 * with 409. Trashing is the single, recoverable disposal path for an LLM-driven surface.
 *
 * Multi-account: every tool accepts an optional `account` field — see the README's
 * "Multi-account setup" section. Omitting it uses the `'default'` account.
 */

// PATCH does NOT accept 'trash' — the route rejects it with 409. Omit it from the enum so the
// model never proposes a transition the API will refuse.
const itemStatusSchema = z.enum(['inbox', 'nextAction', 'calendar', 'waitingFor', 'somedayMaybe', 'done']);

// Optional field that can also be explicitly cleared: `null` reaches PATCH as-is (JSON.stringify
// keeps null, drops undefined), where the route unsets the key. `undefined`/omitted = unchanged.
const clearable = <T extends z.ZodTypeAny>(schema: T) => schema.nullable().optional();

const capture = defineTool({
    name: 'done_capture',
    title: 'Capture to inbox',
    safety: ADDS,
    description:
        'Capture a new inbox item. Always lands in `inbox` regardless of any status sent. ' +
        'Optional `externalId` provides strict idempotency (caller-supplied dedupe key, e.g. an email Message-Id). ' +
        'Without externalId, identical (title, notes) within 24h are best-effort de-duped. ' +
        'Do NOT capture a Google Calendar event: the calendar sync creates and links its item automatically. ' +
        'To annotate an existing event, find its item with done_list_items({ calendarEventId }) and done_update_item it.',
    inputSchema: {
        title: z.string().min(1).describe('Required. Non-empty after trim.'),
        notes: notesSchema,
        externalId: z.string().min(1).optional().describe('Caller-supplied dedupe key for strict idempotency.'),
        account: accountSchema,
    },
    handler: async ({ account, ...body }, api) => api.request('POST', '/v1/items', body, undefined, requestOptsFromArgs({ account })),
});

// Read-only `brief` field on every item response. The state is derived server-side against the
// item's CURRENT title + notes, so the model never has to recompute a hash.
const BRIEF_FIELD_DESCRIPTION =
    'Each item carries a read-only `brief` field: `{ text, variants?, origin, state, generatedTs }` or null. `text` is the standard ' +
    'one-sentence brief; a model brief also carries `variants: { short, detailed }` (a 5–8 word headline and a longer ' +
    'version). `state` is "fresh" ' +
    '(brief matches the current title + notes), "pinnedStale" (a user/agent-authored brief whose notes changed since), ' +
    '"declined" (the server judged exactly this text and wrote no brief — the model found nothing worth condensing, or ' +
    'the notes were too short to ask; `text` is null) or "none" (no usable brief). Briefs are ' +
    'written automatically by a server sweep — do not write one unless the user asks (see done_set_brief).';

const listItems = defineTool({
    name: 'done_list_items',
    title: 'List or search items',
    safety: READS,
    description:
        "List or search the user's items. Defaults to all statuses except `trash`. " +
        'Sorted in PRIORITY order by default — the order the app presents: lists in the app navigation order Inbox, ' +
        'Next Actions, Calendar, Waiting For, Tickler, Someday / Maybe, then Done (and Trash when asked for). The Tickler ' +
        'holds Next Actions / Waiting For / Someday items snoozed until a future date (`ignoreBefore` after today) — the ' +
        'app hides them from their own lists — earliest wake-up first. Next Actions by expected day (undated last), Waiting ' +
        'For by expected day (undated first — the page\'s "By date" view), then by priority inside each day; Inbox and ' +
        'Someday / Maybe by priority; Calendar by day, all-day events first, then by start time; Done most recently updated ' +
        'first. An item listed above another in the same list and day has ' +
        'higher priority — use that order to pick `before` / `after` for done_move_item. Pass `sort: "updated"` for ' +
        'most-recently-changed first (pair it with `since` to fetch only what changed). ' +
        'Every response leads with `nextCursor` (present while more pages remain) and `total` (rows matching the filters ' +
        'across all pages; absent under `briefState`), then `items`. To page, pass `nextCursor` back verbatim as `cursor` ' +
        'with the same `sort` — it is opaque: never build or edit one. Full items carry their whole `notes`, so a list of ' +
        'them is long; to scan, count or pick items pass `view: "compact"` (no notes or brief) and a small `limit`, then ' +
        `done_get_item for the ones you need in full. Narrow to work contexts with \`workContextId\`, and to quick or low-effort tasks with \`maxTime\` and \`energy\` (e.g. \`status: "nextAction", maxTime: 5\`). ${BRIEF_FIELD_DESCRIPTION} ` +
        'Filter by `briefState` to sweep items that still need a brief (`none` excludes items the server deliberately ' +
        'declined to brief because their notes were too short; ask for `declined` to list the ones it declined). ' +
        'The filter is applied per page, so a page can come back short or empty while `nextCursor` is still present; ' +
        'keep paginating. Filter by `calendarEventId` to find the item already linked to a Google Calendar event.',
    inputSchema: {
        q: z.string().optional().describe('Case-insensitive literal substring match against title and notes.'),
        status: z
            .string()
            .optional()
            .describe('Comma-separated list of ItemStatus values, e.g. "inbox" or "nextAction,calendar". Defaults to all except trash.'),
        since: z.string().optional().describe('ISO datetime. Only items with updatedTs > since.'),
        limit: z.number().int().positive().max(200).optional().describe('Defaults to 50. Max 200.'),
        cursor: z.string().optional().describe('The `nextCursor` of the previous page, passed back verbatim (same `sort` and filters). Opaque.'),
        sort: z.enum(['priority', 'updated']).optional().describe('"priority" (default): the app order, see description. "updated": updatedTs DESC.'),
        calendarEventId: z
            .string()
            .min(1)
            .optional()
            .describe(
                "Exact Google Calendar event id — a standalone event, a series master, or a recurring occurrence's instance id. " +
                    'Returns the item linked to it; completed items are included by default (only trash is excluded).',
            ),
        briefState: z
            .enum(['none', 'declined', 'fresh', 'pinnedStale'])
            .optional()
            .describe('Keep only items whose brief is in this state. Applied per fetched page (see description).'),
        view: z
            .enum(['full', 'compact'])
            .optional()
            .describe(
                '"full" (default): every field, notes and brief included. "compact": only _id, status, title, workContextIds, ' +
                    'peopleIds, waitingForPersonId, energy, time, urgent, expectedBy, ignoreBefore, timeStart, timeEnd, allDay (+ url).',
            ),
        workContextId: z
            .string()
            .min(1)
            .optional()
            .describe('Comma-separated work-context ids (from done_list_work_contexts). Keeps items in ANY of them, e.g. home or anywhere.'),
        personId: z
            .string()
            .min(1)
            .optional()
            .describe(
                'Comma-separated person ids (from done_list_people). Keeps items naming ANY of them in `peopleIds` or as ' +
                    '`waitingForPersonId` — every item about a person, in one query (pair with a status filter to include trash).',
            ),
        energy: z
            .array(z.enum(['low', 'medium', 'high']))
            .min(1)
            .optional()
            .describe('Keeps items whose energy is ANY of these levels, e.g. ["low"] when tired. Items with no energy set are left out.'),
        maxTime: z
            .number()
            .nonnegative()
            .optional()
            .describe('Keeps items estimated at this many minutes or fewer, e.g. 5 for quick tasks. Items with no time estimate are left out.'),
        account: accountSchema,
    },
    handler: async (args, api) =>
        api.request(
            'GET',
            '/v1/items',
            undefined,
            {
                q: args.q,
                status: args.status,
                since: args.since,
                limit: args.limit,
                cursor: args.cursor,
                briefState: args.briefState,
                calendarEventId: args.calendarEventId,
                view: args.view,
                workContextId: args.workContextId,
                personId: args.personId,
                energy: args.energy?.join(','),
                maxTime: args.maxTime,
                // The /v1 default stays `updated` for existing integrations; the MCP defaults to the order the user sees.
                sort: args.sort ?? 'priority',
            },
            requestOptsFromArgs({ account: args.account }),
        ),
});

const getItem = defineTool({
    name: 'done_get_item',
    title: 'Get item',
    safety: READS,
    description: `Fetch a single item by id. 404 if missing or owned by another user. ${BRIEF_FIELD_DESCRIPTION}`,
    inputSchema: {
        id: idSchema,
        account: accountSchema,
    },
    handler: async (args, api) =>
        api.request('GET', `/v1/items/${encodeURIComponent(args.id)}`, undefined, undefined, requestOptsFromArgs({ account: args.account })),
});

const setBrief = defineTool({
    name: 'done_set_brief',
    title: 'Set item brief',
    safety: CHANGES_IDEMPOTENTLY,
    description:
        "Normally do NOT call this: a server sweep writes and refreshes every open item's brief automatically, and that " +
        'is the preferred source. Use it only when the user explicitly asks to word or remove a brief. ' +
        "Writes (or clears) an item's brief — a ONE-SENTENCE, review-oriented condensation of its title + notes: what the " +
        'commitment is and why it is still open. Never logistics, dates or contexts (those live in structured fields). ' +
        'Write it in the language of the notes, at most ~160 characters. Stored with origin "agent" and PINNED: the ' +
        'automatic generator never overwrites it, and it keeps showing (marked stale) after the notes change until you ' +
        'set a new one. Pass `brief: null` to delete it and hand the item back to the sweep. Returns the item with its `brief` field.',
    inputSchema: {
        itemId: idSchema,
        brief: z.string().min(1).max(500).nullable().describe('The brief text (trimmed server-side; 1–500 chars), or null to clear.'),
        account: accountSchema,
    },
    handler: async (args, api) =>
        api.request(
            'PUT',
            `/v1/items/${encodeURIComponent(args.itemId)}/brief`,
            { brief: args.brief },
            undefined,
            requestOptsFromArgs({ account: args.account }),
        ),
});

const generateBrief = defineTool({
    name: 'done_generate_brief',
    title: 'Generate item brief',
    safety: CHANGES,
    description:
        "Ask the SERVER's model to write an item's brief from its current title + notes, at every length in one call (a short headline, " +
        'the standard ~160-char sentence as `text`, and a detailed version — never truncated; origin "model"). Outcomes: `written` (a new brief), `skipped` (notes too short — under 160 chars — so a ' +
        '`text: null` marker was recorded and no model was called), `discarded_stale` (the item changed while ' +
        'generating; nothing written — retry). Fails with 409 `brief_pinned` when a user- or agent-authored brief ' +
        'exists: pass `force: true` to REPLACE that authored brief with a model one (only when the user asked for it). ' +
        'Fails with 409 `brief_not_applicable` when the item is done or trashed — briefs serve the weekly review, which ' +
        'never shows a closed item, and `force` does NOT override this. Revive the item first if a brief is genuinely wanted. ' +
        'Rate-limited per user (30 per 10 minutes → 429). Normally unnecessary — the background sweep (every ~15 minutes) ' +
        'briefs every open item on its own, typically within one or two runs; call it only when the user wants a brief ' +
        'right away. ' +
        'Returns `{ outcome, item, brief }` where `item` carries its projected `brief` field.',
    inputSchema: {
        itemId: idSchema,
        force: z.boolean().optional().describe('Replace an existing user/agent-authored (pinned) brief. Defaults to false.'),
        account: accountSchema,
    },
    handler: async (args, api) =>
        api.request(
            'POST',
            `/v1/items/${encodeURIComponent(args.itemId)}/brief/generate`,
            { ...(args.force === undefined ? {} : { force: args.force }) },
            undefined,
            requestOptsFromArgs({ account: args.account }),
        ),
});

const updateItem = defineTool({
    name: 'done_update_item',
    title: 'Update item',
    safety: CHANGES_IDEMPOTENTLY,
    description:
        'Update any user-settable field on an existing item. Supports status transitions ' +
        '(except → trash, which is rejected). Field combinations must satisfy the status×field matrix:\n' +
        '- inbox: title/notes only\n' +
        '- nextAction: workContextIds, peopleIds, energy, time, urgent, expectedBy, ignoreBefore\n' +
        '- calendar: timeStart, timeEnd, allDay, workContextIds, peopleIds (calendarEventId / calendarIntegrationId are server-managed ' +
        'linkage — never set them to "attach" an item to an existing Google event; the sync already created and linked ' +
        'that item, so done_list_items({ calendarEventId }) and update it. A second link is refused with 409 calendar_event_linked ' +
        'naming the owner in extra:{ownerType, ownerId}.)\n' +
        'All-day event: `allDay: true` with date-only times, timeEnd EXCLUSIVE (a one-day event on 27 Nov is ' +
        'timeStart "2027-11-27", timeEnd "2027-11-28"). Never fake one as 00:00–24:00 — this tool refuses date-only times ' +
        'without allDay (400 invalid_all_day_times). To make it timed again send `allDay: null` with date-time times. The ' +
        'change syncs to the linked Google event.\n' +
        '- waitingFor: waitingForPersonId (optional — a waitingFor item need not name a person), peopleIds, expectedBy, ignoreBefore\n' +
        '- somedayMaybe: expectedBy, ignoreBefore\n' +
        'Caller-supplied fields incompatible with the target status return 400 status_field_violation with extra:{status,field}.\n' +
        'To CLEAR an optional field that is already set, pass `null` for it (e.g. `{"waitingForPersonId": null}` unsets the ' +
        'person while keeping status waitingFor). Omitting a field leaves it unchanged; an empty string is rejected. ' +
        'Not clearable (400 not_clearable): `title`, `status`, and the Google Calendar linkage ids (calendarEventId / ' +
        'calendarIntegrationId / calendarSyncConfigId) — to detach an item from its calendar event, change its status instead.\n' +
        `${FIELD_COMPLETENESS_GUIDANCE}`,
    inputSchema: {
        id: idSchema,
        title: z.string().min(1).optional(),
        // `.describe()` last so the guidance lands at the property level of the JSON Schema, not inside `anyOf`.
        notes: clearable(z.string()).describe(`${NOTES_DESCRIPTION} null clears.`),
        status: itemStatusSchema.optional(),
        workContextIds: clearable(z.array(z.string())).describe(
            'Work-context ids (from done_list_work_contexts) the item needs — the condition under which it can be done. ' +
                'Every nextAction should carry one (usually exactly one). null clears.',
        ),
        peopleIds: clearable(z.array(z.string())),
        waitingForPersonId: clearable(z.string()).describe('Person the waitingFor item is blocked on. null clears it (the item stays waitingFor).'),
        energy: clearable(z.enum(['low', 'medium', 'high'])).describe('Energy the task demands. Every nextAction should carry one. null clears.'),
        time: clearable(z.number().nonnegative()).describe('Estimated duration in minutes. Every nextAction should carry one. null clears.'),
        // Deprecated and ignored (the shortlist flag was replaced by the in-app priority order, read
        // back as `rank`); still accepted so older prompts keep working.
        focus: clearable(z.boolean()).describe('Deprecated — accepted and ignored. To change priority use done_move_item.'),
        urgent: clearable(z.boolean()),
        expectedBy: clearable(z.string()).describe(
            'YYYY-MM-DD or ISO datetime. Allowed on nextAction / waitingFor / somedayMaybe. Every waitingFor should carry ' +
                'one — the date the delegated outcome is expected. null clears.',
        ),
        ignoreBefore: clearable(z.string()).describe(
            'YYYY-MM-DD. Tickler — hides item until this date. Allowed on nextAction / waitingFor / somedayMaybe. null clears.',
        ),
        timeStart: clearable(z.string()).describe('Floating ISO datetime, or YYYY-MM-DD when allDay. Allowed only on calendar items. null clears.'),
        timeEnd: clearable(z.string()).describe(
            'Floating ISO datetime, or YYYY-MM-DD (exclusive: the day after the last day) when allDay. Allowed only on calendar items. null clears.',
        ),
        allDay: clearable(z.boolean()).describe(
            'Calendar items only. true = all-day event: send date-only timeStart/timeEnd with timeEnd exclusive (the day ' +
                'after the last day). null (or false) = timed again — send date-time timeStart/timeEnd with it.',
        ),
        calendarEventId: z.string().optional(),
        calendarIntegrationId: z.string().optional(),
        calendarSyncConfigId: z.string().optional(),
        account: accountSchema,
    },
    handler: async ({ id, account, ...patch }, api) =>
        api.request('PATCH', `/v1/items/${encodeURIComponent(id)}`, patch, undefined, requestOptsFromArgs({ account })),
});

const completeItem = defineTool({
    name: 'done_complete_item',
    title: 'Complete item',
    safety: CHANGES_IDEMPOTENTLY,
    description: 'Mark an item as done. Idempotent — completing a done item returns the unchanged item.',
    inputSchema: {
        id: idSchema,
        account: accountSchema,
    },
    handler: async (args, api) =>
        api.request('POST', `/v1/items/${encodeURIComponent(args.id)}/complete`, {}, undefined, requestOptsFromArgs({ account: args.account })),
});

const trashItem = defineTool({
    name: 'done_trash_item',
    title: 'Move item to trash',
    safety: CHANGES_IDEMPOTENTLY,
    description:
        'Trash (soft-delete) a single item — moves it to `status: "trash"`. This is the correct way to dispose of an item: ' +
        "it is RECOVERABLE (the item stays in the user's in-app Trash view and can be restored), unlike a hard delete which is " +
        'permanent. Idempotent — trashing an already-trashed item returns it unchanged. If the item belongs to an active ' +
        'nextAction routine, the next occurrence is generated automatically. A calendar item synced with Google Calendar ' +
        'is removed there too (its event deleted, or that routine occurrence cancelled) unless sync is paused for that account. ' +
        'Whenever the response carries `googleCalendar: { effect, notice }`, tell the user the `notice` in your reply.',
    inputSchema: {
        id: idSchema,
        account: accountSchema,
    },
    handler: async (args, api) =>
        api.request('POST', `/v1/items/${encodeURIComponent(args.id)}/trash`, {}, undefined, requestOptsFromArgs({ account: args.account })),
});

const moveItem = defineTool({
    name: 'done_move_item',
    title: 'Reprioritize item',
    safety: CHANGES_IDEMPOTENTLY,
    description:
        "Change an item's priority: move it within its ordered list, exactly as dragging it in the app does. " +
        'Give exactly ONE of `position` ("top" | "bottom"), `before` (an item id — land just above it) or `after` ' +
        '(an item id — land just below it). Only the order changes, never the status or date. Ordered lists: ' +
        'Inbox, Someday / Maybe, and Next Actions / Waiting For per expected day (items sharing an `expectedBy` day; ' +
        'undated items form their own group) — `top`/`bottom` mean the top/bottom of that day, and `before`/`after` ' +
        'need an item of the same status and day (otherwise 409 different_section; change `expectedBy` with ' +
        'done_update_item to move across days). calendar, done and trash items have no manual order (409 not_orderable). ' +
        'The response is the moved item (its new `rank`) plus `placement: { position, total }` — its 1-based place in ' +
        'that list, counting items the tickler currently hides. Already in place → returned unchanged. ' +
        'done_list_items returns items in this priority order (its default sort), so read the current order from it ' +
        'rather than comparing `rank` values yourself. ' +
        'When moving several items, call this tool one item at a time, in order: parallel calls all succeed, but the ' +
        'order among them is not guaranteed. 409 item_changed means the item was edited meanwhile; read it again and retry.',
    inputSchema: {
        id: idSchema,
        position: z.enum(['top', 'bottom']).optional().describe('Move to the top (highest priority) or bottom of its list.'),
        before: z.string().min(1).optional().describe('Id of an item in the same list — the moved item lands directly above it.'),
        after: z.string().min(1).optional().describe('Id of an item in the same list — the moved item lands directly below it.'),
        account: accountSchema,
    },
    // Undefined targets drop out of the JSON body, so the API sees only the one the caller chose
    // (and rejects a body naming more than one).
    handler: async ({ id, account, ...target }, api) =>
        api.request('POST', `/v1/items/${encodeURIComponent(id)}/move`, target, undefined, requestOptsFromArgs({ account })),
});

export function registerItemTools(server: McpServer, api: ApiClient): void {
    registerOne(server, capture, api);
    registerOne(server, listItems, api);
    registerOne(server, getItem, api);
    registerOne(server, updateItem, api);
    registerOne(server, completeItem, api);
    registerOne(server, trashItem, api);
    registerOne(server, moveItem, api);
    registerOne(server, setBrief, api);
    registerOne(server, generateBrief, api);
}

// Re-exported for tests.
export const _itemToolsForTesting = { capture, listItems, getItem, updateItem, completeItem, trashItem, moveItem, setBrief, generateBrief };
