// Replays of the 2026-12-23 production drift (docs/plans/sync-convergence.md § 2): a calendar sync
// run starts, an edit lands through the API while it runs, and the run then writes the same row.
// The server used to stamp the run's START time on that write, moving the row's `updatedTs` behind
// the edit every device had already pulled — so the device rejected the server's version for good.
import dayjs from 'dayjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GCalEvent } from '../calendarProviders/CalendarProvider.js';
import { GoogleCalendarProvider } from '../calendarProviders/GoogleCalendarProvider.js';
import type AbstractDAO from '../dataAccess/abstractDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import { incomingWinsLww } from '../lib/applyEntityOp.js';
import { applyAndPublishOperation } from '../lib/applyOperation.js';
import type { EntitySnapshot, EntityType, ItemInterface, RoutineInterface } from '../types/entities.js';
import { app, getUserId, insertIntegrationWithConfig, loginAsAlice, makeItem, makeRoutine, useCalendarTestLifecycle } from './calendarTestKit.js';
import { beforeFirstWrite } from './faultInjection.js';
import { authenticatedRequest } from './helpers.js';

useCalendarTestLifecycle();

const EVENT_ID = 'evt-drift';
const ITEM_ID = 'item-drift';
const ROUTINE_ID = 'routine-drift';
const MASTER_EVENT_ID = 'gcal-master-drift';

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A device as the server sees it: it holds the rows it pulled and applies each op with the client's
 * rule (`client/src/db/syncHelpers.ts` `applyEntityOp`) — the incoming snapshot is stored unless
 * the local row carries a later `updatedTs`. It has no unsent edits of its own.
 */
class DeviceReplica {
    private readonly rows = new Map<string, EntitySnapshot>();
    private readonly appliedOpIds = new Set<string>();
    private readonly userId: string;

    constructor(userId: string) {
        this.userId = userId;
    }

    async pull(): Promise<void> {
        const ops = await operationsDAO.findArray({ user: this.userId, notApplied: { $ne: true } }, { sort: { ts: 1, _id: 1 } });
        for (const op of ops.filter((candidate) => !this.appliedOpIds.has(candidate._id))) {
            this.appliedOpIds.add(op._id);
            this.apply(op.entityId, op.snapshot);
        }
    }

    seed(row: EntitySnapshot): void {
        if (!row._id) throw new Error('a device row needs an id');
        this.rows.set(row._id, row);
    }

    row(entityId: string): EntitySnapshot | undefined {
        return this.rows.get(entityId);
    }

    private apply(entityId: string, snapshot: EntitySnapshot | null): void {
        if (!snapshot) {
            this.rows.delete(entityId);
            return;
        }
        const local = this.rows.get(entityId);
        if (!local || incomingWinsLww(local.updatedTs, snapshot.updatedTs)) {
            this.rows.set(entityId, snapshot);
        }
    }
}

/** `briefStale` is server-side sweep bookkeeping the DAO stamps on every item write; it is not part of what a device must agree on. */
function withoutBriefStale<T extends object>(row: T): T {
    const copy = { ...row };
    Reflect.deleteProperty(copy, 'briefStale');
    return copy;
}

const comparable = (row: object | null | undefined) => (row ? withoutBriefStale(row) : row);

async function expectDeviceEqualsServer(
    device: DeviceReplica,
    dao: AbstractDAO<ItemInterface> | AbstractDAO<RoutineInterface>,
    entityId: string,
    userId: string,
) {
    await device.pull();
    const stored = await dao.findByOwnerAndId(entityId, userId);
    expect(stored).not.toBeNull();
    expect(comparable(device.row(entityId))).toEqual(comparable(stored));
}

/** An edit through the public API's write path (`/v1/*` stamps `updatedTs` with the server's clock). */
async function editThroughApi(userId: string, entityType: EntityType, edited: EntitySnapshot): Promise<void> {
    if (!edited._id) {
        throw new Error('an edit needs the id of the row it edits');
    }
    await applyAndPublishOperation(
        userId,
        { entityType, entityId: edited._id, opType: 'update', snapshot: withoutBriefStale(edited) },
        { deviceId: 'api:token-1', serverStampUpdatedTs: true, suppressGCalPushback: true },
    );
}

async function storedItem(userId: string, itemId = ITEM_ID): Promise<ItemInterface> {
    const stored = await itemsDAO.findByOwnerAndId(itemId, userId);
    if (!stored) throw new Error(`expected item ${itemId} to exist`);
    return stored;
}

async function storedRoutine(userId: string): Promise<RoutineInterface> {
    const stored = await routinesDAO.findByOwnerAndId(ROUTINE_ID, userId);
    if (!stored) throw new Error('expected the routine to exist');
    return stored;
}

