import { expect, test } from '@playwright/test';
import dayjs from 'dayjs';
import { withTwoLoggedInDevices } from './helpers/context';
import { gtd } from './helpers/gtd';
import { uniqueStamp } from './helpers/uniqueStamp';

/**
 * A device whose clock runs a few minutes fast stamps its edits in the future. The server stores
 * them under its own time; the device used to keep its future stamp and then, under
 * last-write-wins, refused every later edit made elsewhere until real time caught up — it showed
 * a stale row while the server and every other device had moved on. The push answer now names the
 * stored timestamp and the device adopts it.
 *
 * Three minutes: inside the five the client's poisoned-watermark escape tolerates, so nothing else
 * repairs it.
 */
const CLOCK_LEAD_MINUTES = 3;

test('a device with a fast clock still takes a later edit made on another device', async ({ browser }) => {
    await withTwoLoggedInDevices(browser, `fast-clock-${uniqueStamp()}@example.com`, async (fastDevice, otherDevice) => {
        const captured = await gtd.collect(otherDevice, 'Book the dentist');
        await gtd.flush(otherDevice);

        // install() precedes the navigation so the whole app boots on the fast clock. Time keeps flowing.
        await fastDevice.clock.install({ time: dayjs().add(CLOCK_LEAD_MINUTES, 'minute').toDate() });
        await fastDevice.goto('/inbox');
        await gtd.pull(fastDevice);

        const editedOnFastClock = await gtd.updateItem(fastDevice, { ...captured, title: 'Book the dentist for Tuesday' });
        await gtd.flush(fastDevice);

        // The fast device now holds the timestamp the server stored, not the one it wrote.
        const serverRow = (await gtd.fetchBootstrap(otherDevice)).items.find((item) => item._id === captured._id);
        expect(serverRow?.title).toBe('Book the dentist for Tuesday');
        expect(serverRow?.updatedTs).not.toBe(editedOnFastClock.updatedTs);
        expect((await gtd.getItem(fastDevice, captured._id))?.updatedTs).toBe(serverRow?.updatedTs);

        await gtd.pull(otherDevice);
        const beforeLaterEdit = await gtd.getItem(otherDevice, captured._id);
        if (!beforeLaterEdit) throw new Error('expected the other device to hold the item');
        await gtd.updateItem(otherDevice, { ...beforeLaterEdit, title: 'Book the dentist for Thursday' });
        await gtd.flush(otherDevice);

        await gtd.pull(fastDevice);

        expect((await gtd.getItem(fastDevice, captured._id))?.title).toBe('Book the dentist for Thursday');
        await expect(fastDevice.getByText('Book the dentist for Thursday')).toBeVisible();
    });
});

test('two quick edits of one item on a fast-clock device end with the second one everywhere', async ({ browser }) => {
    await withTwoLoggedInDevices(browser, `fast-clock-twice-${uniqueStamp()}@example.com`, async (fastDevice, otherDevice) => {
        const captured = await gtd.collect(otherDevice, 'Renew the passport');
        await gtd.flush(otherDevice);

        await fastDevice.clock.install({ time: dayjs().add(CLOCK_LEAD_MINUTES, 'minute').toDate() });
        await fastDevice.goto('/inbox');
        await gtd.pull(fastDevice);

        // No flush between the two: the second edit is queued while the first one's own push may
        // still be in flight, so the two reach the server in one batch or back to back — both
        // stamped in the future, both clamped by the server.
        const firstEdit = await gtd.updateItem(fastDevice, { ...captured, title: 'Renew the passport online' });
        const secondEdit = await gtd.updateItem(fastDevice, { ...firstEdit, title: 'Renew the passport at the consulate' });
        await gtd.flush(fastDevice);

        const serverRow = (await gtd.fetchBootstrap(otherDevice)).items.find((item) => item._id === captured._id);
        expect(serverRow?.title).toBe('Renew the passport at the consulate');
        const onFastDevice = await gtd.getItem(fastDevice, captured._id);
        expect(onFastDevice?.title).toBe('Renew the passport at the consulate');
        // The second edit's future stamp is gone too: the device holds what the server stored.
        expect(serverRow?.updatedTs).not.toBe(secondEdit.updatedTs);
        expect(onFastDevice?.updatedTs).toBe(serverRow?.updatedTs);

        await gtd.pull(otherDevice);
        expect((await gtd.getItem(otherDevice, captured._id))?.title).toBe('Renew the passport at the consulate');

        // A pull on the fast device (the echoes of its own two edits) must not bring the first one back.
        await gtd.pull(fastDevice);
        expect((await gtd.getItem(fastDevice, captured._id))?.title).toBe('Renew the passport at the consulate');
        await expect(fastDevice.getByText('Renew the passport at the consulate')).toBeVisible();
    });
});
