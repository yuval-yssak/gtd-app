/** Public-API CRUD for /v1/people (Phase 2 step 3). Asserts: scope gating, body validation
 * (incl. forbidden_field detection on PATCH), apply-pipeline integration, and idempotent delete.
 * Read-side pagination + tenant isolation lives in `v1References.test.ts`. */
/** biome-ignore-all lint/style/noNonNullAssertion: test code asserts status before using ! */
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { issueApiToken } from '../auth/apiTokens.js';
import { __resetDefaultStoreForTests } from '../auth/rateLimitMiddleware.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import peopleDAO from '../dataAccess/peopleDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import { isMissedPush } from '../lib/calendarPushback.js';
import { auth, closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { v1PeopleRoutes } from '../routes/v1/people.js';
import type { ApiTokenScope, ItemInterface, PersonInterface } from '../types/entities.js';
import { oauthLogin, SESSION_COOKIE } from './helpers.js';

const app = new Hono().on(['GET', 'POST'], '/auth/*', (c) => auth.handler(c.req.raw)).route('/v1', v1PeopleRoutes);

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    await Promise.all([
        db.collection('user').deleteMany({}),
        db.collection('session').deleteMany({}),
        db.collection('account').deleteMany({}),
        db.collection('verification').deleteMany({}),
        db.collection('apiTokens').deleteMany({}),
        db.collection('people').deleteMany({}),
        db.collection('items').deleteMany({}),
        db.collection('routines').deleteMany({}),
        db.collection('operations').deleteMany({}),
    ]);
    __resetDefaultStoreForTests();
    vi.restoreAllMocks();
});

async function login(): Promise<string> {
    const { sessionCookie } = await oauthLogin(app, 'google');
    const sessionRes = await app.fetch(new Request('http://localhost:4000/auth/get-session', { headers: { Cookie: `${SESSION_COOKIE}=${sessionCookie}` } }));
    const { user } = (await sessionRes.json()) as { user: { id: string } };
    return user.id;
}

async function tokenWith(userId: string, scopes: ApiTokenScope[]): Promise<string> {
    const { plaintext } = await issueApiToken(userId, 't', scopes);
    return plaintext;
}

interface PublicPerson {
    _id: string;
    name: string;
    email?: string;
    phone?: string;
    notes?: string;
}

describe('POST /v1/people', () => {
    it('creates a person with optional fields and writes a create op', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        const res = await app.fetch(
            new Request('http://localhost:4000/v1/people', {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'Alice', email: 'alice@example.com', notes: 'team lead' }),
            }),
        );
        expect(res.status).toBe(201);
        const body = (await res.json()) as PublicPerson;
        expect(body.name).toBe('Alice');
        expect(body.email).toBe('alice@example.com');
        expect(body.notes).toBe('team lead');
        const stored = await peopleDAO.findByOwnerAndId(body._id, userId);
        expect(stored?.name).toBe('Alice');
        const ops = await operationsDAO.findArray({ entityId: body._id });
        expect(ops).toHaveLength(1);
        expect(ops[0]?.opType).toBe('create');
    });

    it('rejects missing name', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        const res = await app.fetch(
            new Request('http://localhost:4000/v1/people', {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: 'a@b.com' }),
            }),
        );
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('invalid_name');
    });

    it('returns 403 for read-only token', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.read']);
        const res = await app.fetch(
            new Request('http://localhost:4000/v1/people', {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'A' }),
            }),
        );
        expect(res.status).toBe(403);
    });
});

describe('GET /v1/people/:id', () => {
    it('returns the row', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.read']);
        await peopleDAO.insertOne({ _id: 'p-1', user: userId, name: 'Bob', createdTs: '2026-01-01T00:00:00.000Z', updatedTs: '2026-01-01T00:00:00.000Z' });
        const res = await app.fetch(new Request('http://localhost:4000/v1/people/p-1', { headers: { Authorization: `Bearer ${token}` } }));
        expect(res.status).toBe(200);
        expect(((await res.json()) as PublicPerson).name).toBe('Bob');
    });

    it('returns 404 when missing', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.read']);
        const res = await app.fetch(new Request('http://localhost:4000/v1/people/nope', { headers: { Authorization: `Bearer ${token}` } }));
        expect(res.status).toBe(404);
    });
});

