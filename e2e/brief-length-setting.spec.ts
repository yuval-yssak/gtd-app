import { expect, type Page, test } from '@playwright/test';
import { withOneLoggedInDevice } from './helpers/context';
import { API_URL } from './helpers/env';
import { gtd } from './helpers/gtd';
import { briefTextOf, openBriefEditor } from './helpers/itemEditorLocators';
import { uniqueStamp } from './helpers/uniqueStamp';

/**
 * Brief lengths. Every generated brief is written at all three lengths (short / standard /
 * detailed); the app only chooses which to show. Settings → Briefs → "Default brief length" is the
 * account-wide default, stored on the server; each page that shows briefs has its own switch,
 * which overrides the default for that page until the user navigates away.
 *
 * Under `BRIEF_FAKE_MODEL=1` the stand-in generator tags each length (`[fake]`, `[fake short]`,
 * `[fake detailed]`), which is how these specs see WHICH length is on screen.
 */

// Long enough to reach the (fake) model rather than the short-notes skip rule.
const NOTES =
    'Renewal form is half filled in — the personal details section is done but the travel history page is still blank. ' +
    'Two new photos are needed, and the June trip is the hard deadline given four-to-six week processing.';

const PREFERENCES_GLOB = '**/account/brief-preferences';

const STANDARD = /^\[fake\] /;
const SHORT = /^\[fake short\] /;
const DETAILED = /^\[fake detailed\] /;

function lengthRadio(page: Page, length: 'short' | 'standard' | 'detailed') {
    return page.getByTestId(`briefLength-${length}`).getByRole('radio');
}

