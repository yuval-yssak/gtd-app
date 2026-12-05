import { expect, type Page, test } from '@playwright/test';
import dayjs from 'dayjs';
import { withOneLoggedInDevice } from './helpers/context';
import { gtd } from './helpers/gtd';
import { uniqueStamp } from './helpers/uniqueStamp';

// Switching an existing calendar event between timed and all-day in the app, and the yearly
// month/day picker. The Google leg (patch bodies, series updates) is covered by the api-server
// pushback tests and the real-Google sync-audit; here we pin what the app writes locally and what
// reaches the server.

async function openItemPage(page: Page, itemId: string) {
    await gtd.flush(page); // never navigate mid-flush — it wedges the IDB flush lock
    await page.goto(`/item/${itemId}`);
    await expect(page.getByTestId('allDayToggle')).toBeVisible();
}

async function saveItem(page: Page) {
    await page.getByTestId('itemEditorSaveButton').click();
}

/** Narrows instead of `?.` so a missing row fails loudly rather than passing an absence check. */
function present<T>(value: T | undefined, what: string): T {
    if (value === undefined) throw new Error(`expected ${what}`);
    return value;
}

async function localItem(page: Page, itemId: string) {
    return present(await gtd.getItem(page, itemId), `local item ${itemId}`);
}

async function serverItem(page: Page, itemId: string) {
    await gtd.flush(page);
    return present(
        (await gtd.fetchBootstrap(page)).items.find((item) => item._id === itemId),
        `server item ${itemId}`,
    );
}

async function localRoutine(page: Page, routineId: string) {
    return present(
        (await gtd.listRoutines(page)).find((r) => r._id === routineId),
        `local routine ${routineId}`,
    );
}

async function serverRoutine(page: Page, routineId: string) {
    await gtd.flush(page);
    return present(
        (await gtd.fetchBootstrap(page)).routines.find((r) => r._id === routineId),
        `server routine ${routineId}`,
    );
}

test.describe('Calendar — switching between timed and all-day', () => {
    test('a timed event becomes all-day and back, locally and on the server', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `allday-toggle-${uniqueStamp()}@example.com`, async (page) => {
            const day = dayjs().add(3, 'day').format('YYYY-MM-DD');
            const nextDay = dayjs(day).add(1, 'day').format('YYYY-MM-DD');
            const captured = await gtd.collect(page, 'Toggle me');
            const item = await gtd.clarifyToCalendar(page, captured, { timeStart: `${day}T10:00:00`, timeEnd: `${day}T11:00:00` });

            // Timed → all-day: the date stays, the times go, the end becomes the exclusive next day.
            await openItemPage(page, item._id);
            await page.getByRole('switch', { name: 'All day' }).click();
            await saveItem(page);
            await expect.poll(async () => (await localItem(page, item._id)).allDay).toBe(true);
            expect(await localItem(page, item._id)).toMatchObject({ timeStart: day, timeEnd: nextDay });
            expect(await serverItem(page, item._id)).toMatchObject({ allDay: true, timeStart: day, timeEnd: nextDay });

            // All-day → timed: pick times; the flag must be gone, not left behind as a stale true.
            await openItemPage(page, item._id);
            await page.getByRole('switch', { name: 'All day' }).click();
            await page.getByTestId('startTimeInput').fill('09:30');
            await page.getByTestId('endTimeInput').fill('10:15');
            await saveItem(page);
            await expect.poll(async () => 'allDay' in (await localItem(page, item._id))).toBe(false);
            const timed = await localItem(page, item._id);
            expect(dayjs(timed.timeStart).format('YYYY-MM-DDTHH:mm')).toBe(`${day}T09:30`);
            expect(dayjs(timed.timeEnd).format('YYYY-MM-DDTHH:mm')).toBe(`${day}T10:15`);
            const onServer = await serverItem(page, item._id);
            expect(onServer).not.toHaveProperty('allDay');
            expect(onServer.timeStart).toBe(timed.timeStart);
        });
    });
});

