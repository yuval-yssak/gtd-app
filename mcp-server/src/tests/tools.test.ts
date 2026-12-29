import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ApiClient } from '../apiClient.js';
import { GtdApiError } from '../apiClient.js';
import type { GtdEnvironment } from '../config.js';
import { _batchToolsForTesting } from '../tools/batch.js';
import { _claudeAskToolsForTesting } from '../tools/claudeAsks.js';
import { _itemToolsForTesting } from '../tools/items.js';
import { _meToolsForTesting } from '../tools/me.js';
import { _peopleToolsForTesting } from '../tools/people.js';
import { _reassignToolsForTesting } from '../tools/reassign.js';
import { _routineToolsForTesting } from '../tools/routines.js';
import { defineTool, READS, registerOne } from '../tools/types.js';
import { _workContextToolsForTesting } from '../tools/workContexts.js';

/**
 * Tool handlers should call the API client with the right method, path, body, and query.
 * We build a fake ApiClient that records calls and assert against it — no real fetch.
 */

interface RecordedCall {
    method: string;
    path: string;
    body?: unknown;
    query?: Record<string, string | number | undefined>;
    opts?: { account?: string; recipientAccount?: string };
}

/**
 * Variant of makeFakeApi that lets a test pre-stage per-path responses — used by done_reassign,
 * which calls /v1/me to resolve the recipient userId before posting /v1/reassign. `responses`
 * is consulted by exact path match; missing keys fall back to the default `{ok:true}`.
 *
 * Optional `accountResponses` lets a test return different bodies per `account` (used by
 * done_list_accounts, which calls /v1/me once per configured account). When supplied, the
 * `account` opt is used as the lookup key first and falls back to `responses` by path.
 * If the value is a `GtdApiError`, it's thrown so partial-failure flows can be exercised.
 */
function makeFakeApi(
    responses: Record<string, unknown> = {},
    options: {
        accountResponses?: Record<string, unknown | GtdApiError>;
        accounts?: string[];
        environment?: GtdEnvironment;
        apiBase?: string;
        webBase?: string | null;
    } = {},
): { api: ApiClient; calls: RecordedCall[] } {
    const calls: RecordedCall[] = [];
    const api: ApiClient = {
        request: vi.fn(async (method, path, body, query, opts) => {
            const call: RecordedCall = { method, path };
            if (body !== undefined) call.body = body;
            if (query !== undefined) call.query = query;
            if (opts !== undefined) call.opts = opts;
            calls.push(call);
            const accountKey = opts?.account;
            if (accountKey && options.accountResponses && Object.hasOwn(options.accountResponses, accountKey)) {
                const value = options.accountResponses[accountKey];
                if (value instanceof GtdApiError) throw value;
                return value as never;
            }
            return (responses[path] ?? { ok: true }) as never;
        }),
        listAccounts: () => options.accounts ?? ['default'],
        supportsMultipleAccounts: () => true,
        environment: () => options.environment ?? 'local',
        apiBase: () => options.apiBase ?? 'http://localhost:4000',
        webBase: () => options.webBase ?? null,
    };
    return { api, calls };
}

