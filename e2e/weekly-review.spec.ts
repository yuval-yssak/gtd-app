import { expect, type Page, test } from '@playwright/test';
import dayjs from 'dayjs';
import type { ReviewStageId } from '../client/src/components/weeklyReview/reviewFlowState';
import { formatDisplayDate } from '../client/src/lib/displayDate';
import { resetServerForEmails, withOneLoggedInDevice, withTwoAccountsOnOneDevice } from './helpers/context';
import { evaluateWithHarness, gtd } from './helpers/gtd';
import { openReviewDetailsForm } from './helpers/itemEditorLocators';
import { uniqueStamp } from './helpers/uniqueStamp';

// Weekly Review wizard: guided multi-step flow — inbox checklist (seeded user-defined external
// buckets), solo clarify, solo focus stages with a linear skip-past walk, whole-stage skip, quick capture
// mid-review feeding the final sweep, and the confetti celebration at the end.
// Calendar routines collapse into ONE routine card per series (with pause/edit actions); modified
// exceptions and routine-generated next actions review individually under a routine banner.

test.describe('weekly review', () => {
    test('full guided review: checklist → solo stages → mid-review capture → celebration', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-full-${uniqueStamp()}@example.com`, async (page) => {
            const loose = await gtd.collect(page, 'Loose thought');
            const action = await gtd.collect(page, 'Call Bob');
            await gtd.clarifyToNextAction(page, action, {});
            const someday = await gtd.collect(page, 'Learn woodworking');
            await gtd.clarifyToSomedayMaybe(page, someday, {});
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            await page.goto('/weekly-review');
            await page.getByTestId('startReviewButton').click();

            // Stage 1 — checklist: the three seeded starter buckets (the GTD inbox itself is not a
            // row — clarifying it is the next stage). The URL mirrors the stage from the first moment.
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clear all inboxes');
            await expect(page).toHaveURL(/stage=clearInboxes/);
            await expect(page.getByTestId('reviewInboxRow')).toHaveCount(3);
            await expect(page.getByTestId('stageContinue')).toBeDisabled();
            // Stage-travel arrows bracket the pinned bar on EVERY stage: ▶ moves on even while the
            // checklist is unticked (a plain jump — no skip mark), ◀ returns; ◀ is disabled on the
            // first stage.
            await expect(page.getByTestId('stageTravelPrev')).toBeDisabled();
            await page.getByTestId('stageTravelNext').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clarify');
            await page.getByTestId('stageTravelPrev').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clear all inboxes');
            for (let i = 0; i < 3; i++) {
                await page.getByTestId('reviewInboxRow').nth(i).click();
            }
            await page.getByTestId('stageContinue').click();

            // Stage 2 — clarify the inbox item solo (full editor, one item at a time).
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clarify');
            await expect(page).toHaveURL(/stage=clarify/);
            const clarifyStage = page.getByTestId('clarifyStage');
            await expect(clarifyStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Loose thought');
            // The item's ID is visible in the editor and copiable to the clipboard.
            await expect(page.getByTestId('itemEditorId')).toContainText(loose._id);
            await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
            await page.getByTestId('copyItemIdButton').click();
            expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(loose._id);
            // Escape must NOT consume the item as a review decision — it steps PAST it: the walk
            // is linear, so the single item lands on the end card with the skip called out. The
            // end card is not an item, so the counter drops its ordinal there (the bar fills); the
            // no-decision pin is the end card's "1 skipped". ◀ steps back to it. Started from
            // INSIDE the title field (which has no testid of its own): the first Escape only leaves
            // the field, the second steps past; the recorded disconnection sentinel is the card
            // container, so focus still lands on the end card's primary, not <body>.
            const clarifyTitle = clarifyStage.getByRole('textbox', { name: 'Title' });
            await clarifyTitle.click();
            await page.keyboard.press('Escape');
            await expect(clarifyTitle).not.toBeFocused();
            await expect(page.getByTestId('stageEmptyCard')).toHaveCount(0);
            await page.keyboard.press('Escape');
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Inbox — 1 skipped');
            await expect(page.getByTestId('stageContinue')).toBeFocused();
            await expect(page.getByTestId('reviewStageCounter')).toHaveCount(0);
            await expect(page.getByTestId('reviewHeaderStrip').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
            await page.getByTestId('stageNavBack').click();
            await expect(clarifyStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Loose thought');
            // ◀ un-walks the skip: the single item is "1 of 1" (1-based), never "0 of 1".
            await expect(page.getByTestId('reviewStageCounter')).toContainText('1 of 1');
            await clarifyStage.getByRole('button', { name: 'Done', exact: true }).click();
            await page.getByTestId('clarifySaveNext').click();
            // Focus survives the transition: the clicked primary unmounted with the editor, so
            // its equivalent — the end card's Continue — takes it instead of <body>.
            await expect(page.getByTestId('stageContinue')).toBeFocused();
            await page.getByTestId('stageContinue').click();

            // Stage 3 — calendar: nothing scheduled. Continue kept focus across the stage change,
            // so an empty stage advances by keyboard alone.
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Calendar');
            await expect(page.getByTestId('stageContinue')).toBeFocused();
            await page.keyboard.press('Enter');

            // Stage 4 — waiting for: also empty — Continue held focus again, so another Enter
            // advances.
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Waiting For');
            await expect(page.getByTestId('stageContinue')).toBeFocused();
            await page.keyboard.press('Enter');

            // Stage 5 — next actions: solo card hosts the FULL editor; a skip walks to the END
            // (never back around), and ◀ recovers it.
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');
            const focusStage = page.getByTestId('focusStage');
            await expect(focusStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Call Bob');
            // Entering an item stage: Continue doesn't exist here, so focus lands on the card's
            // primary ("Looks good") — the fallback keeps the keyboard flow alive.
            await expect(page.getByTestId('focusKeep')).toBeFocused();
            // ◀ disabled — nothing skipped or decided in this stage yet.
            await expect(page.getByTestId('stageNavBack')).toBeDisabled();
            await page.getByTestId('stageNavForward').click();
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Next Actions — 1 skipped');
            await page.getByTestId('stageNavBack').click();
            await expect(focusStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Call Bob');
            // Untouched item → the primary reads "Looks good" and advances without a write.
            await expect(page.getByTestId('focusKeep')).toHaveText('Looks good');
            await page.getByTestId('focusKeep').click();
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Next Actions — all reviewed!');
            await page.getByTestId('stageContinue').click();

            // Stage 6 — tickler: skip the whole stage via the header control. Skip lives in
            // the full header, which is one strip-tap away past the review start.
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Tickler');
            await page.getByTestId('reviewHeaderStrip').click();
            await page.getByTestId('skipStageButton').click();

            // Stage 7 — someday/maybe: the expand is sticky, so the full header persists across
            // the swap and its Skip control simply keeps focus — no restoration involved. Trash
            // the parked item. Capture a fresh thought mid-review through the global FAB — it
            // must land in the final sweep.
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Someday / Maybe');
            await expect(page.getByTestId('skipStageButton')).toBeFocused();
            await page.getByTestId('quickCaptureFab').click();
            await page.getByTestId('quickCaptureInput').fill('Mid-review idea');
            await page.getByTestId('quickCaptureInput').press('Enter');
            await page.getByTestId('quickCaptureClose').click();
            await expect(page.getByTestId('focusStage').getByRole('textbox', { name: 'Title' })).toHaveValue('Learn woodworking');
            await page.getByTestId('focusTrash').click();
            await page.getByTestId('stageContinue').click();

            // Stage 8 — final sweep: the mid-review capture comes around for clarifying. Travel ▶
            // is disabled on the last stage — finishing the review stays behind Continue.
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Final sweep');
            // Entering a clarify item stage: the fallback lands on ITS primary — pins
            // 'clarifySaveNext' as a real rendered testid in the primary chain.
            await expect(page.getByTestId('clarifySaveNext')).toBeFocused();
            await expect(page.getByTestId('stageTravelNext')).toBeDisabled();
            const sweepStage = page.getByTestId('clarifyStage');
            await expect(sweepStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Mid-review idea');
            await sweepStage.getByRole('button', { name: 'Done', exact: true }).click();
            await page.getByTestId('clarifySaveNext').click();
            await page.getByTestId('stageContinue').click();

            // Celebration: confetti moment + per-stage stats + "mind is clear" payoff.
            await expect(page.getByTestId('reviewCelebration')).toBeVisible();
            await expect(page.getByTestId('reviewCelebration')).toContainText('Your mind is clear');
            await expect(page.getByTestId('reviewStats')).toContainText('Clarify: 1 reviewed');
            await expect(page.getByTestId('reviewStats')).toContainText('Next Actions: 1 reviewed');
            // The celebration replaced the whole wizard — its Done seeds focus (autoFocus) so the
            // keyboard flow ends on the button that exits the review.
            await expect(page.getByTestId('celebrationDone')).toBeFocused();
            await page.getByTestId('celebrationDone').click();
            // Done leaves the review page for the app's entry point (/ redirects to the inbox).
            await expect(page).toHaveURL(/\/inbox/);
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts
            await page.goto('/weekly-review');
            await expect(page.getByTestId('lastCompletedLabel')).toBeVisible();

            const inboxes = await gtd.listReviewInboxes(page);
            expect(inboxes.map((inbox: { name: string }) => inbox.name)).toEqual(['Email', 'Physical In Tray', 'Voice recordings']);
            const items = await gtd.listItems(page);
            expect(items.find((i) => i._id === loose._id)?.status).toBe('done');
            expect(items.find((i) => i._id === someday._id)?.status).toBe('trash');
            expect(items.find((i) => i.title === 'Mid-review idea')?.status).toBe('done');
        });
    });

    test('an interrupted review resumes on reload with progress intact', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-resume-${uniqueStamp()}@example.com`, async (page) => {
            await page.goto('/weekly-review');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewInboxRow')).toHaveCount(3);
            // Advance past stage 1 so resume proves the STAGE was restored (stage 1 is also what a
            // broken fresh start would render — the tick alone wouldn't discriminate).
            for (let i = 0; i < 3; i++) {
                await page.getByTestId('reviewInboxRow').nth(i).click();
            }
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clarify');
            // Draft writes are fire-and-forget; the flush drains the seed ops before the reload.
            await gtd.flush(page);

            await page.goto('/weekly-review');
            await expect(page.getByTestId('resumeReviewButton')).toBeVisible();
            await expect(page.getByTestId('startReviewButton')).toHaveCount(0);
            await page.getByTestId('resumeReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clarify');
            await expect(page).toHaveURL(/stage=clarify/);
        });
    });

    test('deleting every external inbox shows an explicit empty state; adding one back re-arms the tick requirement', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-empty-${uniqueStamp()}@example.com`, async (page) => {
            await page.goto('/weekly-review');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewInboxRow')).toHaveCount(3);
            // Deleted defaults are never re-seeded (localStorage seed marker), so an all-deleted
            // checklist is a lasting user-reachable state — it must read as intentional, not broken.
            await page.getByTestId('manageInboxesButton').click();
            // Await each removal landing before the next click — the dialog's useTransition gate
            // disables the buttons only after the click, so back-to-back clicks race stale rows.
            for (let remaining = 3; remaining > 0; remaining--) {
                await expect(page.getByTestId('manageInboxRow')).toHaveCount(remaining);
                await page.getByTestId('removeInboxButton').first().click();
            }
            await expect(page.getByTestId('manageInboxRow')).toHaveCount(0);
            await page.getByTestId('manageInboxesDone').click();
            await expect(page.getByTestId('emptyChecklistMessage')).toBeVisible();
            await expect(page.getByTestId('reviewInboxRow')).toHaveCount(0);
            await expect(page.getByTestId('stageContinue')).toBeEnabled();
            // With no buckets the label must not claim "All inboxes clear" — nothing was ticked off.
            await expect(page.getByTestId('stageContinue')).toHaveText('Continue');
            // Not a one-way door: adding a bucket back must re-disable Continue (its fresh UUID has
            // no tick), proving completion re-derives from the live list rather than sticking true.
            await page.getByTestId('manageInboxesButton').click();
            await page.getByTestId('newInboxNameInput').fill('Voicemail');
            await page.getByTestId('addInboxButton').click();
            await expect(page.getByTestId('manageInboxRow')).toHaveCount(1);
            await page.getByTestId('manageInboxesDone').click();
            await expect(page.getByTestId('emptyChecklistMessage')).toHaveCount(0);
            await expect(page.getByTestId('stageContinue')).toBeDisabled();
            await page.getByTestId('reviewInboxRow').click();
            await expect(page.getByTestId('stageContinue')).toBeEnabled();
            await expect(page.getByTestId('stageContinue')).toHaveText('All inboxes clear — continue');
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clarify');
        });
    });

    test('decision buttons stay pinned at one screen position: long items scroll inside the stage area, empty-stage Continue lands in the same bar', async ({
        browser,
    }) => {
        await withOneLoggedInDevice(browser, `wr-pinned-${uniqueStamp()}@example.com`, async (page) => {
            // 640 tall (not the 720 default): the long item's card is ~660px, so at 720 its compact
            // Position row — whose sr-only text is absolutely positioned — lands right on the fold
            // and only a slower render (fallback font metrics on a loaded machine) pushed it past.
            // Below the fold on every machine, the row discriminates the scrollport containment.
            await page.setViewportSize({ width: 1280, height: 640 });
            // One item long enough to force internal scrolling, one short — the action bar must
            // not move between them, and the page itself must never scroll.
            const longNotes = Array.from({ length: 120 }, (_, i) => `Note line ${i + 1}`).join('\n\n');
            const long = await gtd.collect(page, 'Long dossier');
            const longAction = await gtd.clarifyToNextAction(page, long, {});
            await gtd.updateItem(page, { ...longAction, notes: longNotes });
            const short = await gtd.collect(page, 'Short one');
            await gtd.clarifyToNextAction(page, short, {});
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            // Deep-linked stage: start lands straight on Next Actions.
            await page.goto('/weekly-review?stage=nextActions');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');

            const viewport = page.viewportSize();
            if (!viewport) throw new Error('expected a viewport');
            const focusStage = page.getByTestId('focusStage');
            // A full-width wrapper around the card owns the scroll, not the card itself: the card
            // is capped at 44rem and centered, so scrolling it left the side gutters dead to the
            // wheel. The wrapper is a SIBLING of the pinned bar, so the bar still never scrolls.
            const stageScrollOverflow = () =>
                focusStage.evaluate((stage) => {
                    const scroller = stage.querySelector('[data-testid="stageCardScroller"]');
                    return scroller ? scroller.scrollHeight - scroller.clientHeight : -1;
                });
            // NOTHING outside the stage area scrolls — neither the layout container nor the document
            // (the document is what a stray element laid out below the fold would grow: a de-fixed
            // FAB, or an absolutely positioned sr-only span whose containing block escaped the
            // scrollport). Checked on BOTH items, because only the long one pushes such an element
            // below the fold.
            const expectNothingOutsideTheStageScrolls = async () => {
                const mainOverflow = await page.evaluate(() => {
                    const main = document.querySelector('main');
                    return main ? main.scrollHeight - main.clientHeight : -1;
                });
                expect(mainOverflow).toBeLessThanOrEqual(1);
                const docOverflow = await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight);
                expect(docOverflow).toBeLessThanOrEqual(1);
            };

            // The review-start sweep briefs the long notes (fake model), which folds them behind
            // "Show notes" — and with the details summarised the folded card fits. Unfold them, so
            // the long item really overflows the stage area this test is about.
            const unfoldLongNotes = async () => {
                if ((await focusStage.getByRole('textbox', { name: 'Title' }).inputValue()) !== 'Long dossier') return;
                await focusStage.getByTestId('showNotesButton').click();
                await expect(focusStage.getByTestId('pageNotesPreview')).toBeVisible();
            };

            // Item 1: primary button fully visible with zero scrolling, and living in the pinned
            // bar — NOT inside the scrolling stage area (pins the portal destination).
            await expect(focusStage.getByRole('textbox', { name: 'Title' })).toBeVisible();
            await unfoldLongNotes();
            await expect(page.getByTestId('focusKeep')).toBeInViewport();
            await expect(page.getByTestId('stageActionBar').getByTestId('focusKeep')).toBeVisible();
            const barOnFirstItem = await page.getByTestId('stageActionBar').boundingBox();
            if (!barOnFirstItem) throw new Error('expected the action bar to render');
            expect(barOnFirstItem.y + barOnFirstItem.height).toBeLessThanOrEqual(viewport.height);
            const firstItemOverflow = await stageScrollOverflow();
            await expectNothingOutsideTheStageScrolls();
            // Portal ordering: portaled actions land in the content slot, LEFT of the ⏩ travel
            // arrow — a revert to portaling into the bar element itself would append them after it.
            const keepBox = await page.getByTestId('focusKeep').boundingBox();
            const travelNextBox = await page.getByTestId('stageTravelNext').boundingBox();
            const travelPrevBox = await page.getByTestId('stageTravelPrev').boundingBox();
            if (!keepBox || !travelNextBox || !travelPrevBox) throw new Error('expected primary and travel-arrow boxes');
            expect(keepBox.x + keepBox.width).toBeLessThanOrEqual(travelNextBox.x);
            // Symmetry: on a wide viewport the FAB reserve doesn't apply, so the travel arrows sit
            // equally far from their bar edges (the 5rem right padding is media-queried away).
            const leftGap = travelPrevBox.x - barOnFirstItem.x;
            const rightGap = barOnFirstItem.x + barOnFirstItem.width - (travelNextBox.x + travelNextBox.width);
            expect(Math.abs(leftGap - rightGap)).toBeLessThanOrEqual(1);
            const firstTitle = await focusStage.getByRole('textbox', { name: 'Title' }).inputValue();
            await page.getByTestId('focusKeep').click();

            // Item 2 (the other length): the bar has not moved a pixel.
            await expect(focusStage.getByRole('textbox', { name: 'Title' })).not.toHaveValue(firstTitle);
            await unfoldLongNotes();
            const barOnSecondItem = await page.getByTestId('stageActionBar').boundingBox();
            expect(barOnSecondItem?.y).toBeCloseTo(barOnFirstItem.y, 0);
            const secondItemOverflow = await stageScrollOverflow();
            // Discrimination guard: the long item genuinely overflowed its card (otherwise this
            // test would pass trivially with content that happens to fit).
            expect(Math.max(firstItemOverflow, secondItemOverflow)).toBeGreaterThan(0);
            await expectNothingOutsideTheStageScrolls();
            // The bar is pinned to the SCREEN, not merely laid out last: scrolling must not move it.
            await page.evaluate(() => window.scrollTo(0, 99999));
            const barAfterScroll = await page.getByTestId('stageActionBar').boundingBox();
            expect(barAfterScroll?.y).toBeCloseTo(barOnFirstItem.y, 0);
            await page.getByTestId('focusKeep').click();

            // Empty state: Continue occupies the exact same pinned bar — the cursor never moves.
            await expect(page.getByTestId('stageEmptyCard')).toBeVisible();
            await expect(page.getByTestId('stageContinue')).toBeInViewport();
            const barOnEmpty = await page.getByTestId('stageActionBar').boundingBox();
            expect(barOnEmpty?.y).toBeCloseTo(barOnFirstItem.y, 0);

            // And across a stage switch (Tickler, empty): same position again.
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Tickler');
            const barOnNextStage = await page.getByTestId('stageActionBar').boundingBox();
            expect(barOnNextStage?.y).toBeCloseTo(barOnFirstItem.y, 0);

            // Narrow-desktop viewport (permanent 15rem sidebar, just above its 56.25rem
            // breakpoint): the FAB is fixed to the VIEWPORT while the bar centers in the content
            // column, so the reserve must still apply here — sidebar-blind breakpoint math once
            // dropped it and put the FAB over the primary button.
            await page.setViewportSize({ width: 960, height: 800 });
            const fabNarrow = await page.getByTestId('quickCaptureFab').boundingBox();
            const primaryNarrow = await page.getByTestId('stageContinue').boundingBox();
            if (!fabNarrow || !primaryNarrow) throw new Error('expected FAB and primary boxes at 960px');
            const narrowOverlap =
                fabNarrow.x < primaryNarrow.x + primaryNarrow.width &&
                primaryNarrow.x < fabNarrow.x + fabNarrow.width &&
                fabNarrow.y < primaryNarrow.y + primaryNarrow.height &&
                primaryNarrow.y < fabNarrow.y + fabNarrow.height;
            expect(narrowOverlap).toBe(false);

            // Mobile viewport: exercises the 9rem branch of --gtd-main-vertical-inset (fixed
            // AppBar + bottom nav) — bar in view, document scroll-free, scroll can't move it.
            const mobile = { width: 390, height: 844 };
            await page.setViewportSize(mobile);
            await expect(page.getByTestId('stageContinue')).toBeInViewport();
            const barOnMobile = await page.getByTestId('stageActionBar').boundingBox();
            if (!barOnMobile) throw new Error('expected the action bar on mobile');
            expect(barOnMobile.y + barOnMobile.height).toBeLessThanOrEqual(mobile.height);
            const mobileDocOverflow = await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight);
            expect(mobileDocOverflow).toBeLessThanOrEqual(1);
            await page.evaluate(() => window.scrollTo(0, 99999));
            const barOnMobileAfterScroll = await page.getByTestId('stageActionBar').boundingBox();
            expect(barOnMobileAfterScroll?.y).toBeCloseTo(barOnMobile.y, 0);

            // The fixed quick-capture FAB floats over the bar's right end on phones — the bar's
            // right padding must keep it clear of the primary button.
            const fab = await page.getByTestId('quickCaptureFab').boundingBox();
            const primary = await page.getByTestId('stageContinue').boundingBox();
            if (!fab || !primary) throw new Error('expected FAB and primary button boxes');
            const boxesOverlap =
                fab.x < primary.x + primary.width && primary.x < fab.x + fab.width && fab.y < primary.y + primary.height && primary.y < fab.y + fab.height;
            expect(boxesOverlap).toBe(false);
        });
    });

    test('next-actions stage walks items in the Next Actions page order (expected day ascending, undated last)', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-na-order-${uniqueStamp()}@example.com`, async (page) => {
            // Created oldest-first as undated → later → soon, so createdTs order would present
            // 'Plain undated' first — the page comparator must present 'Due soon' first.
            const plain = await gtd.collect(page, 'Plain undated');
            await gtd.clarifyToNextAction(page, plain, {});
            const later = await gtd.collect(page, 'Due later');
            await gtd.clarifyToNextAction(page, later, { expectedBy: '2026-12-01' });
            const soon = await gtd.collect(page, 'Due soon');
            await gtd.clarifyToNextAction(page, soon, { expectedBy: '2026-09-01' });
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            await page.goto('/weekly-review?stage=nextActions');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');

            const focusStage = page.getByTestId('focusStage');
            await expect(focusStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Due soon');
            await page.getByTestId('focusKeep').click();
            await expect(focusStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Due later');
            await page.getByTestId('focusKeep').click();
            await expect(focusStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Plain undated');
        });
    });

    test('waiting-for stage walks items chronologically by expectedBy, not grouped by person', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-wf-order-${uniqueStamp()}@example.com`, async (page) => {
            // Person-grouped (the page's default view) would present both of Alice's items back to
            // back and Zoe's last; the review must interleave them by date instead.
            const alice = await gtd.createPerson(page, { name: 'Alice' });
            const zoe = await gtd.createPerson(page, { name: 'Zoe' });
            const aliceLater = await gtd.collect(page, 'Alice later');
            await gtd.clarifyToWaitingFor(page, aliceLater, { waitingForPersonId: alice._id, expectedBy: '2026-12-01' });
            const zoeSoon = await gtd.collect(page, 'Zoe soon');
            await gtd.clarifyToWaitingFor(page, zoeSoon, { waitingForPersonId: zoe._id, expectedBy: '2026-09-01' });
            const aliceMid = await gtd.collect(page, 'Alice mid');
            await gtd.clarifyToWaitingFor(page, aliceMid, { waitingForPersonId: alice._id, expectedBy: '2026-10-01' });
            // Undated leads the walk (the page's "By date" convention) — created last so createdTs
            // order cannot explain it coming first.
            const zoeUndated = await gtd.collect(page, 'Zoe undated');
            await gtd.clarifyToWaitingFor(page, zoeUndated, { waitingForPersonId: zoe._id });
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            await page.goto('/weekly-review?stage=waitingFor');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Waiting For');

            const focusStage = page.getByTestId('focusStage');
            await expect(focusStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Zoe undated');
            await page.getByTestId('focusKeep').click();
            await expect(focusStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Zoe soon');
            await page.getByTestId('focusKeep').click();
            await expect(focusStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Alice mid');
            await page.getByTestId('focusKeep').click();
            await expect(focusStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Alice later');
        });
    });

    test('clarify stage walks inbox items newest-first (LIFO), matching the inbox page', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-clarify-order-${uniqueStamp()}@example.com`, async (page) => {
            // Each collect is a separate round-trip, so createdTs values are distinct — the older
            // capture lands first and must come up SECOND in the walk.
            await gtd.collect(page, 'Older thought');
            await gtd.collect(page, 'Newer thought');
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            await page.goto('/weekly-review?stage=clarify');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clarify');

            const clarifyStage = page.getByTestId('clarifyStage');
            await expect(clarifyStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Newer thought');
            await clarifyStage.getByRole('button', { name: 'Done', exact: true }).click();
            await page.getByTestId('clarifySaveNext').click();
            await expect(clarifyStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Older thought');
        });
    });

    // Stages are walked in any order, so the timeline marks completion per stage — not "every
    // stage before the current one".
    test('timeline marks a finished stage complete even when the review is back on an earlier one', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-stepper-done-${uniqueStamp()}@example.com`, async (page) => {
            await page.goto('/weekly-review');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clear all inboxes');

            // An empty inbox: entering Clarify finishes it on the spot.
            await page.getByTestId('stageTravelNext').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clarify');
            await page.getByTestId('reviewHeaderStrip').click();
            await reviewStepperStep(page, 'clearInboxes').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clear all inboxes');

            const steps = page.getByTestId('reviewStepper').getByRole('listitem');
            // The steps here are buttons, so the current marker sits on the focusable button.
            await expect(reviewStepperStep(page, 'clearInboxes')).toHaveAttribute('aria-current', 'step');
            await expect(steps.filter({ has: reviewStepperStep(page, 'clearInboxes') })).not.toHaveAttribute('data-complete');
            await expect(steps.filter({ has: reviewStepperStep(page, 'clarify') })).toHaveAttribute('data-complete');
            await expect(steps.filter({ has: reviewStepperStep(page, 'calendar') })).not.toHaveAttribute('data-complete');
        });
    });

    test('header shows full only at review start; the strip everywhere else, with a sticky expand toggle', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-collapse-${uniqueStamp()}@example.com`, async (page) => {
            const first = await gtd.collect(page, 'First action');
            await gtd.clarifyToNextAction(page, first, { expectedBy: dayjs().add(7, 'day').format('YYYY-MM-DD') });
            const second = await gtd.collect(page, 'Second action');
            await gtd.clarifyToNextAction(page, second, { expectedBy: dayjs().add(8, 'day').format('YYYY-MM-DD') });
            const third = await gtd.collect(page, 'Third action');
            await gtd.clarifyToNextAction(page, third, { expectedBy: dayjs().add(9, 'day').format('YYYY-MM-DD') });
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            // Review start (checklist stage): full header with the guidance in full text.
            await page.goto('/weekly-review');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clear all inboxes');
            await expect(page.getByTestId('reviewStepper')).toBeVisible();
            await expect(page.getByText('Empty every capture bucket', { exact: false })).toBeVisible();
            await expect(page.getByTestId('reviewHeaderStrip')).toHaveCount(0);

            // Everything past the start defaults to the strip — even an EMPTY stage's card.
            await page.getByTestId('stageTravelNext').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clarify');
            await expect(page.getByTestId('reviewHeaderStrip')).toBeVisible();
            await expect(page.getByTestId('reviewStepper')).toHaveCount(0);
            // Empty stage: no counter and no bar — a 0% bar would falsely imply work pending.
            // The review-wide mini dots still show (they're what carries overall position).
            await expect(page.getByTestId('reviewStageCounter')).toHaveCount(0);
            await expect(page.getByTestId('reviewHeaderStrip').getByRole('progressbar')).toHaveCount(0);
            await expect(page.getByTestId('stripStageDots')).toHaveAttribute('aria-label', 'Stage 2 of 8');
            // The current stage here is ALSO done (empty queue) — its dot must still carry the
            // "you are here" style, not blend into the completed run.
            const currentDot = page.getByTestId('stripStageDots').locator('span').nth(1);
            await expect(currentDot).toHaveAttribute('data-current');
            await expect(currentDot).toHaveAttribute('data-done');

            // A stage with items: strip with the item counter, no full guidance showing.
            await page.getByTestId('stageTravelNext').click();
            await page.getByTestId('stageTravelNext').click();
            await page.getByTestId('stageTravelNext').click();
            await expect(page.getByTestId('reviewHeaderStrip')).toBeVisible();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');
            await expect(page.getByTestId('reviewStageCounter')).toHaveText('1 of 3');
            // The strip's counter and bar are both STAGE-scoped (the bar is the share walked past), so
            // the "x of y" can't read as a legend for the review-wide bar (full header only).
            // Review-wide position rides in the mini stage dots instead: one dot per stage.
            await expect(page.getByTestId('reviewHeaderStrip').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
            await expect(page.getByTestId('stripStageDots')).toHaveAttribute('aria-label', 'Stage 5 of 8');
            expect(await page.getByTestId('stripStageDots').locator('span').count()).toBe(8);
            await expect(page.getByText('Still the right next step? Mark done, defer, or re-clarify.')).toHaveCount(0);

            // Tapping the strip expands the full header. No action taken yet, so the guidance
            // still gets its one full showing here.
            await page.getByTestId('reviewHeaderStrip').click();
            await expect(page.getByTestId('reviewStepper')).toBeVisible();
            await expect(page.getByTestId('skipStageButton')).toBeVisible();
            await expect(page.getByText('Still the right next step? Mark done, defer, or re-clarify.')).toBeVisible();
            // The clicked strip unmounted — focus lands on its PARTNER toggle, never on the bar
            // primary (which would arm a review decision on the next Space press).
            await expect(page.getByTestId('collapseHeaderButton')).toBeFocused();

            // The expand is STICKY: deciding an item keeps the full header, with the guidance now
            // folded into the ⓘ tooltip (its full showing is once per stage).
            await page.getByTestId('focusKeep').click();
            await expect(page.getByTestId('reviewStageCounter')).toContainText('2 of 3');
            await expect(page.getByTestId('reviewStepper')).toBeVisible();
            await expect(page.getByTestId('reviewHeaderStrip')).toHaveCount(0);
            await expect(page.getByTestId('stageGuidanceInfo')).toBeVisible();
            // The ⓘ actually carries the guidance text — an empty tooltip title would pass a bare
            // visibility check while silently deleting the coaching copy.
            await page.getByTestId('stageGuidanceInfo').hover();
            // Scope to THIS tooltip: the nav button's "Next stage" tooltip from the click above can
            // still be fading out, and a bare getByRole('tooltip') then hits two elements and
            // fails strict mode.
            await expect(page.getByRole('tooltip', { name: /Still the right next step\?/ })).toBeVisible();

            // Sticky across STAGES too: traveling on keeps the expanded header.
            await page.getByTestId('stageTravelNext').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Tickler');
            await expect(page.getByTestId('reviewStepper')).toBeVisible();
            await expect(page.getByTestId('reviewHeaderStrip')).toHaveCount(0);
            await page.getByTestId('stageTravelPrev').click();

            // Collapsing is sticky the other way: the strip holds through a decision AND onto the
            // stage-end card (a collapse control never renders there — nothing to collapse).
            await page.getByTestId('collapseHeaderButton').click();
            await expect(page.getByTestId('reviewHeaderStrip')).toBeVisible();
            await expect(page.getByTestId('reviewHeaderStrip')).toBeFocused();
            await page.getByTestId('focusKeep').click();
            await expect(page.getByTestId('reviewStageCounter')).toContainText('3 of 3');
            await expect(page.getByTestId('reviewHeaderStrip')).toBeVisible();
            await expect(page.getByTestId('reviewHeaderStrip').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '67');
            // A ▶ skip past the last item must move the bar too, not just the text (every other bar
            // assertion sits at cursor 0, where the old decided-only numerator coincides). The end
            // card it lands on takes no ordinal — no "3 of 3" twice. ◀ returns to the last item so
            // the walk finishes with a decision below.
            await page.getByTestId('stageNavForward').click();
            await expect(page.getByTestId('stageEmptyCard')).toBeVisible();
            await expect(page.getByTestId('reviewStageCounter')).toHaveCount(0);
            await expect(page.getByTestId('reviewHeaderStrip').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
            await page.getByTestId('stageNavBack').click();
            await page.getByTestId('focusKeep').click();
            await expect(page.getByTestId('stageEmptyCard')).toBeVisible();
            await expect(page.getByTestId('reviewHeaderStrip')).toBeVisible();
            await expect(page.getByTestId('reviewStepper')).toHaveCount(0);
        });
    });

    test('items that become eligible mid-stage join the walk live: the total grows and the arrival is offered', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-live-append-${uniqueStamp()}@example.com`, async (page) => {
            const first = await gtd.collect(page, 'First thought');
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            await page.goto('/weekly-review?stage=clarify');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clarify');
            const clarifyStage = page.getByTestId('clarifyStage');
            await expect(clarifyStage.getByRole('textbox', { name: 'Title' })).toHaveValue('First thought');
            await expect(page.getByTestId('reviewStageCounter')).toContainText('1 of 1');

            // A capture made WHILE the stage is open joins the walk immediately — the total grows,
            // the current item stays put, and the arrival waits its turn at the end.
            await page.getByTestId('quickCaptureFab').click();
            await page.getByTestId('quickCaptureInput').fill('Fresh arrival');
            await page.getByTestId('quickCaptureInput').press('Enter');
            await page.getByTestId('quickCaptureClose').click();
            await expect(page.getByTestId('reviewStageCounter')).toContainText('1 of 2');
            await expect(clarifyStage.getByRole('textbox', { name: 'Title' })).toHaveValue('First thought');

            await clarifyStage.getByRole('button', { name: 'Done', exact: true }).click();
            await page.getByTestId('clarifySaveNext').click();
            await expect(clarifyStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Fresh arrival');

            await gtd.flush(page);
            const items = await gtd.listItems(page);
            expect(items.find((i) => i._id === first._id)?.status).toBe('done');
        });
    });

    test('pre-celebration sweep: a finished stage that gained items re-offers them before the review ends', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-sweep-${uniqueStamp()}@example.com`, async (page) => {
            await gtd.collect(page, 'Waiting seed');
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            // Visit Waiting For while it is empty, then walk forward to the final sweep.
            await page.goto('/weekly-review?stage=waitingFor');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Waiting For');
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Tickler');
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Someday / Maybe');
            await page.getByTestId('stageContinue').click();

            // Final sweep: clarifying the capture INTO Waiting For plants an unseen item in a
            // stage that was already reviewed.
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Final sweep');
            const sweepStage = page.getByTestId('clarifyStage');
            await expect(sweepStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Waiting seed');
            await sweepStage.getByRole('button', { name: 'Waiting For' }).click();
            await page.getByTestId('clarifySaveNext').click();
            await page.getByTestId('stageContinue').click();

            // Instead of the celebration: the sweep names the stale stage and re-offers it.
            await expect(page.getByTestId('sweepScreen')).toBeVisible();
            await expect(page.getByTestId('sweepStageRow')).toHaveText('Waiting For — 1 new item');
            await page.getByTestId('sweepReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Waiting For');
            await expect(page.getByTestId('reviewStageCounter')).toContainText('1 of 1');
            await expect(page.getByTestId('focusStage').getByRole('textbox', { name: 'Title' })).toHaveValue('Waiting seed');
            await page.getByTestId('focusKeep').click();
            await page.getByTestId('stageContinue').click();

            // Walking forward from the revisit re-runs the completion check — clean now, so the
            // remaining empty stages lead straight into the celebration.
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Tickler');
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Someday / Maybe');
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Final sweep');
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewCelebration')).toBeVisible();
        });
    });

    test('pre-celebration sweep: "Finish anyway" celebrates over the arrivals and deletes the draft', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-sweep-finish-${uniqueStamp()}@example.com`, async (page) => {
            await gtd.collect(page, 'Skipped arrival');
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            // Same shape as the sweep test: plant a waitingFor arrival behind a finished stage.
            await page.goto('/weekly-review?stage=waitingFor');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Waiting For');
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Tickler');
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Someday / Maybe');
            await page.getByTestId('stageContinue').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Final sweep');
            const sweepStage = page.getByTestId('clarifyStage');
            await sweepStage.getByRole('button', { name: 'Waiting For' }).click();
            await page.getByTestId('clarifySaveNext').click();
            await page.getByTestId('stageContinue').click();

            // Finishing anyway is a conscious skip: celebration renders, and the draft is gone —
            // a fresh visit offers Start, not Resume.
            await expect(page.getByTestId('sweepScreen')).toBeVisible();
            await page.getByTestId('sweepFinishButton').click();
            await expect(page.getByTestId('reviewCelebration')).toBeVisible();
            await page.getByTestId('celebrationDone').click();
            await expect(page).toHaveURL(/\/inbox/);
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts
            await page.goto('/weekly-review');
            await expect(page.getByTestId('startReviewButton')).toBeVisible();
            await expect(page.getByTestId('resumeReviewButton')).toHaveCount(0);
            await expect(page.getByTestId('lastCompletedLabel')).toBeVisible();
        });
    });

    test('a mid-reassign item gets a working escape hatch: the pinned bar drops it past a single-item queue', async ({ browser }) => {
        const ts = uniqueStamp();
        const emailA = `wr-blocked-a-${ts}@example.com`;
        const emailB = `wr-blocked-b-${ts}@example.com`;
        // Unlike withOneLoggedInDevice, the two-account helper leaves the server reset to the
        // caller — without it the first pull 409s into the blocking "Full sync required" dialog.
        await resetServerForEmails([emailA, emailB]);
        await withTwoAccountsOnOneDevice(
            browser,
            [emailA, emailB],
            async (page, { secondary }) => {
                // Full sync pass first: registers the fresh device for BOTH accounts before any
                // mutation — collecting before bootstrap completes leaves the op stuck in the queue
                // and the reload lands in the "Full sync required" recovery dialog.
                await gtd.pull(page);
                const moving = await gtd.collect(page, 'Moving away');
                await gtd.clarifyToNextAction(page, moving, {});
                await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

                // Hold the reassign in flight until the test releases it.
                let releaseReassign = () => {};
                const reassignHeld = new Promise<void>((resolve) => {
                    releaseReassign = resolve;
                });
                await page.route('**/sync/reassign*', async (route) => {
                    // Hold only the POST — trapping the CORS preflight OPTIONS wedges the page's
                    // fetch entirely instead of keeping it pending.
                    if (route.request().method() !== 'POST') {
                        await route.continue();
                        return;
                    }
                    await reassignHeld;
                    await route.continue();
                });

                await page.goto('/weekly-review?stage=nextActions');
                await page.getByTestId('startReviewButton').click();
                await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');

                // Owner change in the embedded editor → "Save & next" routes the save to a reassign.
                const focusStage = page.getByTestId('focusStage');
                await expect(focusStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Moving away');
                await openReviewDetailsForm(focusStage);
                await focusStage.getByTestId('accountPicker').click();
                await page.getByRole('option', { name: new RegExp(emailB) }).click();
                await expect(page.getByTestId('focusKeep')).toHaveText('Save & next');
                await page.getByTestId('focusKeep').click();

                // The reassign kickoff closes the editor as a SKIP (never a decision) — the walk
                // steps past the item onto the end card. ◀ returns to it: the editor early-returns
                // its in-flight notice (nothing portaled) and the bar offers exactly one
                // stage-owned Skip, which DROPS the blocked item out of the walk.
                await expect(page.getByTestId('stageEmptyCard')).toContainText('Next Actions — 1 skipped');
                await page.getByTestId('stageNavBack').click();
                await expect(page.getByTestId('focusBlockedSkip')).toBeVisible();
                await expect(page.getByTestId('focusBlockedSkip')).toHaveCount(1);
                await expect(page.getByTestId('focusKeep')).toHaveCount(0);
                await page.getByTestId('focusBlockedSkip').click();
                // Dropped without being counted as reviewed: the empty card says "nothing to
                // review" (stage-named, so it doesn't read as the whole review being done).
                await expect(page.getByTestId('stageEmptyCard')).toBeVisible();
                await expect(page.getByTestId('stageEmptyCard')).toContainText('Next Actions — nothing to review');

                // Release the held reassign; the move completes and its post-flight sync pass
                // lands the item on account B. Deliberately NO explicit gtd.pull here — a
                // concurrent orchestrated pull pivots the active Better Auth session mid-post-
                // flight and makes the reassign's own pull fail its session-match guard.
                const reassignResponse = page.waitForResponse((r) => r.url().includes('/sync/reassign') && r.request().method() === 'POST');
                releaseReassign();
                await reassignResponse;
                // Read the IDB row directly — gtd.listItems is active-account-scoped, and the item
                // now belongs to account B while A stays active.
                await expect
                    .poll(
                        async () =>
                            evaluateWithHarness(
                                page,
                                async (id) => {
                                    const g = (
                                        window as unknown as { __gtd: { db: { get(store: 'items', key: string): Promise<{ userId: string } | undefined> } } }
                                    ).__gtd;
                                    return (await g.db.get('items', id))?.userId;
                                },
                                moving._id,
                            ),
                        { timeout: 15_000 },
                    )
                    .toBe(secondary.userId);
                // serviceWorkers: 'block' — once the PWA's SW controls the page, the routed
                // /sync/reassign request bypasses page.route and the in-flight hold never engages.
            },
            { serviceWorkers: 'block' },
        );
    });

    test('back arrow revisits decisions with one-click undo; text edits flip the primary to "Save & next"', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-undo-${uniqueStamp()}@example.com`, async (page) => {
            // Distinct expectedBy dates pin the walk order: undated same-tier items tie under the
            // Next Actions page comparator and would come up in arbitrary (IDB key) order.
            const first = await gtd.collect(page, 'First action');
            await gtd.clarifyToNextAction(page, first, { expectedBy: dayjs().add(7, 'day').format('YYYY-MM-DD') });
            const second = await gtd.collect(page, 'Second action');
            await gtd.clarifyToNextAction(page, second, { expectedBy: dayjs().add(8, 'day').format('YYYY-MM-DD') });
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            await page.goto('/weekly-review?stage=nextActions');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');

            // ▶ steps past an item (old "Skip for now") and ◀ steps back to it; past the last item
            // the walk ENDS on the stage-end card — it never cycles back to the beginning. The ◀
            // label is the only user-visible signal distinguishing un-skip from decision revisit.
            const focusStage = page.getByTestId('focusStage');
            const titleField = () => focusStage.getByRole('textbox', { name: 'Title' });
            // The ◀ anchors to the LEFT edge of the pinned bar's content slot on every view (live
            // item, stage-end card, revisit card) — its x position must never shift between them.
            const backArrowX = async () => {
                const box = await page.getByTestId('stageNavBack').boundingBox();
                if (!box) throw new Error('expected the back arrow to be laid out');
                return box.x;
            };
            await expect(titleField()).toHaveValue('First action');
            const liveBackX = await backArrowX();
            await page.getByTestId('stageNavForward').click();
            await expect(titleField()).toHaveValue('Second action');
            // The clicked ▶ was remounted with the new item's action row — focus stays on it, so
            // a keyboard user can keep stepping without re-tabbing.
            await expect(page.getByTestId('stageNavForward')).toBeFocused();
            await expect(page.getByTestId('stageNavBack')).toHaveAttribute('aria-label', 'Back to the skipped item');
            await page.getByTestId('stageNavForward').click();
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Next Actions — 2 skipped');
            expect(Math.abs((await backArrowX()) - liveBackX)).toBeLessThanOrEqual(1);
            await page.getByTestId('stageNavBack').click();
            await expect(titleField()).toHaveValue('Second action');
            await page.getByTestId('stageNavBack').click();
            await expect(titleField()).toHaveValue('First action');
            await expect(page.getByTestId('stageNavBack')).toBeDisabled(); // back at the start, nothing decided

            // A text-only edit is acknowledged by the primary ("Save & next") even though the text
            // autosaves — clicking it advances, and the edit lands via the debounce/unmount flush.
            await titleField().fill('First action edited');
            await expect(page.getByTestId('focusKeep')).toHaveText('Save & next');
            await page.getByTestId('focusKeep').click();
            await expect(titleField()).toHaveValue('Second action');
            // With no skip behind the cursor, ◀ now offers decision revisit.
            await expect(page.getByTestId('stageNavBack')).toHaveAttribute('aria-label', 'Revisit previous decision');

            // Escape after the first item's autosave flush must STEP PAST (skip), not register as
            // a decision — the stale flush's onSaved once corrupted the saved marker this way.
            // The end card's "1 skipped" pins that no decision was recorded.
            await page.keyboard.press('Escape');
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Next Actions — 1 skipped');
            await expect(page.getByTestId('reviewStageCounter')).toHaveCount(0);
            await page.getByTestId('stageNavBack').click();
            await expect(titleField()).toHaveValue('Second action');

            // Mark Second done — the stage is exhausted, but ◀ stays reachable from "All reviewed!".
            await page.getByTestId('focusDone').click();
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Next Actions — all reviewed!');
            await page.getByTestId('stageNavBack').click();

            // Revisiting the newest decision: full editor on the done item, with one-click undo.
            const revisit = page.getByTestId('revisitDecisionCard');
            await expect(page.getByTestId('revisitPositionLabel')).toHaveText('Already reviewed · 2 of 2');
            expect(Math.abs((await backArrowX()) - liveBackX)).toBeLessThanOrEqual(1);
            // Entering the revisit view is STAGE-LOCAL state (the wizard never re-renders, and the
            // revisit action row portals another child commit later) — the DOM-observer restore
            // must still land focus on the revisit view's own ◀.
            await expect(page.getByTestId('stageNavBack')).toBeFocused();
            await expect(revisit.getByRole('textbox', { name: 'Title' })).toHaveValue('Second action');
            await page.getByTestId('revisitUndoDecision').click();

            // Undo restores the pre-decision snapshot (done → nextAction) and returns the item to
            // the cursor position of the live queue as the regular editing page.
            await expect(titleField()).toHaveValue('Second action');
            await expect(page.getByTestId('focusKeep')).toBeVisible();
            // Leaving the revisit view via Undo unmounts the clicked button — the live card's
            // primary takes focus (via the transient end-card Continue while the requeue settles).
            await expect(page.getByTestId('focusKeep')).toBeFocused();
            await expect(page.getByTestId('reviewStageCounter')).toContainText('2 of 2');
            // 10s: the restore is an IDB write behind the requeue; a 12-browser machine can hold the
            // page's main thread past the 5s default before the read even runs.
            await expect.poll(async () => (await gtd.listItems(page)).find((i) => i._id === second._id)?.status, { timeout: 10_000 }).toBe('nextAction');

            // The remaining (snapshot-less) decision undoes too: the text-edited item was decided
            // without a write, so undo simply requeues it — at the cursor, ahead of Second.
            await page.getByTestId('stageNavBack').click();
            await expect(page.getByTestId('revisitPositionLabel')).toHaveText('Already reviewed · 1 of 1');
            await page.getByTestId('revisitUndoDecision').click();
            await expect(titleField()).toHaveValue('First action edited');
            await expect(page.getByTestId('reviewStageCounter')).toContainText('1 of 2');

            // Undo + immediate re-decide RESUMES the revisit walk at the same position ("1 of 1")
            // instead of forgetting it and landing on the live queue / stage end.
            await expect(page.getByTestId('focusKeep')).toHaveText('Looks good'); // remount reset the text acknowledgement
            await page.getByTestId('focusKeep').click();
            const revisitAgain = page.getByTestId('revisitDecisionCard');
            await expect(page.getByTestId('revisitPositionLabel')).toHaveText('Already reviewed · 1 of 1');
            await expect(revisitAgain.getByRole('textbox', { name: 'Title' })).toHaveValue('First action edited');
            expect(Math.abs((await backArrowX()) - liveBackX)).toBeLessThanOrEqual(1); // resumed view included

            // The resume must also survive the SAVE-HANDSHAKE decision path: its recordDecision
            // runs from a post-await close whose render closure is stale, so the resumed-item
            // check has to read the LIVE queue (regression guard). Undo again, flip a status chip
            // (structural edit → explicit save), "Save & next" — same "1 of 1" slot again.
            await page.getByTestId('revisitUndoDecision').click();
            await expect(titleField()).toHaveValue('First action edited');
            await focusStage.getByRole('button', { name: 'Someday / Maybe' }).click();
            await expect(page.getByTestId('focusKeep')).toHaveText('Save & next');
            await page.getByTestId('focusKeep').click();
            await expect(page.getByTestId('revisitPositionLabel')).toHaveText('Already reviewed · 1 of 1');
            await expect(revisitAgain.getByRole('textbox', { name: 'Title' })).toHaveValue('First action edited');
            await expect.poll(async () => (await gtd.listItems(page)).find((i) => i._id === first._id)?.status).toBe('somedayMaybe');

            // Manual-fix path continues right here: flip the re-decided item's status chip back —
            // the revisit Save commits in place (the decision stands, nothing is undone) and the
            // post-save close returns to the live queue.
            await expect(page.getByTestId('stageNavBack')).toBeDisabled(); // oldest decision — nowhere further back
            await expect(page.getByTestId('revisitSave')).toBeDisabled(); // nothing edited yet
            await revisitAgain.getByRole('button', { name: 'Next Action' }).click();
            await page.getByTestId('revisitSave').click();
            await expect(titleField()).toHaveValue('Second action');
            await expect(page.getByTestId('reviewStageCounter')).toContainText('2 of 2');
            await expect.poll(async () => (await gtd.listItems(page)).find((i) => i._id === first._id)?.status).toBe('nextAction');

            // ▶ from a revisit walks forward, landing back on the live queue from the newest decision.
            await page.getByTestId('stageNavBack').click();
            await expect(page.getByTestId('revisitDecisionCard')).toBeVisible();
            await page.getByTestId('stageNavForward').click();
            await expect(page.getByTestId('focusStage')).toBeVisible();

            await gtd.flush(page);
            const items = await gtd.listItems(page);
            const firstFinal = items.find((i) => i._id === first._id);
            expect(firstFinal?.title).toBe('First action edited');
            expect(firstFinal?.status).toBe('nextAction');
            expect(items.find((i) => i._id === second._id)?.status).toBe('nextAction');
        });
    });

    test('a clarify-to-routine decision offers no undo — the compound write cannot be snapshot-restored', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-routine-${uniqueStamp()}@example.com`, async (page) => {
            const capture = await gtd.collect(page, 'Water the plants');
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            await page.goto('/weekly-review?stage=clarify');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clarify');

            // Convert the capture into a routine right inside the review's clarify stage.
            const clarifyStage = page.getByTestId('clarifyStage');
            await expect(clarifyStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Water the plants');
            await clarifyStage.getByRole('button', { name: 'Routine' }).click();
            await expect(clarifyStage.getByTestId('itemEditorRoutineFields')).toBeVisible();
            await page.getByTestId('clarifySaveNext').click();
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Inbox clear!');

            // The decision is revisitable but NOT undoable: clarify-to-routine is a compound write
            // (new routine + seeded items + the capture trashed) — a bare snapshot restore would
            // resurrect the capture while leaving the created routine alive as a duplicate. The
            // Undo button stays rendered (disabled) so the bar's buttons never shift position.
            await page.getByTestId('stageNavBack').click();
            await expect(page.getByTestId('revisitPositionLabel')).toHaveText('Already reviewed · 1 of 1');
            await expect(page.getByTestId('revisitUndoDecision')).toBeDisabled();
            // The disabled button still explains itself. Hover its span wrapper (the tooltip's
            // listener target) — the disabled button itself has pointer-events: none, so hovering
            // it directly would fail Playwright's actionability check. Retried as one block: the
            // portaled action row can remount right after the hover, swallowing the mouseenter
            // without ever opening the tooltip.
            await expect(async () => {
                await page.getByTestId('revisitUndoWrapper').hover();
                await expect(page.getByRole('tooltip')).toHaveText('This decision changed more than a snapshot can restore', { timeout: 1500 });
            }).toPass();

            // The routine survives; the capture stayed consumed.
            await gtd.flush(page);
            const routines = await gtd.listRoutines(page);
            expect(routines).toHaveLength(1);
            const [routine] = routines;
            if (!routine) throw new Error('expected the created routine');
            expect(routine.title).toBe('Water the plants');
            // By id, not title — the routine immediately seeds a same-titled nextAction item.
            const items = await gtd.listItems(page);
            expect(items.find((i) => i._id === capture._id)?.status).toBe('trash');
        });
    });

    test('timeline stepper: free jumps sync the URL, revisits offer undecided + new items, inline edit saves', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-timeline-${uniqueStamp()}@example.com`, async (page) => {
            // Distinct expectedBy dates pin the walk order: undated same-tier items tie under the
            // Next Actions page comparator and would come up in arbitrary (IDB key) order.
            const first = await gtd.collect(page, 'First action');
            await gtd.clarifyToNextAction(page, first, { expectedBy: dayjs().add(7, 'day').format('YYYY-MM-DD') });
            const second = await gtd.collect(page, 'Second action');
            await gtd.clarifyToNextAction(page, second, { expectedBy: dayjs().add(8, 'day').format('YYYY-MM-DD') });
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            await page.goto('/weekly-review');
            await page.getByTestId('startReviewButton').click();

            // Free forward jump straight to Next Actions — no skip marks, URL follows.
            await reviewStepperStep(page, 'nextActions').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');
            await expect(page).toHaveURL(/stage=nextActions/);

            // Decide the first item untouched; the second gets an INLINE structural edit — the
            // status chip flips the primary from "Looks good" to "Save & next", which commits.
            const focusStage = page.getByTestId('focusStage');
            await expect(focusStage.getByRole('textbox', { name: 'Title' })).toHaveValue('First action');
            await page.getByTestId('focusKeep').click();
            await expect(focusStage.getByRole('textbox', { name: 'Title' })).toHaveValue('Second action');
            await focusStage.getByRole('button', { name: 'Someday / Maybe' }).click();
            await expect(page.getByTestId('focusKeep')).toHaveText('Save & next');
            // A structural edit must not vanish on a stage jump — the travel arrows lock while
            // the editor is dirty (the router-based unsaved-changes guard can never see this
            // state change, so an enabled arrow would silently drop the edit).
            await expect(page.getByTestId('stageTravelNext')).toBeDisabled();
            await expect(page.getByTestId('stageTravelPrev')).toBeDisabled();
            await page.getByTestId('focusKeep').click();
            await expect(page.getByTestId('stageEmptyCard')).toBeVisible();
            // The lock releases once the save committed and the editor unmounted.
            await expect(page.getByTestId('stageTravelNext')).toBeEnabled();

            // Capture a fresh thought from another stage, then revisit Clarify via the timeline:
            // the revisit queue holds exactly the new undecided item. Past the review start the
            // timeline lives behind the strip — expand once; the expand is sticky from here on.
            await page.getByTestId('reviewHeaderStrip').click();
            await reviewStepperStep(page, 'somedayMaybe').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Someday / Maybe');
            await page.getByTestId('quickCaptureFab').click();
            await page.getByTestId('quickCaptureInput').fill('Mid-jump thought');
            await page.getByTestId('quickCaptureInput').press('Enter');
            await page.getByTestId('quickCaptureClose').click();
            await reviewStepperStep(page, 'clarify').click();
            await expect(page.getByTestId('reviewStageCounter')).toContainText('1 of 1');
            await expect(page.getByTestId('clarifyStage').getByRole('textbox', { name: 'Title' })).toHaveValue('Mid-jump thought');

            // Back to Next Actions: both items were decided this review — nothing re-offers.
            await reviewStepperStep(page, 'nextActions').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');
            await expect(page.getByTestId('stageEmptyCard')).toBeVisible();
            // Expanded header on the end card: the stage position only, no item ordinal.
            await expect(page.getByTestId('reviewStageCounter')).toHaveText('Stage 5 of 8');

            await gtd.flush(page);
            const items = await gtd.listItems(page);
            expect(items.find((i) => i._id === second._id)?.status).toBe('somedayMaybe');
        });
    });

    // The review mirrors its stage into ?stage and follows ?stage for back/forward. The router commits
    // a navigation some renders after it is asked for; the review used to read the URL it had not
    // yet moved as the user going back, undo the jump, and count the next press from there — two
    // presses 20 ms apart moved one stage.
    test('presses of "next stage" faster than the URL follows each move one stage', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-fast-travel-${uniqueStamp()}@example.com`, async (page) => {
            await page.goto('/weekly-review');
            await page.getByTestId('startReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Clear all inboxes');

            // One frame apart, inside the page: the review has rendered the first jump, the URL has not followed.
            const pressOneFrameApart = (testIds: string[]) =>
                page.evaluate(async (presses) => {
                    for (const testId of presses) {
                        // Looked up at each press: every stage mounts its own action bar.
                        document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.click();
                        await new Promise((resolve) => requestAnimationFrame(resolve));
                    }
                }, testIds);

            await pressOneFrameApart(['stageTravelNext', 'stageTravelNext']);
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Calendar');
            await expect(page).toHaveURL(/stage=calendar/);

            // Forward two and back one: the URL ends where the review is, not on a stage passed through.
            await pressOneFrameApart(['stageTravelNext', 'stageTravelNext', 'stageTravelPrev']);
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Waiting For');
            await expect(page).toHaveURL(/stage=waitingFor/);
            // Nothing moves it afterwards: a late navigation must not drag the review along.
            await page.waitForTimeout(300);
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Waiting For');
            await expect(page).toHaveURL(/stage=waitingFor/);
        });
    });

    test('calendar routines review ONCE as a routine card; pause/undo work; exceptions and nextAction routine items carry a banner', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-routines-${uniqueStamp()}@example.com`, async (page) => {
            // Two calendar routines: a DAILY 06:00 one (always the earliest occurrence, so its card
            // leads the walk deterministically) and a weekly Thursday one.
            const gymRoutine = await gtd.createRoutine(page, {
                title: 'Morning gym',
                routineType: 'calendar',
                rrule: 'FREQ=DAILY',
                startDate: dayjs().format('YYYY-MM-DD'),
                calendarItemTemplate: { timeOfDay: '06:00', duration: 30 },
                template: {},
                active: true,
            });
            await gtd.generateCalendarItemsToHorizon(page, gymRoutine._id);
            const poolRoutine = await gtd.createRoutine(page, {
                title: 'Pool with Elena',
                routineType: 'calendar',
                rrule: 'FREQ=WEEKLY;BYDAY=TH',
                startDate: dayjs().format('YYYY-MM-DD'),
                calendarItemTemplate: { timeOfDay: '18:00', duration: 60 },
                template: { notes: 'Bring a towel — see [pool hours](https://example.com/pool)' },
                active: true,
            });
            await gtd.generateCalendarItemsToHorizon(page, poolRoutine._id);
            // A DAILY nextAction routine materializes its single open item due today — so it lands
            // in the Next Actions stage (not the tickler) regardless of what weekday the run hits.
            await gtd.createRoutine(page, { title: 'Water plants', routineType: 'nextAction', rrule: 'FREQ=DAILY', template: {}, active: true });
            await gtd.materializePendingNextActionRoutines(page);
            // Mark the SECOND pool occurrence as a modified exception — it must review as its own card.
            const poolOccurrences = (await gtd.listItems(page))
                .filter((item) => item.routineId === poolRoutine._id)
                .sort((a, b) => (a.timeStart ?? '').localeCompare(b.timeStart ?? ''));
            const exception = poolOccurrences[1];
            if (!exception) throw new Error('expected at least two generated pool occurrences');
            // No `itemId` on the exception — the production shape: the inbound GCal refresh
            // rewrites exception records without it, so the review must match by occurrence.
            await gtd.updateRoutine(page, {
                ...poolRoutine,
                routineExceptions: [{ date: (exception.timeStart ?? '').slice(0, 10), type: 'modified', newTimeStart: exception.timeStart }],
            });
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            await page.goto('/weekly-review');
            await page.getByTestId('startReviewButton').click();
            // Travel arrows are free jumps — go straight to the calendar stage.
            await page.getByTestId('stageTravelNext').click();
            await page.getByTestId('stageTravelNext').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Calendar');

            // Each series is ONE entry (plus the exception): "1 of 3", not one per occurrence.
            await expect(page.getByTestId('reviewStageCounter')).toContainText('1 of 3');
            const routineCard = page.getByTestId('routineReviewCard');
            // The routine card is the SAME review editor a one-off calendar entry gets, opened on the
            // series' first undone occurrence — the routine distinction lives in the banner.
            const cardTitle = routineCard.getByRole('textbox', { name: 'Title' });
            await expect(cardTitle).toHaveValue('Morning gym');
            await openReviewDetailsForm(routineCard);
            await expect(routineCard.getByLabel('Start time', { exact: true })).toHaveValue('06:00');
            await expect(routineCard.getByTestId('reviewRoutineBanner')).toContainText('Routine · Every day at 06:00');

            // Full routine actions, destructive branch: pause-confirm trashes the series' items
            // and decides the entry irreversibly.
            await page.getByTestId('routineCardPause').click();
            await page.getByTestId('pauseRoutineConfirm').click();
            // Pausing makes the gym entry ineligible, and the reconcile may drop it before the
            // decision lands: the decision must still be the gym's, never the Pool card's.
            await expect(cardTitle).toHaveValue('Pool with Elena');
            await expect(page.getByTestId('reviewStageCounter')).toContainText('2 of 3');

            // The weekly routine's card: its first open occurrence's time, the schedule and the
            // series tail in the banner (the exception counts apart), the occurrence's notes.
            await openReviewDetailsForm(routineCard);
            await expect(routineCard.getByLabel('Start time', { exact: true })).toHaveValue('18:00');
            await expect(routineCard.getByTestId('reviewRoutineBanner')).toContainText('Every Thu at 18:00');
            await expect(routineCard.getByTestId('reviewRoutineBanner')).toContainText(`${poolOccurrences.length - 2} more after this one`);
            await expect(routineCard.getByTestId('pageNotesPreview')).toContainText('Bring a towel');
            // Notes links on the review card open in a new tab (shared MarkdownPreview contract).
            await expect(routineCard.getByTestId('pageNotesPreview').getByRole('link', { name: 'pool hours' })).toHaveAttribute('target', '_blank');
            // Edit opens the routine editor inside the card with its title focused; the first
            // Escape leaves the title, the second closes the editor without deciding.
            await page.getByTestId('routineCardEdit').click();
            await expect(routineCard.getByTestId('routineEditorSaveButton')).toBeVisible();
            const routineTitle = routineCard.getByRole('textbox', { name: 'Title' });
            await expect(routineTitle).toBeFocused();
            await page.keyboard.press('Escape');
            await expect(routineTitle).not.toBeFocused();
            await expect(routineCard.getByTestId('routineEditorSaveButton')).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(page.getByTestId('routineEditorSaveButton')).toHaveCount(0);

            // "Looks good" decides the series; next up is the exception — its OWN editor card,
            // labeled as an exception to the routine.
            await page.getByTestId('routineCardLooksGood').click();
            await expect(page.getByTestId('reviewRoutineExceptionBanner')).toContainText('Exception to routine');

            // ◀ revisits the routine decision as a read-only summary; Undo (a bare requeue —
            // "Looks good" wrote nothing) makes the routine card the live entry again.
            await page.getByTestId('stageNavBack').click();
            const revisitCard = page.getByTestId('revisitDecisionCard');
            await expect(revisitCard).toContainText('Pool with Elena');
            await expect(revisitCard).toContainText('Every Thu at 18:00');
            await page.getByTestId('revisitUndoDecision').click();
            await expect(cardTitle).toHaveValue('Pool with Elena');
            // Re-deciding the undone entry RESUMES the revisit walk at the same position (by
            // design) — ▶ returns to the live queue, where the exception is the current entry.
            await page.getByTestId('routineCardLooksGood').click();
            await expect(page.getByTestId('revisitDecisionCard')).toContainText('Pool with Elena');
            await page.getByTestId('stageNavForward').click();
            await expect(page.getByTestId('reviewRoutineExceptionBanner')).toBeVisible();
            await page.getByTestId('focusKeep').click();
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Calendar — all reviewed!');

            // Next Actions: the routine-generated item reviews individually, with the routine banner.
            await page.getByTestId('stageTravelNext').click();
            await page.getByTestId('stageTravelNext').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Next Actions');
            await expect(page.getByTestId('focusStage').getByRole('textbox', { name: 'Title' })).toHaveValue('Water plants');
            await expect(page.getByTestId('reviewRoutineBanner')).toContainText('Routine · Every day');

            // The pause really landed: every gym occurrence is trashed.
            await gtd.flush(page);
            const gymItems = (await gtd.listItems(page)).filter((item) => item.routineId === gymRoutine._id);
            expect(gymItems.length).toBeGreaterThan(0);
            for (const item of gymItems) {
                expect(item.status).toBe('trash');
            }
        });
    });

    test('calendar stage: Done holds one screen slot, directly left of "Looks good", on routine and one-off cards alike', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-cal-done-slot-${uniqueStamp()}@example.com`, async (page) => {
            const routine = await gtd.createRoutine(page, {
                title: 'Morning gym',
                routineType: 'calendar',
                rrule: 'FREQ=DAILY',
                startDate: dayjs().format('YYYY-MM-DD'),
                calendarItemTemplate: { timeOfDay: '06:00', duration: 30 },
                template: {},
                active: true,
            });
            await gtd.generateCalendarItemsToHorizon(page, routine._id);
            const start = dayjs().add(2, 'day').hour(14).minute(0).second(0).millisecond(0);
            const oneOff = await gtd.collect(page, 'Dentist');
            await gtd.clarifyToCalendar(page, oneOff, {
                timeStart: start.format('YYYY-MM-DDTHH:mm:ss'),
                timeEnd: start.add(1, 'hour').format('YYYY-MM-DDTHH:mm:ss'),
            });
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            await page.goto('/weekly-review');
            await page.getByTestId('startReviewButton').click();
            await page.getByTestId('stageTravelNext').click();
            await page.getByTestId('stageTravelNext').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Calendar');
            await expect(page.getByTestId('reviewStageCounter')).toContainText('1 of 2');

            // Walk both entries whatever their order, measuring each card kind's Done button.
            const firstSlot = await measureCalendarDoneSlot(page);
            await page.getByTestId(firstSlot.isRoutineCard ? 'routineCardLooksGood' : 'focusKeep').click();
            await expect(page.getByTestId('reviewStageCounter')).toContainText('2 of 2');
            const secondSlot = await measureCalendarDoneSlot(page);
            expect(secondSlot.isRoutineCard).not.toBe(firstSlot.isRoutineCard);

            for (const slot of [firstSlot, secondSlot]) {
                // Nothing wedged between Done and "Looks good" (Pause/Edit sit further left).
                expect(slot.gapToKeep).toBeGreaterThanOrEqual(0);
                expect(slot.gapToKeep).toBeLessThan(12);
            }
            // Done's right edge is the anchored one — labels differ in width, the slot does not.
            expect(Math.abs(firstSlot.doneRight - secondSlot.doneRight)).toBeLessThan(1);
        });
    });

    test('the routine card completes the occurrence it shows — the first undone one, overdue included — then moves to the next overdue one', async ({
        browser,
    }) => {
        await withOneLoggedInDevice(browser, `wr-routine-done-${uniqueStamp()}@example.com`, async (page) => {
            const routine = await gtd.createRoutine(page, {
                title: 'Update Microsoft Keys',
                routineType: 'calendar',
                rrule: 'FREQ=WEEKLY;BYDAY=SU',
                startDate: dayjs().format('YYYY-MM-DD'),
                calendarItemTemplate: { timeOfDay: '12:00', duration: 60 },
                template: {},
                active: true,
            });
            await gtd.generateCalendarItemsToHorizon(page, routine._id);
            // Age the whole series into the past but leave it OPEN — the user's reported state.
            const seeded = (await gtd.listItems(page)).filter((item) => item.routineId === routine._id && item.status === 'calendar');
            expect(seeded.length).toBeGreaterThan(0);
            for (const [index, item] of seeded.entries()) {
                const start = dayjs()
                    .subtract(seeded.length - index, 'day')
                    .hour(12)
                    .minute(0)
                    .second(0)
                    .millisecond(0);
                await gtd.updateItem(page, {
                    ...item,
                    timeStart: start.format('YYYY-MM-DDTHH:mm:ss'),
                    timeEnd: start.add(1, 'hour').format('YYYY-MM-DDTHH:mm:ss'),
                });
            }
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            await page.goto('/weekly-review');
            await page.getByTestId('startReviewButton').click();
            await page.getByTestId('stageTravelNext').click();
            await page.getByTestId('stageTravelNext').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Calendar');

            // The card's editor opens on the EARLIEST aged occurrence — the one the stage sorted it by.
            const [earliest] = seeded;
            if (!earliest) throw new Error('expected an aged earliest occurrence');
            const routineCard = page.getByTestId('routineReviewCard');
            await openReviewDetailsForm(routineCard);
            await expect(routineCard.getByRole('textbox', { name: 'Date', exact: true })).toHaveValue(
                dayjs().subtract(seeded.length, 'day').format('YYYY-MM-DD'),
            );

            // Same "Done" a one-off calendar card offers — but other occurrences are overdue too, so it
            // first asks about them. "Only this one" completes THAT occurrence and writes no undo (it
            // advances the series).
            await expect(page.getByTestId('routineCardDone')).toHaveText('Done');
            await page.getByTestId('routineCardDone').click();
            await page.getByTestId('overdueOccurrencesThisOne').click();
            // The entry is not decided while overdue occurrences remain: the card moves on to the next
            // one (its editor remounts on the read-only summary, so wait for the move, then reopen the form).
            expect(seeded.length).toBeGreaterThan(2);
            await expect(routineCard.getByTestId('reviewRoutineBanner')).toContainText(`${seeded.length - 2} more overdue`);
            await openReviewDetailsForm(routineCard);
            await expect(routineCard.getByRole('textbox', { name: 'Date', exact: true })).toHaveValue(
                dayjs()
                    .subtract(seeded.length - 1, 'day')
                    .format('YYYY-MM-DD'),
            );
            await gtd.flush(page);
            const after = await gtd.listItems(page);
            expect(after.find((item) => item._id === earliest._id)?.status).toBe('done');
            // Only the shown occurrence — the more recent overdue ones stay open.
            expect(after.filter((item) => item.routineId === routine._id && item.status === 'done')).toHaveLength(1);
        });
    });

    test("the routine card shows today's ended occurrence, not tomorrow's, and Done completes it without the future-day prompt", async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-routine-done-today-${uniqueStamp()}@example.com`, async (page) => {
            const { routine, endedToday, tomorrow } = await seedDailyRoutineEndedToday(page, 'Yuval <> Gilad - Daily');

            await openCalendarStage(page);
            const routineCard = page.getByTestId('routineReviewCard');
            await openReviewDetailsForm(routineCard);
            await expect(routineCard.getByRole('textbox', { name: 'Date', exact: true })).toHaveValue(dayjs().format('YYYY-MM-DD'));

            await page.getByTestId('routineCardDone').click();
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Calendar — all reviewed!');
            // No "Mark a future event done?" — the shown occurrence is today's.
            await expect(page.getByTestId('futureDoneConfirmDialog')).toHaveCount(0);
            await gtd.flush(page);
            const after = await gtd.listItems(page);
            expect(after.find((item) => item._id === endedToday._id)?.status).toBe('done');
            expect(after.find((item) => item._id === tomorrow._id)?.status).toBe('calendar');
            expect(after.filter((item) => item.routineId === routine._id && item.status === 'done')).toHaveLength(1);
        });
    });

    test('revisiting a recurring event reopens its full editor on the decided occurrence, and the header counter follows ◀ / ▶', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-routine-revisit-${uniqueStamp()}@example.com`, async (page) => {
            const { endedToday } = await seedDailyRoutineEndedToday(page, 'Water the garden');
            // A one-off later today sorts after the routine's ended occurrence, so the walk is routine → one-off.
            const oneOffStart = dayjs().endOf('day').subtract(30, 'minute');
            const inbox = await gtd.collect(page, 'Dentist');
            await gtd.clarifyToCalendar(page, inbox, {
                timeStart: oneOffStart.format('YYYY-MM-DDTHH:mm:ss'),
                timeEnd: oneOffStart.add(15, 'minute').format('YYYY-MM-DDTHH:mm:ss'),
            });
            await gtd.flush(page); // never navigate mid-flush — see CLAUDE.md § E2E

            await openCalendarStage(page);
            const counter = page.getByTestId('reviewStageCounter');
            await expect(page.getByTestId('routineReviewCard')).toBeVisible();
            await page.getByTestId('routineCardDone').click();
            await expect(page.getByTestId('focusStage').getByRole('textbox', { name: 'Title' })).toHaveValue('Dentist');
            await page.getByTestId('focusKeep').click();
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Calendar — all reviewed!');

            // ◀ walks back through the decisions; the header counter names the card on screen.
            await page.getByTestId('stageNavBack').click();
            const revisit = page.getByTestId('revisitDecisionCard');
            await expect(revisit.getByRole('textbox', { name: 'Title' })).toHaveValue('Dentist');
            await expect(counter).toHaveText('2 of 2');
            await page.getByTestId('stageNavBack').click();
            await expect(counter).toHaveText('1 of 2');

            // The recurring event looks like its live card: routine banner + the full editor, on
            // the very occurrence Done completed (today's), not the next open one.
            await expect(revisit.getByTestId('reviewRoutineBanner')).toBeVisible();
            await expect(revisit.getByRole('textbox', { name: 'Title' })).toHaveValue('Water the garden');
            // A done row shows its pre-completion slot under "Before it was done".
            await expect(revisit.getByRole('region', { name: 'Before it was done' })).toContainText(
                formatDisplayDate(dayjs(endedToday.timeStart), 'ddd, MMM D'),
            );
            await expect(revisit.getByRole('button', { name: 'Done', exact: true })).toHaveAttribute('aria-pressed', 'true');

            // Done advanced the series — no undo, and the disabled button says why.
            await expect(page.getByTestId('revisitUndoDecision')).toBeDisabled();
            // toPass: the portaled action row can remount right after the hover (see the clarify-to-routine test).
            await expect(async () => {
                await page.getByTestId('revisitUndoWrapper').hover();
                await expect(page.getByRole('tooltip')).toHaveText('Completing, pausing or editing a recurring event can’t be undone from the review', {
                    timeout: 1500,
                });
            }).toPass();

            await page.getByTestId('stageNavForward').click();
            await expect(counter).toHaveText('2 of 2');
        });
    });

    test('leaving a stage mid-revisit and coming back lands on the live queue, not the old decision', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-revisit-stage-return-${uniqueStamp()}@example.com`, async (page) => {
            await seedDailyRoutineEndedToday(page, 'Stretch');

            await openCalendarStage(page);
            await page.getByTestId('routineCardLooksGood').click();
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Calendar — all reviewed!');
            await page.getByTestId('stageNavBack').click();
            await expect(page.getByTestId('revisitDecisionCard')).toBeVisible();

            await page.getByTestId('stageTravelNext').click();
            await expect(page.getByTestId('reviewStageTitle')).not.toHaveText('Calendar');
            await page.getByTestId('stageTravelPrev').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Calendar');
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Calendar — all reviewed!');
            await expect(page.getByTestId('revisitDecisionCard')).toHaveCount(0);
        });
    });

    test('a "Looks good" recurring event revisits on the occurrence it showed; moving it there does not re-offer it', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-routine-revisit-move-${uniqueStamp()}@example.com`, async (page) => {
            const { routine, endedToday } = await seedDailyRoutineEndedToday(page, 'Journal');

            await openCalendarStage(page);
            await page.getByTestId('routineCardLooksGood').click();
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Calendar — all reviewed!');
            // Leave and re-enter the stage first: entry clears the per-visit exclusions the
            // decision set, so only the revisit save itself can keep the moved occurrence out.
            await page.getByTestId('stageTravelNext').click();
            await expect(page.getByTestId('reviewStageTitle')).not.toHaveText('Calendar');
            await page.getByTestId('stageTravelPrev').click();
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Calendar — all reviewed!');
            await page.getByTestId('stageNavBack').click();

            // Same occurrence the live card showed (today's ended one), still open — so the Date field is there.
            const revisit = page.getByTestId('revisitDecisionCard');
            await expect(revisit.getByTestId('reviewRoutineBanner')).toBeVisible();
            await openReviewDetailsForm(revisit);
            await expect(revisit.getByRole('textbox', { name: 'Date', exact: true })).toHaveValue(dayjs(endedToday.timeStart).format('YYYY-MM-DD'));
            await expect(page.getByTestId('revisitUndoDecision')).toBeEnabled(); // "Looks good" is a bare requeue

            // Moving it makes it a routine exception — its own calendar entry — which must not re-join the walk.
            await revisit.getByLabel('Start time', { exact: true }).fill('16:00');
            await revisit.getByLabel('End time', { exact: true }).fill('16:15');
            await page.getByTestId('revisitSave').click();
            await expect.poll(async () => (await gtd.listRoutines(page)).find((r) => r._id === routine._id)?.routineExceptions?.length ?? 0).toBeGreaterThan(0);
            // The revisit Save closes back to the live queue — still the stage end, nothing appended.
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Calendar — all reviewed!');
            await expect(page.getByTestId('reviewStageCounter')).toHaveCount(0);
        });
    });

    test('moving the shown occurrence in the routine card saves an exception and does not re-offer it', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-routine-move-${uniqueStamp()}@example.com`, async (page) => {
            const { routine, endedToday } = await seedDailyRoutineEndedToday(page, 'Morning sync');

            await openCalendarStage(page);
            const routineCard = page.getByTestId('routineReviewCard');
            await openReviewDetailsForm(routineCard);
            await routineCard.getByLabel('Start time', { exact: true }).fill('16:00');
            await routineCard.getByLabel('End time', { exact: true }).fill('16:15');
            await expect(page.getByTestId('routineCardLooksGood')).toHaveText('Save & next');
            await page.getByTestId('routineCardLooksGood').click();

            // The series is decided and the now-exception occurrence never comes back as its own card.
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Calendar — all reviewed!');
            await expect(page.getByTestId('reviewStageCounter')).toHaveCount(0);
            await gtd.flush(page);
            const moved = (await gtd.listItems(page)).find((item) => item._id === endedToday._id);
            if (!moved?.timeStart) throw new Error('expected the moved occurrence with a start');
            // The editor stores the moved start as a UTC instant — compare it on the local wall clock.
            expect(dayjs(moved.timeStart).format('YYYY-MM-DD HH:mm')).toBe(`${dayjs().format('YYYY-MM-DD')} 16:00`);
            const exceptions = (await gtd.listRoutines(page)).find((r) => r._id === routine._id)?.routineExceptions ?? [];
            expect(exceptions.some((exception) => exception.type === 'modified')).toBe(true);
        });
    });

    test('typing in the routine card never autosaves an exception out from under it; Save & next commits it once', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-routine-text-${uniqueStamp()}@example.com`, async (page) => {
            // ONE open occurrence: an exception born mid-card would leave the routine entry with
            // nothing collapsed and the reconcile would swap the card out while the user types.
            const routine = await gtd.createRoutine(page, {
                title: 'Quarterly planning',
                routineType: 'calendar',
                rrule: 'FREQ=DAILY;COUNT=1',
                startDate: dayjs().format('YYYY-MM-DD'),
                calendarItemTemplate: { timeOfDay: '12:00', duration: 60 },
                template: {},
                active: true,
            });
            await gtd.generateCalendarItemsToHorizon(page, routine._id);
            await gtd.flush(page); // never navigate mid-flush — see CLAUDE.md § E2E

            await openCalendarStage(page);
            const routineCard = page.getByTestId('routineReviewCard');
            await routineCard.getByRole('textbox', { name: 'Title' }).fill('Quarterly planning — bring numbers');
            // Well past the text-autosave debounce: nothing may have been written yet.
            await page.waitForTimeout(1500);
            const routineAfterTyping = (await gtd.listRoutines(page)).find((r) => r._id === routine._id);
            expect(routineAfterTyping?.routineExceptions ?? []).toEqual([]);
            await expect(routineCard).toBeVisible();
            await expect(page.getByTestId('reviewStageCounter')).toContainText('1 of 1');
            // An unsaved occurrence edit locks the series actions that would rewrite it.
            await expect(page.getByTestId('routineCardEdit')).toBeDisabled();
            await expect(page.getByTestId('routineCardPause')).toBeDisabled();

            await page.getByTestId('routineCardLooksGood').click();
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Calendar — all reviewed!');
            await expect(page.getByTestId('reviewStageCounter')).toHaveCount(0);
            await gtd.flush(page);
            const titles = (await gtd.listItems(page)).filter((item) => item.routineId === routine._id).map((item) => item.title);
            expect(titles).toEqual(['Quarterly planning — bring numbers']);
        });
    });

    test('a draft persisted with raw occurrence ids resumes into the collapsed walk', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `wr-normalize-${uniqueStamp()}@example.com`, async (page) => {
            const routine = await gtd.createRoutine(page, {
                title: 'Standup',
                routineType: 'calendar',
                rrule: 'FREQ=DAILY',
                startDate: dayjs().format('YYYY-MM-DD'),
                calendarItemTemplate: { timeOfDay: '06:00', duration: 15 },
                template: {},
                active: true,
            });
            await gtd.generateCalendarItemsToHorizon(page, routine._id);
            const occurrenceIds = (await gtd.listItems(page))
                .filter((item) => item.routineId === routine._id)
                .sort((a, b) => (a.timeStart ?? '').localeCompare(b.timeStart ?? ''))
                .map((item) => item._id);
            const [decidedId, ...pendingIds] = occurrenceIds;
            if (!decidedId || pendingIds.length === 0) throw new Error('expected multiple generated occurrences');
            await gtd.flush(page); // never navigate mid-flush — see clarify-to-routine.spec.ts

            // Seed the draft a pre-collapse build (or a stale-routine sync window) would have
            // written: the calendar stage mid-walk over RAW occurrence ids, one already decided.
            await page.evaluate(
                async ({ userId, pending, decidedId: decided }) => {
                    const openRequest = indexedDB.open('gtd-app');
                    const db = await new Promise<IDBDatabase>((resolve, reject) => {
                        openRequest.onsuccess = () => resolve(openRequest.result);
                        openRequest.onerror = () => reject(openRequest.error);
                    });
                    const draft = {
                        key: `weeklyReview:${userId}`,
                        kind: 'weeklyReview',
                        userId,
                        updatedTs: new Date().toISOString(),
                        flow: {
                            stageIndex: 2,
                            stageId: 'calendar',
                            tickedInboxIds: [],
                            queues: { calendar: { pending, cursor: 0, decisions: [{ itemId: decided }] } },
                            skippedStageIds: [],
                            startedTs: new Date().toISOString(),
                        },
                    };
                    await new Promise<void>((resolve, reject) => {
                        const tx = db.transaction('drafts', 'readwrite');
                        tx.objectStore('drafts').put(draft);
                        tx.oncomplete = () => resolve();
                        tx.onerror = () => reject(tx.error);
                    });
                    db.close();
                },
                { userId: routine.userId, pending: pendingIds, decidedId },
            );

            await page.goto('/weekly-review');
            await page.getByTestId('resumeReviewButton').click();
            await expect(page.getByTestId('reviewStageTitle')).toHaveText('Calendar');
            // Every raw id folded onto ONE routine entry, which the raw decision already covers —
            // the stage resumes complete instead of re-walking dozens of occurrences.
            await expect(page.getByTestId('stageEmptyCard')).toContainText('Calendar — all reviewed!');
            // The end card takes no item ordinal; the full bar shows the stage walked.
            await expect(page.getByTestId('reviewStageCounter')).toHaveCount(0);
            await expect(page.getByTestId('reviewHeaderStrip').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
        });
    });
});

/**
 * A daily calendar routine whose occurrence today has already ENDED (overdue) with the next one
 * tomorrow — the reported state where Done completed tomorrow's meeting instead of today's.
 */
async function seedDailyRoutineEndedToday(page: Page, title: string) {
    const routine = await gtd.createRoutine(page, {
        title,
        routineType: 'calendar',
        rrule: 'FREQ=DAILY',
        startDate: dayjs().format('YYYY-MM-DD'),
        calendarItemTemplate: { timeOfDay: '12:00', duration: 15 },
        template: {},
        active: true,
    });
    await gtd.generateCalendarItemsToHorizon(page, routine._id);
    const occurrences = (await gtd.listItems(page))
        .filter((item) => item.routineId === routine._id && item.status === 'calendar')
        .sort((a, b) => (a.timeStart ?? '').localeCompare(b.timeStart ?? ''));
    const [first, tomorrow] = occurrences;
    if (!first || !tomorrow) throw new Error('expected today and tomorrow occurrences');
    // Today's slot pinned into the past regardless of the clock the run starts at: a zero-length
    // slot at midnight has ended at any time of day.
    const endedStart = dayjs().startOf('day').format('YYYY-MM-DDTHH:mm:ss');
    const endedToday = { ...first, timeStart: endedStart, timeEnd: endedStart };
    await gtd.updateItem(page, endedToday);
    await gtd.flush(page); // never navigate mid-flush — see CLAUDE.md § E2E
    return { routine, endedToday, tomorrow };
}

/** One timeline step, keyed by its stage id — a reorder or a new stage never retargets it. */
function reviewStepperStep(page: Page, stageId: ReviewStageId) {
    return page.getByTestId('reviewStepperStep').and(page.locator(`[data-step-key="${stageId}"]`));
}

async function openCalendarStage(page: Page) {
    await page.goto('/weekly-review');
    await page.getByTestId('startReviewButton').click();
    await page.getByTestId('stageTravelNext').click();
    await page.getByTestId('stageTravelNext').click();
    await expect(page.getByTestId('reviewStageTitle')).toHaveText('Calendar');
}

/** Geometry of the calendar stage's Done button relative to the "Looks good" primary, for whichever card kind is current. */
async function measureCalendarDoneSlot(page: Page) {
    const isRoutineCard = await page.getByTestId('routineReviewCard').isVisible();
    const done = await page.getByTestId(isRoutineCard ? 'routineCardDone' : 'focusDone').boundingBox();
    const keep = await page.getByTestId(isRoutineCard ? 'routineCardLooksGood' : 'focusKeep').boundingBox();
    if (!done || !keep) {
        throw new Error('expected Done and "Looks good" in the pinned bar');
    }
    return { isRoutineCard, doneRight: done.x + done.width, gapToKeep: keep.x - (done.x + done.width) };
}
