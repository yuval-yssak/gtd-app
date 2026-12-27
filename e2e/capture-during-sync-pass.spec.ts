import { expect, test } from '@playwright/test';
import { withOneLoggedInDevice } from './helpers/context';
import { deferred } from './helpers/deferred';
import { gtd } from './helpers/gtd';
import { uniqueStamp } from './helpers/uniqueStamp';

// Every sync pass counts as "moving the session between accounts", also on a device with one
// account. A capture made meanwhile was routed through the account switch, which a device with one
// account cannot serve (it has no session list to switch through): nothing was sent, and the
// capture stayed on the device until something else happened to sync.
test.describe('a capture made while a sync pass is running, on a device with one account', () => {
    test('is sent as soon as the pass ends', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `capture-mid-pass-${uniqueStamp()}@example.com`, async (page) => {
            // The boot pass is over once the gated read answers.
            await expect.poll(() => gtd.getActiveAccountId(page)).not.toBeNull();
            await gtd.flush(page);
            const pushes: number[] = [];
            page.on('response', (response) => {
                if (new URL(response.url()).pathname.endsWith('/sync/push')) {
                    pushes.push(response.status());
                }
            });
            // Every pull is held, so the pass cannot get past its own.
            const pullsReleased = deferred();
            await page.route(
                (url) => url.pathname.endsWith('/sync/pull'),
                async (route) => {
                    await pullsReleased.promise;
                    await route.continue();
                },
            );
            const pass = gtd.pull(page);
            // The pass holds the session gate for as long as it runs: a gated read does not answer.
            const gateState = () =>
                Promise.race([gtd.getActiveAccountId(page).then(() => 'free'), new Promise((resolve) => setTimeout(() => resolve('held'), 300))]);
            await expect.poll(gateState).toBe('held');

            // Through the screen: the harness's own capture waits for the session gate, and so for the pass.
            await page.getByTestId('quickCaptureFab').click();
            await page.getByTestId('quickCaptureInput').fill('Captured during the pass');
            await page.getByTestId('quickCaptureInput').press('Enter');
            await expect.poll(async () => (await gtd.queuedOps(page)).length).toBe(1);
            // Held back while the pass runs: the session may be on another account.
            await page.waitForTimeout(300);
            expect(pushes).toEqual([]);
            pullsReleased.resolve();
            await pass;

            await expect.poll(() => pushes).toEqual([200]);
            await expect.poll(async () => (await gtd.queuedOps(page)).length).toBe(0);
            expect((await gtd.listItems(page)).map((item) => item.title)).toContain('Captured during the pass');
        });
    });
});