describe('item tools', () => {
    const t = _itemToolsForTesting;

    it('done_capture POSTs /v1/items with the body', async () => {
        const { api, calls } = makeFakeApi();
        await t.capture.handler({ title: 'buy milk', externalId: 'shortcut-1' }, api);
        expect(calls).toHaveLength(1);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.method).toBe('POST');
        expect(call.path).toBe('/v1/items');
        expect(call.body).toEqual({ title: 'buy milk', externalId: 'shortcut-1' });
    });

    it('done_capture forwards status and clarifying fields, so a finished item takes one call', async () => {
        const { api, calls } = makeFakeApi();
        const clarified = { title: 'Call the plumber', status: 'nextAction' as const, energy: 'low' as const, time: 10, workContextIds: ['phone'] };
        await t.capture.handler(clarified, api);
        expect(calls.map((call) => call.body)).toEqual([clarified]);
    });

    it('done_capture offers only the open lists', () => {
        const { status } = t.capture.inputSchema;
        expect(status.safeParse('waitingFor').success).toBe(true);
        expect(status.safeParse('done').success).toBe(false);
        expect(status.safeParse('trash').success).toBe(false);
    });

    it('done_list_items GETs /v1/items with query params', async () => {
        const { api, calls } = makeFakeApi({ items: [] });
        await t.listItems.handler({ q: 'mom', status: 'inbox', limit: 25 }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.method).toBe('GET');
        expect(call.path).toBe('/v1/items');
        expect(call.query).toEqual({
            q: 'mom',
            status: 'inbox',
            since: undefined,
            limit: 25,
            cursor: undefined,
            sort: 'priority',
            view: undefined,
            workContextId: undefined,
        });
    });

    it('done_list_items lists in priority order unless the caller asks for updated', async () => {
        const { api, calls } = makeFakeApi({ items: [] });
        await t.listItems.handler({}, api);
        await t.listItems.handler({ sort: 'updated', since: '2026-11-01T00:00:00.000Z' }, api);
        const [byDefault, byUpdated] = calls;
        if (!byDefault || !byUpdated) throw new Error('expected two calls');
        expect(byDefault.query).toMatchObject({ sort: 'priority' });
        expect(byUpdated.query).toMatchObject({ sort: 'updated', since: '2026-11-01T00:00:00.000Z' });
    });

    it('done_list_items only accepts priority or updated as a sort', () => {
        expect(t.listItems.inputSchema.sort.safeParse('alphabetical').success).toBe(false);
    });

    it('done_get_item URL-encodes the id', async () => {
        const { api, calls } = makeFakeApi();
        await t.getItem.handler({ id: 'abc/def' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.path).toBe('/v1/items/abc%2Fdef');
    });

    it('done_list_items forwards calendarEventId as a query param so an agent can find the item the sync already linked', async () => {
        const { api, calls } = makeFakeApi({ items: [] });
        await t.listItems.handler({ calendarEventId: 'm142anuelg45ob9nbucvt670qg', status: 'calendar,done' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.method).toBe('GET');
        expect(call.path).toBe('/v1/items');
        expect(call.query).toMatchObject({ calendarEventId: 'm142anuelg45ob9nbucvt670qg', status: 'calendar,done' });
    });

    it('done_list_items forwards view and workContextId so a voice agent can scan one context in a short response', async () => {
        const { api, calls } = makeFakeApi({ items: [] });
        await t.listItems.handler({ view: 'compact', workContextId: 'home-id,anywhere-id' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.query).toMatchObject({ view: 'compact', workContextId: 'home-id,anywhere-id' });
    });

    it('done_list_items forwards personId so "everything about Dana" is one query', async () => {
        const { api, calls } = makeFakeApi({ items: [] });
        await t.listItems.handler({ personId: 'dana-id,gil-id' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.query).toMatchObject({ personId: 'dana-id,gil-id' });
    });

    it('done_list_items sends energy levels as one comma-separated filter and maxTime as minutes, to find quick tasks', async () => {
        const { api, calls } = makeFakeApi({ items: [] });
        await t.listItems.handler({ energy: ['low', 'medium'], maxTime: 5 }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.query).toMatchObject({ energy: 'low,medium', maxTime: 5 });
    });

    it('done_list_items only accepts known energy levels and a non-negative maxTime', () => {
        expect(t.listItems.inputSchema.energy.safeParse(['huge']).success).toBe(false);
        expect(t.listItems.inputSchema.energy.safeParse([]).success).toBe(false);
        expect(t.listItems.inputSchema.maxTime.safeParse(-1).success).toBe(false);
    });

    it('done_list_items only accepts full or compact as a view', () => {
        expect(t.listItems.inputSchema.view.safeParse('tiny').success).toBe(false);
    });

    it('done_list_items forwards briefState as a query param', async () => {
        const { api, calls } = makeFakeApi({ items: [] });
        await t.listItems.handler({ briefState: 'none' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.query).toMatchObject({ briefState: 'none' });
    });

    it('done_set_brief PUTs /v1/items/:id/brief with the text, URL-encoding the id', async () => {
        const { api, calls } = makeFakeApi();
        await t.setBrief.handler({ itemId: 'abc/def', brief: 'Passport renewal still blocked on photos' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.method).toBe('PUT');
        expect(call.path).toBe('/v1/items/abc%2Fdef/brief');
        expect(call.body).toEqual({ brief: 'Passport renewal still blocked on photos' });
    });

    it('done_generate_brief POSTs /v1/items/:id/brief/generate, forwarding force only when given', async () => {
        const { api, calls } = makeFakeApi();
        await t.generateBrief.handler({ itemId: 'abc/def' }, api);
        await t.generateBrief.handler({ itemId: 'abc', force: true }, api);
        const [plain, forced] = calls;
        if (!plain || !forced) throw new Error('expected two calls');
        expect(plain.method).toBe('POST');
        expect(plain.path).toBe('/v1/items/abc%2Fdef/brief/generate');
        expect(plain.body).toEqual({});
        expect(forced.body).toEqual({ force: true });
        expect(t.generateBrief.inputSchema.force.safeParse(undefined).success).toBe(true);
        expect(t.generateBrief.inputSchema.force.safeParse('yes').success).toBe(false);
    });

    it('done_set_brief forwards null (a clear) and rejects an empty string up front', async () => {
        const { api, calls } = makeFakeApi();
        await t.setBrief.handler({ itemId: 'abc', brief: null }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.body).toEqual({ brief: null });
        expect(t.setBrief.inputSchema.brief.safeParse(null).success).toBe(true);
        expect(t.setBrief.inputSchema.brief.safeParse('').success).toBe(false);
        expect(t.setBrief.inputSchema.brief.safeParse('x'.repeat(501)).success).toBe(false);
    });

    it('done_update_item forwards null (a clear) rather than dropping it', async () => {
        const { api, calls } = makeFakeApi();
        await t.updateItem.handler({ id: 'abc', waitingForPersonId: null, expectedBy: '2099-01-01' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.body).toEqual({ waitingForPersonId: null, expectedBy: '2099-01-01' });
    });

    it('done_update_item accepts null for every clearable field and rejects it for title/status/GCal linkage', () => {
        const clearable = [
            'notes',
            'workContextIds',
            'peopleIds',
            'waitingForPersonId',
            'energy',
            'time',
            'focus',
            'urgent',
            'expectedBy',
            'ignoreBefore',
            'timeStart',
            'timeEnd',
            'allDay',
        ] as const;
        for (const field of clearable) {
            expect(t.updateItem.inputSchema[field].safeParse(null).success, field).toBe(true);
            expect(t.updateItem.inputSchema[field].safeParse(undefined).success, field).toBe(true);
        }
        const notClearable = ['title', 'status', 'calendarEventId', 'calendarIntegrationId', 'calendarSyncConfigId'] as const;
        for (const field of notClearable) {
            expect(t.updateItem.inputSchema[field].safeParse(null).success, field).toBe(false);
        }
    });

    it('done_update_item keeps the notes Markdown-link guidance at the property level of the JSON Schema', () => {
        // `.describe()` must be applied after `.nullable().optional()` — otherwise zod emits the
        // description inside `anyOf[0]` and most MCP clients never show it.
        const schema = z.toJSONSchema(z.object(t.updateItem.inputSchema), { io: 'input' }) as {
            properties: Partial<Record<'notes' | 'waitingForPersonId', { description?: string }>>;
        };
        expect(schema.properties.notes?.description).toContain('Markdown');
        expect(schema.properties.waitingForPersonId?.description).toContain('null clears');
    });

    it('done_update_item forwards allDay with date-only times, so an agent can make an event all-day', async () => {
        const { api, calls } = makeFakeApi();
        await t.updateItem.handler({ id: 'abc', allDay: true, timeStart: '2027-11-27', timeEnd: '2027-11-28' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.body).toEqual({ allDay: true, timeStart: '2027-11-27', timeEnd: '2027-11-28' });
    });

    it('done_update_item explains the all-day shape (date-only, exclusive end) where an agent reads it', () => {
        const { allDay } = z.toJSONSchema(z.object(t.updateItem.inputSchema)).properties ?? {};
        expect(JSON.stringify(allDay)).toMatch(/exclusive/);
        expect(t.updateItem.description).toMatch(/allDay/);
    });

    it('done_update_item PATCHes /v1/items/:id with body without id', async () => {
        const { api, calls } = makeFakeApi();
        await t.updateItem.handler({ id: 'abc', status: 'nextAction', energy: 'low' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.method).toBe('PATCH');
        expect(call.path).toBe('/v1/items/abc');
        expect(call.body).toEqual({ status: 'nextAction', energy: 'low' });
    });

    it('done_complete_item POSTs /complete with empty body', async () => {
        const { api, calls } = makeFakeApi();
        await t.completeItem.handler({ id: 'abc' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.method).toBe('POST');
        expect(call.path).toBe('/v1/items/abc/complete');
        expect(call.body).toEqual({});
    });

    it('done_trash_item POSTs /trash with empty body (recoverable soft-delete)', async () => {
        const { api, calls } = makeFakeApi();
        await t.trashItem.handler({ id: 'abc' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.method).toBe('POST');
        expect(call.path).toBe('/v1/items/abc/trash');
        expect(call.body).toEqual({});
    });

    it.each([
        ['complete', t.completeItem],
        ['trash', t.trashItem],
    ])('POSTs the closing note with /%s', async (verb, tool) => {
        const { api, calls } = makeFakeApi();
        await tool.handler({ id: 'abc', closingNote: 'Paid online.' }, api);
        expect(calls).toMatchObject([{ method: 'POST', path: `/v1/items/abc/${verb}`, body: { closingNote: 'Paid online.' } }]);
    });

    it.each([
        [{ position: 'top' as const }, { position: 'top' }],
        [{ position: 'bottom' as const }, { position: 'bottom' }],
        [{ before: 'other' }, { before: 'other' }],
        [{ after: 'other' }, { after: 'other' }],
    ])('done_move_item POSTs /move with only the chosen target %j (account stays out of the body)', async (args, body) => {
        const { api, calls } = makeFakeApi();
        await t.moveItem.handler({ id: 'abc', account: 'work', ...args }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.method).toBe('POST');
        expect(call.path).toBe('/v1/items/abc/move');
        expect(call.body).toEqual(body);
    });

    it('done_move_item only accepts top or bottom as a position', () => {
        expect(t.moveItem.inputSchema.position.safeParse('middle').success).toBe(false);
    });

    it('done_update_item rejects status:"trash" at the schema level (Zod enum)', () => {
        const result = t.updateItem.inputSchema.status.safeParse('trash');
        expect(result.success).toBe(false);
    });

    it('id schema rejects whitespace-only ids before the API is called', () => {
        const result = t.getItem.inputSchema.id.safeParse('   ');
        expect(result.success).toBe(false);
    });

    it('id schema accepts a normal id', () => {
        expect(t.getItem.inputSchema.id.safeParse('abc-123').success).toBe(true);
    });
});

describe('routine tools', () => {
    const t = _routineToolsForTesting;

    it('done_create_routine POSTs the full body', async () => {
        const { api, calls } = makeFakeApi();
        await t.createRoutine.handler(
            {
                title: 'Daily standup',
                routineType: 'nextAction',
                rrule: 'FREQ=DAILY',
                template: { energy: 'low' },
                active: true,
            },
            api,
        );
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.path).toBe('/v1/routines');
        expect(call.body).toMatchObject({ title: 'Daily standup', routineType: 'nextAction' });
    });

    it('done_create_routine accepts an all-day calendarItemTemplate and forwards it', async () => {
        const { api, calls } = makeFakeApi();
        const args = {
            title: 'Birthday',
            routineType: 'calendar' as const,
            rrule: 'FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=27',
            template: {},
            active: true,
            calendarItemTemplate: { allDay: true as const },
        };
        expect(z.object(t.createRoutine.inputSchema).safeParse(args).success).toBe(true);
        await t.createRoutine.handler(args, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.body).toMatchObject({ calendarItemTemplate: { allDay: true } });
    });

    it('calendarItemTemplate is either { allDay: true } or timeOfDay + duration — never a mix, never allDay: false', () => {
        const parse = (calendarItemTemplate: unknown) => t.updateRoutine.inputSchema.calendarItemTemplate.safeParse(calendarItemTemplate).success;
        expect(parse({ allDay: true })).toBe(true);
        expect(parse({ timeOfDay: '09:00', duration: 30 })).toBe(true);
        expect(parse({ allDay: true, timeOfDay: '09:00', duration: 30 })).toBe(false);
        expect(parse({ allDay: false })).toBe(false);
        expect(parse({ timeOfDay: '09:00' })).toBe(false);
    });

    it('done_split_routine omits id from the body', async () => {
        const { api, calls } = makeFakeApi();
        await t.splitRoutine.handler({ id: 'r1', splitDate: '2026-06-01', tailEdits: { title: 'New name' } }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.path).toBe('/v1/routines/r1/split');
        expect(call.body).toEqual({ splitDate: '2026-06-01', tailEdits: { title: 'New name' } });
    });

    it('done_split_routine works without tailEdits (just id + splitDate)', async () => {
        const { api, calls } = makeFakeApi();
        await t.splitRoutine.handler({ id: 'r1', splitDate: '2026-06-01' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.body).toEqual({ splitDate: '2026-06-01' });
    });

    it('done_split_routine round-trips routineType / startDate / active in tailEdits', async () => {
        const { api, calls } = makeFakeApi();
        await t.splitRoutine.handler(
            {
                id: 'r1',
                splitDate: '2026-06-01',
                tailEdits: { routineType: 'calendar', startDate: '2026-06-01', active: false },
            },
            api,
        );
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.body).toEqual({
            splitDate: '2026-06-01',
            tailEdits: { routineType: 'calendar', startDate: '2026-06-01', active: false },
        });
    });

    it('done_update_routine forwards a partial template with null clears, which the server merges into the stored one', async () => {
        const { api, calls } = makeFakeApi();
        await _routineToolsForTesting.updateRoutine.handler({ id: 'r1', template: { peopleIds: ['p2'], time: null } }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.body).toEqual({ template: { peopleIds: ['p2'], time: null } });
    });

    it('done_update_routine and done_split_routine accept null for every template field; done_create_routine does not', () => {
        const nulls = { workContextIds: null, peopleIds: null, energy: null, time: null, urgent: null, notes: null };
        expect(_routineToolsForTesting.updateRoutine.inputSchema.template.safeParse(nulls).success).toBe(true);
        expect(_routineToolsForTesting.splitRoutine.inputSchema.tailEdits.safeParse({ template: nulls }).success).toBe(true);
        expect(_routineToolsForTesting.createRoutine.inputSchema.template.safeParse({ time: null }).success).toBe(false);
    });

    it('done_update_routine tells the model the template is merged, not replaced', () => {
        expect(_routineToolsForTesting.updateRoutine.description).toMatch(/merged/);
    });

    it('done_pause_routine and done_resume_routine POST to the right paths with empty body', async () => {
        const { api, calls } = makeFakeApi();
        await t.pauseRoutine.handler({ id: 'r1' }, api);
        await t.resumeRoutine.handler({ id: 'r2' }, api);
        const [pauseCall, resumeCall] = calls;
        if (!pauseCall || !resumeCall) throw new Error('expected two calls');
        expect(pauseCall.path).toBe('/v1/routines/r1/pause');
        expect(resumeCall.path).toBe('/v1/routines/r2/resume');
    });
});

describe('people + workContexts tools', () => {
    it('done_create_person POSTs /v1/people', async () => {
        const { api, calls } = makeFakeApi();
        await _peopleToolsForTesting.createPerson.handler({ name: 'Sam' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.path).toBe('/v1/people');
    });

    it('done_merge_people POSTs /v1/people/:mergeId/merge with the kept id', async () => {
        const { api, calls } = makeFakeApi();
        await _peopleToolsForTesting.mergePeople.handler({ keepId: 'p-keep', mergeId: 'p/dup' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.method).toBe('POST');
        expect(call.path).toBe('/v1/people/p%2Fdup/merge');
        expect(call.body).toEqual({ intoId: 'p-keep' });
    });

    it('done_delete_person points the model at done_merge_people for duplicates', () => {
        expect(_peopleToolsForTesting.deletePerson.description).toContain('done_merge_people');
    });

    it('done_delete_work_context DELETEs /v1/work-contexts/:id', async () => {
        const { api, calls } = makeFakeApi();
        await _workContextToolsForTesting.deleteWorkContext.handler({ id: 'wc1' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.method).toBe('DELETE');
        expect(call.path).toBe('/v1/work-contexts/wc1');
    });
});

describe('reassign + batch tools', () => {
    it('done_reassign resolves toUserId via /v1/me on the recipient account, then POSTs /v1/reassign with both bearers', async () => {
        // /v1/me returns the recipient's userId so the model never has to spell out raw UUIDs.
        const { api, calls } = makeFakeApi({ '/v1/me': { userId: 'bob-uuid', label: 'work' } });
        await _reassignToolsForTesting.reassign.handler({ entityType: 'item', entityId: 'i1', fromAccount: 'default', toAccount: 'work' }, api);
        expect(calls).toHaveLength(2);
        const [meCall, reassignCall] = calls;
        if (!meCall || !reassignCall) throw new Error('expected two calls');
        // 1. /v1/me on the recipient account.
        expect(meCall.method).toBe('GET');
        expect(meCall.path).toBe('/v1/me');
        expect(meCall.opts).toEqual({ account: 'work' });
        // 2. /v1/reassign with both bearers attached and the resolved toUserId in the body.
        expect(reassignCall.method).toBe('POST');
        expect(reassignCall.path).toBe('/v1/reassign');
        expect(reassignCall.body).toEqual({ entityType: 'item', entityId: 'i1', toUserId: 'bob-uuid' });
        expect(reassignCall.opts).toEqual({ account: 'default', recipientAccount: 'work' });
    });

    it('done_reassign defaults fromAccount to "default" when omitted', async () => {
        const { api, calls } = makeFakeApi({ '/v1/me': { userId: 'bob-uuid', label: 'work' } });
        await _reassignToolsForTesting.reassign.handler({ entityType: 'item', entityId: 'i1', toAccount: 'work', fromAccount: 'default' }, api);
        const reassignCall = calls.find((c) => c.path === '/v1/reassign');
        if (!reassignCall) throw new Error('expected /v1/reassign call');
        expect(reassignCall.opts?.account).toBe('default');
    });

    it('done_reassign rejects when toAccount is omitted', () => {
        // The Zod schema requires toAccount — the SDK validates inputs before invoking the handler.
        const result = _reassignToolsForTesting.reassign.inputSchema.toAccount.safeParse(undefined);
        expect(result.success).toBe(false);
    });

    it('done_batch wraps ops in {ops}', async () => {
        const { api, calls } = makeFakeApi();
        await _batchToolsForTesting.batch.handler(
            {
                ops: [
                    { entityType: 'workContext', opType: 'create', entityId: 'wc1', snapshot: { name: 'x' } },
                    { entityType: 'item', opType: 'create', entityId: 'i1', snapshot: { title: 'y' } },
                ],
            },
            api,
        );
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.path).toBe('/v1/operations/batch');
        expect(call.body).toEqual({
            ops: [
                { entityType: 'workContext', opType: 'create', entityId: 'wc1', snapshot: { name: 'x' } },
                { entityType: 'item', opType: 'create', entityId: 'i1', snapshot: { title: 'y' } },
            ],
        });
    });

    it('done_batch input schema rejects an empty ops array', () => {
        const r = _batchToolsForTesting.batch.inputSchema.ops.safeParse([]);
        expect(r.success).toBe(false);
    });

    it('done_batch entityId schema rejects whitespace-only inside ops (regression guard)', () => {
        const op = { entityType: 'item', opType: 'create', entityId: '   ', snapshot: {} };
        const r = _batchToolsForTesting.batch.inputSchema.ops.safeParse([op]);
        expect(r.success).toBe(false);
    });
});

describe('me tools', () => {
    const t = _meToolsForTesting;

    it('done_me merges /v1/me response with account, environment, and apiBase', async () => {
        const { api, calls } = makeFakeApi(
            { '/v1/me': { userId: 'u1', label: 'work-laptop', email: 'alice@example.com' } },
            { environment: 'production', apiBase: 'https://api.getting-things-done.app' },
        );
        const result = await t.me.handler({ account: 'work' }, api);
        expect(calls).toHaveLength(1);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.method).toBe('GET');
        expect(call.path).toBe('/v1/me');
        expect(call.opts).toEqual({ account: 'work' });
        expect(result).toEqual({
            account: 'work',
            environment: 'production',
            apiBase: 'https://api.getting-things-done.app',
            userId: 'u1',
            label: 'work-laptop',
            email: 'alice@example.com',
        });
    });

    it('done_me defaults the account label to "default" in the response when no account arg is supplied', async () => {
        const { api } = makeFakeApi({ '/v1/me': { userId: 'u1', label: 'lap', email: 'a@b.c' } });
        const result = await t.me.handler({}, api);
        expect(result).toMatchObject({ account: 'default', environment: 'local', apiBase: 'http://localhost:4000' });
    });

    it('done_me echoes email:"" when the API response omits email (deleted user row)', async () => {
        const { api } = makeFakeApi({ '/v1/me': { userId: 'u1', label: 'lap' } });
        const result = await t.me.handler({}, api);
        expect(result).toMatchObject({ email: '' });
    });

    it('done_list_accounts iterates listAccounts() in order, merging /v1/me per row plus top-level env echo', async () => {
        const { api, calls } = makeFakeApi(
            {},
            {
                accounts: ['default', 'work'],
                environment: 'staging',
                apiBase: 'https://api-staging.getting-things-done.app',
                accountResponses: {
                    default: { userId: 'u-default', label: 'personal', email: 'alice@example.com' },
                    work: { userId: 'u-work', label: 'work-laptop', email: 'alice@work.example' },
                },
            },
        );
        const result = await t.listAccounts.handler({}, api);
        expect(calls).toHaveLength(2);
        // Both legs hit /v1/me with the right account opt.
        expect(calls[0]?.opts).toEqual({ account: 'default' });
        expect(calls[1]?.opts).toEqual({ account: 'work' });
        expect(result).toEqual({
            environment: 'staging',
            apiBase: 'https://api-staging.getting-things-done.app',
            accounts: [
                { account: 'default', userId: 'u-default', label: 'personal', email: 'alice@example.com' },
                { account: 'work', userId: 'u-work', label: 'work-laptop', email: 'alice@work.example' },
            ],
        });
    });

    it('done_list_accounts surfaces a per-row error when one token is revoked, without failing the rest', async () => {
        const { api } = makeFakeApi(
            {},
            {
                accounts: ['default', 'old'],
                environment: 'local',
                apiBase: 'http://localhost:4000',
                accountResponses: {
                    default: { userId: 'u-default', label: 'lap', email: 'alice@example.com' },
                    old: new GtdApiError('token revoked', 401, { error: 'token revoked', code: 'invalid_token' }),
                },
            },
        );
        const result = (await t.listAccounts.handler({}, api)) as { accounts: { account: string; error?: string; code?: string; userId?: string }[] };
        expect(result.accounts).toHaveLength(2);
        expect(result.accounts[0]).toMatchObject({ account: 'default', userId: 'u-default' });
        expect(result.accounts[1]).toEqual({ account: 'old', error: 'token revoked', code: 'invalid_token' });
    });

    it('done_list_accounts preserves listAccounts() insertion order in the accounts array', async () => {
        const { api } = makeFakeApi(
            {},
            {
                accounts: ['work', 'default', 'old'],
                accountResponses: {
                    work: { userId: 'uw', label: 'w', email: '' },
                    default: { userId: 'ud', label: 'd', email: '' },
                    old: { userId: 'uo', label: 'o', email: '' },
                },
            },
        );
        const result = (await t.listAccounts.handler({}, api)) as { accounts: { account: string }[] };
        expect(result.accounts.map((r) => r.account)).toEqual(['work', 'default', 'old']);
    });
});

describe('registerOne URL decoration (end-to-end)', () => {
    // Minimal McpServer stub that captures the callback registerOne wires up, so we can invoke it
    // and assert the decorated `url` survives serialization into the MCP tool result text.
    function captureRegistered(toolName: string, handlerResult: unknown, webBase: string | null) {
        let captured: ((args: unknown) => Promise<{ content: { type: string; text: string }[] }>) | undefined;
        const server = {
            registerTool: (_name: string, _config: unknown, callback: typeof captured) => {
                captured = callback;
            },
        };
        const { api } = makeFakeApi({}, { webBase });
        const tool = defineTool({ name: toolName, title: 'Test', safety: READS, description: 'test', inputSchema: {}, handler: async () => handlerResult });
        // biome-ignore lint/suspicious/noExplicitAny: the stub matches registerOne's structural McpServer use.
        registerOne(server as any, tool, api);
        if (!captured) throw new Error('registerOne did not register a callback');
        return captured;
    }

    it('stamps the url into the serialized content for an item tool when webBase is set', async () => {
        const callback = captureRegistered('done_capture', { _id: 'xyz', title: 'hi' }, 'https://staging.getting-things-done.app');
        const out = await callback({});
        const [block] = out.content;
        if (!block) throw new Error('expected one content block');
        expect(JSON.parse(block.text)).toEqual({ _id: 'xyz', title: 'hi', url: 'https://staging.getting-things-done.app/item/xyz' });
    });

    it('serializes the result compactly — indentation would only cost the model tokens', async () => {
        const callback = captureRegistered('done_list_items', { items: [{ _id: 'a', title: 'one' }] }, null);
        const out = await callback({});
        expect(out.content.map((block) => block.text)).toEqual(['{"items":[{"_id":"a","title":"one"}]}']);
    });

    it('omits the url when webBase is null (custom env with no override)', async () => {
        const callback = captureRegistered('done_capture', { _id: 'xyz' }, null);
        const out = await callback({});
        const [block] = out.content;
        if (!block) throw new Error('expected one content block');
        expect(JSON.parse(block.text)).toEqual({ _id: 'xyz' });
    });

    it('stamps fieldGuidance next to the url on an incomplete nextAction returned by done_update_item', async () => {
        const callback = captureRegistered('done_update_item', { _id: 'na1', status: 'nextAction', energy: 'low' }, 'https://staging.getting-things-done.app');
        const out = await callback({});
        const [block] = out.content;
        if (!block) throw new Error('expected one content block');
        const payload = JSON.parse(block.text) as { url?: string; fieldGuidance?: { missing: string[]; hint: string } };
        expect(payload.url).toBe('https://staging.getting-things-done.app/item/na1');
        expect(payload.fieldGuidance?.missing).toEqual(['time', 'workContextIds']);
        expect(payload.fieldGuidance?.hint).toContain('done_update_item');
    });

    it('stamps fieldGuidance on an incomplete item created straight into a list by done_capture', async () => {
        const callback = captureRegistered('done_capture', { _id: 'w1', status: 'waitingFor' }, null);
        const [block] = (await callback({})).content;
        if (!block) throw new Error('expected one content block');
        expect(JSON.parse(block.text)).toMatchObject({ fieldGuidance: { missing: ['expectedBy'] } });
    });

    it('serializes no fieldGuidance key at all once the nextAction is complete', async () => {
        const complete = { _id: 'na1', status: 'nextAction', energy: 'low', time: 15, workContextIds: ['wc1'] };
        const callback = captureRegistered('done_update_item', complete, null);
        const out = await callback({});
        const [block] = out.content;
        if (!block) throw new Error('expected one content block');
        expect(JSON.parse(block.text)).toEqual(complete);
    });
});

describe('field-completeness guidance in tool descriptions', () => {
    it('done_update_item tells the model to send energy/time/workContextIds, expectedBy and location with the status', () => {
        const { description } = _itemToolsForTesting.updateItem;
        expect(description).toContain('Completeness:');
        expect(description).toContain('`fieldGuidance: { missing, hint }`');
        for (const field of ['`energy`', '`time`', '`workContextIds`', '`expectedBy`', '`location`']) {
            expect(description).toContain(field);
        }
    });

    it('done_update_item carries the guidance on the energy/time/workContextIds/expectedBy properties of the JSON Schema', () => {
        const schema = z.toJSONSchema(z.object(_itemToolsForTesting.updateItem.inputSchema), { io: 'input' }) as {
            properties: Record<string, { description?: string }>;
        };
        const { energy, time, workContextIds, expectedBy } = schema.properties;
        expect(energy?.description).toContain('Every nextAction should carry one');
        expect(time?.description).toContain('minutes');
        expect(workContextIds?.description).toContain('done_list_work_contexts');
        expect(expectedBy?.description).toContain('Every waitingFor should carry one');
    });

    it('done_create_routine asks for energy/time/workContextIds on a nextAction template', () => {
        const { description } = _routineToolsForTesting.createRoutine;
        for (const field of ['`energy`', '`time`', '`workContextIds`']) {
            expect(description).toContain(field);
        }
    });
});

describe('done_report_claude_ask', () => {
    const { reportClaudeAsk } = _claudeAskToolsForTesting;

    it('PUTs /v1/claude-asks/:id/result with the summary, URL-encoding the id', async () => {
        const { api, calls } = makeFakeApi();
        await reportClaudeAsk.handler({ askId: 'ask/1', summary: 'Renamed the item' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.method).toBe('PUT');
        expect(call.path).toBe('/v1/claude-asks/ask%2F1/result');
        expect(call.body).toEqual({ summary: 'Renamed the item' });
    });

    it('forwards the outcome only when given', async () => {
        const { api, calls } = makeFakeApi();
        await reportClaudeAsk.handler({ askId: 'a', summary: 'Which ticket?', outcome: 'needsInput' }, api);
        const [call] = calls;
        if (!call) throw new Error('expected one call');
        expect(call.body).toEqual({ summary: 'Which ticket?', outcome: 'needsInput' });
    });
});