describe('PATCH /v1/people/:id', () => {
    it('updates allowlisted fields and preserves the rest', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        await peopleDAO.insertOne({
            _id: 'p-1',
            user: userId,
            name: 'Alice',
            email: 'old@x.com',
            phone: '555-1234',
            createdTs: '2026-01-01T00:00:00.000Z',
            updatedTs: '2026-01-01T00:00:00.000Z',
        });
        const res = await app.fetch(
            new Request('http://localhost:4000/v1/people/p-1', {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: 'new@x.com' }),
            }),
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as PublicPerson;
        expect(body.email).toBe('new@x.com');
        expect(body.name).toBe('Alice'); // untouched
        expect(body.phone).toBe('555-1234'); // untouched
    });

    it('rejects forbidden_field on caller-supplied user', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        await peopleDAO.insertOne({ _id: 'p-1', user: userId, name: 'A', createdTs: '2026-01-01T00:00:00.000Z', updatedTs: '2026-01-01T00:00:00.000Z' });
        const res = await app.fetch(
            new Request('http://localhost:4000/v1/people/p-1', {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ user: 'someone-else' }),
            }),
        );
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('forbidden_field');
    });

    it('rejects empty body', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        await peopleDAO.insertOne({ _id: 'p-1', user: userId, name: 'A', createdTs: '2026-01-01T00:00:00.000Z', updatedTs: '2026-01-01T00:00:00.000Z' });
        const res = await app.fetch(
            new Request('http://localhost:4000/v1/people/p-1', {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
            }),
        );
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('empty_body');
    });
});

describe('DELETE /v1/people/:id', () => {
    it('deletes and is idempotent', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        await peopleDAO.insertOne({ _id: 'p-1', user: userId, name: 'A', createdTs: '2026-01-01T00:00:00.000Z', updatedTs: '2026-01-01T00:00:00.000Z' });
        const r1 = await app.fetch(new Request('http://localhost:4000/v1/people/p-1', { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }));
        expect(r1.status).toBe(200);
        const r2 = await app.fetch(new Request('http://localhost:4000/v1/people/p-1', { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }));
        expect(r2.status).toBe(200);
        const body = (await r2.json()) as { alreadyDeleted: boolean };
        expect(body.alreadyDeleted).toBe(true);
    });
});

// Validation regression: optional string fields each get their own invalid_<field> code so that
// e.g. an integration with a mistyped phone field gets a helpful error rather than a generic 400.
describe('POST /v1/people validation', () => {
    it('rejects non-string email', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        const res = await app.fetch(
            new Request('http://localhost:4000/v1/people', {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'A', email: 42 }),
            }),
        );
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('invalid_email');
    });

    it('rejects empty externalCalendarId (string but blank)', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        const res = await app.fetch(
            new Request('http://localhost:4000/v1/people', {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'A', externalCalendarId: '   ' }),
            }),
        );
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('invalid_externalCalendarId');
    });

    it('rejects forbidden_field on POST (caller-supplied user)', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        const res = await app.fetch(
            new Request('http://localhost:4000/v1/people', {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'A', user: 'attacker' }),
            }),
        );
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('forbidden_field');
    });
});