function runSync(sessionCookie: string) {
    return authenticatedRequest(app, { method: 'POST', path: '/calendar/integrations/int-1/sync', sessionCookie });
}

function confirmedEvent(overrides: Partial<GCalEvent> = {}): GCalEvent {
    const start = dayjs().add(2, 'day');
    return {
        id: EVENT_ID,
        title: 'Renamed in Google',
        timeStart: start.toISOString(),
        timeEnd: start.add(1, 'hour').toISOString(),
        updated: dayjs().toISOString(),
        status: 'confirmed',
        ...overrides,
    };
}

async function signInWithLinkedItem() {
    const sessionCookie = await loginAsAlice();
    const userId = await getUserId(sessionCookie);
    await insertIntegrationWithConfig(userId);
    const longAgo = dayjs().subtract(3, 'day').toISOString();
    const item = makeItem(userId, {
        _id: ITEM_ID,
        title: 'Original title',
        calendarEventId: EVENT_ID,
        calendarIntegrationId: 'int-1',
        calendarSyncConfigId: 'sync-config-1',
        lastSyncedFromGCalTs: longAgo,
        createdTs: longAgo,
        updatedTs: longAgo,
    });
    await itemsDAO.insertOne(item);
    const device = new DeviceReplica(userId);
    device.seed(item);
    return { sessionCookie, userId, device };
}

async function signInWithLinkedRoutine() {
    const sessionCookie = await loginAsAlice();
    const userId = await getUserId(sessionCookie);
    await insertIntegrationWithConfig(userId);
    const longAgo = dayjs().subtract(3, 'day').toISOString();
    const routine = makeRoutine(userId, {
        _id: ROUTINE_ID,
        calendarEventId: MASTER_EVENT_ID,
        calendarIntegrationId: 'int-1',
        calendarSyncConfigId: 'sync-config-1',
        lastSyncedFromGCalTs: longAgo,
        createdTs: longAgo,
        updatedTs: longAgo,
    });
    await routinesDAO.insertOne(routine);
    const device = new DeviceReplica(userId);
    device.seed(routine);
    return { sessionCookie, userId, device };
}

function masterEvent(): GCalEvent {
    return {
        id: MASTER_EVENT_ID,
        title: 'Standup renamed in Google',
        timeStart: '2025-06-09T09:00:00+03:00',
        timeEnd: '2025-06-09T09:30:00+03:00',
        updated: dayjs().toISOString(),
        status: 'confirmed',
        recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
    };
}

