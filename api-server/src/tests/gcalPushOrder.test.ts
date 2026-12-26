// Google pushes for one row go out one after another, in the order the ops were applied. Each push
// is fire-and-forget, so before this several ops of one row raced each other to Google: the older
// edit could land last, and Google's next change to the event then wrote it back into Done.
import dayjs from 'dayjs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildDeterministicGCalId, GoogleCalendarProvider } from '../calendarProviders/GoogleCalendarProvider.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import peopleDAO from '../dataAccess/peopleDAO.js';
import { applyAndPublishOperation, applyAndPublishOperations, type RawOperation } from '../lib/applyOperation.js';
import { buildCalendarProvider, GCAL_PUSH_REQUEST_TIMEOUT_MS } from '../lib/buildCalendarProvider.js';
import { isMissedPush, maybePushToGCal, runMissedPushSweep } from '../lib/calendarPushback.js';
import { clearOpFailure } from '../lib/opFailure.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import type { ItemInterface } from '../types/entities.js';
import { insertIntegrationWithConfig } from './calendarTestKit.js';
import { hangGoogleRequests } from './hungGoogleRequests.js';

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

    it('a create and an edit in one batch make one event, which ends with the edit: the edit waits for the create', async () => {
        const google = fakeGoogle();
        google.firstUpdate.answer();
        const create = heldRequest();
        const createEvent = vi.spyOn(GoogleCalendarProvider.prototype, 'createEvent').mockImplementation(async () => {
            await create.promise;
            return { eventId: EVENT_ID };
        });
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});

        await applyAndPublishOperations(
            USER,
            [createOp(calendarItem({ title: 'Created', updatedTs: secondsAgo(2) })), updateOp(calendarItem({ title: 'Edited', updatedTs: secondsAgo(1) }))],
            DEVICE,
        );
        await vi.waitFor(() => expect(createEvent).toHaveBeenCalledOnce());
        await new Promise((resolve) => setTimeout(resolve, 50));
        // The create is still open. An edit pushed past it finds no link and runs into the
        // create-in-flight guard, which is the only trace such a push leaves.
        expect(log).not.toHaveBeenCalledWith(expect.stringContaining('GCal creation already in-flight'));
        expect(google.updateEvent).not.toHaveBeenCalled();
        create.answer();

        await vi.waitFor(async () => expect((await itemsDAO.findByOwnerAndId('item-1', USER))?.calendarEventId).toBe(EVENT_ID));
        await vi.waitFor(() => expect(google.titleOnGoogle.get(EVENT_ID)).toBe('Edited'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(createEvent).toHaveBeenCalledOnce();
        expect(log).not.toHaveBeenCalledWith(expect.stringContaining('GCal creation already in-flight'));
        expect(google.titleOnGoogle.get(EVENT_ID)).toBe('Edited');
    });

    it('an edit and then a move off the calendar in one batch: the removal waits for the edit, and the event ends removed', async () => {
        await itemsDAO.insertOne(linked());
        const google = fakeGoogle();
        const deleteEvent = vi.spyOn(GoogleCalendarProvider.prototype, 'deleteEvent').mockResolvedValue(undefined);
        const { timeStart: _timeStart, timeEnd: _timeEnd, ...unscheduled } = calendarItem({ status: 'nextAction', title: 'Edited', updatedTs: secondsAgo(1) });

        await applyAndPublishOperations(USER, [updateOp(linked({ title: 'Edited', updatedTs: secondsAgo(2) })), updateOp(unscheduled)], DEVICE);
        await vi.waitFor(() => expect(google.started).toEqual(['Edited']));
        await new Promise((resolve) => setTimeout(resolve, 50));
        // The edit is still open: a removal sent past it would be undone when the edit lands.
        expect(deleteEvent).not.toHaveBeenCalled();
        google.firstUpdate.answer();

        await vi.waitFor(() => expect(deleteEvent).toHaveBeenCalledWith('primary', EVENT_ID));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(google.started).toEqual(['Edited']);
        expect(deleteEvent).toHaveBeenCalledOnce();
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

const failureReasons = async () => (await operationsDAO.findArray({ user: USER, syncFailed: true })).map((op) => op.failureReason);

describe('a Google push that never answers', () => {
    // A token that is still valid, so the push goes straight to the Calendar request.
    const keepTokenFresh = () => db.collection('calendarIntegrations').updateOne({}, { $set: { tokenExpiry: dayjs().add(1, 'hour').toISOString() } });

    it('is cut off by the request timeout, shows up as a retryable sync issue, and only then lets the next push of the row out', async () => {
        await itemsDAO.insertOne(linked());
        await keepTokenFresh();
        vi.restoreAllMocks();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const google = hangGoogleRequests({ requestTimeoutMs: GCAL_PUSH_REQUEST_TIMEOUT_MS, cutOffAfterMs: 1500 });

        await applyAndPublishOperations(
            USER,
            [updateOp(linked({ title: 'First edit', updatedTs: secondsAgo(2) })), updateOp(linked({ title: 'Second edit', updatedTs: secondsAgo(1) }))],
            DEVICE,
        );
        await vi.waitFor(() => expect(google.requests).toHaveLength(1), { interval: 5 });
        // A fifteenth of the first request's timeout: the second push is still waiting behind it.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(google.requests).toHaveLength(1);

        // Two cut-offs in a row, 1.5 s each; the margin is for a loaded machine.
        await vi.waitFor(async () => expect(await failedOps()).toEqual(['First edit', 'Second edit']), { timeout: 15_000 });
        expect(await failureReasons()).toEqual(['transient_exhausted', 'transient_exhausted']);
        expect(google.requestedTimeouts).toEqual([GCAL_PUSH_REQUEST_TIMEOUT_MS, GCAL_PUSH_REQUEST_TIMEOUT_MS]);
        expect(google.requests.map((request) => request.abort.mock.calls.length)).toEqual([1, 1]);
    });

    it('a create that reached Google before it was cut off: the next edit relinks that event and brings it up to date', async () => {
        // The cut-off create left the event on Google with the title of that moment, and no link here.
        await itemsDAO.insertOne(calendarItem({ title: 'Created' }));
        const eventOfCutOffCreate = buildDeterministicGCalId('item-1', 'int-1');
        const google = fakeGoogle();
        const createEvent = vi.spyOn(GoogleCalendarProvider.prototype, 'createEvent').mockRejectedValue(Object.assign(new Error('Conflict'), { code: 409 }));

        await applyAndPublishOperation(USER, updateOp(calendarItem({ title: 'Edited', updatedTs: secondsAgo(1) })), DEVICE);

        await vi.waitFor(async () => expect((await itemsDAO.findByOwnerAndId('item-1', USER))?.calendarEventId).toBe(eventOfCutOffCreate));
        await vi.waitFor(() => expect(google.titleOnGoogle.get(eventOfCutOffCreate)).toBe('Edited'));
        expect(createEvent).toHaveBeenCalledOnce();
        expect(await failedOps()).toEqual([]);
    });
});

describe('a create that finds the event an earlier attempt left on Google (409)', () => {
    const eventOfEarlierCreate = buildDeterministicGCalId('item-1', 'int-1');
    const rateLimited = () => Object.assign(new Error('Rate Limit Exceeded'), { code: 429 });

    /** Google holds the earlier attempt's event; `failures` of the next calls that would bring it up to date are refused. */
    function googleHoldingEarlierEvent(failures: { updateEvent?: number; deleteEvent?: number } = {}) {
        const state = { title: 'Created' as string | undefined, isDeleted: false, colorId: undefined as string | undefined };
        const remaining = { updateEvent: failures.updateEvent ?? 0, deleteEvent: failures.deleteEvent ?? 0 };
        vi.spyOn(GoogleCalendarProvider.prototype, 'createEvent').mockRejectedValue(Object.assign(new Error('Conflict'), { code: 409 }));
        vi.spyOn(GoogleCalendarProvider.prototype, 'updateEvent').mockImplementation(async (_calendarId, _eventId, updates) => {
            if (remaining.updateEvent-- > 0) throw rateLimited();
            Object.assign(state, { title: updates.title, colorId: updates.colorId });
        });
        vi.spyOn(GoogleCalendarProvider.prototype, 'deleteEvent').mockImplementation(async () => {
            if (remaining.deleteEvent-- > 0) throw rateLimited();
            state.isDeleted = true;
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        return state;
    }

    /** What the Sync issues Retry does with the one failed op: clear its failure and run its push again. */
    async function retryTheFailedPush() {
        const [failedOp, ...others] = await operationsDAO.findArray({ user: USER, syncFailed: true });
        if (!failedOp || others.length) throw new Error('expected one failed op');
        await clearOpFailure(failedOp._id, USER);
        await maybePushToGCal(failedOp, buildCalendarProvider);
    }

    const storedItem = async () => {
        const item = await itemsDAO.findByOwnerAndId('item-1', USER);
        if (!item) throw new Error('expected the item');
        return item;
    };

    it('whose catch-up push fails once: the Retry brings Google to what the row says', async () => {
        await itemsDAO.insertOne(calendarItem({ title: 'Created' }));
        const google = googleHoldingEarlierEvent({ updateEvent: 1 });

        await applyAndPublishOperation(USER, updateOp(calendarItem({ title: 'Edited', updatedTs: secondsAgo(1) })), DEVICE);
        await vi.waitFor(async () => expect(await failedOps()).toEqual(['Edited']));
        expect(google.title).toBe('Created');
        // The row is linked, and nothing claims that its state reached Google: the missed-push sweep can see it.
        const relinked = await storedItem();
        expect(relinked.calendarEventId).toBe(eventOfEarlierCreate);
        expect(isMissedPush(relinked)).toBe(true);

        await retryTheFailedPush();

        expect(google.title).toBe('Edited');
        expect(isMissedPush(await storedItem())).toBe(false);
        expect(await failedOps()).toEqual([]);
    });

    it('of a row completed since: the event gets the done marker, also when that push needs a Retry', async () => {
        await itemsDAO.insertOne(calendarItem({ title: 'Created' }));
        const google = googleHoldingEarlierEvent({ updateEvent: 1 });

        await applyAndPublishOperation(USER, updateOp(calendarItem({ title: 'Created', status: 'done', updatedTs: secondsAgo(1) })), DEVICE);
        // A done row is not created on Google by its own op; the relink sweep or a re-pushed create finds the event.
        await maybePushToGCal(
            {
                _id: 'op-create',
                user: USER,
                deviceId: 'device-1',
                ts: secondsAgo(30),
                entityType: 'item',
                entityId: 'item-1',
                opType: 'create',
                snapshot: calendarItem(),
            },
            buildCalendarProvider,
        );
        expect((await storedItem()).calendarEventId).toBe(eventOfEarlierCreate);
        expect(google.title).toBe('Created');

        await maybePushToGCal(
            {
                _id: 'op-create',
                user: USER,
                deviceId: 'device-1',
                ts: secondsAgo(30),
                entityType: 'item',
                entityId: 'item-1',
                opType: 'create',
                snapshot: calendarItem(),
            },
            buildCalendarProvider,
        );

        expect(google.title).toBe('✓ Created');
        expect(google.isDeleted).toBe(false);
    });

    it('of a row trashed since: the event is deleted, also when the deletion needs a Retry', async () => {
        await itemsDAO.insertOne(calendarItem({ title: 'Created', status: 'trash' }));
        const google = googleHoldingEarlierEvent({ deleteEvent: 1 });
        const createOfEarlierAttempt = {
            _id: 'op-create',
            user: USER,
            deviceId: 'device-1',
            ts: secondsAgo(30),
            entityType: 'item' as const,
            entityId: 'item-1',
        };

        await maybePushToGCal({ ...createOfEarlierAttempt, opType: 'create', snapshot: calendarItem() }, buildCalendarProvider);
        expect(google.isDeleted).toBe(false);

        await maybePushToGCal({ ...createOfEarlierAttempt, opType: 'create', snapshot: calendarItem() }, buildCalendarProvider);

        expect(google.isDeleted).toBe(true);
    });

    it('of a row moved off the calendar since: the event is deleted and the link comes off, also when the deletion needs a Retry', async () => {
        const { timeStart: _timeStart, timeEnd: _timeEnd, ...unscheduled } = calendarItem({ status: 'nextAction' });
        await itemsDAO.insertOne(unscheduled);
        const google = googleHoldingEarlierEvent({ deleteEvent: 1 });
        const createOfEarlierAttempt = {
            _id: 'op-create',
            user: USER,
            deviceId: 'device-1',
            ts: secondsAgo(30),
            entityType: 'item' as const,
            entityId: 'item-1',
        };

        await maybePushToGCal({ ...createOfEarlierAttempt, opType: 'create', snapshot: calendarItem() }, buildCalendarProvider);
        expect(google.isDeleted).toBe(false);
        expect((await storedItem()).calendarEventId).toBe(eventOfEarlierCreate);

        await maybePushToGCal({ ...createOfEarlierAttempt, opType: 'create', snapshot: calendarItem() }, buildCalendarProvider);

        expect(google.isDeleted).toBe(true);
        expect(await storedItem()).not.toHaveProperty('calendarEventId');
    });
});

describe("a link stamp on a row already at the stamp's clock", () => {
    // The strict stamp moves such a row 1 ms past the clock, and with it past the `lastPushedToGCalTs`
    // the same stamp writes: the row reads as a missed push although Google holds exactly its state.
    async function untilLinked(attemptsLeft = 100): Promise<ItemInterface> {
        const row = await itemsDAO.findByOwnerAndId('item-1', USER);
        if (row?.calendarEventId) return row;
        if (attemptsLeft === 0) throw new Error('the link stamp never landed');
        await new Promise((resolve) => setTimeout(resolve, 20));
        return untilLinked(attemptsLeft - 1);
    }

    it('costs at most one extra push: the next sweep re-sends the row, the one after finds nothing', async () => {
        const createdAt = dayjs().startOf('second');
        vi.useFakeTimers({ toFake: ['Date'], now: createdAt.toDate() });
        onTestFinished(() => void vi.useRealTimers());
        vi.spyOn(GoogleCalendarProvider.prototype, 'createEvent').mockResolvedValue({ eventId: EVENT_ID });
        const updateEvent = vi.spyOn(GoogleCalendarProvider.prototype, 'updateEvent').mockResolvedValue(undefined);
        const sweep = () => runMissedPushSweep({ userId: USER, integrationId: 'int-1', before: dayjs().toISOString() }, buildCalendarProvider);

        await applyAndPublishOperation(USER, createOp(calendarItem({ title: 'Created', updatedTs: createdAt.toISOString() })), DEVICE);
        // Not vi.waitFor: with a faked Date it advances the clock on every poll, and the row must stay level with it.
        const linkedRow = await untilLinked();
        expect(linkedRow.updatedTs).toBe(createdAt.add(1, 'millisecond').toISOString());

        vi.setSystemTime(createdAt.add(1, 'minute').toDate());
        const first = await sweep();
        vi.setSystemTime(createdAt.add(2, 'minute').toDate());
        const second = await sweep();

        expect([first.repushedItems, second.repushedItems]).toEqual([1, 0]);
        expect(updateEvent).toHaveBeenCalledTimes(1);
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

    it('replays an RSVP of the failing batch once: when the batch is pushed again, not before', async () => {
        await itemsDAO.insertOne(linked());
        await itemsDAO.insertOne(calendarItem({ _id: 'item-failing', status: 'inbox' }));
        vi.spyOn(GoogleCalendarProvider.prototype, 'getMyEmail').mockResolvedValue('me@example.com');
        const patchEventAttendees = vi.spyOn(GoogleCalendarProvider.prototype, 'patchEventAttendees').mockResolvedValue(undefined);
        vi.spyOn(itemsDAO, 'replaceWhere').mockRejectedValue(new Error('mongo went away'));
        const rsvpOp: RawOperation = {
            entityType: 'item',
            entityId: 'item-1',
            opType: 'rsvp',
            snapshot: null,
            rsvp: { itemId: 'item-1', calendarEventId: EVENT_ID, calendarIntegrationId: 'int-1', responseStatus: 'accepted' },
        };
        const batch = [rsvpOp, updateOp(calendarItem({ _id: 'item-failing', status: 'inbox', title: 'Never lands', updatedTs: secondsAgo(1) }))];

        await expect(applyAndPublishOperations(USER, batch, DEVICE)).rejects.toThrow('mongo went away');
        expect(patchEventAttendees).not.toHaveBeenCalled();

        vi.mocked(itemsDAO.replaceWhere).mockRestore();
        await applyAndPublishOperations(USER, batch, DEVICE);

        expect(patchEventAttendees).toHaveBeenCalledOnce();
    });

    it('fails with the apply error even when announcing the settled ops fails too', async () => {
        await itemsDAO.insertOne(linked());
        await itemsDAO.insertOne(calendarItem({ _id: 'item-failing', status: 'inbox' }));
        vi.spyOn(GoogleCalendarProvider.prototype, 'deleteEvent').mockResolvedValue(undefined);
        vi.spyOn(itemsDAO, 'replaceWhere').mockRejectedValue(new Error('mongo went away'));
        // Every leg of the fan-out guards itself today, so the fault goes in at its one unguarded line.
        vi.spyOn(console, 'log').mockImplementation((message) => {
            if (String(message).includes('notifyUserViaSse')) {
                throw new Error('fan-out broke');
            }
        });
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const batch = [deleteOp('item-1'), updateOp(calendarItem({ _id: 'item-failing', status: 'inbox', title: 'Never lands', updatedTs: secondsAgo(1) }))];

        await expect(applyAndPublishOperations(USER, batch, DEVICE)).rejects.toThrow('mongo went away');

        const fanOutFailures = error.mock.calls.filter(([message]) => message === '[apply-op] fan-out for the settled ops of a failing batch failed');
        expect(fanOutFailures).toHaveLength(1);
        const [fanOutFailure] = fanOutFailures;
        if (!fanOutFailure) throw new Error('expected one fan-out failure');
        expect(fanOutFailure[1]).toMatchObject({ err: expect.objectContaining({ message: 'fan-out broke' }) });
    });

    // Characterization, not a goal: the settled edit is announced with the failing batch and again
    // with its retry, where it applies a second time (same `updatedTs`, and a tie goes to the
    // incoming op). The second Google update repeats the first, so the event ends the same.
    it('pushes a settled edit to Google twice when the batch is retried', async () => {
        await itemsDAO.insertOne(linked());
        await itemsDAO.insertOne(calendarItem({ _id: 'item-failing', status: 'inbox' }));
        const google = fakeGoogle();
        google.firstUpdate.answer();
        const failsForOneRow = itemsDAO.replaceWhere.bind(itemsDAO);
        vi.spyOn(itemsDAO, 'replaceWhere').mockImplementation(async (...args) => {
            const [filter] = args;
            if (filter._id === 'item-failing') {
                throw new Error('mongo went away');
            }
            return await failsForOneRow(...args);
        });
        const batch = [
            updateOp(linked({ title: 'Edited', updatedTs: secondsAgo(2) })),
            updateOp(calendarItem({ _id: 'item-failing', status: 'inbox', title: 'Never lands', updatedTs: secondsAgo(1) })),
        ];

        await expect(applyAndPublishOperations(USER, batch, DEVICE)).rejects.toThrow('mongo went away');
        await vi.waitFor(() => expect(google.started).toEqual(['Edited']));

        vi.mocked(itemsDAO.replaceWhere).mockRestore();
        await applyAndPublishOperations(USER, batch, DEVICE);

        await vi.waitFor(() => expect(google.started).toEqual(['Edited', 'Edited']));
        expect(google.titleOnGoogle.get(EVENT_ID)).toBe('Edited');
    });
});