// Tenant-isolation regression — see workContexts test for why these are pinned.
describe('tenant isolation', () => {
    it("PATCH targeting another user's row returns 404 and does not modify it", async () => {
        const aliceId = await login();
        const aliceToken = await tokenWith(aliceId, ['people.write']);
        await peopleDAO.insertOne({
            _id: 'p-bob',
            user: 'bob-user-id',
            name: 'Bob',
            createdTs: '2026-01-01T00:00:00.000Z',
            updatedTs: '2026-01-01T00:00:00.000Z',
        });
        const res = await app.fetch(
            new Request('http://localhost:4000/v1/people/p-bob', {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'pwned' }),
            }),
        );
        expect(res.status).toBe(404);
        const stored = await peopleDAO.findByOwnerAndId('p-bob', 'bob-user-id');
        expect(stored?.name).toBe('Bob');
        const ops = await operationsDAO.findArray({ entityId: 'p-bob' });
        expect(ops).toHaveLength(0);
    });

    // Guards the tool/API docs: the public delete goes through the apply pipeline, whose
    // reference-cascade step strips the id from referencing items (see referenceCascades.ts) —
    // it must never leave `waitingForPersonId` / `peopleIds` dangling.
    it('cascades to referencing items: unsets waitingForPersonId, pulls from peopleIds, and breadcrumbs the title', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        const ts = '2026-01-01T00:00:00.000Z';
        await peopleDAO.insertOne({ _id: 'p-jane', user: userId, name: 'Jane Doe', createdTs: ts, updatedTs: ts });
        await itemsDAO.insertOne({
            _id: 'i-wf',
            user: userId,
            status: 'waitingFor',
            title: 'Reply',
            createdTs: ts,
            updatedTs: ts,
            waitingForPersonId: 'p-jane',
            peopleIds: ['p-jane', 'p-other'],
        });
        const res = await app.fetch(new Request('http://localhost:4000/v1/people/p-jane', { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }));
        expect(res.status).toBe(200);
        const item = await itemsDAO.findByOwnerAndId('i-wf', userId);
        expect(item).not.toBeNull();
        expect(item).not.toHaveProperty('waitingForPersonId');
        expect(item?.peopleIds).toEqual(['p-other']);
        expect(item?.status).toBe('waitingFor');
        expect(item?.title).toBe('Reply [person removed: Jane Doe] [was waiting for: Jane Doe]');
    });

    it("DELETE targeting another user's row returns 200 alreadyDeleted (the row remains)", async () => {
        const aliceId = await login();
        const aliceToken = await tokenWith(aliceId, ['people.write']);
        await peopleDAO.insertOne({
            _id: 'p-bob',
            user: 'bob-user-id',
            name: 'Bob',
            createdTs: '2026-01-01T00:00:00.000Z',
            updatedTs: '2026-01-01T00:00:00.000Z',
        });
        const res = await app.fetch(
            new Request('http://localhost:4000/v1/people/p-bob', { method: 'DELETE', headers: { Authorization: `Bearer ${aliceToken}` } }),
        );
        expect(res.status).toBe(200);
        const stored = await peopleDAO.findByOwnerAndId('p-bob', 'bob-user-id');
        expect(stored?.name).toBe('Bob');
        // Critically: no delete op should be logged for Bob's tenant either.
        const ops = await operationsDAO.findArray({ entityId: 'p-bob' });
        expect(ops).toHaveLength(0);
    });
});

// `archived` (soft retire) mirrors the /v1/work-contexts contract: writable via POST/PATCH,
// projected only when set, preserved by unrelated PATCHes.
describe('archived flag on /v1/people', () => {
    async function createPerson(token: string, body: Record<string, unknown>) {
        return app.fetch(
            new Request('http://localhost:4000/v1/people', {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            }),
        );
    }

    async function patchPerson(token: string, id: string, body: Record<string, unknown>) {
        return app.fetch(
            new Request(`http://localhost:4000/v1/people/${id}`, {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            }),
        );
    }

    it('POST accepts archived and the projection returns it; unset rows omit the key', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        const archivedRes = await createPerson(token, { name: 'Former Colleague', archived: true });
        expect(archivedRes.status).toBe(201);
        expect(((await archivedRes.json()) as { archived?: boolean }).archived).toBe(true);

        const plainRes = await createPerson(token, { name: 'Active Colleague' });
        expect(plainRes.status).toBe(201);
        expect('archived' in ((await plainRes.json()) as Record<string, unknown>)).toBe(false);
    });

    it('rejects a non-boolean archived with invalid_archived', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        const res = await createPerson(token, { name: 'X', archived: 1 });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('invalid_archived');
    });

    it('a notes-only PATCH preserves archived', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        const created = (await (await createPerson(token, { name: 'Parked', archived: true })).json()) as { _id: string };
        const patched = await patchPerson(token, created._id, { notes: 'left the org' });
        expect(patched.status).toBe(200);
        expect((await patched.json()) as object).toMatchObject({ name: 'Parked', notes: 'left the org', archived: true });
    });
});

