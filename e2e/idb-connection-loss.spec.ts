import { expect, type Page, test } from '@playwright/test';
import type { StoredItem } from '../client/src/types/MyDB';
import { withOneLoggedInDevice } from './helpers/context';
import { CLIENT_URL } from './helpers/env';
import { evaluateWithHarness, gtd } from './helpers/gtd';
import { uniqueStamp } from './helpers/uniqueStamp';

// Safari (the installed iOS PWA above all) drops the IndexedDB connection while the app sits in
// the background; the page then read through the dead connection and showed "Something went wrong".
// This reproduces the synchronous mode (a closed connection throws InvalidStateError); WebKit's
// asynchronous mode — a request failing with UnknownError inside a live transaction — is pinned
// at unit level in client/src/tests/selfHealingDB.test.ts.
async function loseDatabaseConnection(page: Page) {
    await evaluateWithHarness(page, () => (window as unknown as { __gtd: { simulateConnectionLoss(): void } }).__gtd.simulateConnectionLoss());
}

/**
 * Loses the connection and completes the item in one page task, so nothing the page reads in
 * between (a list refreshing itself) can reopen the connection before the write meets it.
 */
async function completeAsTheFirstRequestAfterTheLoss(page: Page, item: StoredItem) {
    await evaluateWithHarness(
        page,
        (listed) => {
            const harness = (window as unknown as { __gtd: { simulateConnectionLoss(): void; clarifyToDone(i: StoredItem): Promise<StoredItem> } }).__gtd;
            harness.simulateConnectionLoss();
            return harness.clarifyToDone(listed);
        },
        item,
    );
}

async function captureToInbox(page: Page, title: string) {
    const capture = page.getByPlaceholder("What's on your mind?");
    await capture.fill(title);
    await capture.press('Enter');
}

test.describe('the app survives Safari dropping its IndexedDB connection', () => {
    test('a capture made after the connection is lost is saved and survives a reload', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `idb-loss-capture-${uniqueStamp()}@example.com`, async (page) => {
            await page.goto(`${CLIENT_URL}/inbox`);
            await captureToInbox(page, 'Captured before the loss');
            await expect(page.getByText('Captured before the loss')).toBeVisible();

            await loseDatabaseConnection(page);
            await captureToInbox(page, 'Captured after the loss');

            await expect(page.getByText('Captured after the loss')).toBeVisible();
            await expect(page.getByTestId('pageErrorBoundary')).toHaveCount(0);
            await page.reload();
            await expect(page.getByText('Captured after the loss')).toBeVisible();
            await expect(page.getByText('Captured before the loss')).toBeVisible();
        });
    });

    // Completing a listed item reads nothing first: the row is in memory, so the write's own
    // transaction is what finds the connection gone — and a transaction, unlike a single request,
    // is not run again by the connection wrapper.
    test('completing an item right after the connection is lost is saved and reaches the server', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `idb-loss-complete-${uniqueStamp()}@example.com`, async (page) => {
            const item = await gtd.clarifyToNextAction(page, await gtd.collect(page, 'Done after the loss'));
            await gtd.flush(page);
            await page.goto(`${CLIENT_URL}/next-actions`);
            const row = page.getByTestId('nextActionItemRow').filter({ hasText: 'Done after the loss' });
            await expect(row).toBeVisible();

            await completeAsTheFirstRequestAfterTheLoss(page, item);

            // The harness write refreshes no list (a click's handler does that itself), so the row is
            // looked for again only after the reload: what is asserted is the stored and pushed state.
            await expect(page.getByTestId('pageErrorBoundary')).toHaveCount(0);
            await expect.poll(async () => (await gtd.getItem(page, item._id))?.status).toBe('done');
            await expect.poll(async () => (await gtd.queuedOps(page)).length, 'the completion must be pushed').toBe(0);
            await page.reload();
            await expect(page.getByTestId('nextActionItemRow').filter({ hasText: 'Done after the loss' })).toHaveCount(0);
        });
    });

    // The same loss met by the real control: the click's handler writes, then re-reads the list.
    // Loss and click share one page task, so no read can reopen the connection in between.
    test("clicking a row's complete control as the connection is lost takes the row off the list at once", async ({ browser }) => {
        await withOneLoggedInDevice(browser, `idb-loss-click-${uniqueStamp()}@example.com`, async (page) => {
            const item = await gtd.clarifyToNextAction(page, await gtd.collect(page, 'Clicked done after the loss'));
            await gtd.flush(page);
            await page.goto(`${CLIENT_URL}/next-actions`);
            const row = page.getByTestId('nextActionItemRow').filter({ hasText: 'Clicked done after the loss' });
            await expect(row).toBeVisible();
            // The account holds this one next action, so its complete control is the only one on the page.
            await expect(page.getByTestId('nextActionItemDoneButton')).toHaveCount(1);

            await evaluateWithHarness(page, () => {
                (window as unknown as { __gtd: { simulateConnectionLoss(): void } }).__gtd.simulateConnectionLoss();
                document.querySelector<HTMLElement>('[data-testid="nextActionItemDoneButton"]')?.click();
            });

            // No reload: the list the user is looking at must drop the row.
            await expect(row).toHaveCount(0);
            await expect(page.getByTestId('pageErrorBoundary')).toHaveCount(0);
            await expect.poll(async () => (await gtd.getItem(page, item._id))?.status).toBe('done');
            await expect.poll(async () => (await gtd.queuedOps(page)).length, 'the completion must be pushed').toBe(0);
        });
    });

    test('moving between pages after the connection is lost shows the lists, not the error page', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `idb-loss-nav-${uniqueStamp()}@example.com`, async (page) => {
            await page.goto(`${CLIENT_URL}/inbox`);
            await captureToInbox(page, 'Still listed');
            await expect(page.getByText('Still listed')).toBeVisible();

            await loseDatabaseConnection(page);
            await page.getByRole('link', { name: 'Next Actions' }).click();
            await page.getByRole('link', { name: 'Inbox' }).click();

            await expect(page.getByText('Still listed')).toBeVisible();
            await expect(page.getByTestId('pageErrorBoundary')).toHaveCount(0);
            await expect(page.getByTestId('inlineErrorBoundary')).toHaveCount(0);
        });
    });
});
