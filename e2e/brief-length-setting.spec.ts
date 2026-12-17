import { expect, type Page, test } from '@playwright/test';
import { withOneLoggedInDevice } from './helpers/context';
import { API_URL } from './helpers/env';
import { gtd } from './helpers/gtd';
import { uniqueStamp } from './helpers/uniqueStamp';

/**
 * Settings → Briefs → "Brief length": an account-wide preset (short / standard / detailed)
 * stored on the server. Changing it hands the account's open items back to the brief sweep, which
 * rewrites every model brief at the new length; the old brief stays in place until then.
 *
 * Under `BRIEF_FAKE_MODEL=1` the stand-in generator names a non-standard preset in its tag
 * (`[fake short] …`), which is how these specs see WHICH preset wrote a brief.
 */

// Long enough to reach the (fake) model rather than the short-notes skip rule.
const NOTES =
    'Renewal form is half filled in — the personal details section is done but the travel history page is still blank. ' +
    'Two new photos are needed, and the June trip is the hard deadline given four-to-six week processing.';

const PREFERENCES_GLOB = '**/account/brief-preferences';

function lengthRadio(page: Page, length: 'short' | 'standard' | 'detailed') {
    return page.getByTestId(`briefLength-${length}`).getByRole('radio');
}

async function openBriefLengthSetting(page: Page): Promise<void> {
    await page.goto('/settings');
    // The preset is read from the server; the radios only render once it has arrived.
    await expect(lengthRadio(page, 'standard')).toBeVisible();
}

/** Generates a brief for `itemId` straight through the API, as the editor's "Generate brief" button does. */
async function generateBrief(page: Page, itemId: string): Promise<number> {
    return page.evaluate(
        async ([apiUrl, id]) => {
            const response = await fetch(`${apiUrl}/v1/items/${id}/brief/generate`, {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
            });
            return response.status;
        },
        [API_URL, itemId] as const,
    );
}

async function startReview(page: Page): Promise<void> {
    await page.goto('/weekly-review?stage=nextActions');
    await page.getByTestId('startReviewButton').click();
    await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');
}

async function briefTextOf(page: Page, itemId: string): Promise<string | null | undefined> {
    return (await gtd.getItemBrief(page, itemId))?.text;
}