describe('POST /v1/people/:id/merge', () => {
    const ts = '2026-01-01T00:00:00.000Z';

    function person(userId: string, fields: Partial<PersonInterface> & Pick<PersonInterface, '_id' | 'name'>): PersonInterface {
        return { user: userId, createdTs: ts, updatedTs: ts, ...fields };
    }

    function item(userId: string, fields: Partial<ItemInterface> & Pick<ItemInterface, '_id' | 'title' | 'status'>): ItemInterface {
        return { user: userId, createdTs: ts, updatedTs: ts, ...fields };
    }

    async function merge(token: string, mergeId: string, body: unknown): Promise<Response> {
        return app.fetch(
            new Request(`http://localhost:4000/v1/people/${mergeId}/merge`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            }),
        );
    }

    async function seedTwoGilads(userId: string): Promise<void> {
        await peopleDAO.insertOne(person(userId, { _id: 'p-keep', name: 'Gilad', email: 'gilad@example.com' }));
        await peopleDAO.insertOne(person(userId, { _id: 'p-dup', name: 'Gilad K', phone: '+972-50-000-0000' }));
    }

    it('repoints every item that names the merged person, in any status, without touching titles', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        await seedTwoGilads(userId);
        await itemsDAO.insertOne(item(userId, { _id: 'i-na', title: 'Plan pen test', status: 'nextAction', peopleIds: ['p-dup', 'p-other'] }));
        await itemsDAO.insertOne(item(userId, { _id: 'i-both', title: 'Sync', status: 'done', peopleIds: ['p-keep', 'p-dup'] }));
        await itemsDAO.insertOne(item(userId, { _id: 'i-wf', title: 'Quote', status: 'waitingFor', waitingForPersonId: 'p-dup', expectedBy: '2026-02-01' }));
        await itemsDAO.insertOne(item(userId, { _id: 'i-trash', title: 'Old', status: 'trash', peopleIds: ['p-dup'] }));
        await itemsDAO.insertOne(item(userId, { _id: 'i-untouched', title: 'Other', status: 'nextAction', peopleIds: ['p-other'] }));

        const res = await merge(token, 'p-dup', { intoId: 'p-keep' });

        expect(res.status).toBe(200);
        const byId = async (id: string) => itemsDAO.findByOwnerAndId(id, userId);
        expect(await byId('i-na')).toMatchObject({ title: 'Plan pen test', peopleIds: ['p-keep', 'p-other'] });
        expect(await byId('i-both')).toMatchObject({ title: 'Sync', peopleIds: ['p-keep'] });
        expect(await byId('i-wf')).toMatchObject({ title: 'Quote', waitingForPersonId: 'p-keep' });
        expect(await byId('i-trash')).toMatchObject({ title: 'Old', peopleIds: ['p-keep'] });
        expect(await byId('i-untouched')).toMatchObject({ updatedTs: ts });
        expect(await operationsDAO.findArray({ entityType: 'item', entityId: 'i-untouched' })).toHaveLength(0);
        expect(await operationsDAO.findArray({ entityType: 'item', entityId: 'i-wf', opType: 'update' })).toHaveLength(1);
    });

    it('repoints routine templates that name the merged person and keeps the rest of the template', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        await seedTwoGilads(userId);
        await routinesDAO.insertOne({
            _id: 'r-pentest',
            user: userId,
            title: 'Kick off yearly penetration test',
            routineType: 'nextAction',
            rrule: 'FREQ=YEARLY',
            template: { notes: 'Email Comsec', energy: 'medium', time: 30, peopleIds: ['p-dup'] },
            active: true,
            createdTs: ts,
            updatedTs: ts,
        });

        const res = await merge(token, 'p-dup', { intoId: 'p-keep' });

        expect(res.status).toBe(200);
        const routine = await routinesDAO.findByOwnerAndId('r-pentest', userId);
        expect(routine?.template).toEqual({ notes: 'Email Comsec', energy: 'medium', time: 30, peopleIds: ['p-keep'] });
        expect(await operationsDAO.findArray({ entityType: 'routine', entityId: 'r-pentest', opType: 'update' })).toHaveLength(1);
    });

    it('deletes the merged person, fills the kept one’s missing details, and reports what moved', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        await seedTwoGilads(userId);
        await itemsDAO.insertOne(item(userId, { _id: 'i-na', title: 'Plan', status: 'nextAction', peopleIds: ['p-dup'] }));

        const res = await merge(token, 'p-dup', { intoId: 'p-keep' });

        expect(await res.json()).toMatchObject({
            _id: 'p-keep',
            name: 'Gilad',
            email: 'gilad@example.com',
            phone: '+972-50-000-0000',
            mergedFrom: { _id: 'p-dup', name: 'Gilad K', itemsUpdated: 1, routinesUpdated: 0 },
        });
        expect(await peopleDAO.findByOwnerAndId('p-dup', userId)).toBeNull();
        expect(await peopleDAO.findByOwnerAndId('p-keep', userId)).toMatchObject({ phone: '+972-50-000-0000' });
        expect(await operationsDAO.findArray({ entityType: 'person', entityId: 'p-dup', opType: 'delete' })).toHaveLength(1);
    });

    it('finishes a merge that stopped before deleting the duplicate, without repeating the notes', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        // The state a first run leaves when it dies after absorbing the details: notes already folded in.
        await peopleDAO.insertOne(person(userId, { _id: 'p-keep', name: 'Gilad', notes: 'CISO\n\nFrom Gilad K: Prefers WhatsApp' }));
        await peopleDAO.insertOne(person(userId, { _id: 'p-dup', name: 'Gilad K', notes: 'Prefers WhatsApp' }));

        const res = await merge(token, 'p-dup', { intoId: 'p-keep' });

        expect(res.status).toBe(200);
        expect(await peopleDAO.findByOwnerAndId('p-keep', userId)).toMatchObject({ notes: 'CISO\n\nFrom Gilad K: Prefers WhatsApp' });
        expect(await peopleDAO.findByOwnerAndId('p-dup', userId)).toBeNull();
    });

    it('leaves an in-sync Google-linked item in sync, so the missed-push sweep does not re-send it', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        await seedTwoGilads(userId);
        await itemsDAO.insertOne(
            item(userId, {
                _id: 'i-cal',
                title: 'Pen test kickoff',
                status: 'done',
                peopleIds: ['p-dup'],
                calendarEventId: 'ev1',
                calendarIntegrationId: 'int1',
                lastPushedToGCalTs: ts,
            }),
        );
        await itemsDAO.insertOne(
            item(userId, {
                _id: 'i-pending',
                title: 'Unpushed edit',
                status: 'calendar',
                peopleIds: ['p-dup'],
                calendarEventId: 'ev2',
                calendarIntegrationId: 'int1',
                updatedTs: '2026-01-02T00:00:00.000Z',
                lastPushedToGCalTs: ts,
            }),
        );

        await merge(token, 'p-dup', { intoId: 'p-keep' });

        const inSync = await itemsDAO.findByOwnerAndId('i-cal', userId);
        const pending = await itemsDAO.findByOwnerAndId('i-pending', userId);
        if (!inSync || !pending) throw new Error('expected both linked items');
        expect(isMissedPush(inSync)).toBe(false);
        // An edit Google never received stays pending — the merge must not mark it pushed.
        expect(isMissedPush(pending)).toBe(true);
    });

    it('refuses to merge a person into itself', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        await seedTwoGilads(userId);

        const res = await merge(token, 'p-dup', { intoId: 'p-dup' });

        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('same_person');
    });

    it('refuses a body without intoId', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);

        const res = await merge(token, 'p-dup', {});

        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('invalid_into_id');
    });

    it("returns 404 when either person is missing or another user's, and changes nothing", async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.write']);
        await peopleDAO.insertOne(person(userId, { _id: 'p-dup', name: 'Gilad K' }));
        await peopleDAO.insertOne(person('bob-user-id', { _id: 'p-bob', name: 'Bob' }));
        await itemsDAO.insertOne(item(userId, { _id: 'i-na', title: 'Plan', status: 'nextAction', peopleIds: ['p-dup'] }));

        const intoForeign = await merge(token, 'p-dup', { intoId: 'p-bob' });
        const fromMissing = await merge(token, 'p-nobody', { intoId: 'p-dup' });

        expect(intoForeign.status).toBe(404);
        expect(fromMissing.status).toBe(404);
        expect(await peopleDAO.findByOwnerAndId('p-dup', userId)).not.toBeNull();
        expect(await itemsDAO.findByOwnerAndId('i-na', userId)).toMatchObject({ peopleIds: ['p-dup'] });
    });

    it('returns 403 for a people.read-only token', async () => {
        const userId = await login();
        const token = await tokenWith(userId, ['people.read']);

        const res = await merge(token, 'p-dup', { intoId: 'p-keep' });

        expect(res.status).toBe(403);
    });
});