describe('2026-12-23 replay: an API edit lands while a calendar sync runs', () => {
    beforeEach(() => {
        vi.spyOn(GoogleCalendarProvider.prototype, 'listEventsFull').mockResolvedValue({ events: [], nextSyncToken: 'tok-1' });
        vi.spyOn(GoogleCalendarProvider.prototype, 'getExceptions').mockResolvedValue([]);
    });

    it('item: the edit lands after the run started and before it reads the row — the device ends equal to the server', async () => {
        const { sessionCookie, userId, device } = await signInWithLinkedItem();
        // The run has already taken its clock when it asks Google for events; the edit lands during that call.
        vi.spyOn(GoogleCalendarProvider.prototype, 'listEventsFull').mockImplementation(async () => {
            await pause(5);
            await editThroughApi(userId, 'item', { ...(await storedItem(userId)), notes: 'Edited through the API mid-sync' });
            await device.pull();
            return { events: [confirmedEvent()], nextSyncToken: 'tok-1' };
        });

        expect((await runSync(sessionCookie)).status).toBe(200);

        const stored = await storedItem(userId);
        expect(stored.title).toBe('Renamed in Google');
        expect(stored.notes).toBe('Edited through the API mid-sync');
        await expectDeviceEqualsServer(device, itemsDAO, ITEM_ID, userId);
    });

    it('item: the edit lands between the run reading the row and writing it — neither side is lost and the device ends equal', async () => {
        const { sessionCookie, userId, device } = await signInWithLinkedItem();
        vi.spyOn(GoogleCalendarProvider.prototype, 'listEventsFull').mockResolvedValue({ events: [confirmedEvent()], nextSyncToken: 'tok-1' });
        beforeFirstWrite(itemsDAO, async () => {
            await pause(5);
            await editThroughApi(userId, 'item', { ...(await storedItem(userId)), notes: 'Edited between read and write' });
            await device.pull();
        });

        expect((await runSync(sessionCookie)).status).toBe(200);

        const stored = await storedItem(userId);
        expect(stored.title).toBe('Renamed in Google');
        expect(stored.notes).toBe('Edited between read and write');
        await expectDeviceEqualsServer(device, itemsDAO, ITEM_ID, userId);
    });

    it('item: Google cancelled the event while the API edit landed — the trash op carries the edit and the device ends equal', async () => {
        const { sessionCookie, userId, device } = await signInWithLinkedItem();
        vi.spyOn(GoogleCalendarProvider.prototype, 'listEventsFull').mockResolvedValue({
            events: [confirmedEvent({ status: 'cancelled' })],
            nextSyncToken: 'tok-1',
        });
        beforeFirstWrite(itemsDAO, async () => {
            await pause(5);
            await editThroughApi(userId, 'item', { ...(await storedItem(userId)), notes: 'Edited as Google cancelled' });
            await device.pull();
        });

        expect((await runSync(sessionCookie)).status).toBe(200);

        const stored = await storedItem(userId);
        expect(stored.status).toBe('trash');
        expect(stored.notes).toBe('Edited as Google cancelled');
        await expectDeviceEqualsServer(device, itemsDAO, ITEM_ID, userId);
    });

    it('item: an edit that moved the item out of the calendar mid-write is not overwritten by the stale merge', async () => {
        const { sessionCookie, userId, device } = await signInWithLinkedItem();
        vi.spyOn(GoogleCalendarProvider.prototype, 'listEventsFull').mockResolvedValue({ events: [confirmedEvent()], nextSyncToken: 'tok-1' });
        beforeFirstWrite(itemsDAO, async () => {
            await pause(5);
            await editThroughApi(userId, 'item', { ...(await storedItem(userId)), status: 'done' });
            await device.pull();
        });

        expect((await runSync(sessionCookie)).status).toBe(200);

        expect((await storedItem(userId)).status).toBe('done');
        await expectDeviceEqualsServer(device, itemsDAO, ITEM_ID, userId);
    });

    it('routine: the edit lands while the run updates the routine from its Google master — the device ends equal to the server', async () => {
        const { sessionCookie, userId, device } = await signInWithLinkedRoutine();
        vi.spyOn(GoogleCalendarProvider.prototype, 'listEventsFull').mockImplementation(async () => {
            await pause(5);
            await editThroughApi(userId, 'routine', { ...(await storedRoutine(userId)), template: { energy: 'high' } });
            await device.pull();
            return { events: [masterEvent()], nextSyncToken: 'tok-1' };
        });

        expect((await runSync(sessionCookie)).status).toBe(200);

        const stored = await storedRoutine(userId);
        expect(stored.title).toBe('Standup renamed in Google');
        expect(stored.template).toEqual({ energy: 'high' });
        await expectDeviceEqualsServer(device, routinesDAO, ROUTINE_ID, userId);
    });

    it('routine: the edit lands between the run reading the routine and writing its exceptions — the edit survives and the device ends equal', async () => {
        const { sessionCookie, userId, device } = await signInWithLinkedRoutine();
        vi.spyOn(GoogleCalendarProvider.prototype, 'getExceptions').mockResolvedValue([{ originalDate: '2025-06-02', type: 'deleted' }]);
        beforeFirstWrite(routinesDAO, async () => {
            await pause(5);
            await editThroughApi(userId, 'routine', { ...(await storedRoutine(userId)), title: 'Renamed through the API' });
            await device.pull();
        });

        expect((await runSync(sessionCookie)).status).toBe(200);

        const stored = await storedRoutine(userId);
        expect(stored.title).toBe('Renamed through the API');
        expect(stored.routineExceptions).toEqual([{ date: '2025-06-02', type: 'skipped' }]);
        await expectDeviceEqualsServer(device, routinesDAO, ROUTINE_ID, userId);
    });

    it('routine: an exception the user added mid-run is kept beside the one Google reported', async () => {
        const { sessionCookie, userId, device } = await signInWithLinkedRoutine();
        vi.spyOn(GoogleCalendarProvider.prototype, 'getExceptions').mockResolvedValue([{ originalDate: '2025-06-02', type: 'deleted' }]);
        beforeFirstWrite(routinesDAO, async () => {
            await pause(5);
            await editThroughApi(userId, 'routine', { ...(await storedRoutine(userId)), routineExceptions: [{ date: '2025-06-16', type: 'skipped' }] });
            await device.pull();
        });

        expect((await runSync(sessionCookie)).status).toBe(200);

        const stored = await storedRoutine(userId);
        expect(stored.routineExceptions).toEqual([
            { date: '2025-06-16', type: 'skipped' },
            { date: '2025-06-02', type: 'skipped' },
        ]);
        await expectDeviceEqualsServer(device, routinesDAO, ROUTINE_ID, userId);
    });
});
