/**
 * The private MCP endpoint (`/mcp/private`): the hosted tools without the destructive flag, for any
 * signed-in account. The public `/mcp` must stay exactly as it was.
 */
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashToken, issueOAuthAccessToken } from '../auth/apiTokens.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { mcpPrivateRoutes, mcpRoutes } from '../routes/mcp.js';
import { protectedResourceMetadata } from '../routes/mcpOAuth.js';
import { v1Routes } from '../routes/v1/index.js';

const ORIGIN = 'http://localhost:4000';
const USER_ID = 'user-mcp-one';
const OTHER_ID = 'user-mcp-other';

const app = new Hono().route('/mcp/private', mcpPrivateRoutes).route('/mcp', mcpRoutes).route('/v1', v1Routes);

interface ListedTool {
    name: string;
    annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
}

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    await Promise.all([db.collection('apiTokens').deleteMany({}), db.collection('user').deleteMany({})]);
});

afterEach(() => {
    vi.restoreAllMocks();
});

async function tokenFor(userId: string) {
    const { plaintext } = await issueOAuthAccessToken(userId, 'client-abc', ['items.read', 'items.write'], 3600);
    return plaintext;
}

/** The tools call /v1 over loopback HTTP; serve those calls from the in-process app. */
function stubLoopbackFetch() {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const { pathname, search } = new URL(String(input));
        return app.fetch(new Request(`${ORIGIN}${pathname}${search}`, init));
    });
}

function postToolsList(path: string, token: string | null) {
    return postRpc(path, token, { method: 'tools/list', params: {} });
}

function postRpc(path: string, token: string | null, call: { method: string; params: Record<string, unknown> }) {
    const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, ...call });
    return app.fetch(new Request(`${ORIGIN}${path}`, { method: 'POST', headers, body }));
}

async function listTools(path: string, token: string) {
    const res = await postToolsList(path, token);
    expect(res.status).toBe(200);
    const { result } = (await res.json()) as { result: { tools: ListedTool[] } };
    return result.tools;
}

describe('/mcp/private tools', () => {
    it('marks no tool destructive', async () => {
        const tools = await listTools('/mcp/private', await tokenFor(USER_ID));
        expect(tools.map((tool) => tool.name)).toContain('done_trash_item');
        expect(tools.filter((tool) => tool.annotations.destructiveHint).map((tool) => tool.name)).toEqual([]);
    });

    it('differs from the public endpoint in the destructive flag alone', async () => {
        const token = await tokenFor(USER_ID);
        const publicTools = await listTools('/mcp', token);
        const privateTools = await listTools('/mcp/private', token);
        const unflagged = publicTools.map((tool) => ({ ...tool, annotations: { ...tool.annotations, destructiveHint: false } }));
        expect(privateTools).toEqual(unflagged);
        expect(publicTools.find((tool) => tool.name === 'done_trash_item')?.annotations.destructiveHint).toBe(true);
    });
});

describe('/mcp/private calls', () => {
    it('runs a tool as the signed-in account', async () => {
        await db.collection('user').insertOne({ _id: USER_ID as never, email: 'one@example.com', name: 'One' });
        const token = await tokenFor(USER_ID);
        stubLoopbackFetch();
        const res = await postRpc('/mcp/private', token, { method: 'tools/call', params: { name: 'done_me', arguments: {} } });
        const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
        const [block] = result.content;
        if (!block) throw new Error('done_me returned no content');
        expect(result.isError, block.text).toBeFalsy();
        expect(JSON.parse(block.text)).toMatchObject({ userId: USER_ID });
    });
});

describe('/mcp/private access', () => {
    it('serves any signed-in account', async () => {
        for (const userId of [USER_ID, OTHER_ID]) {
            expect((await postToolsList('/mcp/private', await tokenFor(userId))).status, userId).toBe(200);
        }
    });

    it.each([{ revokedTs: '2000-01-01T00:00:00.000Z' }, { expiresTs: '2000-01-01T00:00:00.000Z' }])('401s a token whose row has %j', async (fields) => {
        const token = await tokenFor(USER_ID);
        await db.collection('apiTokens').updateOne({ tokenHash: hashToken(token) }, { $set: fields });
        expect((await postToolsList('/mcp/private', token)).status).toBe(401);
    });

    it.each([null, 'gtd_not-a-real-token'])('401s token %j and points at its own resource metadata', async (token) => {
        const res = await postToolsList('/mcp/private', token);
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/mcp/private"');
    });
});

describe('protected-resource metadata', () => {
    // An MCP client rejects metadata whose `resource` is not the URL it connected to.
    it('names the endpoint it describes', () => {
        expect(protectedResourceMetadata().resource).toMatch(/\/mcp$/);
        expect(protectedResourceMetadata('/mcp/private').resource).toMatch(/\/mcp\/private$/);
    });
});
