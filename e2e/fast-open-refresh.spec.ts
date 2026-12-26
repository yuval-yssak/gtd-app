import { type BrowserContext, expect, type Page, test, type Worker } from '@playwright/test';
import { closeContextQuietly, withOneLoggedInDevice, withTwoAccountsOnOneDevice } from './helpers/context';
import { API_URL, CLIENT_URL } from './helpers/env';
import { gtd } from './helpers/gtd';
import { loginAs } from './helpers/login';
import { hangApi } from './helpers/networkConditions';
import { uniqueStamp } from './helpers/uniqueStamp';

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };

/** Captures an item for `email` on some other device of theirs. */
async function captureElsewhere(page: Page, email: string, title: string) {
    const context = await page.context().browser()?.newContext();
    if (!context) {
        throw new Error('expected a browser');
    }
    try {
        const elsewhere = await loginAs(context, email);
        await gtd.collect(elsewhere, title);
        await gtd.flush(elsewhere);
    } finally {
        await closeContextQuietly(context);
    }
}

/** The app is closed while the other devices make their changes. */
async function closeApp(page: Page) {
    await gtd.flush(page);
    await page.goto('about:blank');
}

/** Both accounts have synced on this device before — a new one is still waiting for its first full snapshot. */
async function expectBothAccountsSyncedHere(page: Page) {
    await expect.poll(async () => (await gtd.syncState(page)).syncCursors.length, { timeout: 15_000 }).toBe(2);
}

/** Never answers what the slow passes behind the quick refresh wait on. Live updates are cut too: they would mask it. */
async function hangEverythingButPulls(page: Page) {
    const neverAnswer = () => undefined;
    await page.route(`${API_URL}/calendar/**`, neverAnswer);
    await page.route(`${API_URL}/auth/multi-session/set-active`, neverAnswer);
    await page.route(`${API_URL}/sync/events**`, (route) => route.abort());
}

test.describe('opening the app after changes elsewhere', () => {
    test('shows every account up to date without waiting for account switches or calendar sync', async ({ browser }) => {
        const stamp = uniqueStamp();
        const emails: [string, string] = [`fast-open-a-${stamp}@example.com`, `fast-open-b-${stamp}@example.com`];
        await withTwoAccountsOnOneDevice(browser, emails, async (page) => {
            await expectBothAccountsSyncedHere(page);
            await closeApp(page);
            await Promise.all([captureElsewhere(page, emails[0], 'From the active account'), captureElsewhere(page, emails[1], 'From the other account')]);

            await hangEverythingButPulls(page);
            await page.goto(`${CLIENT_URL}/inbox`);

            await expect(page.getByText('From the active account')).toBeVisible();
            await expect(page.getByText('From the other account')).toBeVisible();
        });
    });
});

test.describe('back online after editing offline', () => {
    // The quick refresh succeeds here, so everything looks current while the edit is still only local.
    test('keeps trying to push the edit after the first attempts fail', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `retry-push-${uniqueStamp()}@example.com`, async (page) => {
            const server = { isRefusingPushes: true, refusals: 0, accepted: 0 };
            await page.route(`${API_URL}/sync/push**`, async (route) => {
                if (server.isRefusingPushes) {
                    server.refusals += 1;
                    await route.fulfill({ status: 500, body: '{}' });
                    return;
                }
                server.accepted += 1;
                await route.continue();
            });
            await page.context().setOffline(true);
            await gtd.collect(page, 'Written offline');

            await page.context().setOffline(false);
            await expect.poll(() => server.refusals).toBeGreaterThan(0);
            // Lets every attempt the return online itself makes run out.
            await page.waitForTimeout(2_000);
            server.isRefusingPushes = false;

            await expect.poll(() => server.accepted, { timeout: 20_000 }).toBeGreaterThan(0);
        });
    });
});

