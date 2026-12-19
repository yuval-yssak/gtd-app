// COPIED from mcp-server/src/tools/routines.ts — source of truth. Keep in sync (see mcpToolParity.test.ts).
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ApiClient } from '../apiClient.js';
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
 * Routine CRUD + composite gestures (pause/resume/split). Routines are recurring task templates
 * — server-managed fields (sync anchors, exception list, split-history backref, deprecated
 * fields) are not exposed; the route layer rejects them with `forbidden_field` regardless.
 * Multi-account: every tool accepts an optional `account`.
 */

const routineTemplateSchema = z
    .object({
        workContextIds: z.array(z.string()).optional(),
        peopleIds: z.array(z.string()).optional(),
        energy: z.enum(['low', 'medium', 'high']).optional(),
        time: z.number().nonnegative().optional(),
        // Deprecated and ignored (see done_update_item); accepted so older prompts keep working.
        focus: z.boolean().optional().describe('Deprecated — accepted and ignored.'),
        urgent: z.boolean().optional(),
        notes: notesSchema,
    })
    .strict();

// done_update_routine / done_split_routine send a partial template that the server merges into the
// stored one (lib/routineTemplatePatch.ts); `null` clears a field.
const routineTemplatePatchSchema = z
    .object({
        workContextIds: z.array(z.string()).nullable().optional(),
        peopleIds: z.array(z.string()).nullable().optional(),
        energy: z.enum(['low', 'medium', 'high']).nullable().optional(),
        time: z.number().nonnegative().nullable().optional(),
        focus: z.boolean().nullable().optional().describe('Deprecated — accepted and ignored.'),
        urgent: z.boolean().nullable().optional(),
        notes: z.string().nullable().optional().describe(NOTES_DESCRIPTION),
    })
    .strict()
    .describe('Only the template fields to change — the rest of the stored template is kept. `null` clears a field.');

// Two shapes, like the server's RoutineSnapshotSchema: a timed series, or an all-day one. An all-day
// series must not be faked as 00:00 + 1440 minutes — Google then shows a timed block, not an all-day event.
const calendarItemTemplateSchema = z
    .union([
        z
            .object({
                timeOfDay: z.string().regex(/^\d{2}:\d{2}$/),
                duration: z.number().positive(),
            })
            .strict(),
        z.object({ allDay: z.literal(true) }).strict(),
    ])
    .describe(
        'Calendar routines: { timeOfDay: "HH:MM", duration: minutes } for a timed event, or { allDay: true } for an all-day one (birthdays, anniversaries).',
    );

const recurrenceAnchorSchema = z
    .enum(['floating', 'fixed'])
    .optional()
    .describe(
        'nextAction routines only. "floating" (default if omitted and rrule has no BYMONTHDAY/BYDAY): the next ' +
            'occurrence lands N periods after the day the item was actually completed. "fixed" (default if omitted ' +
            'and rrule has BYMONTHDAY/BYDAY): the next occurrence is always pinned to a specific day-of-period ' +
            'regardless of completion date.',
    );

const listRoutines = defineTool({
    name: 'done_list_routines',
    title: 'List routines',
    safety: READS,
    description: "List the user's routines. Sorted by updatedTs DESC. Default limit 100, max 500.",
    inputSchema: {
        limit: z.number().int().positive().max(500).optional(),
        cursor: z.string().optional(),
        since: z.string().optional().describe('ISO datetime; only routines with updatedTs > since.'),
        account: accountSchema,
    },
    handler: async (args, api) =>
        api.request(
            'GET',
            '/v1/routines',
            undefined,
            { limit: args.limit, cursor: args.cursor, since: args.since },
            requestOptsFromArgs({ account: args.account }),
        ),
});

const getRoutine = defineTool({
    name: 'done_get_routine',
    title: 'Get routine',
    safety: READS,
    description: 'Fetch a single routine by id. 404 if missing.',
    inputSchema: { id: idSchema, account: accountSchema },
    handler: async (args, api) =>
        api.request('GET', `/v1/routines/${encodeURIComponent(args.id)}`, undefined, undefined, requestOptsFromArgs({ account: args.account })),
});

const createRoutine = defineTool({
    name: 'done_create_routine',
    title: 'Create routine',
    safety: ADDS,
    description:
        'Create a recurring task template. Required: title, routineType, rrule, template. ' +
        'Use routineType=nextAction for a recurring next-action item, or calendar for a recurring calendar event ' +
        '(calendar routines also need calendarItemTemplate: timeOfDay + duration, or { allDay: true } for an all-day event). A nextAction routine generates next ' +
        'actions, so give its `template` the metadata every next action needs: `energy`, `time` (minutes) and ' +
        '`workContextIds` (usually exactly one id from done_list_work_contexts).',
    inputSchema: {
        title: z.string().min(1),
        routineType: z.enum(['nextAction', 'calendar']),
        rrule: z.string().regex(/FREQ=/),
        recurrenceAnchor: recurrenceAnchorSchema,
        template: routineTemplateSchema,
        active: z.boolean(),
        startDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .optional(),
        calendarItemTemplate: calendarItemTemplateSchema.optional(),
        calendarEventId: z.string().optional(),
        calendarIntegrationId: z.string().optional(),
        calendarSyncConfigId: z.string().optional(),
        account: accountSchema,
    },
    handler: async ({ account, ...body }, api) => api.request('POST', '/v1/routines', body, undefined, requestOptsFromArgs({ account })),
});

