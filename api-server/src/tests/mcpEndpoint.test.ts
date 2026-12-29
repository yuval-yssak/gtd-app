/**
 * End-to-end tests for the remote `/mcp` resource endpoint. Issues an OAuth access token directly,
 * then drives the MCP Streamable HTTP transport (initialize → tools/list → tools/call done_me) and
 * the 401 discovery path. The tools call back into `/v1/*` over loopback HTTP; the test routes that
 * loopback into the in-process app via a `fetch` stub so no real listener is needed.
 */
import dayjs from 'dayjs';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { issueOAuthAccessToken } from '../auth/apiTokens.js';
import { __resetDefaultStoreForTests } from '../auth/rateLimitMiddleware.js';
import { recordClaudeAsk } from '../lib/claudeAsks.js';
import { MCP_SUPPORTED_SCOPES } from '../lib/mcpOAuth.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { mcpRoutes } from '../routes/mcp.js';
import { v1Routes } from '../routes/v1/index.js';
import { v1BriefGenerateRoutes } from '../routes/v1/itemBriefGenerate.js';
import type { ApiTokenScope } from '../types/entities.js';

const ORIGIN = 'http://localhost:4000';

// The app under test serves both /mcp (the resource) and /v1 (what the tools call over loopback).
// The full /v1 router is mounted so item writes (done_capture → done_update_item) run the real
// apply pipeline — the field-guidance test below inspects what the server actually stored.
// The brief-generate route is mounted first, as in index.ts — it is a separate router there too.
const app = new Hono().route('/mcp', mcpRoutes).route('/v1', v1BriefGenerateRoutes).route('/v1', v1Routes);

const SCOPES: ApiTokenScope[] = ['items.capture', 'items.read', 'items.write', 'contexts.write'];

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    // Every test reuses the same userId, so the rows item writes leave behind (items, their ops,
    // work contexts) must go too or a later list-style assertion would see earlier tests' rows.
    await Promise.all([
        db.collection('user').deleteMany({}),
        db.collection('apiTokens').deleteMany({}),
        db.collection('items').deleteMany({}),
        db.collection('operations').deleteMany({}),
        db.collection('workContexts').deleteMany({}),
        db.collection('people').deleteMany({}),
        db.collection('routines').deleteMany({}),
        db.collection('itemBriefs').deleteMany({}),
        db.collection('claudeAsks').deleteMany({}),
    ]);
    __resetDefaultStoreForTests();
    vi.restoreAllMocks();
});

/**
 * Routes the tools' loopback `http://127.0.0.1:PORT/v1/*` calls into the in-process app, leaving any
 * other fetch (none expected) to throw. Mirrors the helpers' OAuth-mock style.
 */
function stubLoopbackFetch() {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v1/')) {
            const rewritten = url.replace(/^http:\/\/127\.0\.0\.1:\d+/, ORIGIN);
            return app.fetch(new Request(rewritten, init as RequestInit));
        }
        throw new Error(`Unexpected fetch to ${url}`);
    });
}

async function seedUserAndToken(scopes: ApiTokenScope[] = SCOPES): Promise<{ userId: string; token: string }> {
    const userId = 'user-mcp-test';
    await db.collection('user').insertOne({ _id: userId as never, email: 'mcp@example.com', name: 'MCP Tester' });
    const { plaintext } = await issueOAuthAccessToken(userId, 'client-abc', scopes, 3600);
    return { userId, token: plaintext };
}

/** Sends one JSON-RPC message to /mcp and returns the parsed JSON body (enableJsonResponse mode). */
async function callMcp(token: string | null, message: unknown): Promise<{ status: number; body: unknown; wwwAuth: string | null }> {
    const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const res = await app.fetch(new Request(`${ORIGIN}/mcp`, { method: 'POST', headers, body: JSON.stringify(message) }));
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, wwwAuth: res.headers.get('www-authenticate') };
}

interface ListedTool {
    name: string;
    title?: string;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    inputSchema: { properties?: Record<string, unknown> };
}

const INITIALIZE = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
};

