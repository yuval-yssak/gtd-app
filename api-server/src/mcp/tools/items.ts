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
    READS,
    registerOne,
    requestOptsFromArgs,
} from './types.js';
import { CLOSING_NOTE_DESCRIPTION, CLOSING_NOTE_RULE, FIELD_RULES, ITEM_NOTES_RULE } from './wayOfWorking.js';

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

// The lists a new item can be created into; closing one is a separate, recorded step.
const openStatusSchema = itemStatusSchema.exclude(['done']);

const energySchema = z.enum(['low', 'medium', 'high']);

const ITEM_NOTES_DESCRIPTION = `${ITEM_NOTES_RULE} ${NOTES_DESCRIPTION}`;

const closingNoteSchema = z.string().min(1).optional().describe(CLOSING_NOTE_DESCRIPTION);

const STATUS_FIELDS =
    'Fields per status (any other is a 400 status_field_violation):\n' +
    '- inbox: title/notes only\n' +
    '- nextAction: workContextIds, peopleIds, energy, time, urgent, expectedBy, ignoreBefore\n' +
    '- calendar: timeStart, timeEnd, allDay, workContextIds, peopleIds\n' +
    '- waitingFor: waitingForPersonId (optional), peopleIds, expectedBy, ignoreBefore\n' +
    '- somedayMaybe: expectedBy, ignoreBefore\n';

// Optional field that can also be explicitly cleared: `null` reaches PATCH as-is (JSON.stringify
// keeps null, drops undefined), where the route unsets the key. `undefined`/omitted = unchanged.
const clearable = <T extends z.ZodTypeAny>(schema: T) => schema.nullable().optional();

const capture = defineTool({
    name: 'done_capture',
    title: 'Capture item',
    safety: ADDS,
    description:
        'Create an item. First search the open items (done_list_items by `q` or `personId`) and update an existing one ' +
        'instead of adding a near-duplicate. With enough context create it finished: send `status` and its fields in this ' +
        'one call. Without `status` it lands in the inbox, which is only for what cannot be clarified without the user — ' +
        'title it "Decide: …" when a decision is open. If a new item clearly belongs near the top, tell the user.\n' +
        `${STATUS_FIELDS}${FIELD_COMPLETENESS_GUIDANCE}\n` +
        'Do NOT capture a Google Calendar event: the sync creates its item. Find that with ' +
        'done_list_items({ calendarEventId }) and update it. An identical create within 24h returns the first item; ' +
        '`externalId` makes that strict.',
    inputSchema: {
        title: z.string().min(1).describe('Required. Non-empty after trim.'),
        notes: z.string().optional().describe(ITEM_NOTES_DESCRIPTION),
        status: openStatusSchema.optional().describe(`${FIELD_RULES.status} Defaults to inbox.`),
        workContextIds: z.array(z.string()).optional().describe(FIELD_RULES.workContextIds),
        peopleIds: z.array(z.string()).optional().describe(FIELD_RULES.peopleIds),
        waitingForPersonId: z.string().optional().describe(FIELD_RULES.waitingForPersonId),
        energy: energySchema.optional().describe(FIELD_RULES.energy),
        time: z.number().nonnegative().optional().describe(FIELD_RULES.time),
        urgent: z.boolean().optional().describe(FIELD_RULES.urgent),
        expectedBy: z.string().optional().describe(FIELD_RULES.expectedBy),
        ignoreBefore: z.string().optional().describe(FIELD_RULES.ignoreBefore),
        timeStart: z.string().optional().describe(FIELD_RULES.timeStart),
        timeEnd: z.string().optional().describe(FIELD_RULES.timeEnd),
        allDay: z.boolean().optional().describe(FIELD_RULES.allDay),
        externalId: z.string().min(1).optional().describe('Caller-supplied dedupe key for strict idempotency, e.g. an email Message-Id.'),
        account: accountSchema,
    },
    handler: async ({ account, ...body }, api) => api.request('POST', '/v1/items', body, undefined, requestOptsFromArgs({ account })),
});

// Read-only `brief` field on every item response. The state is derived server-side against the
// item's CURRENT title + notes, so the model never has to recompute a hash.
const BRIEF_FIELD_DESCRIPTION =
    'Each item carries a read-only `brief`: `{ text, variants?: { short, detailed }, origin, state, generatedTs }` or null. ' +
    '`state`: "fresh", "pinnedStale" (authored, notes changed since), "declined" (nothing worth condensing; `text` is ' +
    'null) or "none". The server writes briefs on its own — see done_set_brief.';

