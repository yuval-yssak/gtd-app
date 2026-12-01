import * as path from 'node:path';
import { expect, test } from '@playwright/test';
import { resetServerForEmails, withOneLoggedInDevice } from './helpers/context';
import { API_URL } from './helpers/env';
import { callTool, initializeMcp, McpStdioClient } from './helpers/mcpStdioClient';
import { uniqueStamp } from './helpers/uniqueStamp';

const MCP_DIST = path.resolve(__dirname, '../mcp-server/dist/index.js');

interface NextActionSeed {
    title: string;
    energy: 'low' | 'medium' | 'high';
    time: number;
}

async function seedNextAction(mcp: McpStdioClient, { title, energy, time }: NextActionSeed) {
    const captured = (await callTool(mcp, 'done_capture', { title })) as { _id: string };
    await callTool(mcp, 'done_update_item', { id: captured._id, status: 'nextAction', energy, time });
}

async function listedTitles(mcp: McpStdioClient, filters: Record<string, unknown>) {
    const listed = (await callTool(mcp, 'done_list_items', { status: 'nextAction', view: 'compact', ...filters })) as { items: Array<{ title: string }> };
    return listed.items.map((row) => row.title).sort();
}

/**
 * "What can I do in five minutes while tired?" end-to-end: the real stdio binary forwards
 * `maxTime` / `energy` to the real /v1 list route, which narrows next actions by estimate and effort.
 */
test.describe('MCP done_list_items effort filters (mcp-server)', () => {
    test('narrows next actions by maxTime and energy', async ({ browser }) => {
        const email = `mcp-effort-${uniqueStamp()}@example.com`;
        await resetServerForEmails([email]);

        await withOneLoggedInDevice(browser, email, async (page) => {
            const mintRes = await page.context().request.post(`${API_URL}/account/tokens`, {
                data: { label: 'mcp-effort-e2e', scopes: ['items.capture', 'items.read', 'items.write'] },
            });
            const { plaintext } = (await mintRes.json()) as { plaintext: string };

            const mcp = new McpStdioClient({ distPath: MCP_DIST, env: { GTD_API_BASE: API_URL, GTD_API_TOKEN: plaintext } });
            try {
                await initializeMcp(mcp);
                await seedNextAction(mcp, { title: 'Water plants', energy: 'low', time: 5 });
                await seedNextAction(mcp, { title: 'Reply to landlord', energy: 'high', time: 5 });
                await seedNextAction(mcp, { title: 'Sort photos', energy: 'low', time: 45 });

                expect(await listedTitles(mcp, { maxTime: 5 })).toEqual(['Reply to landlord', 'Water plants']);
                expect(await listedTitles(mcp, { energy: ['low'] })).toEqual(['Sort photos', 'Water plants']);
                expect(await listedTitles(mcp, { maxTime: 5, energy: ['low'] })).toEqual(['Water plants']);
            } finally {
                mcp.close();
            }
        });
    });
});