describe('/mcp authentication', () => {
    it('401s with a WWW-Authenticate pointing at protected-resource metadata when no token is sent', async () => {
        const { status, wwwAuth } = await callMcp(null, INITIALIZE);
        expect(status).toBe(401);
        expect(wwwAuth).toContain('resource_metadata=');
        expect(wwwAuth).toContain('/.well-known/oauth-protected-resource/mcp"');
    });

    it('401s for an unknown/garbage bearer token', async () => {
        const { status } = await callMcp('gtd_not-a-real-token', INITIALIZE);
        expect(status).toBe(401);
    });
});

describe('/mcp protocol', () => {
    it('handshakes, lists tools, and calls done_me through the loopback /v1 path', async () => {
        const { userId, token } = await seedUserAndToken();
        stubLoopbackFetch();

        const init = await callMcp(token, INITIALIZE);
        expect(init.status).toBe(200);
        const serverInfo = (init.body as { result?: { serverInfo?: { name?: string; title?: string } } }).result?.serverInfo;
        expect(serverInfo).toMatchObject({ name: 'done-mcp', title: 'Done' });

        const list = await callMcp(token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        const toolNames = (list.body as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
        expect(toolNames).toContain('done_me');
        expect(toolNames).toContain('done_capture');
        expect(toolNames).toContain('done_set_brief');
        expect(toolNames).toContain('done_generate_brief');
        expect(toolNames).toContain('done_report_claude_ask');

        const call = await callMcp(token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'done_me', arguments: {} } });
        expect(call.status).toBe(200);
        const content = (call.body as { result: { content: { type: string; text: string }[]; isError?: boolean } }).result;
        expect(content.isError).toBeFalsy();
        const payload = JSON.parse(content.content[0]?.text ?? '{}') as { userId: string; email: string };
        expect(payload.userId).toBe(userId);
        expect(payload.email).toBe('mcp@example.com');
    });

    /** The slice of an item tool response these tests inspect. */
    interface ItemToolPayload {
        _id?: string;
        notes?: string;
        status?: string;
        workContextIds?: string[];
        location?: string;
        fieldGuidance?: { missing: string[]; hint: string };
    }

    interface ToolCallResult {
        content: { text: string }[];
        isError?: boolean;
    }

    async function callToolViaMcp(token: string, id: number, name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
        const call = await callMcp(token, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
        return (call.body as { result: ToolCallResult }).result;
    }

    /** Calls one item tool through /mcp and returns its parsed JSON payload (asserting it did not error). */
    async function callItemToolViaMcp(token: string, id: number, name: string, args: Record<string, unknown>): Promise<ItemToolPayload> {
        const result = await callToolViaMcp(token, id, name, args);
        const [block] = result.content;
        if (!block) throw new Error(`tool ${name} returned no content`);
        expect(result.isError, `tool ${name} errored: ${block.text}`).toBeFalsy();
        return JSON.parse(block.text) as ItemToolPayload;
    }

    /** Captures an inbox item through /mcp and returns its id. */
    async function captureViaMcp(token: string, id: number, title: string): Promise<string> {
        const captured = await callItemToolViaMcp(token, id, 'done_capture', { title });
        // Inbox has no required metadata, so a capture never carries guidance.
        expect(captured).not.toHaveProperty('fieldGuidance');
        if (typeof captured._id !== 'string') throw new Error('expected the captured item to carry an _id');
        return captured._id;
    }

    it('stamps fieldGuidance on an incomplete nextAction written through done_update_item, and drops it once complete', async () => {
        const { token } = await seedUserAndToken();
        stubLoopbackFetch();
        await callMcp(token, INITIALIZE);
        const id = await captureViaMcp(token, 10, 'Renew passport');

        const bare = await callItemToolViaMcp(token, 11, 'done_update_item', { id, status: 'nextAction' });
        expect(bare.status).toBe('nextAction');
        expect(bare.fieldGuidance).toMatchObject({ missing: ['energy', 'time', 'workContextIds'] });

        const partial = await callItemToolViaMcp(token, 12, 'done_update_item', { id, energy: 'low', time: 20 });
        expect(partial.fieldGuidance).toMatchObject({ missing: ['workContextIds'] });

        const office = await callItemToolViaMcp(token, 13, 'done_create_work_context', { name: 'Office' });
        if (typeof office._id !== 'string') throw new Error('expected the work context to carry an _id');
        const complete = await callItemToolViaMcp(token, 14, 'done_update_item', { id, workContextIds: [office._id] });
        expect(complete).not.toHaveProperty('fieldGuidance');
        expect(complete.workContextIds).toEqual([office._id]);
    });

    it('asks for location only on a Google-linked calendar item, and reads the stored location back through the projection', async () => {
        const { userId, token } = await seedUserAndToken();
        stubLoopbackFetch();
        await callMcp(token, INITIALIZE);
        const id = await captureViaMcp(token, 30, 'Dentist');

        // No Google Calendar is connected, so scheduling leaves the item unlinked: nothing to set a location on.
        const unlinked = await callItemToolViaMcp(token, 31, 'done_update_item', { id, status: 'calendar', timeStart: '2099-04-01T10:00:00' });
        expect(unlinked.status).toBe('calendar');
        expect(unlinked).not.toHaveProperty('fieldGuidance');

        // The sync stamps the link (and later the Google location) server-side; seed both directly.
        await db.collection('items').updateOne({ _id: id, user: userId } as never, { $set: { calendarEventId: 'gcal-evt-dentist' } });
        const linked = await callItemToolViaMcp(token, 32, 'done_update_item', { id, title: 'Dentist (cleaning)' });
        expect(linked.fieldGuidance).toMatchObject({ missing: ['location'] });
        expect(linked.fieldGuidance?.hint).toContain('calendarEventId gcal-evt-dentist');

        await db.collection('items').updateOne({ _id: id, user: userId } as never, { $set: { location: 'Room 4B' } });
        const located = await callItemToolViaMcp(token, 33, 'done_update_item', { id, notes: 'Bring insurance card' });
        expect(located.location).toBe('Room 4B');
        expect(located).not.toHaveProperty('fieldGuidance');
    });

    it('returns a plain isError payload, with no fieldGuidance, when the update itself is rejected', async () => {
        const { token } = await seedUserAndToken();
        stubLoopbackFetch();
        await callMcp(token, INITIALIZE);
        const id = await captureViaMcp(token, 40, 'Taxes');

        // `energy` is not allowed on an inbox item → 400 status_field_violation from the apply pipeline.
        const result = await callToolViaMcp(token, 41, 'done_update_item', { id, energy: 'high' });
        const [block] = result.content;
        if (!block) throw new Error('expected an error content block');
        expect(result.isError).toBe(true);
        expect(block.text).toContain('status_field_violation');
        expect(block.text).not.toContain('fieldGuidance');
    });

    it('asks for expectedBy on a waitingFor item written through done_update_item', async () => {
        const { token } = await seedUserAndToken();
        stubLoopbackFetch();
        await callMcp(token, INITIALIZE);

        const id = await captureViaMcp(token, 20, 'Quote from the roofer');

        const waiting = await callItemToolViaMcp(token, 21, 'done_update_item', { id, status: 'waitingFor' });
        expect(waiting.fieldGuidance).toMatchObject({ missing: ['expectedBy'] });

        const dated = await callItemToolViaMcp(token, 22, 'done_update_item', { id, expectedBy: '2026-10-20' });
        expect(dated).not.toHaveProperty('fieldGuidance');
    });

    it('creates a finished item in one call and closes it with a dated note', async () => {
        const { token } = await seedUserAndToken();
        stubLoopbackFetch();
        await callMcp(token, INITIALIZE);

        const waiting = await callItemToolViaMcp(token, 23, 'done_capture', { title: 'Quote from the roofer', status: 'waitingFor', expectedBy: '2099-10-20' });
        expect(waiting).toMatchObject({ status: 'waitingFor', expectedBy: '2099-10-20' });
        expect(waiting).not.toHaveProperty('fieldGuidance');

        const closed = await callItemToolViaMcp(token, 24, 'done_complete_item', { id: waiting._id, closingNote: 'Quote accepted.' });
        expect(closed.status).toBe('done');
        expect(closed.notes).toMatch(/^\*\*Closed \(\d{4}-\d{2}-\d{2}\):\*\* Quote accepted\.$/);
    });

    it('advertises the completeness rule in the server instructions and the done_update_item description', async () => {
        const { token } = await seedUserAndToken();
        stubLoopbackFetch();

        const init = await callMcp(token, INITIALIZE);
        expect((init.body as { result?: { instructions?: string } }).result?.instructions).toContain('fieldGuidance');

        const list = await callMcp(token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        const tools = (list.body as { result: { tools: { name: string; description?: string }[] } }).result.tools;
        expect(tools.find((tool) => tool.name === 'done_update_item')?.description).toContain('Completeness:');
    });

    // What the Claude connector directory checks on the wire: a title and both safety hints on every
    // tool, and no tool a single signed-in account can never call successfully.
    it('lists every tool with a title and safety hints, and none that needs a second account', async () => {
        const { token } = await seedUserAndToken();
        await callMcp(token, INITIALIZE);

        const list = await callMcp(token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        const tools = (list.body as { result: { tools: ListedTool[] } }).result.tools;

        expect(tools.length).toBeGreaterThanOrEqual(28);
        for (const tool of tools) {
            expect(tool.title, tool.name).toEqual(expect.any(String));
            expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: expect.any(Boolean), destructiveHint: expect.any(Boolean) });
            expect(Object.keys(tool.inputSchema.properties ?? {}), tool.name).not.toContain('account');
        }
        const toolNames = tools.map((tool) => tool.name);
        expect(toolNames).not.toContain('done_reassign');
        expect(toolNames).not.toContain('done_list_accounts');
        expect(tools.find((tool) => tool.name === 'done_list_items')?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
        expect(tools.find((tool) => tool.name === 'done_trash_item')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    });

    // A voice client cuts long tool output off at the end, so the cursor must come before the items.
    it('done_list_items in compact view leads with nextCursor and total, and its cursor reaches the next page', async () => {
        const { token } = await seedUserAndToken();
        stubLoopbackFetch();
        await callMcp(token, INITIALIZE);
        for (const [index, title] of ['First', 'Second', 'Third'].entries()) {
            await captureViaMcp(token, 10 + index, title);
        }

        const listCompact = async (id: number, args: Record<string, unknown>) => {
            const [block] = (await callToolViaMcp(token, id, 'done_list_items', { status: 'inbox', view: 'compact', limit: 2, ...args })).content;
            if (!block) throw new Error('done_list_items returned no content');
            return block.text;
        };
        const first = JSON.parse(await listCompact(20, {})) as { nextCursor: string; total: number; items: Record<string, unknown>[] };
        const second = JSON.parse(await listCompact(21, { cursor: first.nextCursor })) as { nextCursor?: string; items: unknown[] };

        expect(Object.keys(first)).toEqual(['nextCursor', 'total', 'items']);
        expect(first.total).toBe(3);
        expect(first.items[0]).not.toHaveProperty('notes');
        expect(first.items[0]).not.toHaveProperty('brief');
        expect(first.items[0]).toHaveProperty('url');
        expect(second.items).toHaveLength(1);
        expect(second.nextCursor).toBeUndefined();
    });

    // A directory reviewer calls each tool with valid arguments and expects success, with the access a
    // real sign-in grants. The walk must cover the whole list, so a new tool cannot ship unexercised.
    it('every listed tool succeeds with valid arguments under the scopes an OAuth sign-in grants', async () => {
        const { userId, token } = await seedUserAndToken(MCP_SUPPORTED_SCOPES);
        stubLoopbackFetch();
        await callMcp(token, INITIALIZE);
        const called: string[] = [];
        const call = async (name: string, args: Record<string, unknown>) => {
            called.push(name);
            return callItemToolViaMcp(token, 100 + called.length, name, args);
        };
        const idOf = (payload: ItemToolPayload) => {
            if (typeof payload._id !== 'string') throw new Error('expected the created entity to carry an _id');
            return payload._id;
        };

        const itemId = idOf(await call('done_capture', { title: 'Renew passport' }));
        await call('done_get_item', { id: itemId });
        await call('done_list_items', { status: 'inbox', view: 'compact', workContextId: 'any-context' });
        await call('done_update_item', { id: itemId, status: 'nextAction', energy: 'low', time: 15 });
        await call('done_move_item', { id: itemId, position: 'top' });
        // No notes to condense, so the server records a skip without calling the model.
        await call('done_generate_brief', { itemId });
        await call('done_set_brief', { itemId, brief: 'Passport expires in March.' });
        // An "Ask Claude" session reports back on the ask Done recorded when it started the Claude routine.
        const now = dayjs().toISOString();
        await recordClaudeAsk({ askId: 'ask-walk', userId, itemId, prompt: 'Book it', sessionId: 's', sessionUrl: 'https://claude.ai/code/s', now });
        await call('done_report_claude_ask', { askId: 'ask-walk', summary: 'Booked the appointment.' });
        await call('done_complete_item', { id: itemId });
        await call('done_trash_item', { id: itemId });

        const personId = idOf(await call('done_create_person', { name: 'Dana' }));
        await call('done_get_person', { id: personId });
        await call('done_list_people', {});
        await call('done_update_person', { id: personId, email: 'dana@example.com' });
        const duplicateId = idOf(await call('done_create_person', { name: 'Dana K' }));
        await call('done_merge_people', { keepId: personId, mergeId: duplicateId });
        await call('done_list_items', { personId });
        await call('done_delete_person', { id: personId });

        // The walk's POSTs (each MCP call plus its /v1 write) outgrow one 60-write bucket; it tests that
        // every tool succeeds, not throttling, so refill halfway.
        __resetDefaultStoreForTests();
        const contextId = idOf(await call('done_create_work_context', { name: 'Office' }));
        await call('done_get_work_context', { id: contextId });
        await call('done_list_work_contexts', {});
        await call('done_update_work_context', { id: contextId, name: 'Desk' });
        await call('done_delete_work_context', { id: contextId });

        const routineId = idOf(
            await call('done_create_routine', { title: 'Water the plants', routineType: 'nextAction', rrule: 'FREQ=WEEKLY', template: {}, active: true }),
        );
        await call('done_get_routine', { id: routineId });
        await call('done_list_routines', {});
        await call('done_update_routine', { id: routineId, title: 'Water the garden', template: { time: null } });
        await call('done_pause_routine', { id: routineId });
        await call('done_resume_routine', { id: routineId });
        await call('done_split_routine', { id: routineId, splitDate: '2099-01-01', tailEdits: { title: 'Water the lawn' } });
        await call('done_delete_routine', { id: routineId });

        const batchContext = { _id: 'wc-batch', user: userId, name: 'Errands', createdTs: '2026-01-01T00:00:00.000Z', updatedTs: '2026-01-01T00:00:00.000Z' };
        await call('done_batch', { ops: [{ entityType: 'workContext', opType: 'create', entityId: 'wc-batch', snapshot: batchContext }] });
        await call('done_me', {});

        const list = await callMcp(token, { jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} });
        const listed = (list.body as { result: { tools: ListedTool[] } }).result.tools.map((tool) => tool.name);
        expect([...new Set(called)].sort()).toEqual(listed.sort());
    });

    it('refuses a call to done_reassign, which it does not list', async () => {
        const { token } = await seedUserAndToken();
        stubLoopbackFetch();
        await callMcp(token, INITIALIZE);

        const call = await callMcp(token, {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: { name: 'done_reassign', arguments: { entityType: 'item', entityId: 'x', toAccount: 'work' } },
        });

        // The SDK reports an unknown tool as a JSON-RPC error or an isError result, depending on its version.
        const { error, result } = call.body as { error?: unknown; result?: { isError?: boolean } };
        expect(error !== undefined || result?.isError === true).toBe(true);
    });
});
