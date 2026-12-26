// Google pushes for one row go out one after another, in the order the ops were applied. Each push
// is fire-and-forget, so before this several ops of one row raced each other to Google: the older
// edit could land last, and Google's next change to the event then wrote it back into Done.
import dayjs from 'dayjs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleCalendarProvider } from '../calendarProviders/GoogleCalendarProvider.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import peopleDAO from '../dataAccess/peopleDAO.js';
import { applyAndPublishOperation, applyAndPublishOperations, type RawOperation } from '../lib/applyOperation.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import type { ItemInterface } from '../types/entities.js';
import { insertIntegrationWithConfig } from './calendarTestKit.js';

const USER = 'user-gcal-push-order';
const DEVICE = { deviceId: 'device-1' };
const EVENT_ID = 'gcal-evt-1';

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(['items', 'operations', 'calendarIntegrations', 'calendarSyncConfigs'].map((name) => db.collection(name).deleteMany({})));
    await insertIntegrationWithConfig(USER);
    vi.spyOn(GoogleCalendarProvider.prototype, 'getCalendarTimeZone').mockResolvedValue('UTC');
});

const secondsAgo = (seconds: number) => dayjs().subtract(seconds, 'second').toISOString();

function calendarItem(overrides: Partial<ItemInterface> = {}): ItemInterface {
    return {
        _id: 'item-1',
        user: USER,
        status: 'calendar',
        title: 'Original',
        timeStart: '2027-03-01T09:00:00Z',
        timeEnd: '2027-03-01T10:00:00Z',
        createdTs: secondsAgo(60),
        updatedTs: secondsAgo(60),
        ...overrides,
    };
}

const linked = (overrides: Partial<ItemInterface> = {}) =>
    calendarItem({ calendarEventId: EVENT_ID, calendarIntegrationId: 'int-1', calendarSyncConfigId: 'sync-config-1', ...overrides });

const updateOp = (snapshot: ItemInterface): RawOperation => ({ entityType: 'item', entityId: snapshot._id ?? '', opType: 'update', snapshot });
const createOp = (snapshot: ItemInterface): RawOperation => ({ entityType: 'item', entityId: snapshot._id ?? '', opType: 'create', snapshot });
const deleteOp = (entityId: string): RawOperation => ({ entityType: 'item', entityId, opType: 'delete', snapshot: null });

/** A request to Google the test settles by hand, to hold one push open while the next is due. */
function heldRequest() {
    const settle: { answer: () => void; fail: (err: Error) => void } = { answer: () => {}, fail: () => {} };
    const promise = new Promise<void>((resolve, reject) => {
        settle.answer = resolve;
        settle.fail = reject;
    });
    return { promise, answer: () => settle.answer(), fail: (err: Error) => settle.fail(err) };
}

/**
 * A fake Google that remembers what each event was last told. `updateEvent` answers the first
 * call for `EVENT_ID` only when `firstUpdate` is settled; every other call answers at once.
 */
function fakeGoogle(firstUpdate = heldRequest()) {
    const titleOnGoogle = new Map<string, string | undefined>();
    /** Titles sent for `EVENT_ID`, in the order the requests started. */
    const started: (string | undefined)[] = [];
    const updateEvent = vi.spyOn(GoogleCalendarProvider.prototype, 'updateEvent').mockImplementation(async (_calendarId, eventId, updates) => {
        const isFirstForHeldEvent = eventId === EVENT_ID && started.length === 0;
        if (eventId === EVENT_ID) {
            started.push(updates.title);
        }
        if (isFirstForHeldEvent) {
            await firstUpdate.promise;
        }
        titleOnGoogle.set(eventId, updates.title);
    });
    return { titleOnGoogle, started, updateEvent, firstUpdate };
}

const failedOps = async () => (await operationsDAO.findArray({ user: USER, syncFailed: true })).map((op) => (op.snapshot as ItemInterface | null)?.title);

