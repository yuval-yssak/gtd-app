import dayjs from 'dayjs';
import { describe, expect, it, vi } from 'vitest';
import type { GCalEvent } from '../calendarProviders/CalendarProvider.js';
import { GoogleCalendarProvider } from '../calendarProviders/GoogleCalendarProvider.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import type { ItemInterface, RoutineInterface } from '../types/entities.js';
import { app, getUserId, insertIntegrationWithConfig, loginAsAlice, makeRoutine, useCalendarTestLifecycle } from './calendarTestKit.js';
import { authenticatedRequest } from './helpers.js';

useCalendarTestLifecycle();

/**
 * Inbound notes are compared with the row's notes anchor, not its `updatedTs`
 * (docs/plans/sync-convergence.md, Phase 1 prerequisites). Three instants in every case:
 * the notes were last edited locally at NOTES_EDITED, Google changed the description at
 * GOOGLE_EDITED, and something else wrote the row at TOUCHED — later than both.
 */
const NOTES_EDITED = dayjs().subtract(3, 'hour').toISOString();
const GOOGLE_EDITED = dayjs().subtract(2, 'hour').toISOString();
const TOUCHED = dayjs().subtract(1, 'hour').toISOString();
const EVENT_START = dayjs().add(1, 'day').toISOString();

async function startSyncAsAlice() {
    const sessionCookie = await loginAsAlice();
    const userId = await getUserId(sessionCookie);
    await insertIntegrationWithConfig(userId);
    const sync = () => authenticatedRequest(app, { method: 'POST', path: '/calendar/integrations/int-1/sync', sessionCookie });
    return { userId, sync };
}

function makeLinkedItem(userId: string, overrides: Partial<ItemInterface> = {}): ItemInterface {
    return {
        _id: 'item-notes',
        user: userId,
        status: 'calendar',
        title: 'Meeting',
        timeStart: EVENT_START,
        timeEnd: EVENT_START,
        calendarEventId: 'evt-notes',
        calendarIntegrationId: 'int-1',
        notes: 'old desc',
        lastSyncedNotes: '<p>old desc</p>',
        // Level with Google's time: only the description is news, so the title below must be ignored.
        lastSyncedFromGCalTs: GOOGLE_EDITED,
        createdTs: NOTES_EDITED,
        updatedTs: TOUCHED,
        ...overrides,
    };
}

function googleReportsItemDescription(description: string): void {
    const event: GCalEvent = {
        id: 'evt-notes',
        title: 'Meeting',
        timeStart: EVENT_START,
        timeEnd: EVENT_START,
        updated: GOOGLE_EDITED,
        status: 'confirmed',
        description,
    };
    vi.spyOn(GoogleCalendarProvider.prototype, 'listEventsFull').mockResolvedValue({ events: [event], nextSyncToken: 'tok-1' });
}

describe('inbound notes on a standalone calendar item', () => {
    it('takes Google notes newer than the last local notes edit, although another write moved the row since', async () => {
        const { userId, sync } = await startSyncAsAlice();
        await itemsDAO.insertOne(makeLinkedItem(userId, { notesEditedTs: NOTES_EDITED }));
        googleReportsItemDescription('<p>new desc</p>');

        expect((await sync()).status).toBe(200);

        expect(await itemsDAO.findByOwnerAndId('item-notes', userId)).toMatchObject({ notes: 'new desc', lastSyncedNotes: '<p>new desc</p>' });
    });

    it('keeps local notes edited after Google changed the description', async () => {
        const { userId, sync } = await startSyncAsAlice();
        await itemsDAO.insertOne(makeLinkedItem(userId, { notes: 'edited here', notesEditedTs: TOUCHED }));
        googleReportsItemDescription('<p>new desc</p>');

        expect((await sync()).status).toBe(200);

        expect((await itemsDAO.findByOwnerAndId('item-notes', userId))?.notes).toBe('edited here');
    });

    it('compares a row without an anchor by its updatedTs, as before: local notes are never lost to a missing anchor', async () => {
        const { userId, sync } = await startSyncAsAlice();
        await itemsDAO.insertOne(makeLinkedItem(userId));
        googleReportsItemDescription('<p>new desc</p>');

        expect((await sync()).status).toBe(200);

        expect((await itemsDAO.findByOwnerAndId('item-notes', userId))?.notes).toBe('old desc');
    });
});