test.describe('refresh status in the phone top bar', () => {
    test('says the app is updating until the server has answered, then says nothing', async ({ browser }) => {
        await withOneLoggedInDevice(
            browser,
            `status-updating-${uniqueStamp()}@example.com`,
            async (page) => {
                await gtd.flush(page);
                const network = await hangApi(page);

                await page.reload();
                await expect(page.getByTestId('refreshStatus')).toHaveText('Updating…');

                await network.release();
                await expect(page.getByTestId('refreshStatus')).toHaveCount(0);
            },
            PHONE,
        );
    });

    test('says so when the server cannot be reached, and clears once it can', async ({ browser }) => {
        await withOneLoggedInDevice(
            browser,
            `status-unreachable-${uniqueStamp()}@example.com`,
            async (page) => {
                await gtd.flush(page);
                await page.route(`${API_URL}/sync/pull**`, (route) => route.abort());

                await page.reload();
                await expect(page.getByTestId('refreshStatus')).toHaveText("Can't reach server");

                await page.unroute(`${API_URL}/sync/pull**`);
                await gtd.pull(page);
                await expect(page.getByTestId('refreshStatus')).toHaveCount(0);
            },
            PHONE,
        );
    });

    test('says when the phone is offline', async ({ browser }) => {
        await withOneLoggedInDevice(
            browser,
            `status-offline-${uniqueStamp()}@example.com`,
            async (page) => {
                await page.context().setOffline(true);
                await expect(page.getByTestId('refreshStatus')).toHaveText('Offline');
            },
            PHONE,
        );
    });
});

/** Hands the app's Service Worker a push message, as the browser does when the push service delivers one. */
async function deliverPush(page: Page, data: string) {
    const cdp = await page.context().newCDPSession(page);
    const registrationId = new Promise<string>((resolve) => {
        cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
            const registration = registrations.find(({ scopeURL }) => scopeURL.startsWith(CLIENT_URL));
            if (registration) {
                resolve(registration.registrationId);
            }
        });
    });
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.deliverPushMessage', { origin: CLIENT_URL, registrationId: await registrationId, data });
}

/** The accounts the Service Worker (not the page) has pulled for so far. */
function watchServiceWorkerPulls(context: BrowserContext) {
    const accounts = new Set<string | null>();
    context.on('request', (request) => {
        const url = new URL(request.url());
        if (request.serviceWorker() && url.pathname === '/sync/pull') {
            accounts.add(url.searchParams.get('expectUserId'));
        }
    });
    return accounts;
}

interface RecordingWorker {
    shownBodies: (string | undefined)[];
    registration: { showNotification(title: string, options?: { body?: string }): Promise<void> };
}

/** Headless Chromium denies notifications, so the worker's calls are recorded instead of displayed. */
async function recordNotifications(context: BrowserContext) {
    const [worker] = context.serviceWorkers();
    if (!worker) {
        throw new Error('expected the app service worker to be running');
    }
    await worker.evaluate(() => {
        const scope = self as unknown as RecordingWorker;
        scope.shownBodies = [];
        scope.registration.showNotification = async (_title, options) => {
            scope.shownBodies.push(options?.body);
        };
    });
    return worker;
}

function shownNotifications(worker: Worker) {
    return worker.evaluate(() => (self as unknown as RecordingWorker).shownBodies);
}

test.describe('push while the app is in the background', () => {
    test('updates every account and shows a notification', async ({ browser }) => {
        const stamp = uniqueStamp();
        await withTwoAccountsOnOneDevice(
            browser,
            [`push-a-${stamp}@example.com`, `push-b-${stamp}@example.com`],
            async (page, { active, secondary }) => {
                await expectBothAccountsSyncedHere(page);
                await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
                const worker = await recordNotifications(page.context());
                const pulledAccounts = watchServiceWorkerPulls(page.context());

                await deliverPush(page, JSON.stringify({ type: 'update', ops: [{ entityType: 'item', opType: 'create', name: 'Buy milk' }], opCount: 3 }));

                await expect.poll(() => [...pulledAccounts].sort()).toEqual([active.userId, secondary.userId].sort());
                await expect.poll(() => shownNotifications(worker)).toEqual(['Added: Buy milk (+2 more)']);
            },
            { serviceWorkers: 'allow' },
        );
    });
});