describe('Google pushes for one row', () => {
    it('two edits in one batch reach Google in batch order: the later edit is what Google ends with', async () => {
        await itemsDAO.insertOne(linked());
        const google = fakeGoogle();

        await applyAndPublishOperations(
            USER,
            [updateOp(linked({ title: 'First edit', updatedTs: secondsAgo(2) })), updateOp(linked({ title: 'Second edit', updatedTs: secondsAgo(1) }))],
            DEVICE,
        );
        await vi.waitFor(() => expect(google.started).toEqual(['First edit']));
        // The first push is still open: the second must not have been sent past it.
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(google.started).toEqual(['First edit']);
        google.firstUpdate.answer();

        await vi.waitFor(() => expect(google.started).toEqual(['First edit', 'Second edit']));
        await vi.waitFor(() => expect(google.titleOnGoogle.get(EVENT_ID)).toBe('Second edit'));
    });

    it('does not make another row wait', async () => {
        await itemsDAO.insertOne(linked());
        await itemsDAO.insertOne(linked({ _id: 'item-2', calendarEventId: 'gcal-evt-2' }));
        const google = fakeGoogle();

        await applyAndPublishOperations(
            USER,
            [
                updateOp(linked({ title: 'Held', updatedTs: secondsAgo(1) })),
                updateOp(linked({ _id: 'item-2', calendarEventId: 'gcal-evt-2', title: 'Other row', updatedTs: secondsAgo(1) })),
            ],
            DEVICE,
        );

        await vi.waitFor(() => expect(google.titleOnGoogle.get('gcal-evt-2')).toBe('Other row'));
        expect(google.titleOnGoogle.has(EVENT_ID)).toBe(false);
        google.firstUpdate.answer();
    });

    it('a failed push does not block the next one, and the failure is marked on the op that failed', async () => {
        await itemsDAO.insertOne(linked());
        const google = fakeGoogle();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});

        await applyAndPublishOperations(
            USER,
            [updateOp(linked({ title: 'Fails', updatedTs: secondsAgo(2) })), updateOp(linked({ title: 'Goes through', updatedTs: secondsAgo(1) }))],
            DEVICE,
        );
        await vi.waitFor(() => expect(google.started).toEqual(['Fails']));
        google.firstUpdate.fail(Object.assign(new Error('Rate Limit Exceeded'), { code: 429 }));

        await vi.waitFor(() => expect(google.titleOnGoogle.get(EVENT_ID)).toBe('Goes through'));
        await vi.waitFor(async () => expect(await failedOps()).toEqual(['Fails']));
    });

    it('a create and an edit in one batch make one event, which ends with the edit', async () => {
        const google = fakeGoogle();
        google.firstUpdate.answer();
        const createEvent = vi.spyOn(GoogleCalendarProvider.prototype, 'createEvent').mockResolvedValue({ eventId: EVENT_ID });

        await applyAndPublishOperations(
            USER,
            [createOp(calendarItem({ title: 'Created', updatedTs: secondsAgo(2) })), updateOp(calendarItem({ title: 'Edited', updatedTs: secondsAgo(1) }))],
            DEVICE,
        );

        await vi.waitFor(() => expect(google.titleOnGoogle.get(EVENT_ID)).toBe('Edited'));
        // Let the edit's own push finish: it must find the link the create stamped, not create again.
        await vi.waitFor(async () => expect((await itemsDAO.findByOwnerAndId('item-1', USER))?.calendarEventId).toBe(EVENT_ID));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(createEvent).toHaveBeenCalledOnce();
        expect(google.titleOnGoogle.get(EVENT_ID)).toBe('Edited');
    });

    it('an edit and then a move off the calendar in one batch: the event is removed, and the edit is not pushed after it', async () => {
        await itemsDAO.insertOne(linked());
        const google = fakeGoogle();
        const events: string[] = [];
        google.updateEvent.mockImplementation(async (_calendarId, _eventId, updates) => {
            events.push(`update:${updates.title}`);
            await new Promise((resolve) => setTimeout(resolve, 30));
        });
        vi.spyOn(GoogleCalendarProvider.prototype, 'deleteEvent').mockImplementation(async () => {
            events.push('delete');
        });
        const { timeStart: _timeStart, timeEnd: _timeEnd, ...unscheduled } = calendarItem({ status: 'nextAction', title: 'Edited', updatedTs: secondsAgo(1) });

        await applyAndPublishOperations(USER, [updateOp(linked({ title: 'Edited', updatedTs: secondsAgo(2) })), updateOp(unscheduled)], DEVICE);

        await vi.waitFor(() => expect(events).toContain('delete'));
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(events).toEqual(['update:Edited', 'delete']);
    });

    it('two separate requests for one row are pushed in the order they were applied', async () => {
        await itemsDAO.insertOne(linked());
        const google = fakeGoogle();

        await applyAndPublishOperation(USER, updateOp(linked({ title: 'First request', updatedTs: secondsAgo(2) })), DEVICE);
        await applyAndPublishOperation(USER, updateOp(linked({ title: 'Second request', updatedTs: secondsAgo(1) })), DEVICE);
        await vi.waitFor(() => expect(google.started).toEqual(['First request']));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(google.started).toEqual(['First request']);
        google.firstUpdate.answer();

        await vi.waitFor(() => expect(google.titleOnGoogle.get(EVENT_ID)).toBe('Second request'));
    });
});