test.describe('Routines — yearly date and all-day', () => {
    async function openRoutinePage(page: Page, routineId: string) {
        await gtd.flush(page);
        await page.goto(`/routine/${routineId}`);
        await expect(page.getByTestId('routineAllDayToggle')).toBeVisible();
    }

    test('a yearly birthday keeps its month and day, shows the right next date, and turns all-day', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `allday-yearly-${uniqueStamp()}@example.com`, async (page) => {
            const nextYear = dayjs().add(1, 'year').year();
            const routine = await gtd.createRoutine(page, {
                title: 'Cousin birthday',
                routineType: 'calendar',
                rrule: 'FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=27',
                startDate: `${nextYear}-11-27`,
                template: {},
                active: true,
                calendarItemTemplate: { timeOfDay: '00:00', duration: 1440 },
            });

            await openRoutinePage(page, routine._id);
            await expect(page.getByTestId('yearlyDayInput')).toHaveValue('27');
            await expect(page.getByTestId('frequencyNextDue')).toContainText(`Nov 27, ${nextYear}`);

            await page.getByTestId('routineAllDayToggle').click();
            await page.getByTestId('routineEditorSaveButton').click();

            // A schedule change splits the routine; the live one must be all-day on the same date.
            await expect
                .poll(async () => (await gtd.listRoutines(page)).filter((r) => r.title === 'Cousin birthday' && r.active).map((r) => r.calendarItemTemplate))
                .toContainEqual({ allDay: true });
            const live = present(
                (await gtd.listRoutines(page)).find((r) => r.title === 'Cousin birthday' && r.active && r.calendarItemTemplate?.allDay),
                'the live all-day routine',
            );
            expect(live.rrule).toContain('BYMONTH=11');
            expect(live.rrule).toContain('BYMONTHDAY=27');
            expect((await serverRoutine(page, live._id)).calendarItemTemplate).toEqual({ allDay: true });
        });
    });

    test("completing this year's birthday keeps the yearly routine active", async ({ browser }) => {
        // Regression: once this year's occurrence is past, the next one is ~a year out — beyond the
        // 2-month horizon — and disposal called the series exhausted, deactivating the routine
        // (which, for a Google-linked series, capped it in Google too).
        await withOneLoggedInDevice(browser, `allday-yearly-done-${uniqueStamp()}@example.com`, async (page) => {
            const yesterday = dayjs().subtract(1, 'day');
            const routine = await gtd.createRoutine(page, {
                title: 'Friend birthday',
                routineType: 'calendar',
                rrule: `FREQ=YEARLY;BYMONTH=${yesterday.month() + 1};BYMONTHDAY=${yesterday.date()}`,
                template: {},
                active: true,
                calendarItemTemplate: { allDay: true },
            });
            const captured = await gtd.collect(page, 'Friend birthday');
            const occurrence = await gtd.clarifyToCalendar(page, captured, {
                timeStart: yesterday.format('YYYY-MM-DD'),
                timeEnd: dayjs().format('YYYY-MM-DD'),
                allDay: true,
            });
            const linked = await gtd.updateItem(page, { ...occurrence, routineId: routine._id });

            await gtd.clarifyToDone(page, linked);

            expect((await localRoutine(page, routine._id)).active).toBe(true);
            expect((await serverRoutine(page, routine._id)).active).toBe(true);
        });
    });

    test('changing the yearly day in the picker saves the new date', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `allday-yearly-day-${uniqueStamp()}@example.com`, async (page) => {
            const routine = await gtd.createRoutine(page, {
                title: 'Anniversary',
                routineType: 'nextAction',
                rrule: 'FREQ=YEARLY;BYMONTH=6;BYMONTHDAY=10',
                template: {},
                active: true,
            });
            await gtd.flush(page);
            await page.goto(`/routine/${routine._id}`);
            await page.getByTestId('yearlyDayInput').fill('31');
            // Picking a shorter month keeps the day, clamped to that month's last day.
            await page.getByTestId('yearlyMonthSelect').click();
            await page.getByRole('option', { name: 'February' }).click();
            await page.getByTestId('routineEditorSaveButton').click();
            await expect.poll(async () => (await localRoutine(page, routine._id)).rrule).toBe('FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29');
        });
    });

    test('an ended, paused birthday is continued by changing when it ends — same routine, no split', async ({ browser }) => {
        // A paused routine whose end date has passed locked its whole schedule, so a birthday the
        // old exhaustion bug had capped could not be continued from the app.
        await withOneLoggedInDevice(browser, `allday-yearly-extend-${uniqueStamp()}@example.com`, async (page) => {
            const born = dayjs().subtract(3, 'year').subtract(1, 'month');
            const capDay = born.year(dayjs().year() - 1).format('YYYYMMDD');
            const routine = await gtd.createRoutine(page, {
                title: 'Old friend birthday',
                routineType: 'calendar',
                rrule: `FREQ=YEARLY;UNTIL=${capDay}T235959Z`,
                startDate: born.format('YYYY-MM-DD'),
                template: {},
                active: false,
                calendarItemTemplate: { allDay: true },
            });

            await openRoutinePage(page, routine._id);
            await expect(page.getByRole('radio', { name: 'Every year' })).toHaveAttribute('aria-disabled', 'true');
            // Its end is still in the past: saving now would change nothing, so Save waits.
            await expect(page.getByTestId('routineEditorSaveButton')).toBeDisabled();
            await page.getByTestId('routineEndsNever').click();
            await page.getByTestId('routineEditorSaveButton').click();

            await expect.poll(async () => (await localRoutine(page, routine._id)).rrule).toBe('FREQ=YEARLY');
            expect((await localRoutine(page, routine._id)).active).toBe(true);
            expect((await gtd.listRoutines(page)).filter((r) => r.title === 'Old friend birthday')).toHaveLength(1);
            const onServer = await serverRoutine(page, routine._id);
            expect(onServer.rrule).toBe('FREQ=YEARLY');
            expect(onServer.active).toBe(true);
        });
    });

    test('the capped first half of a split stays locked — its continuation already runs', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `allday-split-head-${uniqueStamp()}@example.com`, async (page) => {
            const born = dayjs().subtract(3, 'year').subtract(1, 'month');
            const head = await gtd.createRoutine(page, {
                title: 'Split birthday',
                routineType: 'calendar',
                rrule: `FREQ=YEARLY;UNTIL=${born.year(dayjs().year() - 1).format('YYYYMMDD')}T235959Z`,
                startDate: born.format('YYYY-MM-DD'),
                template: {},
                active: false,
                calendarItemTemplate: { allDay: true },
            });
            await gtd.createRoutine(page, {
                title: 'Split birthday',
                routineType: 'calendar',
                rrule: 'FREQ=YEARLY',
                template: {},
                active: true,
                calendarItemTemplate: { allDay: true },
                splitFromRoutineId: head._id,
            });

            await openRoutinePage(page, head._id);

            await expect(page.getByTestId('routineEndedNotice')).toBeVisible();
            await expect(page.getByTestId('routineEndsNever')).toBeDisabled();
        });
    });
});