const updateRoutine = defineTool({
    name: 'done_update_routine',
    title: 'Update routine',
    safety: CHANGES_IDEMPOTENTLY,
    description:
        'Update fields on an existing routine; at least one writable field must be present. A change applies to the whole ' +
        'series — to change only the occurrences from a date onward, use done_split_routine. `template` is merged into the ' +
        'stored template: send only the fields to change (e.g. `{ peopleIds: [...] }` keeps its notes, energy, time and ' +
        'contexts); `null` clears a field.',
    inputSchema: {
        id: idSchema,
        title: z.string().min(1).optional(),
        routineType: z.enum(['nextAction', 'calendar']).optional(),
        rrule: z.string().regex(/FREQ=/).optional().describe('RFC 5545 RRULE string. Must contain FREQ=.'),
        recurrenceAnchor: recurrenceAnchorSchema,
        template: routineTemplatePatchSchema.optional(),
        active: z.boolean().optional(),
        startDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .optional(),
        calendarItemTemplate: calendarItemTemplateSchema.optional(),
        calendarEventId: z.string().optional(),
        calendarIntegrationId: z.string().optional(),
        calendarSyncConfigId: z.string().optional(),
        account: accountSchema,
    },
    handler: async ({ id, account, ...patch }, api) =>
        api.request('PATCH', `/v1/routines/${encodeURIComponent(id)}`, patch, undefined, requestOptsFromArgs({ account })),
});

const deleteRoutine = defineTool({
    name: 'done_delete_routine',
    title: 'Delete routine',
    safety: CHANGES_IDEMPOTENTLY,
    description: 'Delete a routine. Idempotent — deleting a missing routine returns alreadyDeleted:true. Cascades GCal teardown.',
    inputSchema: { id: idSchema, account: accountSchema },
    handler: async (args, api) =>
        api.request('DELETE', `/v1/routines/${encodeURIComponent(args.id)}`, undefined, undefined, requestOptsFromArgs({ account: args.account })),
});

const pauseRoutine = defineTool({
    name: 'done_pause_routine',
    title: 'Pause routine',
    safety: CHANGES_IDEMPOTENTLY,
    description:
        'Composite gesture: trashes future open items generated by this routine and flips active=false. ' +
        'For calendar routines, the GCal master event is capped with UNTIL (not deleted) downstream.',
    inputSchema: { id: idSchema, account: accountSchema },
    handler: async (args, api) =>
        api.request('POST', `/v1/routines/${encodeURIComponent(args.id)}/pause`, {}, undefined, requestOptsFromArgs({ account: args.account })),
});

const resumeRoutine = defineTool({
    name: 'done_resume_routine',
    title: 'Resume routine',
    safety: CHANGES,
    description: 'Composite gesture: flips active=true and stamps startDate=tomorrow so a fresh series begins.',
    inputSchema: { id: idSchema, account: accountSchema },
    handler: async (args, api) =>
        api.request('POST', `/v1/routines/${encodeURIComponent(args.id)}/resume`, {}, undefined, requestOptsFromArgs({ account: args.account })),
});

const splitRoutine = defineTool({
    name: 'done_split_routine',
    title: 'Split routine from a date',
    safety: CHANGES,
    description:
        'Composite gesture: cap the head routine with UNTIL=splitDate, delete its future calendar items, and ' +
        'create a new tail routine carrying optional edits. Useful for "this and following occurrences" changes. ' +
        'tailEdits accepts: title, rrule, recurrenceAnchor, routineType (switch nextAction↔calendar going forward), ' +
        "template (merged into the head's template, like done_update_routine), calendarItemTemplate, startDate, active.",
    inputSchema: {
        id: idSchema,
        splitDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .describe('YYYY-MM-DD. The first day the new tail routine takes effect.'),
        // tailEdits mirror SplitParams.tailEdits in api-server/src/lib/routineComposites.ts.
        // Keep this in sync — the route layer passes the value through opaquely.
        tailEdits: z
            .object({
                title: z.string().optional(),
                rrule: z.string().optional(),
                recurrenceAnchor: recurrenceAnchorSchema,
                routineType: z.enum(['nextAction', 'calendar']).optional(),
                template: routineTemplatePatchSchema.optional(),
                calendarItemTemplate: calendarItemTemplateSchema.optional(),
                startDate: z
                    .string()
                    .regex(/^\d{4}-\d{2}-\d{2}$/)
                    .optional(),
                active: z.boolean().optional(),
            })
            .optional(),
        account: accountSchema,
    },
    handler: async ({ id, account, ...body }, api) =>
        api.request('POST', `/v1/routines/${encodeURIComponent(id)}/split`, body, undefined, requestOptsFromArgs({ account })),
});

export function registerRoutineTools(server: McpServer, api: ApiClient): void {
    registerOne(server, listRoutines, api);
    registerOne(server, getRoutine, api);
    registerOne(server, createRoutine, api);
    registerOne(server, updateRoutine, api);
    registerOne(server, deleteRoutine, api);
    registerOne(server, pauseRoutine, api);
    registerOne(server, resumeRoutine, api);
    registerOne(server, splitRoutine, api);
}

export const _routineToolsForTesting = {
    listRoutines,
    getRoutine,
    createRoutine,
    updateRoutine,
    deleteRoutine,
    pauseRoutine,
    resumeRoutine,
    splitRoutine,
};
