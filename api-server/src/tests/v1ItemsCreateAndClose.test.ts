/**
 * One-call item gestures an assistant relies on: `POST /v1/items` creating an already-clarified item,
 * and `closingNote` on complete / trash recording how the item ended in the same write.
 */
import dayjs from 'dayjs';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { issueApiToken } from '../auth/apiTokens.js';
import { __resetDefaultStoreForTests } from '../auth/rateLimitMiddleware.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import { localDateInTimezone } from '../lib/userTimezone.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { v1ItemsRoutes } from '../routes/v1/items.js';
import type { ApiTokenScope, ItemInterface } from '../types/entities.js';

const app = new Hono().route('/v1', v1ItemsRoutes);
const USER_ID = 'user-create-close';
const FULL_SCOPES: ApiTokenScope[] = ['items.capture', 'items.read', 'items.write'];

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    await Promise.all(['items', 'operations', 'apiTokens', 'deviceSyncState'].map((name) => db.collection(name).deleteMany({})));
    __resetDefaultStoreForTests();
});

async function mintToken(scopes = FULL_SCOPES): Promise<string> {
    const { plaintext } = await issueApiToken(USER_ID, 'test', scopes);
    return plaintext;
}

async function post(token: string, path: string, body?: unknown) {
    const res = await app.fetch(
        new Request(`http://localhost:4000/v1${path}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
    );
    const payload = (await res.json()) as ItemInterface & { code?: string; extra?: unknown; requiredScope?: string };
    return { status: res.status, isReplay: res.headers.get('X-Idempotent-Replay') === 'true', payload };
}

const countItems = () => db.collection('items').countDocuments({ user: USER_ID });
const countOps = () => db.collection('operations').countDocuments({ user: USER_ID });

async function storedItem(id: string | undefined): Promise<ItemInterface> {
    const row = await itemsDAO.findByOwnerAndId(id ?? '', USER_ID);
    if (!row) throw new Error('expected a stored item');
    return row;
}

describe('POST /v1/items — creating a clarified item in one call', () => {
    const NEXT_ACTION = { title: 'Call the plumber', status: 'nextAction', energy: 'low', time: 10, workContextIds: ['phone'], expectedBy: '2099-01-05' };

    it.each([
        ['nextAction', { energy: 'low', time: 10, workContextIds: ['phone'], urgent: true, expectedBy: '2099-01-05', ignoreBefore: '2099-01-01' }],
        ['waitingFor', { waitingForPersonId: 'dana', peopleIds: ['dana'], expectedBy: '2099-01-05' }],
        ['somedayMaybe', { ignoreBefore: '2099-01-01' }],
        ['calendar', { timeStart: '2099-01-05T10:00:00', timeEnd: '2099-01-05T11:00:00' }],
        ['calendar', { allDay: true, timeStart: '2099-01-05', timeEnd: '2099-01-06' }],
    ])('creates a %s with its fields, stored and logged as a single create op', async (status, fields) => {
        const { status: httpStatus, payload } = await post(await mintToken(), '/items', { title: 'Clarified', status, ...fields });
        expect(httpStatus).toBe(201);
        expect(payload).toMatchObject({ title: 'Clarified', status, ...fields });
        expect(await storedItem(payload._id)).toMatchObject({ status, ...fields });
        const ops = await db.collection('operations').find({ user: USER_ID }).toArray();
        expect(ops).toHaveLength(1);
        expect(ops[0]).toMatchObject({ opType: 'create', entityId: payload._id, snapshot: { status, ...fields } });
    });

    it('gives the new next action a priority rank, like a clarified capture', async () => {
        const { payload } = await post(await mintToken(), '/items', NEXT_ACTION);
        expect((await storedItem(payload._id)).rank).toEqual(expect.any(String));
    });

    it('an explicit inbox status is a plain capture', async () => {
        const { status, payload } = await post(await mintToken(['items.capture']), '/items', { title: 'Raw', status: 'inbox' });
        expect(status).toBe(201);
        expect(payload.status).toBe('inbox');
    });

    it('treats null and allDay: false as not sent', async () => {
        const body = { title: 'Meet', status: 'calendar', timeStart: '2099-01-05T10:00:00', timeEnd: '2099-01-05T11:00:00', allDay: false, peopleIds: null };
        const { status, payload } = await post(await mintToken(), '/items', body);
        expect(status).toBe(201);
        const row = await storedItem(payload._id);
        expect(row).not.toHaveProperty('allDay');
        expect(row).not.toHaveProperty('peopleIds');
    });

    it.each([
        [
            'a field the status does not allow',
            { status: 'calendar', timeStart: '2099-01-05T10:00:00', timeEnd: '2099-01-05T11:00:00', energy: 'low' },
            'status_field_violation',
        ],
        ['a clarifying field with no status', { expectedBy: '2099-01-05' }, 'status_field_violation'],
        ['a malformed field', { status: 'nextAction', energy: 'extreme' }, 'invalid_operation'],
        ['date-only times without allDay', { status: 'calendar', timeStart: '2099-01-05', timeEnd: '2099-01-06' }, 'invalid_all_day_times'],
        ['a calendar item with no time', { status: 'calendar' }, 'missing_calendar_times'],
        [
            'a timed event ending before it starts',
            { status: 'calendar', timeStart: '2099-01-05T11:00:00', timeEnd: '2099-01-05T10:00:00' },
            'invalid_time_range',
        ],
        ['a closed status', { status: 'done' }, 'invalid_status'],
        ['trash', { status: 'trash' }, 'invalid_status'],
        ['an unknown status', { status: 'soon' }, 'invalid_status'],
    ])('refuses %s and writes nothing', async (_case, fields, code) => {
        const { status, payload } = await post(await mintToken(), '/items', { title: 'Bad', ...fields });
        expect(status).toBe(400);
        expect(payload.code).toBe(code);
        expect(await countItems()).toBe(0);
        expect(await countOps()).toBe(0);
    });

    it('needs items.write beyond the inbox — a capture-only token cannot fill the other lists', async () => {
        const { status, payload } = await post(await mintToken(['items.capture', 'items.read']), '/items', NEXT_ACTION);
        expect(status).toBe(403);
        expect(payload).toMatchObject({ code: 'forbidden_scope', requiredScope: 'items.write' });
        expect(await countItems()).toBe(0);
    });

    it('an identical retry replays the first item instead of adding a twin', async () => {
        const token = await mintToken();
        const first = await post(token, '/items', NEXT_ACTION);
        const retry = await post(token, '/items', { ...NEXT_ACTION });
        expect(retry.isReplay).toBe(true);
        expect(retry.payload._id).toBe(first.payload._id);
        expect(await countItems()).toBe(1);
    });

    it('the same title on another date or list is a different item, not a replay', async () => {
        const token = await mintToken();
        await post(token, '/items', NEXT_ACTION);
        await post(token, '/items', { ...NEXT_ACTION, expectedBy: '2099-02-05' });
        await post(token, '/items', { title: NEXT_ACTION.title });
        expect(await countItems()).toBe(3);
    });

    it('a bulk import row stays a plain inbox capture, whatever else it carries', async () => {
        const row = { title: 'Imported', externalId: 'legacy-1', status: 'nextAction', energy: 'low' };
        const { status } = await post(await mintToken(['items.capture']), '/items/bulk', { items: [row] });
        expect(status).toBe(200);
        const stored = await itemsDAO.findOne({ user: USER_ID });
        expect(stored?.status).toBe('inbox');
        expect(stored).not.toHaveProperty('energy');
    });

    it('externalId stays strictly idempotent for a clarified item, even under concurrent posts', async () => {
        const token = await mintToken();
        const body = { ...NEXT_ACTION, externalId: 'mail-1' };
        const replies = await Promise.all([post(token, '/items', body), post(token, '/items', body), post(token, '/items', body)]);
        expect(new Set(replies.map(({ payload }) => payload._id)).size).toBe(1);
        expect(await countItems()).toBe(1);
    });
});

describe('closingNote on complete and trash', () => {
    async function seedItem(overrides: Partial<ItemInterface> = {}): Promise<string> {
        const now = dayjs().subtract(1, 'day').toISOString();
        const id = crypto.randomUUID();
        await itemsDAO.insertOne({
            _id: id,
            user: USER_ID,
            status: 'nextAction',
            title: 'Pay the bill',
            notes: '1. Pay',
            createdTs: now,
            updatedTs: now,
            ...overrides,
        });
        return id;
    }

    async function reportTimezone(timezone: string) {
        await db.collection('deviceSyncState').insertOne({ _id: 'device-1' as never, user: USER_ID, timezone, lastSyncedTs: dayjs().toISOString() });
    }

    it.each([
        ['complete', 'done'],
        ['trash', 'trash'],
    ])('POST /%s writes the dated note on top of the notes and closes the item in one op', async (verb, closedStatus) => {
        const id = await seedItem();
        const { status, payload } = await post(await mintToken(), `/items/${id}/${verb}`, { closingNote: 'Paid online.' });
        const notes = `**Closed (${localDateInTimezone('UTC')}):** Paid online.\n\n1. Pay`;
        expect(status).toBe(200);
        expect(payload).toMatchObject({ status: closedStatus, notes });
        expect(await storedItem(id)).toMatchObject({ status: closedStatus, notes });
        const ops = await db.collection('operations').find({ entityId: id }).toArray();
        expect(ops).toHaveLength(1);
        expect(ops[0]).toMatchObject({ snapshot: { status: closedStatus, notes } });
    });

    // UTC+14 and UTC-11 are never on the same calendar day, so one of them always differs from UTC.
    it.each(['Pacific/Kiritimati', 'Pacific/Pago_Pago'])("dates the note by the user's own day (%s)", async (timezone) => {
        await reportTimezone(timezone);
        const id = await seedItem();
        const { payload } = await post(await mintToken(), `/items/${id}/complete`, { closingNote: 'Paid.' });
        expect(payload.notes).toContain(`**Closed (${localDateInTimezone(timezone)}):** Paid.`);
    });

    it.each(['complete', 'trash'])('POST /%s without a note leaves the notes alone', async (verb) => {
        const id = await seedItem();
        const { payload } = await post(await mintToken(), `/items/${id}/${verb}`);
        expect(payload.notes).toBe('1. Pay');
    });

    it.each(['complete', 'trash'])('a repeated POST /%s does not stack a second note', async (verb) => {
        const id = await seedItem();
        const token = await mintToken();
        const first = await post(token, `/items/${id}/${verb}`, { closingNote: 'Paid.' });
        const retry = await post(token, `/items/${id}/${verb}`, { closingNote: 'Paid.' });
        expect(retry.isReplay).toBe(true);
        expect(retry.payload.notes).toBe(first.payload.notes);
    });

    it('trashing an item that is already done is a new step, so its note goes above the first', async () => {
        const id = await seedItem();
        const token = await mintToken();
        await post(token, `/items/${id}/complete`, { closingNote: 'Paid.' });
        const { payload } = await post(token, `/items/${id}/trash`, { closingNote: 'Entered twice.' });
        expect(payload.notes).toMatch(/Entered twice\.\n\n\*\*Closed \(.*\):\*\* Paid\.\n\n1\. Pay$/);
    });

    it.each(['complete', 'trash'])('POST /%s refuses a blank note and leaves the item open', async (verb) => {
        const id = await seedItem();
        const { status, payload } = await post(await mintToken(), `/items/${id}/${verb}`, { closingNote: ' ' });
        expect(status).toBe(400);
        expect(payload.code).toBe('invalid_closing_note');
        expect((await storedItem(id)).status).toBe('nextAction');
    });
});