describe('a batch in which one row fails', () => {
    it('still deletes the Google event of an item the batch deleted, once — the retried delete has no row left to read the link from', async () => {
        await itemsDAO.insertOne(linked());
        await itemsDAO.insertOne(calendarItem({ _id: 'item-failing', status: 'inbox' }));
        const deleteEvent = vi.spyOn(GoogleCalendarProvider.prototype, 'deleteEvent').mockResolvedValue(undefined);
        vi.spyOn(itemsDAO, 'replaceWhere').mockRejectedValue(new Error('mongo went away'));
        const batch = [deleteOp('item-1'), updateOp(calendarItem({ _id: 'item-failing', status: 'inbox', title: 'Never lands', updatedTs: secondsAgo(1) }))];

        await expect(applyAndPublishOperations(USER, batch, DEVICE)).rejects.toThrow('mongo went away');
        await vi.waitFor(() => expect(deleteEvent).toHaveBeenCalledWith('primary', EVENT_ID));

        // The client keeps the whole batch queued and pushes it again.
        vi.mocked(itemsDAO.replaceWhere).mockRestore();
        await applyAndPublishOperations(USER, batch, DEVICE);
        await new Promise((resolve) => setTimeout(resolve, 80));

        expect(deleteEvent).toHaveBeenCalledOnce();
        expect((await itemsDAO.findByOwnerAndId('item-failing', USER))?.title).toBe('Never lands');
    });

    it('still runs the reference cascade of a person the batch deleted', async () => {
        const now = secondsAgo(60);
        await peopleDAO.insertOne({ _id: 'person-1', user: USER, name: 'Dana', createdTs: now, updatedTs: now });
        await itemsDAO.insertOne(calendarItem({ _id: 'item-referencing', status: 'nextAction', peopleIds: ['person-1'] }));
        await itemsDAO.insertOne(calendarItem({ _id: 'item-failing', status: 'inbox' }));
        vi.spyOn(itemsDAO, 'replaceWhere').mockRejectedValue(new Error('mongo went away'));
        const batch: RawOperation[] = [
            { entityType: 'person', entityId: 'person-1', opType: 'delete', snapshot: null },
            updateOp(calendarItem({ _id: 'item-failing', status: 'inbox', title: 'Never lands', updatedTs: secondsAgo(1) })),
        ];

        await expect(applyAndPublishOperations(USER, batch, DEVICE)).rejects.toThrow('mongo went away');

        expect(await itemsDAO.findByOwnerAndId('item-referencing', USER)).not.toHaveProperty('peopleIds');
    });
});