async function openBriefLengthSetting(page: Page): Promise<void> {
    await page.goto('/settings');
    // The default is read from the server; the radios only render once it has arrived.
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

/** An open item with a generated brief already synced to this device. */
async function itemWithGeneratedBrief(page: Page, title: string) {
    const captured = await gtd.collect(page, title);
    const item = await gtd.clarifyToNextAction(page, { ...captured, notes: NOTES }, {});
    await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts
    expect(await generateBrief(page, item._id)).toBe(200);
    await expect.poll(async () => (await gtd.getItemBrief(page, item._id))?.variants?.short, { timeout: 20_000 }).toMatch(SHORT);
    return item;
}

async function startReview(page: Page): Promise<void> {
    await page.goto('/weekly-review?stage=nextActions');
    await page.getByTestId('startReviewButton').click();
    await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');
}

/** Back to a review this test already started (the page offers Resume instead of Start). */
async function resumeReview(page: Page): Promise<void> {
    await page.goto('/weekly-review?stage=nextActions');
    await page.getByTestId('resumeReviewButton').click();
    await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');
}

/** Back to the review lands on either its Resume prompt or straight on the card, depending on how far the flow had restored. */
async function resumeIfOffered(page: Page): Promise<void> {
    const resume = page.getByTestId('resumeReviewButton');
    await expect(resume.or(reviewBriefLine(page))).toBeVisible();
    if (await resume.isVisible()) {
        await resume.click();
    }
}

function reviewBriefLine(page: Page) {
    return page.getByTestId('focusStage').getByTestId('briefLine');
}

/** Leaves the current page through the app's own nav and returns with Back — no page load in between. */
async function leaveInAppAndComeBack(page: Page): Promise<void> {
    const here = page.url();
    await page.getByRole('link', { name: 'Next Actions' }).first().click();
    await expect(page).toHaveURL(/\/next-actions/);
    await page.goBack();
    await expect(page).toHaveURL(here);
}

/** The review header collapses to a strip in item stages; its switch is one tap away. */
async function pickReviewLength(page: Page, length: 'short' | 'standard' | 'detailed'): Promise<void> {
    const strip = page.getByTestId('reviewHeaderStrip');
    if (await strip.isVisible()) {
        await strip.click();
    }
    await page.getByTestId(`briefLengthSwitch-${length}`).click();
}

test.describe('brief length', () => {
    test('the default starts on Standard, and a chosen default survives a reload', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-persist-${uniqueStamp()}@example.com`, async (page) => {
            await openBriefLengthSetting(page);
            await expect(lengthRadio(page, 'standard')).toBeChecked();
            await expect(page.getByTestId('briefLengthSavedNotice')).toHaveCount(0);

            await lengthRadio(page, 'detailed').click();
            await expect(lengthRadio(page, 'detailed')).toBeChecked();
            await expect(page.getByTestId('briefLengthSavedNotice')).toBeVisible();

            // The default lives on the server, not in this browser: a reload reads it back.
            await page.reload();
            await expect(lengthRadio(page, 'detailed')).toBeChecked();
            await expect(lengthRadio(page, 'standard')).not.toBeChecked();
        });
    });

    test('changing the default shows every brief at the new length at once, without regenerating', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-default-${uniqueStamp()}@example.com`, async (page) => {
            const item = await itemWithGeneratedBrief(page, 'Renew passport');
            const generatedTs = (await gtd.getItemBrief(page, item._id))?.generatedTs;

            await startReview(page);
            await expect(reviewBriefLine(page)).toHaveText(STANDARD);

            await openBriefLengthSetting(page);
            await lengthRadio(page, 'short').click();
            await expect(page.getByTestId('briefLengthSavedNotice')).toBeVisible();

            await resumeReview(page);
            await expect(reviewBriefLine(page)).toHaveText(SHORT);
            // A view choice only: the stored brief is the same row, untouched.
            await gtd.pull(page);
            expect((await gtd.getItemBrief(page, item._id))?.generatedTs).toBe(generatedTs);
        });
    });

    test('the review page’s switch flips the brief on that page only, and the default returns after leaving', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-page-${uniqueStamp()}@example.com`, async (page) => {
            await itemWithGeneratedBrief(page, 'Renew passport');

            await startReview(page);
            await expect(reviewBriefLine(page)).toHaveText(STANDARD);

            await pickReviewLength(page, 'detailed');
            await expect(reviewBriefLine(page)).toHaveText(DETAILED);
            await pickReviewLength(page, 'short');
            await expect(reviewBriefLine(page)).toHaveText(SHORT);

            // Leave and come back IN-APP (no reload — the override lives in React state, so only an
            // in-app round trip proves it lapsed rather than being wiped by a page load).
            await leaveInAppAndComeBack(page);
            await resumeIfOffered(page);
            await expect(reviewBriefLine(page)).toHaveText(STANDARD);

            // The page's pick never touched the account default.
            await openBriefLengthSetting(page);
            await expect(lengthRadio(page, 'standard')).toBeChecked();
        });
    });

    test('the item page’s switch sits beside the Brief label and flips the brief', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-item-${uniqueStamp()}@example.com`, async (page) => {
            const item = await itemWithGeneratedBrief(page, 'Renew passport');
            await page.goto(`/item/${item._id}`);
            await expect(briefTextOf(page)).toHaveText(STANDARD);

            await page.getByTestId('briefLengthSwitch-short').click();
            await expect(briefTextOf(page)).toHaveText(SHORT);

            await leaveInAppAndComeBack(page);
            await expect(briefTextOf(page)).toHaveText(STANDARD);
        });
    });

    test('editing a brief shown at Short starts from the short words and pins what the user saves', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-edit-${uniqueStamp()}@example.com`, async (page) => {
            const item = await itemWithGeneratedBrief(page, 'Renew passport');
            await page.goto(`/item/${item._id}`);
            await page.getByTestId('briefLengthSwitch-short').click();
            await expect(briefTextOf(page)).toHaveText(SHORT);
            const shortText = (await gtd.getItemBrief(page, item._id))?.variants?.short ?? '';

            const input = await openBriefEditor(page);
            await expect(input).toHaveValue(shortText);
            await input.fill(`${shortText} soon`);
            await input.press('Enter');

            await expect.poll(async () => (await gtd.getItemBrief(page, item._id))?.origin).toBe('user');
            expect((await gtd.getItemBrief(page, item._id))?.text).toBe(`${shortText} soon`);
            // A pinned brief reads the same at every length, so the switch has nothing to flip.
            await expect(page.getByTestId('briefLengthSwitch')).toHaveCount(0);
        });
    });

    test('the cached default keeps briefs at the chosen length when the server cannot be asked', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-cached-${uniqueStamp()}@example.com`, async (page) => {
            const item = await itemWithGeneratedBrief(page, 'Renew passport');
            await openBriefLengthSetting(page);
            await lengthRadio(page, 'short').click();
            await expect(page.getByTestId('briefLengthSavedNotice')).toBeVisible();

            await page.route(PREFERENCES_GLOB, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' }));
            await page.goto(`/item/${item._id}`);
            await expect(briefTextOf(page)).toHaveText(SHORT);
        });
    });

    test('the review header keeps its brief controls inside a 375px phone screen', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-phone-${uniqueStamp()}@example.com`, async (page) => {
            await itemWithGeneratedBrief(page, 'Renew passport');
            await page.setViewportSize({ width: 375, height: 800 });
            await startReview(page);
            const strip = page.getByTestId('reviewHeaderStrip');
            if (await strip.isVisible()) {
                await strip.click();
            }
            const switchBox = await page.getByTestId('briefLengthSwitch').boundingBox();
            const foldBox = await page.getByTestId('showBriefsToggle').boundingBox();
            if (!switchBox || !foldBox) {
                throw new Error('expected the review header controls to be laid out');
            }
            expect(switchBox.x).toBeGreaterThanOrEqual(0);
            expect(switchBox.x + switchBox.width).toBeLessThanOrEqual(375);
            expect(foldBox.x + foldBox.width).toBeLessThanOrEqual(375);
            const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            expect(overflow).toBeLessThanOrEqual(0);
        });
    });

    test('a brief the user wrote reads the same at every length, with no switch beside it', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `brief-length-pinned-${uniqueStamp()}@example.com`, async (page) => {
            const captured = await gtd.collect(page, 'Renew passport');
            const item = await gtd.clarifyToNextAction(page, { ...captured, notes: NOTES }, {});
            await gtd.setUserBrief(page, item, 'My own wording for this one.');
            await gtd.flush(page);

            await openBriefLengthSetting(page);
            await lengthRadio(page, 'short').click();
            await expect(page.getByTestId('briefLengthSavedNotice')).toBeVisible();

            await page.goto(`/item/${item._id}`);
            await expect(briefTextOf(page)).toHaveText('My own wording for this one.');
            await expect(page.getByTestId('briefLengthSwitch')).toHaveCount(0);
        });
    });

    test('a failed save puts the previous default back and says so', async ({ browser }) => {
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
            await expect(page.getByTestId('briefLengthSavedNotice')).toHaveCount(0);

            // Nothing was stored: a reload still reads Standard from the server.
            await page.unroute(PREFERENCES_GLOB);
            await page.reload();
            await expect(lengthRadio(page, 'standard')).toBeChecked();
        });
    });

    test('a failed first read offers Retry, which loads the default', async ({ browser }) => {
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
