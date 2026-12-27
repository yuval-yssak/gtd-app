import { expect, type Page, test } from '@playwright/test';
import type { StoredItem } from '../client/src/types/MyDB';
import { withOneLoggedInDevice } from './helpers/context';
import { deferred } from './helpers/deferred';
import { CLIENT_URL } from './helpers/env';
import { gtd } from './helpers/gtd';
import { uniqueStamp } from './helpers/uniqueStamp';

// The replica check (client/src/db/verifyReplica.ts): a device whose IndexedDB differs from the
// server — which no pull repairs, because the ops were delivered or never existed — is made equal
// to it again, with the page open and without a reload.

/** The check's two looks are 8s apart in production; nothing else writes in these specs. */
const SETTLE_MS = 200;

async function captureToInbox(page: Page, title: string) {
    const capture = page.getByPlaceholder("What's on your mind?");
    await capture.fill(title);
    await capture.press('Enter');
}

const inboxRow = (page: Page, title: string) => page.getByRole('region', { name: 'Inbox' }).getByRole('listitem').filter({ hasText: title });

/** Four rows in step with the server, the page on the inbox, the device verified once. */
async function openInSync(page: Page) {
    const titles = ['Stays behind', 'Runs ahead', 'Goes missing', 'Left alone'];
    const [stale, ahead, missing] = await Promise.all(titles.map((title) => gtd.collect(page, title)));
    if (!stale || !ahead || !missing) {
        throw new Error('expected the collected items');
    }
    await gtd.flush(page);
    await page.goto(`${CLIENT_URL}/inbox`);
    await expect(inboxRow(page, 'Left alone')).toBeVisible();
    await gtd.setReplicaCheckTimings(page, { settleMs: SETTLE_MS });
    expect(Object.values(await gtd.checkSync(page)).map((status) => status.phase)).toEqual(['verified']);
    return { stale, ahead, missing };
}

/**
 * The server holds the pull cursor a few seconds behind its clock, so a pull re-delivers the ops of
 * the last seconds — which would quietly undo corruption of rows created just now. Real waiting
 * (page.clock would stall the app's own timers), then a pull that moves the cursor past those ops.
 */
async function pullPastTheHoldback(page: Page) {
    await page.waitForTimeout(6_000);
    await gtd.pull(page);
}

/** The four ways a device can differ, each written with no op — nothing will ever be pushed or pulled for them. */
async function corruptFourWays(page: Page, { stale, ahead, missing }: Record<'stale' | 'ahead' | 'missing', StoredItem>) {
    // The device missed an update: an older version than the server's.
    await gtd.corruptRow(page, 'items', stale._id, { ...stale, title: 'Stays behind (old text)', updatedTs: '2020-01-01T00:00:00.000Z' });
    // An edit whose op was lost: a newer timestamp the server never saw.
    await gtd.corruptRow(page, 'items', ahead._id, { ...ahead, title: 'Runs ahead (never sent)', updatedTs: '2099-01-01T00:00:00.000Z' });
    // The device lost a row.
    await gtd.corruptRow(page, 'items', missing._id, null);
    // The device holds a row the server does not: it missed a delete.
    await gtd.corruptRow(page, 'items', 'ghost-item', { ...stale, _id: 'ghost-item', title: 'Ghost the server never had' });
}

/** Holds the next request to `url` until released, and says when it has arrived. */
async function holdNextRequest(page: Page, url: string) {
    const arrived = deferred();
    const released = deferred();
    await page.route(
        url,
        async (route) => {
            arrived.resolve();
            await released.promise;
            await route.continue();
        },
        { times: 1 },
    );
    return { arrived: arrived.promise, release: () => released.resolve() };
}