const listItems = defineTool({
    name: 'done_list_items',
    title: 'List or search items',
    safety: READS,
    description:
        "List or search the user's items (all statuses except `trash` by default). To scan, count or pick, pass " +
        '`view: "compact"` and a small `limit`, then done_get_item for the ones you need: full items carry their whole ' +
        '`notes`. When a chat touches a topic or person, also check its waitingFor items and tell the user about an ' +
        'overdue one.\n' +
        'Every response leads with `nextCursor` (while more pages remain) and `total` (absent under `briefState`), then ' +
        '`items`. To page, pass `nextCursor` back verbatim as `cursor` with the same `sort` and filters.\n' +
        'Default order is the priority the app shows: Inbox, Next Actions, Calendar, Waiting For, Tickler (items whose ' +
        '`ignoreBefore` is after today, hidden from their own lists; earliest first), Someday / Maybe, Done. Next Actions and Waiting For ' +
        'go by `expectedBy` day (undated next actions last, undated waiting-fors first), then by priority inside the day; ' +
        'Calendar by day, all-day first; Done most recent first. Higher in the same list and day = higher priority: use that to pick ' +
        '`before` / `after` for done_move_item. `sort: "updated"` with `since` fetches only what changed.\n' +
        BRIEF_FIELD_DESCRIPTION,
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
            .describe(
                'Keep only items whose brief is in this state. "none" = still needs one; "declined" = the server chose not to ' +
                    'write one. Applied per fetched page, so a page can come back short or empty while `nextCursor` is present: keep paging.',
            ),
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
        "Update an existing item's fields or status. Only the fields you send change; `null` clears an optional one " +
        '(not `title`, `status` or the calendar ids); an empty string is rejected (except in `notes`). When the work moved on, rewrite `notes` to the current state.\n' +
        `${STATUS_FIELDS}${FIELD_COMPLETENESS_GUIDANCE}\n` +
        'To close an item use done_complete_item or done_trash_item, which record how it ended; `trash` is refused here.\n' +
        'Calendar: an all-day event takes `allDay: true` with date-only times; to make it timed again send `allDay: null` ' +
        'with date-time times. Changes sync to the linked Google event. Never set calendarEventId / calendarIntegrationId ' +
        'to attach an item to a Google event: the sync already made its item — find it with ' +
        'done_list_items({ calendarEventId }) and update that (a second link is a 409 calendar_event_linked naming the ' +
        'owner). To detach an item from its event, change its status.',
    inputSchema: {
        id: idSchema,
        title: z.string().min(1).optional(),
        // `.describe()` last so the guidance lands at the property level of the JSON Schema, not inside `anyOf`.
        notes: clearable(z.string()).describe(`${ITEM_NOTES_DESCRIPTION} null clears.`),
        status: itemStatusSchema.optional().describe(FIELD_RULES.status),
        workContextIds: clearable(z.array(z.string())).describe(`${FIELD_RULES.workContextIds} null clears.`),
        peopleIds: clearable(z.array(z.string())).describe(`${FIELD_RULES.peopleIds} null clears.`),
        waitingForPersonId: clearable(z.string()).describe(`${FIELD_RULES.waitingForPersonId} null clears it (the item stays waitingFor).`),
        energy: clearable(energySchema).describe(`${FIELD_RULES.energy} null clears.`),
        time: clearable(z.number().nonnegative()).describe(`${FIELD_RULES.time} null clears.`),
        // Deprecated and ignored (the shortlist flag was replaced by the in-app priority order, read
        // back as `rank`); still accepted so older prompts keep working.
        focus: clearable(z.boolean()).describe('Deprecated — accepted and ignored. To change priority use done_move_item.'),
        urgent: clearable(z.boolean()).describe(`${FIELD_RULES.urgent} null clears.`),
        expectedBy: clearable(z.string()).describe(`${FIELD_RULES.expectedBy} null clears.`),
        ignoreBefore: clearable(z.string()).describe(`${FIELD_RULES.ignoreBefore} null clears.`),
        timeStart: clearable(z.string()).describe(`${FIELD_RULES.timeStart} null clears.`),
        timeEnd: clearable(z.string()).describe(`${FIELD_RULES.timeEnd} null clears.`),
        allDay: clearable(z.boolean()).describe(`${FIELD_RULES.allDay} null (or false) = timed again — send date-time timeStart/timeEnd with it.`),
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
    description:
        'Mark an item as done. Only when the user plainly says it is finished ("mark it done", "I finished X") or you ' +
        'finished the work it describes; "Done item …" just names the app, so open the item instead, and ask if ambiguous. ' +
        `${CLOSING_NOTE_RULE} Idempotent — an item already done is returned unchanged, without adding the note.`,
    inputSchema: {
        id: idSchema,
        closingNote: closingNoteSchema,
        account: accountSchema,
    },
    handler: async ({ id, account, ...body }, api) =>
        api.request('POST', `/v1/items/${encodeURIComponent(id)}/complete`, body, undefined, requestOptsFromArgs({ account })),
});

const trashItem = defineTool({
    name: 'done_trash_item',
    title: 'Move item to trash',
    safety: CHANGES_IDEMPOTENTLY,
    description:
        "Trash a single item. This is the way to dispose of one: it is RECOVERABLE from the user's in-app Trash. " +
        `${CLOSING_NOTE_RULE} Idempotent — an item already in the trash is returned unchanged, without adding the note. ` +
        'If the item belongs to an active ' +
        'nextAction routine, the next occurrence is generated automatically. A calendar item synced with Google Calendar ' +
        'is removed there too (its event deleted, or that routine occurrence cancelled) unless sync is paused for that account. ' +
        'Whenever the response carries `googleCalendar: { effect, notice }`, tell the user the `notice` in your reply.',
    inputSchema: {
        id: idSchema,
        closingNote: closingNoteSchema,
        account: accountSchema,
    },
    handler: async ({ id, account, ...body }, api) =>
        api.request('POST', `/v1/items/${encodeURIComponent(id)}/trash`, body, undefined, requestOptsFromArgs({ account })),
});

const moveItem = defineTool({
    name: 'done_move_item',
    title: 'Reprioritize item',
    safety: CHANGES_IDEMPOTENTLY,
    description:
        "Change an item's priority: move it within its ordered list, as dragging it in the app does. Only when the user asks " +
        'to reorder; if an item clearly belongs near the top, say so instead. Priority is the `expectedBy` day first, then this order. ' +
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