function makeLinkedRoutine(userId: string, overrides: Partial<RoutineInterface> = {}): RoutineInterface {
    return makeRoutine(userId, {
        _id: 'routine-notes',
        calendarEventId: 'gcal-master-notes',
        calendarIntegrationId: 'int-1',
        calendarSyncConfigId: 'sync-config-1',
        template: { notes: 'old desc' },
        lastSyncedNotes: '<p>old desc</p>',
        // Ahead of Google's time: nothing structural is news, only the description.
        lastSyncedFromGCalTs: TOUCHED,
        updatedTs: NOTES_EDITED,
        ...overrides,
    });
}

/** The series master as `makeRoutine` describes it (09:00 Jerusalem, 30 minutes, weekly on Monday). */
function masterWithDescription(description: string): GCalEvent {
    return {
        id: 'gcal-master-notes',
        title: 'Standup',
        timeStart: '2025-06-09T09:00:00+03:00',
        timeEnd: '2025-06-09T09:30:00+03:00',
        updated: GOOGLE_EDITED,
        status: 'confirmed',
        recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
        description,
    };
}

describe('the routine exception reconciliation is a change devices must see', () => {
    it('stamps updatedTs, records the op from the stored row, and pins the notes anchor where the row stood', async () => {
        const { userId, sync } = await startSyncAsAlice();
        await routinesDAO.insertOne(makeLinkedRoutine(userId));
        vi.spyOn(GoogleCalendarProvider.prototype, 'listEventsFull').mockResolvedValue({ events: [], nextSyncToken: 'tok-1' });
        vi.spyOn(GoogleCalendarProvider.prototype, 'getExceptions').mockResolvedValue([{ originalDate: '2025-06-02', type: 'deleted' }]);

        expect((await sync()).status).toBe(200);

        const stored = await routinesDAO.findByOwnerAndId('routine-notes', userId);
        expect(stored?.routineExceptions).toContainEqual({ date: '2025-06-02', type: 'skipped' });
        expect(stored && stored.updatedTs > NOTES_EDITED).toBe(true);
        expect(stored?.notesEditedTs).toBe(NOTES_EDITED);
        const ops = await operationsDAO.findArray({ entityId: 'routine-notes', entityType: 'routine' });
        expect(ops.map((op) => op.snapshot)).toEqual([stored]);
    });

    it('still takes newer notes from Google after a run that only reconciled an exception', async () => {
        const { userId, sync } = await startSyncAsAlice();
        await routinesDAO.insertOne(makeLinkedRoutine(userId));
        vi.spyOn(GoogleCalendarProvider.prototype, 'listEventsFull').mockResolvedValue({ events: [], nextSyncToken: 'tok-1' });
        vi.spyOn(GoogleCalendarProvider.prototype, 'getExceptions').mockResolvedValue([{ originalDate: '2025-06-02', type: 'deleted' }]);
        expect((await sync()).status).toBe(200);
        const afterExceptionRun = await routinesDAO.findByOwnerAndId('routine-notes', userId);
        expect(afterExceptionRun && afterExceptionRun.updatedTs > GOOGLE_EDITED).toBe(true);

        // The next run finds the description Google changed BEFORE that exception write.
        vi.spyOn(GoogleCalendarProvider.prototype, 'listEventsIncremental').mockResolvedValue({
            events: [masterWithDescription('<p>new desc</p>')],
            nextSyncToken: 'tok-2',
        });
        expect((await sync()).status).toBe(200);

        const stored = await routinesDAO.findByOwnerAndId('routine-notes', userId);
        expect(stored?.routineExceptions).toContainEqual({ date: '2025-06-02', type: 'skipped' });
        expect(stored?.template.notes).toBe('new desc');
    });
});