test.describe('the replica check repairs a device that differs from the server', () => {
    test('four kinds of corruption are healed from Settings, and the lists follow without a reload', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `replica-heal-${uniqueStamp()}@example.com`, async (page) => {
            const rows = await openInSync(page);
            await pullPastTheHoldback(page);
            await corruptFourWays(page, rows);
            // What makes this drift and not lag: the ops were delivered long ago, so a pull repairs nothing.
            await gtd.pull(page);
            expect((await gtd.getItem(page, rows.stale._id))?.title).toBe('Stays behind (old text)');
            expect(await gtd.getItem(page, rows.missing._id)).toBeUndefined();
            expect(await gtd.getItem(page, 'ghost-item')).toBeDefined();
            // A capture makes the list re-read IndexedDB, so the page now SHOWS the corruption.
            await captureToInbox(page, 'Captured meanwhile');
            await expect(inboxRow(page, 'Ghost the server never had')).toBeVisible();
            await expect(inboxRow(page, 'Stays behind (old text)')).toBeVisible();
            await expect(inboxRow(page, 'Runs ahead (never sent)')).toBeVisible();
            await expect(inboxRow(page, 'Goes missing')).toHaveCount(0);
            await expect.poll(async () => (await gtd.queuedOps(page)).length, 'the capture must be sent before the check').toBe(0);

            // In-app navigation only: a reload would re-read everything anyway.
            await page.getByRole('link', { name: 'Settings' }).first().click();
            await page.getByTestId('checkSyncNowButton').click();
            await expect(page.getByTestId('syncCheckStatus')).toContainText('4 entries on this device differed from the server and were corrected', {
                timeout: 15_000,
            });

            await page.getByRole('link', { name: 'Inbox' }).first().click();
            await expect(inboxRow(page, 'Goes missing')).toBeVisible();
            await expect(inboxRow(page, 'Stays behind')).toBeVisible();
            await expect(inboxRow(page, 'Stays behind (old text)')).toHaveCount(0);
            await expect(inboxRow(page, 'Runs ahead')).toBeVisible();
            await expect(inboxRow(page, 'Runs ahead (never sent)')).toHaveCount(0);
            await expect(inboxRow(page, 'Ghost the server never had')).toHaveCount(0);
            await expect(inboxRow(page, 'Captured meanwhile')).toBeVisible();
            await expect(inboxRow(page, 'Left alone')).toBeVisible();

            // Nothing the repair replaced is gone: the text that was only on this device is kept.
            const kept = (await gtd.replacedRows(page)).map((copy) => (copy.row as { title?: string }).title);
            expect(kept).toEqual(expect.arrayContaining(['Runs ahead (never sent)', 'Stays behind (old text)', 'Ghost the server never had']));
            // And the device is level with the server: a second check finds nothing.
            expect(Object.values(await gtd.checkSync(page)).map((status) => status.phase)).toEqual(['verified']);

            await page.getByRole('link', { name: 'Settings' }).first().click();
            await expect(page.getByTestId('deviceVerification').first()).toContainText('4 entries corrected');
        });
    });

    test('an edit the server has not received is never overwritten: the check waits for it', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `replica-unsent-${uniqueStamp()}@example.com`, async (page) => {
            const { stale } = await openInSync(page);
            // The API answers everything but a push, so the edit stays queued while the check runs.
            // Not `setOffline`: a push issued in the instant the emulation switches is neither failed
            // nor routed, and goes through once the device is back online.
            await page.route('**/sync/push', (route) => route.abort());
            await gtd.updateItem(page, { ...stale, title: 'Typed offline' });
            await expect.poll(async () => (await gtd.queuedOps(page)).length).toBe(1);

            const statuses = await gtd.checkSync(page);

            expect(Object.values(statuses).map((status) => status.phase)).toEqual(['waitingForUnsent']);
            expect((await gtd.getItem(page, stale._id))?.title).toBe('Typed offline');
            expect(await gtd.replacedRows(page)).toEqual([]);

            await page.unroute('**/sync/push');
            await gtd.flush(page);
            expect(Object.values(await gtd.checkSync(page)).map((status) => status.phase)).toEqual(['verified']);
            expect((await gtd.getItem(page, stale._id))?.title).toBe('Typed offline');
        });
    });

    // The manual check is the user asking "is this device right?". With an edit still queued it
    // could only answer "waiting" — although nothing was stopping the edit from being sent.
    test('"Check sync now" sends an edit that is still queued, then checks the device', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `replica-sends-first-${uniqueStamp()}@example.com`, async (page) => {
            const { stale } = await openInSync(page);
            // Queued and not sent: every push fails until the route is lifted.
            await page.route('**/sync/push', (route) => route.abort());
            await gtd.updateItem(page, { ...stale, title: 'Typed while the server was away' });
            await expect.poll(async () => (await gtd.queuedOps(page)).length).toBe(1);
            await page.unroute('**/sync/push');

            const statuses = await gtd.checkSync(page);

            expect(Object.values(statuses).map((status) => status.phase)).toEqual(['verified']);
            expect(await gtd.queuedOps(page)).toEqual([]);
            expect((await gtd.getItem(page, stale._id))?.title).toBe('Typed while the server was away');
            expect(await gtd.replacedRows(page)).toEqual([]);
        });
    });

    test('an item open in the editor shows the repaired row without a reload', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `replica-editor-${uniqueStamp()}@example.com`, async (page) => {
            const { stale } = await openInSync(page);
            await pullPastTheHoldback(page);
            await gtd.corruptRow(page, 'items', stale._id, { ...stale, title: 'Stays behind (old text)', updatedTs: '2020-01-01T00:00:00.000Z' });
            await page.goto(`${CLIENT_URL}/item/${stale._id}`);
            const title = page.getByRole('textbox', { name: 'Title' });
            await expect(title).toHaveValue('Stays behind (old text)');
            await gtd.setReplicaCheckTimings(page, { settleMs: SETTLE_MS });

            // The page load runs its own check after the first pull; asking again is harmless.
            await gtd.checkSync(page);

            await expect(title).toHaveValue('Stays behind', { timeout: 15_000 });
            await expect(page.getByTestId('freshnessBadge')).toHaveCount(0);
        });
    });

    // The editor holds text the database does not have yet (the autosave waits for a pause in the
    // typing). A repair that lands under it must not take it away, and the save must go on top.
    test('a title being typed while the check repairs that item is kept, and saved on top of the repair', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `replica-typing-${uniqueStamp()}@example.com`, async (page) => {
            const { stale } = await openInSync(page);
            await pullPastTheHoldback(page);
            await gtd.corruptRow(page, 'items', stale._id, { ...stale, title: 'Stays behind (old text)', updatedTs: '2020-01-01T00:00:00.000Z' });
            await page.goto(`${CLIENT_URL}/item/${stale._id}`);
            const title = page.getByRole('textbox', { name: 'Title' });
            await expect(title).toHaveValue('Stays behind (old text)');
            await gtd.setReplicaCheckTimings(page, { settleMs: SETTLE_MS });
            // The check has decided what to repair and asks the server for the rows: the repair
            // itself follows as soon as they arrive.
            const rowsRequest = await holdNextRequest(page, '**/sync/rows');
            const checking = gtd.checkSync(page);
            await rowsRequest.arrived;

            await title.fill('Typed while the check was repairing');
            rowsRequest.release();
            await checking;

            // The row under the editor was replaced by the server's…
            await expect.poll(async () => (await gtd.replacedRows(page)).map((copy) => copy.entityId), { timeout: 15_000 }).toEqual([stale._id]);
            // …and the text in the field is still what the user typed.
            await expect(title).toHaveValue('Typed while the check was repairing');

            // The autosave then writes it onto the repaired row, and it reaches the server.
            await expect.poll(async () => (await gtd.getItem(page, stale._id))?.title).toBe('Typed while the check was repairing');
            await gtd.flush(page);
            await expect.poll(async () => (await gtd.queuedOps(page)).length, { timeout: 10_000 }).toBe(0);
            expect(Object.values(await gtd.checkSync(page)).map((status) => status.phase)).toEqual(['verified']);
            expect((await gtd.getItem(page, stale._id))?.title).toBe('Typed while the check was repairing');
            await expect(title).toHaveValue('Typed while the check was repairing');
        });
    });
});
