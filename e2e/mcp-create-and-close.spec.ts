import * as path from 'node:path';
import { expect, test } from '@playwright/test';
import dayjs from 'dayjs';
import { resetServerForEmails, withOneLoggedInDevice } from './helpers/context';
import { API_URL, CLIENT_URL } from './helpers/env';
import { callTool, initializeMcp, McpStdioClient } from './helpers/mcpStdioClient';
import { uniqueStamp } from './helpers/uniqueStamp';

// The CURRENT MCP package (`mcp-server/`), built by global-setup.ts.
const MCP_DIST = path.resolve(__dirname, '../mcp-server/dist/index.js');

interface McpItem {
    _id: string;
    status: string;
    notes?: string;
    fieldGuidance?: unknown;
}

/**
 * An assistant's one-call gestures reach the app: an item created already clarified lands in its own
 * list (never the inbox), and closing it with a note leaves the record on the item the user opens.
 */
test.describe('MCP one-call create and close', () => {
    test('a clarified capture shows in Next Actions, and its closing note shows on the done item', async ({ browser }) => {
        const email = `mcp-create-close-${uniqueStamp()}@example.com`;
        await resetServerForEmails([email]);

        await withOneLoggedInDevice(browser, email, async (page) => {
            const mintRes = await page.context().request.post(`${API_URL}/account/tokens`, {
                data: { label: 'mcp-create-close-e2e', scopes: ['items.capture', 'items.read', 'items.write'] },
            });
            const { plaintext } = (await mintRes.json()) as { plaintext: string };
            const mcp = new McpStdioClient({ distPath: MCP_DIST, env: { GTD_API_BASE: API_URL, GTD_API_TOKEN: plaintext } });
            try {
                await initializeMcp(mcp);
                const created = (await callTool(mcp, 'done_capture', {
                    title: 'Call the plumber',
                    notes: 'Ask about Tuesday.',
                    status: 'nextAction',
                    energy: 'low',
                    time: 10,
                    workContextIds: ['phone'],
                    expectedBy: dayjs().add(7, 'day').format('YYYY-MM-DD'),
                })) as McpItem;
                expect(created.status).toBe('nextAction');
                expect(created.fieldGuidance).toBeUndefined();

                await page.goto(`${CLIENT_URL}/next-actions`);
                await expect(page.getByTestId('nextActionItemRow').filter({ hasText: 'Call the plumber' })).toBeVisible();

                const closed = (await callTool(mcp, 'done_complete_item', { id: created._id, closingNote: 'He comes on Tuesday.' })) as McpItem;
                expect(closed.status).toBe('done');
                expect(closed.notes).toMatch(/^\*\*Closed \(\d{4}-\d{2}-\d{2}\):\*\* He comes on Tuesday\.\n\nAsk about Tuesday\.$/);

                await page.goto(`${CLIENT_URL}/item/${created._id}`);
                await expect(page.getByText('He comes on Tuesday.')).toBeVisible();
                await expect(page.getByText('Ask about Tuesday.')).toBeVisible();
            } finally {
                mcp.close();
            }
        });
    });
});