test.describe('brief length setting', () => {
    test('starts on Standard, and a chosen preset survives a reload', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-persist-${uniqueStamp()}@example.com`, async (page) => {
            await openBriefLengthSetting(page);
            await expect(lengthRadio(page, 'standard')).toBeChecked();
            await expect(page.getByTestId('briefLengthRewriteNotice')).toHaveCount(0);

            await lengthRadio(page, 'detailed').click();
            await expect(lengthRadio(page, 'detailed')).toBeChecked();
            await expect(page.getByTestId('briefLengthRewriteNotice')).toBeVisible();

            // The preset lives on the server, not in this browser: a reload reads it back.
            await page.reload();
            await expect(lengthRadio(page, 'detailed')).toBeChecked();
            await expect(lengthRadio(page, 'standard')).not.toBeChecked();
        });
    });

    test('changing the preset rewrites an open item’s existing brief at the new length', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-rewrite-${uniqueStamp()}@example.com`, async (page) => {
            const captured = await gtd.collect(page, 'Renew passport');
            const item = await gtd.clarifyToNextAction(page, { ...captured, notes: NOTES }, {});
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            // A brief written under the default preset…
            expect(await generateBrief(page, item._id)).toBe(200);
            await expect.poll(() => briefTextOf(page, item._id), { timeout: 20_000 }).toMatch(/^\[fake\] /);

            // …stays in place when the preset changes: nothing is hidden while the rewrite is pending.
            await openBriefLengthSetting(page);
            await lengthRadio(page, 'short').click();
            await expect(page.getByTestId('briefLengthRewriteNotice')).toBeVisible();
            // Pull first, so this reads what the server holds now rather than a copy from before the change.
            await gtd.pull(page);
            expect(await briefTextOf(page, item._id)).toMatch(/^\[fake\] /);

            // The next sweep (here the review-start one) rewrites it at the new length.
            await startReview(page);
            await expect.poll(() => briefTextOf(page, item._id), { timeout: 20_000 }).toMatch(/^\[fake short\] /);
            expect((await gtd.getItemBrief(page, item._id))?.length).toBe('short');
        });
    });

    test('leaves a brief the user wrote themselves alone', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-pinned-${uniqueStamp()}@example.com`, async (page) => {
            const captured = await gtd.collect(page, 'Renew passport');
            const item = await gtd.clarifyToNextAction(page, { ...captured, notes: NOTES }, {});
            await gtd.setUserBrief(page, item, 'My own wording for this one.');
            const other = await gtd.collect(page, 'Book the dentist');
            const swept = await gtd.clarifyToNextAction(page, { ...other, notes: NOTES }, {});
            await gtd.flush(page);

            await openBriefLengthSetting(page);
            await lengthRadio(page, 'short').click();
            await expect(page.getByTestId('briefLengthRewriteNotice')).toBeVisible();

            await startReview(page);
            // The un-briefed neighbour proves the sweep ran at the new preset…
            await expect.poll(() => briefTextOf(page, swept._id), { timeout: 20_000 }).toMatch(/^\[fake short\] /);
            // …and it passed over the authored brief.
            expect(await gtd.getItemBrief(page, item._id)).toMatchObject({ origin: 'user', text: 'My own wording for this one.' });
        });
    });

    test('a failed save puts the previous preset back and says so', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-fail-${uniqueStamp()}@example.com`, async (page) => {
            await openBriefLengthSetting(page);
            await page.route(PREFERENCES_GLOB, async (route) => {
                if (route.request().method() === 'PUT') {
                    await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' });
                    return;
                }
                await route.fallback();
            });

            await lengthRadio(page, 'short').click();

            await expect(page.getByTestId('briefLengthError')).toBeVisible();
            await expect(lengthRadio(page, 'standard')).toBeChecked();
            await expect(page.getByTestId('briefLengthRewriteNotice')).toHaveCount(0);

            // Nothing was stored: a reload still reads Standard from the server.
            await page.unroute(PREFERENCES_GLOB);
            await page.reload();
            await expect(lengthRadio(page, 'standard')).toBeChecked();
        });
    });

    test('a failed first read offers Retry, which loads the preset', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-retry-${uniqueStamp()}@example.com`, async (page) => {
            let isFailing = true;
            await page.route(PREFERENCES_GLOB, async (route) => {
                if (isFailing) {
                    await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' });
                    return;
                }
                await route.fallback();
            });
            await page.goto('/settings');
            await expect(page.getByTestId('briefLengthStatus')).toContainText("Couldn't load");
            await expect(page.getByTestId('briefLengthRadio')).toHaveCount(0);

            isFailing = false;
            await page.getByTestId('briefLengthRetryButton').click();
            await expect(lengthRadio(page, 'standard')).toBeChecked();
        });
    });

    test('the Briefs section explains the notes-folding switch and keeps it under the length choice', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-fold-${uniqueStamp()}@example.com`, async (page) => {
            await page.goto('/settings');
            const foldSwitch = page.getByRole('switch', { name: 'Fold notes behind the brief' });
            await expect(foldSwitch).toBeChecked();
            await expect(foldSwitch).toHaveAccessibleDescription(/weekly review and in the item editor.*Saved on this device/);

            const lengthBox = await page.getByTestId('briefLengthSection').boundingBox();
            const switchBox = await page.getByTestId('settingsShowBriefsToggle').boundingBox();
            if (!lengthBox || !switchBox) {
                throw new Error('expected both brief controls to be laid out');
            }
            // A clear gap, so the device-only switch does not read as a fourth length option.
            expect(switchBox.y - (lengthBox.y + lengthBox.height)).toBeGreaterThanOrEqual(12);

            await foldSwitch.click();
            await page.reload();
            await expect(page.getByRole('switch', { name: 'Fold notes behind the brief' })).not.toBeChecked();
        });
    });

    test('is locked while offline, and unlocks when the connection returns', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-offline-${uniqueStamp()}@example.com`, async (page) => {
            await openBriefLengthSetting(page);

            await page.context().setOffline(true);
            await expect(page.getByTestId('briefLengthOfflineNote')).toBeVisible();
            await expect(lengthRadio(page, 'short')).toBeDisabled();

            await page.context().setOffline(false);
            await expect(page.getByTestId('briefLengthOfflineNote')).toHaveCount(0);
            await expect(lengthRadio(page, 'short')).toBeEnabled();
        });
    });
});
