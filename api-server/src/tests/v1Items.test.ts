/** biome-ignore-all lint/style/noNonNullAssertion: test code asserts status before using ! */
import dayjs from 'dayjs';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { issueApiToken } from '../auth/apiTokens.js';
import { __resetDefaultStoreForTests } from '../auth/rateLimitMiddleware.js';
import calendarIntegrationsDAO from '../dataAccess/calendarIntegrationsDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import { TRASH_GOOGLE_NOTICES } from '../lib/trashGoogleEffect.js';
import { auth, closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { v1ItemsRoutes } from '../routes/v1/items.js';
import type { PublicItem } from '../routes/v1/projections/item.js';
import type { ApiTokenInterface, ItemInterface, OperationInterface } from '../types/entities.js';
import { oauthLogin, SESSION_COOKIE } from './helpers.js';

const app = new Hono().on(['GET', 'POST'], '/auth/*', (c) => auth.handler(c.req.raw)).route('/v1', v1ItemsRoutes);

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
        db.collection('items').deleteMany({}),
        db.collection('operations').deleteMany({}),
        db.collection('apiTokens').deleteMany({}),
    ]);
    // Drop the in-process rate-limit counters so the limiter doesn't reject calls in tests
    // that share a token across many requests (e.g. cursor pagination).
    __resetDefaultStoreForTests();
    vi.restoreAllMocks();
});

// ─── Local helpers ──────────────────────────────────────────────────────────

// Google OAuth always returns the same `sub: g1` from the test mock, so a second Google login
// links to the same user. To exercise multi-user behaviour we route the second user through
// GitHub with a distinct email — same trick used by sync.test.ts's loginAsBob().
async function loginAlice(): Promise<string> {
    const { sessionCookie } = await oauthLogin(app, 'google');
    const res = await app.fetch(
        new Request('http://localhost:4000/auth/get-session', {
            headers: { Cookie: `${SESSION_COOKIE}=${sessionCookie}` },
        }),
    );
    const { user } = (await res.json()) as { user: { id: string } };
    return user.id;
}

async function loginBob(): Promise<string> {
    const { sessionCookie } = await oauthLogin(app, 'github', { email: 'bob@example.com', login: 'bob-gh' });
    const res = await app.fetch(
        new Request('http://localhost:4000/auth/get-session', {
            headers: { Cookie: `${SESSION_COOKIE}=${sessionCookie}` },
        }),
    );
    const { user } = (await res.json()) as { user: { id: string } };
    return user.id;
}

interface IssuedToken {
    plaintext: string;
    userId: string;
    tokenId: string;
}

async function newUserWithToken(who: 'alice' | 'bob' = 'alice', label = 'test'): Promise<IssuedToken> {
    const userId = who === 'alice' ? await loginAlice() : await loginBob();
    // Mint with the full scope set so the existing exhaustive endpoint coverage in this file
    // doesn't have to thread scopes through every callsite. Scope-specific behaviour is exercised
    // in `v1Clarify.test.ts`.
    const { plaintext, record } = await issueApiToken(userId, label, ['items.capture', 'items.read', 'items.write']);
    return { plaintext, userId, tokenId: record._id };
}

interface ApiCallOptions {
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    path: string;
    token?: string;
    body?: unknown;
}

async function callApi({ method, path, token, body }: ApiCallOptions): Promise<Response> {
    const headers = new Headers();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    return app.fetch(
        new Request(`http://localhost:4000${path}`, {
            method,
            headers,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
    );
}

// ─── Auth ───────────────────────────────────────────────────────────────────

describe('v1 bearer auth', () => {
    it('returns 401 when Authorization header is missing', async () => {
        const res = await callApi({ method: 'GET', path: '/v1/items' });
        expect(res.status).toBe(401);
        const body = (await res.json()) as { code: string };
        expect(body.code).toBe('unauthorized');
    });

    it('returns 401 for malformed Bearer values', async () => {
        const res = await callApi({ method: 'GET', path: '/v1/items', token: 'not-a-real-token' });
        expect(res.status).toBe(401);
    });

    it('returns 401 for revoked tokens', async () => {
        const { plaintext, tokenId } = await newUserWithToken();
        await db.collection<ApiTokenInterface>('apiTokens').updateOne({ _id: tokenId }, { $set: { revokedTs: dayjs().toISOString() } });
        const res = await callApi({ method: 'GET', path: '/v1/items', token: plaintext });
        expect(res.status).toBe(401);
    });

    it('rejects tokens that do not start with the gtd_ prefix even when they hash to a stored row', async () => {
        // Defensive: even if someone managed to provision a record with a non-prefixed plaintext,
        // the resolver short-circuits on the prefix check before hashing/lookup.
        const res = await callApi({ method: 'GET', path: '/v1/items', token: 'wrong_prefix_xyz' });
        expect(res.status).toBe(401);
    });

    it('rejects Authorization headers that do not use the Bearer scheme', async () => {
        const { plaintext } = await newUserWithToken();
        const res = await app.fetch(
            new Request('http://localhost:4000/v1/items', {
                method: 'GET',
                headers: { Authorization: `Basic ${plaintext}` },
            }),
        );
        expect(res.status).toBe(401);
    });

    it('bumps lastUsedTs on a successful authenticated call (best-effort)', async () => {
        const { plaintext, tokenId } = await newUserWithToken();
        const before = await db.collection<ApiTokenInterface>('apiTokens').findOne({ _id: tokenId });
        expect(before?.lastUsedTs).toBeUndefined();
        const res = await callApi({ method: 'GET', path: '/v1/items', token: plaintext });
        expect(res.status).toBe(200);
        // Fire-and-forget; poll briefly to avoid flakes if the update hasn't landed yet.
        for (let i = 0; i < 20; i++) {
            const after = await db.collection<ApiTokenInterface>('apiTokens').findOne({ _id: tokenId });
            if (after?.lastUsedTs) return;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error('lastUsedTs was never bumped');
    });
});

// ─── POST /v1/items ─────────────────────────────────────────────────────────

describe('POST /v1/items', () => {
    it('creates an inbox item with title only', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const res = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'Buy milk' } });
        expect(res.status).toBe(201);
        const body = (await res.json()) as ItemInterface;
        expect(body.status).toBe('inbox');
        expect(body.title).toBe('Buy milk');
        expect(body.user).toBe(userId);
        // contentHash is internal — must not leak in API responses.
        expect((body as unknown as { contentHash?: string }).contentHash).toBeUndefined();
        expect(await db.collection('items').countDocuments({ user: userId })).toBe(1);
        expect(await db.collection('operations').countDocuments({ user: userId, opType: 'create' })).toBe(1);
    });

    it('trims whitespace from title and stores the trimmed value', async () => {
        const { plaintext } = await newUserWithToken();
        const res = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: '   spaced out   ' } });
        const body = (await res.json()) as ItemInterface;
        expect(body.title).toBe('spaced out');
    });

    it('rejects empty/whitespace title with invalid_title', async () => {
        const { plaintext } = await newUserWithToken();
        for (const title of ['', '   ']) {
            const res = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title } });
            expect(res.status).toBe(400);
            const body = (await res.json()) as { code: string };
            expect(body.code).toBe('invalid_title');
        }
    });

    it('rejects non-string notes with invalid_notes', async () => {
        const { plaintext } = await newUserWithToken();
        const res = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'ok', notes: 42 } });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { code: string };
        expect(body.code).toBe('invalid_notes');
    });

    it('rejects non-object request bodies with invalid_body', async () => {
        const { plaintext } = await newUserWithToken();
        const res = await app.fetch(
            new Request('http://localhost:4000/v1/items', {
                method: 'POST',
                headers: { Authorization: `Bearer ${plaintext}`, 'Content-Type': 'application/json' },
                body: 'not-json-at-all',
            }),
        );
        expect(res.status).toBe(400);
        const body = (await res.json()) as { code: string };
        expect(body.code).toBe('invalid_body');
    });

    it('externalId dedupe: second call with same externalId returns the original item with X-Idempotent-Replay', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const first = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'A', externalId: 'ext-1' } });
        expect(first.status).toBe(201);
        const firstBody = (await first.json()) as ItemInterface;

        // Different title, same externalId — externalId wins; the original is returned unchanged.
        const second = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'B', externalId: 'ext-1' } });
        expect(second.status).toBe(201);
        expect(second.headers.get('X-Idempotent-Replay')).toBe('true');
        const secondBody = (await second.json()) as ItemInterface;
        expect(secondBody._id).toBe(firstBody._id);
        expect(secondBody.title).toBe('A');
        expect(await db.collection('items').countDocuments({ user: userId })).toBe(1);
    });

    it('content-hash dedupe: same title+notes within 24h returns the existing item', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const first = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'Call dentist', notes: 'morning preferred' } });
        const firstBody = (await first.json()) as ItemInterface;

        const second = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'Call dentist', notes: 'morning preferred' } });
        expect(second.status).toBe(201);
        expect(second.headers.get('X-Idempotent-Replay')).toBe('true');
        const secondBody = (await second.json()) as ItemInterface;
        expect(secondBody._id).toBe(firstBody._id);
        expect(await db.collection('items').countDocuments({ user: userId })).toBe(1);
    });

    it('content-hash dedupe respects the 24h window: same content older than the cutoff creates a new item', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const first = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'Take medication' } });
        const firstBody = (await first.json()) as ItemInterface;
        // Backdate the row outside the dedupe window.
        await db.collection('items').updateOne({ _id: firstBody._id } as never, { $set: { createdTs: dayjs().subtract(25, 'hour').toISOString() } });

        const second = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'Take medication' } });
        expect(second.status).toBe(201);
        expect(second.headers.get('X-Idempotent-Replay')).toBeNull();
        expect(await db.collection('items').countDocuments({ user: userId })).toBe(2);
    });

    it('externalId uniqueness is scoped per user (two users can use the same key)', async () => {
        const a = await newUserWithToken('alice');
        const b = await newUserWithToken('bob');
        const r1 = await callApi({ method: 'POST', path: '/v1/items', token: a.plaintext, body: { title: 'Alice item', externalId: 'shared-key' } });
        const r2 = await callApi({ method: 'POST', path: '/v1/items', token: b.plaintext, body: { title: 'Bob item', externalId: 'shared-key' } });
        expect(r1.status).toBe(201);
        expect(r2.status).toBe(201);
        expect(await db.collection('items').countDocuments({ user: a.userId })).toBe(1);
        expect(await db.collection('items').countDocuments({ user: b.userId })).toBe(1);
    });

    it('records the op with deviceId="api:<tokenId>" so device-scoped sync continues to work', async () => {
        const { plaintext, userId, tokenId } = await newUserWithToken();
        await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'deviceId tag test' } });
        const op = await db.collection<{ deviceId: string }>('operations').findOne({ user: userId } as never);
        expect(op?.deviceId).toBe(`api:${tokenId}`);
    });

    it('records the op snapshot matching the persisted item (round-tripable on other devices)', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const res = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'snap', notes: 'body' } });
        const created = (await res.json()) as ItemInterface;
        const op = await db.collection<{ snapshot: ItemInterface }>('operations').findOne({ user: userId, entityId: created._id } as never);
        expect(op?.snapshot).toMatchObject({ _id: created._id, status: 'inbox', title: 'snap', notes: 'body' });
    });

    it('externalId is strictly idempotent under concurrent posts (race-loser is recovered, not 500)', async () => {
        const { plaintext, userId } = await newUserWithToken();
        // Fire both posts in parallel — under the previous implementation one would 500 with E11000.
        const [r1, r2] = await Promise.all([
            callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'race-A', externalId: 'race-1' } }),
            callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'race-B', externalId: 'race-1' } }),
        ]);
        expect(r1.status).toBe(201);
        expect(r2.status).toBe(201);
        const b1 = (await r1.json()) as ItemInterface;
        const b2 = (await r2.json()) as ItemInterface;
        expect(b1._id).toBe(b2._id);
        // Exactly one row, exactly one create op.
        expect(await db.collection('items').countDocuments({ user: userId, externalId: 'race-1' })).toBe(1);
        expect(await db.collection('operations').countDocuments({ user: userId, opType: 'create' })).toBe(1);
    });
});

// ─── GET /v1/items ──────────────────────────────────────────────────────────

interface SeedItemOptions {
    userId: string;
    id?: string;
    title?: string;
    notes?: string;
    status?: ItemInterface['status'];
    updatedTs?: string;
    createdTs?: string;
    workContextIds?: string[];
    peopleIds?: string[];
    waitingForPersonId?: string;
    energy?: ItemInterface['energy'];
    time?: number;
}

async function seedItem({
    userId,
    id,
    title = 't',
    notes,
    status = 'inbox',
    updatedTs,
    createdTs,
    workContextIds,
    peopleIds,
    waitingForPersonId,
    energy,
    time,
}: SeedItemOptions): Promise<ItemInterface> {
    const _id = id ?? crypto.randomUUID();
    const now = dayjs().toISOString();
    const item: ItemInterface = {
        _id,
        user: userId,
        status,
        title,
        createdTs: createdTs ?? now,
        updatedTs: updatedTs ?? now,
        ...(notes !== undefined ? { notes } : {}),
        ...(workContextIds ? { workContextIds } : {}),
        ...(peopleIds ? { peopleIds } : {}),
        ...(waitingForPersonId ? { waitingForPersonId } : {}),
        ...(energy ? { energy } : {}),
        ...(time !== undefined ? { time } : {}),
    };
    await db.collection('items').insertOne(item as never);
    return item;
}

const titlesOf = (body: { items: PublicItem[] }) => body.items.map((i) => i.title);

// A voice client (or any reader whose tool output is cut off) loses whatever the response puts last.
describe('GET /v1/items — paging that survives a truncated reader', () => {
    async function seedTimeline(userId: string, count: number, extra: Partial<SeedItemOptions> = {}): Promise<void> {
        for (let i = 0; i < count; i++) {
            await seedItem({ userId, title: `t${i}`, updatedTs: dayjs('2024-01-01T00:00:00.000Z').add(i, 'minute').toISOString(), ...extra });
        }
    }

    it.each(['updated', 'priority'])('puts nextCursor and total ahead of items (sort=%s)', async (sort) => {
        const { plaintext, userId } = await newUserWithToken();
        await seedTimeline(userId, 3, { notes: 'long notes '.repeat(50) });

        const res = await callApi({ method: 'GET', path: `/v1/items?limit=2&sort=${sort}`, token: plaintext });
        const text = await res.text();

        expect(Object.keys(JSON.parse(text))).toEqual(['nextCursor', 'total', 'items']);
        expect(text.indexOf('"nextCursor"')).toBeLessThan(text.indexOf('"items"'));
    });

    it.each(['updated', 'priority'])('reports the same total on every page — every matching row, not the page size (sort=%s)', async (sort) => {
        const { plaintext, userId } = await newUserWithToken();
        await seedTimeline(userId, 3);
        await seedItem({ userId, title: 'other status', status: 'nextAction' });

        const first = (await (await callApi({ method: 'GET', path: `/v1/items?status=inbox&limit=2&sort=${sort}`, token: plaintext })).json()) as {
            total: number;
            nextCursor: string;
        };
        const cursor = encodeURIComponent(first.nextCursor);
        const last = (await (
            await callApi({ method: 'GET', path: `/v1/items?status=inbox&limit=2&sort=${sort}&cursor=${cursor}`, token: plaintext })
        ).json()) as {
            total: number;
            nextCursor?: string;
        };

        expect(first.total).toBe(3);
        expect(last.total).toBe(3);
        expect(last.nextCursor).toBeUndefined();
    });

    it('leaves total out under a briefState filter, which is applied after the page is read', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedTimeline(userId, 2);
        const body = (await (await callApi({ method: 'GET', path: '/v1/items?briefState=none', token: plaintext })).json()) as Record<string, unknown>;
        expect(body).not.toHaveProperty('total');
    });

    it('view=compact returns only the fields a scan needs — no notes, no brief', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'call mom', status: 'nextAction', notes: 'a very long prompt', workContextIds: ['phone'] });

        const res = await callApi({ method: 'GET', path: '/v1/items?view=compact', token: plaintext });
        expect(res.status).toBe(200);
        const { items } = (await res.json()) as { items: Record<string, unknown>[] };

        const [item] = items;
        if (!item) throw new Error('expected one item');
        expect(item).toEqual({ _id: expect.any(String), status: 'nextAction', title: 'call mom', workContextIds: ['phone'] });
    });

    it('view=compact still honours a briefState filter, and then reports no total', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedTimeline(userId, 2, { notes: 'never briefed' });

        const unbriefed = (await (await callApi({ method: 'GET', path: '/v1/items?view=compact&briefState=none', token: plaintext })).json()) as Record<
            string,
            unknown
        >;
        const fresh = (await (await callApi({ method: 'GET', path: '/v1/items?view=compact&briefState=fresh', token: plaintext })).json()) as {
            items: unknown[];
        };

        expect(unbriefed).toEqual({ items: [expect.not.objectContaining({ notes: expect.anything() }), expect.anything()] });
        expect(fresh.items).toEqual([]);
    });

    it('view=full is the default and keeps notes and brief', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'call mom', notes: 'details' });
        const { items } = (await (await callApi({ method: 'GET', path: '/v1/items?view=full', token: plaintext })).json()) as { items: PublicItem[] };
        expect(items[0]).toMatchObject({ notes: 'details', brief: null });
    });

    it('rejects an unknown view with invalid_view', async () => {
        const { plaintext } = await newUserWithToken();
        const res = await callApi({ method: 'GET', path: '/v1/items?view=tiny', token: plaintext });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('invalid_view');
    });

    it('workContextId keeps items in ANY of the listed contexts', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'home', workContextIds: ['home'] });
        await seedItem({ userId, title: 'anywhere', workContextIds: ['anywhere', 'phone'] });
        await seedItem({ userId, title: 'office', workContextIds: ['office'] });
        await seedItem({ userId, title: 'no context' });

        const res = await callApi({ method: 'GET', path: '/v1/items?workContextId=home,anywhere', token: plaintext });
        const body = (await res.json()) as { items: PublicItem[]; total: number };

        expect(titlesOf(body).sort()).toEqual(['anywhere', 'home']);
        expect(body.total).toBe(2);
    });

    it('personId keeps items that name ANY of the people in peopleIds or waitingForPersonId', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'with dana', peopleIds: ['dana', 'eli'] });
        await seedItem({ userId, title: 'waiting on gil', status: 'waitingFor', waitingForPersonId: 'gil' });
        await seedItem({ userId, title: 'archived with dana', status: 'done', peopleIds: ['dana'] });
        await seedItem({ userId, title: 'with eli only', peopleIds: ['eli'] });
        await seedItem({ userId, title: 'nobody' });

        const res = await callApi({ method: 'GET', path: '/v1/items?personId=dana,gil', token: plaintext });
        const body = (await res.json()) as { items: PublicItem[]; total: number };

        expect(titlesOf(body).sort()).toEqual(['archived with dana', 'waiting on gil', 'with dana']);
        expect(body.total).toBe(3);
    });

    it('personId reaches trashed items when the status filter asks for them', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'trashed with dana', status: 'trash', peopleIds: ['dana'] });
        await seedItem({ userId, title: 'open with dana', status: 'nextAction', peopleIds: ['dana'] });

        const res = await callApi({ method: 'GET', path: '/v1/items?personId=dana&status=trash', token: plaintext });

        expect(titlesOf((await res.json()) as { items: PublicItem[] })).toEqual(['trashed with dana']);
    });

    it('personId naming no id is refused with invalid_person_id', async () => {
        const { plaintext } = await newUserWithToken();

        const res = await callApi({ method: 'GET', path: '/v1/items?personId=,', token: plaintext });

        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('invalid_person_id');
    });

    it('workContextId pages with a cursor like any other filter', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedTimeline(userId, 3, { workContextIds: ['home'] });
        await seedItem({ userId, title: 'office', workContextIds: ['office'] });

        const first = (await (await callApi({ method: 'GET', path: '/v1/items?workContextId=home&limit=2', token: plaintext })).json()) as {
            items: PublicItem[];
            nextCursor: string;
        };
        const second = (await (
            await callApi({ method: 'GET', path: `/v1/items?workContextId=home&limit=2&cursor=${encodeURIComponent(first.nextCursor)}`, token: plaintext })
        ).json()) as { items: PublicItem[]; nextCursor?: string };

        expect([...titlesOf(first), ...titlesOf(second)]).toEqual(['t2', 't1', 't0']);
        expect(second.nextCursor).toBeUndefined();
    });

    it('rejects a blank workContextId with invalid_work_context_id', async () => {
        const { plaintext } = await newUserWithToken();
        for (const raw of ['', '%20', ',']) {
            const res = await callApi({ method: 'GET', path: `/v1/items?workContextId=${raw}`, token: plaintext });
            expect(res.status).toBe(400);
            expect(((await res.json()) as { code: string }).code).toBe('invalid_work_context_id');
        }
    });
});

describe('GET /v1/items — energy and time filters', () => {
    async function codeOf(path: string, token: string) {
        const res = await callApi({ method: 'GET', path, token });
        return { status: res.status, code: ((await res.json()) as { code: string }).code };
    }

    it('energy keeps items whose energy is ANY of the listed levels', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'low', status: 'nextAction', energy: 'low' });
        await seedItem({ userId, title: 'medium', status: 'nextAction', energy: 'medium' });
        await seedItem({ userId, title: 'high', status: 'nextAction', energy: 'high' });
        await seedItem({ userId, title: 'unrated', status: 'nextAction' });

        const body = (await (await callApi({ method: 'GET', path: '/v1/items?energy=low,medium', token: plaintext })).json()) as {
            items: PublicItem[];
            total: number;
        };

        expect(titlesOf(body).sort()).toEqual(['low', 'medium']);
        expect(body.total).toBe(2);
    });

    it('maxTime keeps items estimated at that many minutes or fewer, leaving out items with no estimate', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: '2 min', status: 'nextAction', time: 2 });
        await seedItem({ userId, title: '5 min', status: 'nextAction', time: 5 });
        await seedItem({ userId, title: '15 min', status: 'nextAction', time: 15 });
        await seedItem({ userId, title: 'no estimate', status: 'nextAction' });

        const body = (await (await callApi({ method: 'GET', path: '/v1/items?maxTime=5', token: plaintext })).json()) as { items: PublicItem[] };

        expect(titlesOf(body).sort()).toEqual(['2 min', '5 min']);
    });

    it('energy and maxTime combine with each other and with the other filters', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'quick low home', status: 'nextAction', energy: 'low', time: 5, workContextIds: ['home'] });
        await seedItem({ userId, title: 'quick high home', status: 'nextAction', energy: 'high', time: 5, workContextIds: ['home'] });
        await seedItem({ userId, title: 'long low home', status: 'nextAction', energy: 'low', time: 60, workContextIds: ['home'] });
        await seedItem({ userId, title: 'quick low office', status: 'nextAction', energy: 'low', time: 5, workContextIds: ['office'] });

        const path = '/v1/items?status=nextAction&energy=low&maxTime=10&workContextId=home&sort=priority';
        const body = (await (await callApi({ method: 'GET', path, token: plaintext })).json()) as { items: PublicItem[]; total: number };

        expect(titlesOf(body)).toEqual(['quick low home']);
        expect(body.total).toBe(1);
    });

    it('ignores empty segments in energy, like workContextId does', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'low', status: 'nextAction', energy: 'low' });
        await seedItem({ userId, title: 'high', status: 'nextAction', energy: 'high' });

        const body = (await (await callApi({ method: 'GET', path: '/v1/items?energy=low,', token: plaintext })).json()) as { items: PublicItem[] };

        expect(titlesOf(body)).toEqual(['low']);
    });

    it('accepts a fractional maxTime', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: '2 min', status: 'nextAction', time: 2 });
        await seedItem({ userId, title: '3 min', status: 'nextAction', time: 3 });

        const body = (await (await callApi({ method: 'GET', path: '/v1/items?maxTime=2.5', token: plaintext })).json()) as { items: PublicItem[] };

        expect(titlesOf(body)).toEqual(['2 min']);
    });

    it('rejects an unknown or blank energy with invalid_energy', async () => {
        const { plaintext } = await newUserWithToken();
        for (const raw of ['', ',', '%20', 'huge', 'low,huge']) {
            expect(await codeOf(`/v1/items?energy=${raw}`, plaintext)).toEqual({ status: 400, code: 'invalid_energy' });
        }
    });

    it('rejects a maxTime that is not a non-negative number of minutes with invalid_max_time', async () => {
        const { plaintext } = await newUserWithToken();
        for (const raw of ['', '%20', 'five', '-1', 'Infinity', '5abc', '0x10', '1e2']) {
            expect(await codeOf(`/v1/items?maxTime=${raw}`, plaintext)).toEqual({ status: 400, code: 'invalid_max_time' });
        }
    });
});

describe('GET /v1/items', () => {
    it('returns items for the authenticated user, sorted by updatedTs DESC', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'oldest', updatedTs: '2024-01-01T00:00:00.000Z' });
        await seedItem({ userId, title: 'middle', updatedTs: '2024-06-01T00:00:00.000Z' });
        await seedItem({ userId, title: 'newest', updatedTs: '2024-12-01T00:00:00.000Z' });

        const res = await callApi({ method: 'GET', path: '/v1/items', token: plaintext });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: ItemInterface[] };
        expect(body.items.map((i) => i.title)).toEqual(['newest', 'middle', 'oldest']);
    });

    it('does not return items belonging to other users', async () => {
        const a = await newUserWithToken('alice');
        const b = await newUserWithToken('bob');
        await seedItem({ userId: a.userId, title: 'alice item' });
        await seedItem({ userId: b.userId, title: 'bob item' });
        const res = await callApi({ method: 'GET', path: '/v1/items', token: a.plaintext });
        const body = (await res.json()) as { items: ItemInterface[] };
        expect(body.items).toHaveLength(1);
        expect(body.items[0]?.title).toBe('alice item');
    });

    it('excludes trash by default', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'kept', status: 'inbox' });
        await seedItem({ userId, title: 'gone', status: 'trash' });
        const res = await callApi({ method: 'GET', path: '/v1/items', token: plaintext });
        const body = (await res.json()) as { items: ItemInterface[] };
        expect(body.items.map((i) => i.title)).toEqual(['kept']);
    });

    it('filters by status (single)', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'a', status: 'inbox' });
        await seedItem({ userId, title: 'b', status: 'nextAction' });
        const res = await callApi({ method: 'GET', path: '/v1/items?status=nextAction', token: plaintext });
        const body = (await res.json()) as { items: ItemInterface[] };
        expect(body.items.map((i) => i.title)).toEqual(['b']);
    });

    it('filters by multiple statuses (comma-separated)', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'a', status: 'inbox' });
        await seedItem({ userId, title: 'b', status: 'nextAction' });
        await seedItem({ userId, title: 'c', status: 'done' });
        const res = await callApi({ method: 'GET', path: '/v1/items?status=inbox,nextAction', token: plaintext });
        const body = (await res.json()) as { items: ItemInterface[] };
        expect(body.items.map((i) => i.title).sort()).toEqual(['a', 'b']);
    });

    it('rejects unknown status values', async () => {
        const { plaintext } = await newUserWithToken();
        const res = await callApi({ method: 'GET', path: '/v1/items?status=bogus', token: plaintext });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { code: string };
        expect(body.code).toBe('invalid_status');
    });

    it('filters by calendarEventId (exact match) so an integration can find the item already linked to an event', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const linked = await seedItem({ userId, title: 'linked', status: 'calendar' });
        await db.collection('items').updateOne({ _id: linked._id } as never, { $set: { calendarEventId: 'ev-shared', timeStart: '2099-04-01T10:00:00' } });
        const other = await seedItem({ userId, title: 'other', status: 'calendar' });
        await db.collection('items').updateOne({ _id: other._id } as never, { $set: { calendarEventId: 'ev-shared-2', timeStart: '2099-04-01T10:00:00' } });
        await seedItem({ userId, title: 'unlinked' });

        const res = await callApi({ method: 'GET', path: '/v1/items?calendarEventId=ev-shared', token: plaintext });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: ItemInterface[] };
        expect(body.items.map((i) => i._id)).toEqual([linked._id]);
    });

    it("filters by calendarEventId against a routine occurrence's calendarInstanceEventId too (the sync stores instance ids there)", async () => {
        const { plaintext, userId } = await newUserWithToken();
        const occurrence = await seedItem({ userId, title: 'standup occurrence', status: 'calendar' });
        await db.collection('items').updateOne({ _id: occurrence._id } as never, {
            $set: { routineId: 'routine-1', calendarInstanceEventId: 'master-1_20990929T123000Z', timeStart: '2099-09-29T15:30:00' },
        });

        const res = await callApi({ method: 'GET', path: '/v1/items?calendarEventId=master-1_20990929T123000Z&q=standup', token: plaintext });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: ItemInterface[] };
        expect(body.items.map((i) => i._id)).toEqual([occurrence._id]);
    });

    it('rejects a blank calendarEventId filter', async () => {
        const { plaintext } = await newUserWithToken();
        const res = await callApi({ method: 'GET', path: '/v1/items?calendarEventId=%20', token: plaintext });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('invalid_calendar_event_id');
    });

    it('searches by q against title and notes (case-insensitive)', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'Call DENTIST about appt' });
        await seedItem({ userId, title: 'Buy milk', notes: 'whole, not 2%' });
        await seedItem({ userId, title: 'Read book' });
        const res = await callApi({ method: 'GET', path: '/v1/items?q=milk', token: plaintext });
        const body = (await res.json()) as { items: ItemInterface[] };
        expect(body.items.map((i) => i.title)).toEqual(['Buy milk']);

        const res2 = await callApi({ method: 'GET', path: '/v1/items?q=DENTIST', token: plaintext });
        const body2 = (await res2.json()) as { items: ItemInterface[] };
        expect(body2.items.map((i) => i.title)).toEqual(['Call DENTIST about appt']);
    });

    it('treats q as a literal substring (regex metacharacters do not match)', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'a.b' });
        await seedItem({ userId, title: 'aXb' });
        // If q were unescaped, "a.b" would also match "aXb" via the regex dot.
        const res = await callApi({ method: 'GET', path: '/v1/items?q=a.b', token: plaintext });
        const body = (await res.json()) as { items: ItemInterface[] };
        expect(body.items.map((i) => i.title)).toEqual(['a.b']);
    });

    it('paginates via cursor and returns nextCursor while more pages remain', async () => {
        const { plaintext, userId } = await newUserWithToken();
        // Insert 5 items at distinct timestamps so ordering is deterministic.
        for (let i = 0; i < 5; i++) {
            await seedItem({ userId, title: `t${i}`, updatedTs: dayjs('2024-01-01T00:00:00.000Z').add(i, 'minute').toISOString() });
        }
        const first = await callApi({ method: 'GET', path: '/v1/items?limit=2', token: plaintext });
        const firstBody = (await first.json()) as { items: ItemInterface[]; nextCursor?: string };
        expect(firstBody.items.map((i) => i.title)).toEqual(['t4', 't3']);
        expect(firstBody.nextCursor).toBeDefined();

        const second = await callApi({ method: 'GET', path: `/v1/items?limit=2&cursor=${encodeURIComponent(firstBody.nextCursor!)}`, token: plaintext });
        const secondBody = (await second.json()) as { items: ItemInterface[]; nextCursor?: string };
        expect(secondBody.items.map((i) => i.title)).toEqual(['t2', 't1']);
        expect(secondBody.nextCursor).toBeDefined();

        const third = await callApi({ method: 'GET', path: `/v1/items?limit=2&cursor=${encodeURIComponent(secondBody.nextCursor!)}`, token: plaintext });
        const thirdBody = (await third.json()) as { items: ItemInterface[]; nextCursor?: string };
        expect(thirdBody.items.map((i) => i.title)).toEqual(['t0']);
        expect(thirdBody.nextCursor).toBeUndefined();
    });

    it('rejects malformed cursors with invalid_cursor', async () => {
        const { plaintext } = await newUserWithToken();
        const res = await callApi({ method: 'GET', path: '/v1/items?cursor=not-base64url', token: plaintext });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { code: string };
        expect(body.code).toBe('invalid_cursor');
    });

    it('rejects out-of-range limit values', async () => {
        const { plaintext } = await newUserWithToken();
        for (const limit of ['0', '-1', '201', 'abc']) {
            const res = await callApi({ method: 'GET', path: `/v1/items?limit=${limit}`, token: plaintext });
            expect(res.status).toBe(400);
            const body = (await res.json()) as { code: string };
            expect(body.code).toBe('invalid_limit');
        }
    });

    it('respects the since filter (returns only updates strictly after the cutoff)', async () => {
        const { plaintext, userId } = await newUserWithToken();
        await seedItem({ userId, title: 'old', updatedTs: '2024-01-01T00:00:00.000Z' });
        await seedItem({ userId, title: 'new', updatedTs: '2024-12-01T00:00:00.000Z' });
        const res = await callApi({ method: 'GET', path: '/v1/items?since=2024-06-01T00:00:00.000Z', token: plaintext });
        const body = (await res.json()) as { items: ItemInterface[] };
        expect(body.items.map((i) => i.title)).toEqual(['new']);
    });

    it('since uses strict-greater, not greater-or-equal: an item updated exactly at the cutoff is excluded', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const cutoff = '2024-06-01T00:00:00.000Z';
        await seedItem({ userId, title: 'at-cutoff', updatedTs: cutoff });
        await seedItem({ userId, title: 'after', updatedTs: '2024-06-01T00:00:00.001Z' });
        const res = await callApi({ method: 'GET', path: `/v1/items?since=${cutoff}`, token: plaintext });
        const body = (await res.json()) as { items: ItemInterface[] };
        expect(body.items.map((i) => i.title)).toEqual(['after']);
    });

    it('combines q with cursor pagination correctly (search results paginate stably)', async () => {
        const { plaintext, userId } = await newUserWithToken();
        for (let i = 0; i < 4; i++) {
            await seedItem({ userId, title: `dentist appt ${i}`, updatedTs: dayjs('2024-01-01T00:00:00.000Z').add(i, 'minute').toISOString() });
        }
        await seedItem({ userId, title: 'unrelated' });
        const first = await callApi({ method: 'GET', path: '/v1/items?q=dentist&limit=2', token: plaintext });
        const firstBody = (await first.json()) as { items: ItemInterface[]; nextCursor?: string };
        expect(firstBody.items).toHaveLength(2);
        expect(firstBody.items.every((i) => i.title.startsWith('dentist appt'))).toBe(true);
        expect(firstBody.nextCursor).toBeDefined();

        const second = await callApi({
            method: 'GET',
            path: `/v1/items?q=dentist&limit=2&cursor=${encodeURIComponent(firstBody.nextCursor!)}`,
            token: plaintext,
        });
        const secondBody = (await second.json()) as { items: ItemInterface[]; nextCursor?: string };
        expect(secondBody.items).toHaveLength(2);
        expect(secondBody.items.every((i) => i.title.startsWith('dentist appt'))).toBe(true);
        expect(secondBody.nextCursor).toBeUndefined();
    });

    it('strips internal sync-anchor fields (lastPushedToGCalTs / lastSyncedFromGCalTs / lastSyncedNotes / contentHash) from list responses', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'leak check' });
        // Inject internal fields directly into the row to simulate the sync pipeline writing them.
        await db.collection('items').updateOne({ _id: item._id } as never, {
            $set: {
                contentHash: 'abc123',
                lastPushedToGCalTs: '2026-01-01T00:00:00.000Z',
                lastSyncedFromGCalTs: '2026-01-02T00:00:00.000Z',
                lastSyncedNotes: 'leaked notes',
            },
        });
        const res = await callApi({ method: 'GET', path: '/v1/items', token: plaintext });
        // Probed by arbitrary key below to prove internal fields are absent, so not just PublicItem.
        const body = (await res.json()) as { items: Array<Record<string, unknown> & Pick<PublicItem, 'title'>> };
        expect(body.items).toHaveLength(1);
        const presented = body.items[0]!;
        for (const internal of ['contentHash', 'lastPushedToGCalTs', 'lastSyncedFromGCalTs', 'lastSyncedNotes']) {
            expect(presented[internal]).toBeUndefined();
        }
        // Public fields stay.
        expect(presented.title).toBe('leak check');
    });

    it('surfaces documented GTD-specific fields on read (workContextIds, energy, expectedBy, etc.)', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const _id = crypto.randomUUID();
        const now = dayjs().toISOString();
        await db.collection('items').insertOne({
            _id,
            user: userId,
            status: 'nextAction',
            title: 'tagged task',
            createdTs: now,
            updatedTs: now,
            workContextIds: ['ctx-1', 'ctx-2'],
            peopleIds: ['p-1'],
            energy: 'high',
            time: 30,
            rank: 'a0V',
            urgent: false,
            expectedBy: '2026-06-01',
            ignoreBefore: '2026-05-15',
        } as never);
        const res = await callApi({ method: 'GET', path: `/v1/items/${_id}`, token: plaintext });
        const body = (await res.json()) as PublicItem;
        expect(body.workContextIds).toEqual(['ctx-1', 'ctx-2']);
        expect(body.peopleIds).toEqual(['p-1']);
        expect(body.energy).toBe('high');
        expect(body.time).toBe(30);
        expect(body.rank).toBe('a0V');
        expect(body.urgent).toBe(false);
        expect(body.expectedBy).toBe('2026-06-01');
        expect(body.ignoreBefore).toBe('2026-05-15');
    });
});

// ─── GET /v1/items/:id ─────────────────────────────────────────────────────

describe('GET /v1/items/:id', () => {
    it('returns the item when it belongs to the caller', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'mine' });
        const res = await callApi({ method: 'GET', path: `/v1/items/${item._id}`, token: plaintext });
        expect(res.status).toBe(200);
        const body = (await res.json()) as ItemInterface;
        expect(body._id).toBe(item._id);
        expect(body.title).toBe('mine');
    });

    it('returns 404 (not 403) for items belonging to another user — does not leak existence', async () => {
        const a = await newUserWithToken('alice');
        const b = await newUserWithToken('bob');
        const bobItem = await seedItem({ userId: b.userId, title: 'bob' });
        const res = await callApi({ method: 'GET', path: `/v1/items/${bobItem._id}`, token: a.plaintext });
        expect(res.status).toBe(404);
        const body = (await res.json()) as { code: string };
        expect(body.code).toBe('not_found');
    });

    it('returns 404 for a non-existent id', async () => {
        const { plaintext } = await newUserWithToken();
        const res = await callApi({ method: 'GET', path: '/v1/items/00000000-0000-0000-0000-000000000000', token: plaintext });
        expect(res.status).toBe(404);
    });
});

// ─── POST /v1/items/:id/complete ───────────────────────────────────────────

describe('POST /v1/items/:id/complete', () => {
    it('transitions inbox → done and bumps updatedTs', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'do me', status: 'inbox', updatedTs: '2024-01-01T00:00:00.000Z' });
        const res = await callApi({ method: 'POST', path: `/v1/items/${item._id}/complete`, token: plaintext });
        expect(res.status).toBe(200);
        const body = (await res.json()) as ItemInterface;
        expect(body.status).toBe('done');
        expect(body.updatedTs > item.updatedTs).toBe(true);
        // Op should be recorded so other devices learn about the change on next sync pull.
        const op = await db.collection<{ opType: string; entityId: string }>('operations').findOne({ entityId: item._id } as never);
        expect(op?.opType).toBe('update');
    });

    it('completes nextAction items as well as inbox items', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'next', status: 'nextAction' });
        const res = await callApi({ method: 'POST', path: `/v1/items/${item._id}/complete`, token: plaintext });
        expect(res.status).toBe(200);
        const body = (await res.json()) as ItemInterface;
        expect(body.status).toBe('done');
    });

    it('records the status the item was completed from, in the response and on the row', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const { _id: itemId } = await seedItem({ userId, title: 'call Dana', status: 'waitingFor' });
        if (!itemId) {
            throw new Error('expected a seeded item id');
        }
        const res = await callApi({ method: 'POST', path: `/v1/items/${itemId}/complete`, token: plaintext });
        expect(((await res.json()) as ItemInterface).statusBeforeDone).toBe('waitingFor');
        expect((await itemsDAO.findByOwnerAndId(itemId, userId))?.statusBeforeDone).toBe('waitingFor');
    });

    it('records the real stored status even if the open row still holds a stale value from an earlier completion', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const { _id: itemId } = await seedItem({ userId, title: 'revived', status: 'nextAction' });
        if (!itemId) {
            throw new Error('expected a seeded item id');
        }
        // Written straight to the row — the shape a writer outside the apply pipeline could leave behind.
        await itemsDAO.updateOne({ _id: itemId }, { $set: { statusBeforeDone: 'calendar' } });
        const res = await callApi({ method: 'POST', path: `/v1/items/${itemId}/complete`, token: plaintext });
        expect(((await res.json()) as ItemInterface).statusBeforeDone).toBe('nextAction');
    });

    it('is idempotent: completing an already-done item returns the unchanged item with X-Idempotent-Replay', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'already', status: 'done', updatedTs: '2024-01-01T00:00:00.000Z' });
        const res = await callApi({ method: 'POST', path: `/v1/items/${item._id}/complete`, token: plaintext });
        expect(res.status).toBe(200);
        expect(res.headers.get('X-Idempotent-Replay')).toBe('true');
        const body = (await res.json()) as ItemInterface;
        expect(body.updatedTs).toBe('2024-01-01T00:00:00.000Z');
        // No new op should have been written.
        expect(await db.collection('operations').countDocuments({ entityId: item._id })).toBe(0);
    });

    it('rejects completion of trashed items with not_completable', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'trashed', status: 'trash' });
        const res = await callApi({ method: 'POST', path: `/v1/items/${item._id}/complete`, token: plaintext });
        expect(res.status).toBe(409);
        const body = (await res.json()) as { code: string };
        expect(body.code).toBe('not_completable');
    });

    it('returns 404 for items that do not belong to the caller', async () => {
        const a = await newUserWithToken('alice');
        const b = await newUserWithToken('bob');
        const bobItem = await seedItem({ userId: b.userId, title: 'bob' });
        const res = await callApi({ method: 'POST', path: `/v1/items/${bobItem._id}/complete`, token: a.plaintext });
        expect(res.status).toBe(404);
        // bob's item is still inbox — alice's call must have done nothing.
        const after = await db.collection<{ status: string }>('items').findOne({ _id: bobItem._id } as never);
        expect(after?.status).toBe('inbox');
    });
});

// The caller's AI must be able to tell the user that trashing a synced item also removes it from
// Google Calendar — the response says so in a `googleCalendar` block, absent when nothing in Google
// changes. Every case runs pushback's own guards, so the notice never claims a removal that won't happen.
describe('POST /v1/items/:id/trash — googleCalendar notice', () => {
    interface TrashBody extends ItemInterface {
        googleCalendar?: { effect: string; notice: string };
    }

    async function trash(token: string, itemId: string | undefined) {
        const res = await callApi({ method: 'POST', path: `/v1/items/${itemId}/trash`, token });
        expect(res.status).toBe(200);
        return (await res.json()) as TrashBody;
    }

    /** A Google Calendar integration for the user, `active` unless a status is given. */
    async function seedIntegration(userId: string, status?: 'suspended' | 'revoked') {
        const now = dayjs().toISOString();
        const integrationId = `integ-${crypto.randomUUID()}`;
        await calendarIntegrationsDAO.insertEncrypted({
            _id: integrationId,
            user: userId,
            provider: 'google',
            accessToken: 'at',
            refreshToken: 'rt',
            tokenExpiry: now,
            createdTs: now,
            updatedTs: now,
            ...(status ? { status } : {}),
        });
        return integrationId;
    }

    async function seedCalendarItem(userId: string, fields: Partial<ItemInterface>) {
        const item = await seedItem({ userId, title: 'Standup', status: 'calendar' });
        await db
            .collection('items')
            .updateOne({ _id: item._id } as never, { $set: { timeStart: '2099-09-29T15:30:00', timeEnd: '2099-09-29T16:15:00', ...fields } });
        return item;
    }

    async function seedSyncedRoutine(userId: string, fields: Record<string, unknown>) {
        const now = dayjs().toISOString();
        const routineId = `routine-${crypto.randomUUID()}`;
        await db.collection('routines').insertOne({
            _id: routineId,
            user: userId,
            title: 'Standup',
            routineType: 'calendar',
            rrule: 'FREQ=DAILY',
            template: {},
            active: true,
            calendarEventId: `master-${routineId}`,
            createdTs: now,
            updatedTs: now,
            ...fields,
        } as never);
        return routineId;
    }

    it('says the Google Calendar event is being deleted when a synced standalone item is trashed', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const calendarIntegrationId = await seedIntegration(userId);
        const item = await seedCalendarItem(userId, { calendarEventId: `event-${crypto.randomUUID()}`, calendarIntegrationId });

        const body = await trash(plaintext, item._id);

        expect(body.googleCalendar).toEqual({ effect: 'eventDeleted', notice: TRASH_GOOGLE_NOTICES.eventDeleted });
    });

    it("says sync is paused — not deleted — when the item's Google integration is suspended", async () => {
        const { plaintext, userId } = await newUserWithToken();
        const calendarIntegrationId = await seedIntegration(userId, 'suspended');
        const item = await seedCalendarItem(userId, { calendarEventId: `event-${crypto.randomUUID()}`, calendarIntegrationId });

        const body = await trash(plaintext, item._id);

        expect(body.googleCalendar).toEqual({ effect: 'googleSyncPaused', notice: TRASH_GOOGLE_NOTICES.googleSyncPaused });
    });

    it("says nothing for an item pointing at a routine's master event — pushback never deletes a series from an item", async () => {
        const { plaintext, userId } = await newUserWithToken();
        const calendarIntegrationId = await seedIntegration(userId);
        const routineId = await seedSyncedRoutine(userId, { calendarIntegrationId });
        const item = await seedCalendarItem(userId, { calendarEventId: `master-${routineId}`, calendarIntegrationId });

        expect((await trash(plaintext, item._id)).googleCalendar).toBeUndefined();
    });

    it('says the occurrence is being cancelled when an occurrence of a synced routine is trashed', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const calendarIntegrationId = await seedIntegration(userId);
        const routineId = await seedSyncedRoutine(userId, { calendarIntegrationId });
        const item = await seedCalendarItem(userId, { routineId });

        const body = await trash(plaintext, item._id);

        expect(body.googleCalendar).toEqual({ effect: 'occurrenceCancelled', notice: TRASH_GOOGLE_NOTICES.occurrenceCancelled });
    });

    it('says nothing for an occurrence past the series end — Google has no such instance', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const calendarIntegrationId = await seedIntegration(userId);
        const routineId = await seedSyncedRoutine(userId, { calendarIntegrationId, rrule: 'FREQ=DAILY;UNTIL=20990901T000000Z', startDate: '2099-08-01' });
        const item = await seedCalendarItem(userId, { routineId });

        expect((await trash(plaintext, item._id)).googleCalendar).toBeUndefined();
    });

    it('says nothing for an occurrence of a paused routine — its Google series already ended', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const calendarIntegrationId = await seedIntegration(userId);
        const routineId = await seedSyncedRoutine(userId, { calendarIntegrationId, active: false });
        const item = await seedCalendarItem(userId, { routineId });

        expect((await trash(plaintext, item._id)).googleCalendar).toBeUndefined();
    });

    it('says nothing for a Gmail-created occurrence — Google only lets it be recoloured', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const calendarIntegrationId = await seedIntegration(userId);
        const routineId = await seedSyncedRoutine(userId, { calendarIntegrationId });
        const item = await seedCalendarItem(userId, { routineId, eventType: 'fromGmail' });

        expect((await trash(plaintext, item._id)).googleCalendar).toBeUndefined();
    });

    it('says nothing for an item with no Google Calendar presence', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'local only', status: 'inbox' });

        expect((await trash(plaintext, item._id)).googleCalendar).toBeUndefined();
    });

    it('says nothing on an idempotent replay — the earlier trash already removed it', async () => {
        const { plaintext, userId } = await newUserWithToken();
        const calendarIntegrationId = await seedIntegration(userId);
        const item = await seedCalendarItem(userId, { calendarEventId: `event-${crypto.randomUUID()}`, calendarIntegrationId, status: 'trash' });

        expect((await trash(plaintext, item._id)).googleCalendar).toBeUndefined();
    });
});

// ── Phase 3: broadened PATCH surface ───────────────────────────────────────────────────────
//
// PATCH used to be clarify-only (inbox → nextAction/waitingFor/somedayMaybe with a tiny field
// allowlist). Phase 3 broadens it to the full status×field matrix: any allowed transition,
// any user-settable field. The Zod schemas + matrix in `schemas/operations/item.ts` are the
// single source of truth; the route layer just rejects non-writable keys and 404s on missing.
describe('PATCH /v1/items/:id (Phase 3 full-surface update)', () => {
    it('inbox → calendar with timeStart + timeEnd succeeds', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'meeting' });
        const res = await callApi({
            method: 'PATCH',
            path: `/v1/items/${item._id}`,
            token: plaintext,
            body: { status: 'calendar', timeStart: '2099-04-01T10:00:00Z', timeEnd: '2099-04-01T11:00:00Z' },
        });
        expect(res.status).toBe(200);
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored?.status).toBe('calendar');
        expect(stored?.timeStart).toBe('2099-04-01T10:00:00Z');
        expect(stored?.timeEnd).toBe('2099-04-01T11:00:00Z');
    });

    it('updates title in place (Phase 3 — title was previously read-only on PATCH)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'old' });
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { title: 'new' } });
        expect(res.status).toBe(200);
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored?.title).toBe('new');
    });

    it('rejects caller-supplied routineId with forbidden_field (server-managed)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 't' });
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { routineId: 'r-spoof' } });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('forbidden_field');
    });

    it('rejects caller-supplied user with forbidden_field', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 't' });
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { user: 'attacker' } });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('forbidden_field');
    });

    it('rejects caller-supplied externalId / contentHash with forbidden_field (Phase-3 broadened keeps them server-only)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 't' });
        const r1 = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { externalId: 'spoof' } });
        expect(r1.status).toBe(400);
        expect(((await r1.json()) as { code: string }).code).toBe('forbidden_field');
        const r2 = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { contentHash: 'spoof' } });
        expect(r2.status).toBe(400);
        expect(((await r2.json()) as { code: string }).code).toBe('forbidden_field');
    });

    // sanitizeStaleFields is the safety net for status transitions: stale fields from the
    // *existing row* get dropped; caller-supplied fields stay (so Zod surfaces matrix violations).
    it('inbox → nextAction strips a stale `timeStart` carried over from a previous calendar status', async () => {
        const { userId, plaintext } = await newUserWithToken();
        // Seed a row that has a stale timeStart but is in inbox status (simulating a row that
        // was once a calendar item but later moved back to inbox via /sync/push directly).
        const item = await seedItem({ userId, title: 't' });
        await db.collection('items').updateOne({ _id: item._id } as never, { $set: { timeStart: '2099-01-01T10:00:00Z' } });
        // PATCH to nextAction without specifying timeStart — sanitizer strips the stale field
        // so the merged snapshot satisfies the matrix (which forbids timeStart on nextAction).
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { status: 'nextAction' } });
        expect(res.status).toBe(200);
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored?.status).toBe('nextAction');
        expect(stored?.timeStart).toBeUndefined();
    });

    // The inverse of the previous test: caller explicitly supplies an incompatible field — the
    // sanitizer must NOT silently drop it; Zod must 400. Pins the policy comment in
    // `sanitizeStaleFields` ("caller-supplied fields stay") against a future regression where
    // someone "simplifies" the function back to the old silent-strip behavior.
    it('caller-supplied stale field surfaces status_field_violation rather than being silently stripped', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 't' });
        await db.collection('items').updateOne({ _id: item._id } as never, { $set: { timeStart: '2099-01-01T10:00:00Z' } });
        // Caller asks to move to nextAction AND re-supplies a fresh timeStart — the new value
        // is incompatible with nextAction; we expect a 400, not a silent drop.
        const res = await callApi({
            method: 'PATCH',
            path: `/v1/items/${item._id}`,
            token: plaintext,
            body: { status: 'nextAction', timeStart: '2099-02-01T10:00:00Z' },
        });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { code: string; extra?: { status: string; field: string } };
        expect(body.code).toBe('status_field_violation');
        expect(body.extra).toEqual({ status: 'nextAction', field: 'timeStart' });
    });

    // Tenant isolation — Alice cannot PATCH Bob's item; per memory feedback_tenant_isolation_test_gap.
    it("Alice cannot PATCH Bob's item — returns 404 and Bob's row is unchanged, no op logged", async () => {
        const a = await newUserWithToken('alice');
        const b = await newUserWithToken('bob');
        const bobItem = await seedItem({ userId: b.userId, title: 'bob' });
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${bobItem._id}`, token: a.plaintext, body: { title: 'pwned' } });
        expect(res.status).toBe(404);
        const after = await db.collection<{ title: string }>('items').findOne({ _id: bobItem._id } as never);
        expect(after?.title).toBe('bob');
        const ops = await db.collection('operations').findOne({ entityId: bobItem._id } as never);
        expect(ops).toBeNull();
    });

    // Empty title via PATCH — must be rejected. Pins the schema-level fix that closes the same
    // gap on /sync/push and /v1/operations/batch (title was z.string(), now nonEmptyString).
    it('rejects PATCH { title: "" } via the schema (matches POST behavior, no empty titles allowed)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'old' });
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { title: '' } });
        expect(res.status).toBe(400);
        // The schema rejects empty strings — Zod's `invalid_operation` code with a path pointing at title.
        expect(((await res.json()) as { code: string }).code).toBe('invalid_operation');
        const after = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(after?.title).toBe('old');
    });

    // Trash transitions are intentionally OUT of the public API (no /v1 restore endpoint exists).
    it('PATCH { status: "trash" } is rejected with invalid_transition (in-app UI only)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 't' });
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { status: 'trash' } });
        expect(res.status).toBe(409);
        expect(((await res.json()) as { code: string }).code).toBe('invalid_transition');
        // Item still inbox.
        const after = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(after?.status).toBe('inbox');
    });

    // Audit trail — every successful PATCH writes one operation row; every rejected PATCH writes zero.
    it('writes exactly one update op with deviceId=api:<tokenId> on success; zero ops on rejection', async () => {
        const { userId, plaintext, tokenId } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'old' });

        // Successful PATCH — one op recorded.
        const ok = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { title: 'new' } });
        expect(ok.status).toBe(200);
        const opsAfter = await db
            .collection<{ deviceId: string; opType: string }>('operations')
            .find({ entityId: item._id } as never)
            .toArray();
        expect(opsAfter).toHaveLength(1);
        expect(opsAfter[0]?.opType).toBe('update');
        expect(opsAfter[0]?.deviceId).toBe(`api:${tokenId}`);

        // Rejected PATCH — no new op is logged.
        await db.collection('operations').deleteMany({ entityId: item._id } as never);
        const rejected = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { user: 'attacker' } });
        expect(rejected.status).toBe(400);
        const opsAfterReject = await db.collection('operations').countDocuments({ entityId: item._id } as never);
        expect(opsAfterReject).toBe(0);
    });
});

// ─── PATCH `null` clears an optional field ─────────────────────────────────
//
// PATCH is merge-style, so before this an optional field could never be unset once set: `""`
// fails `nonEmptyString`, and omitting the key means "leave as is". `null` is the clear signal.

describe('PATCH /v1/items/:id — calendarEventId already owned by another row (2026-09-27 duplicate-calendar-item incident)', () => {
    const SHARED_EVENT = 'm142anuelg45ob9nbucvt670qg';
    const CALENDAR_BODY = { status: 'calendar', timeStart: '2099-09-29T15:30:00', timeEnd: '2099-09-29T16:15:00', calendarEventId: SHARED_EVENT };

    async function seedLinkedCalendarItem(userId: string, calendarEventId: string, status: ItemInterface['status'] = 'calendar'): Promise<ItemInterface> {
        const owner = await seedItem({ userId, title: 'owner', status });
        await db
            .collection('items')
            .updateOne({ _id: owner._id } as never, { $set: { calendarEventId, timeStart: '2099-09-29T15:30:00', timeEnd: '2099-09-29T16:15:00' } });
        return owner;
    }

    /** Routines are not cleared between tests in this file, so every seed gets a fresh id. */
    async function seedRoutine(userId: string, calendarEventId: string, active: boolean): Promise<string> {
        const now = dayjs().toISOString();
        const routineId = `routine-${crypto.randomUUID()}`;
        await db.collection('routines').insertOne({
            _id: routineId,
            user: userId,
            active,
            title: 'Standup',
            rrule: 'FREQ=WEEKLY;BYDAY=MO',
            calendarEventId,
            createdTs: now,
            updatedTs: now,
        } as never);
        return routineId;
    }

    async function opsFor(userId: string, itemId: string | undefined) {
        return db
            .collection('operations')
            .find({ user: userId, entityId: itemId } as never)
            .toArray();
    }

    it('refuses to link a second item to an event another calendar item owns — 409 calendar_event_linked naming the owner, no op, row untouched', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const owner = await seedLinkedCalendarItem(userId, SHARED_EVENT);
        const orphan = await seedItem({ userId, title: 'orphan' });

        const res = await callApi({ method: 'PATCH', path: `/v1/items/${orphan._id}`, token: plaintext, body: CALENDAR_BODY });
        expect(res.status).toBe(409);
        const body = (await res.json()) as { code: string; error: string; extra?: { ownerType: string; ownerId: string } };
        expect(body.code).toBe('calendar_event_linked');
        expect(body.extra).toEqual({ ownerType: 'item', ownerId: owner._id });
        expect(body.error).toContain(SHARED_EVENT);

        expect(await opsFor(userId, orphan._id)).toHaveLength(0);
        const stored = await itemsDAO.findByOwnerAndId(orphan._id ?? '', userId);
        expect(stored?.status).toBe('inbox');
        expect(stored?.calendarEventId).toBeUndefined();
    });

    it("refuses to link an item to an active routine's series master, including the `_R` split-successor spelling", async () => {
        const { userId, plaintext } = await newUserWithToken();
        const routineId = await seedRoutine(userId, 'master-1', true);
        const orphan = await seedItem({ userId, title: 'orphan' });

        const res = await callApi({
            method: 'PATCH',
            path: `/v1/items/${orphan._id}`,
            token: plaintext,
            body: { ...CALENDAR_BODY, calendarEventId: 'master-1_R20260929T123000Z' },
        });
        expect(res.status).toBe(409);
        const body = (await res.json()) as { code: string; extra?: { ownerType: string; ownerId: string } };
        expect(body.code).toBe('calendar_event_linked');
        expect(body.extra).toEqual({ ownerType: 'routine', ownerId: routineId });
        expect(await opsFor(userId, orphan._id)).toHaveLength(0);
    });

    it("refuses to link an item to a recurring occurrence's instance id owned by a generated item (calendarInstanceEventId)", async () => {
        const { userId, plaintext } = await newUserWithToken();
        const occurrence = await seedItem({ userId, title: 'occurrence', status: 'calendar' });
        await db.collection('items').updateOne({ _id: occurrence._id } as never, {
            $set: { routineId: 'routine-1', calendarInstanceEventId: 'master-1_20990929T123000Z', timeStart: '2099-09-29T15:30:00' },
        });
        const orphan = await seedItem({ userId, title: 'orphan' });

        const res = await callApi({
            method: 'PATCH',
            path: `/v1/items/${orphan._id}`,
            token: plaintext,
            body: { ...CALENDAR_BODY, calendarEventId: 'master-1_20990929T123000Z' },
        });
        expect(res.status).toBe(409);
        const body = (await res.json()) as { code: string; extra?: { ownerType: string; ownerId: string } };
        expect(body.code).toBe('calendar_event_linked');
        expect(body.extra).toEqual({ ownerType: 'item', ownerId: occurrence._id });
        expect(await opsFor(userId, orphan._id)).toHaveLength(0);
    });

    it('refuses an instance id whose master is an active routine even before any occurrence item exists', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const routineId = await seedRoutine(userId, 'master-1', true);
        const orphan = await seedItem({ userId, title: 'orphan' });

        const res = await callApi({
            method: 'PATCH',
            path: `/v1/items/${orphan._id}`,
            token: plaintext,
            body: { ...CALENDAR_BODY, calendarEventId: 'master-1_20990929T123000Z' },
        });
        expect(res.status).toBe(409);
        expect(((await res.json()) as { extra?: { ownerType: string; ownerId: string } }).extra).toEqual({ ownerType: 'routine', ownerId: routineId });
    });

    it('an inactive routine on the same master does not block (the routine index is active-scoped)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        await seedRoutine(userId, 'master-1', false);
        const fresh = await seedItem({ userId, title: 'fresh' });

        const res = await callApi({
            method: 'PATCH',
            path: `/v1/items/${fresh._id}`,
            token: plaintext,
            body: { ...CALENDAR_BODY, calendarEventId: 'master-1' },
        });
        expect(res.status).toBe(200);
    });

    it('a done item still owns its event (the ✓ marker would be wiped by a second link)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const owner = await seedLinkedCalendarItem(userId, SHARED_EVENT, 'done');
        const orphan = await seedItem({ userId, title: 'orphan' });

        const res = await callApi({ method: 'PATCH', path: `/v1/items/${orphan._id}`, token: plaintext, body: CALENDAR_BODY });
        expect(res.status).toBe(409);
        expect(((await res.json()) as { extra?: { ownerType: string; ownerId: string } }).extra).toEqual({ ownerType: 'item', ownerId: owner._id });
    });

    it('a write that loses last-write-wins answers 409 stale_write and leaves the row unchanged', async () => {
        const { userId, plaintext } = await newUserWithToken();
        // A device clock that ran fast left the row's updatedTs in the future; server `now` loses LWW.
        const item = await seedItem({ userId, title: 'future-stamped', updatedTs: '2099-01-01T00:00:00.000Z' });

        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { title: 'renamed' } });
        expect(res.status).toBe(409);
        expect(((await res.json()) as { code: string }).code).toBe('stale_write');
        expect((await itemsDAO.findByOwnerAndId(item._id ?? '', userId))?.title).toBe('future-stamped');
    });

    it("re-sending an item's own calendarEventId is not a conflict", async () => {
        const { userId, plaintext } = await newUserWithToken();
        const owner = await seedLinkedCalendarItem(userId, SHARED_EVENT);

        const res = await callApi({ method: 'PATCH', path: `/v1/items/${owner._id}`, token: plaintext, body: { ...CALENDAR_BODY, title: 'renamed' } });
        expect(res.status).toBe(200);
        const stored = await itemsDAO.findByOwnerAndId(owner._id ?? '', userId);
        expect(stored?.title).toBe('renamed');
        expect(stored?.calendarEventId).toBe(SHARED_EVENT);
    });

    it('a trashed row holding the same calendarEventId does not block a relink (the unique index is status-scoped)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        await seedLinkedCalendarItem(userId, SHARED_EVENT, 'trash');
        const fresh = await seedItem({ userId, title: 'fresh' });

        const res = await callApi({ method: 'PATCH', path: `/v1/items/${fresh._id}`, token: plaintext, body: CALENDAR_BODY });
        expect(res.status).toBe(200);
        expect((await itemsDAO.findByOwnerAndId(fresh._id ?? '', userId))?.calendarEventId).toBe(SHARED_EVENT);
    });

    it('backstop: when the pre-check races and the unique index rejects the write, PATCH answers 409 — never 200 with a snapshot that did not land', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const owner = await seedLinkedCalendarItem(userId, SHARED_EVENT);
        const orphan = await seedItem({ userId, title: 'orphan' });
        // Simulate the owner appearing between the pre-check and the apply: the pre-check's
        // owner lookup comes back empty once, the index still has the owner.
        const findOneSpy = vi.spyOn(itemsDAO, 'findOne').mockImplementationOnce(async () => null);

        const res = await callApi({ method: 'PATCH', path: `/v1/items/${orphan._id}`, token: plaintext, body: CALENDAR_BODY });
        // The intercepted call really was the ownership pre-check (findByOwnerAndId bypasses the DAO's findOne).
        expect(findOneSpy).toHaveBeenNthCalledWith(1, expect.objectContaining({ user: userId, _id: { $ne: orphan._id } }));
        expect(res.status).toBe(409);
        const body = (await res.json()) as { code: string; extra?: { ownerType: string; ownerId: string } };
        expect(body.code).toBe('calendar_event_linked');
        expect(body.extra).toEqual({ ownerType: 'item', ownerId: owner._id });
        // The refused snapshot is logged quarantined (audit + SyncIssuesPanel) but never pulled.
        const [op] = await opsFor(userId, orphan._id);
        if (!op) throw new Error('expected the refused op to be logged');
        expect(op).toMatchObject({ notApplied: true, failureReason: 'entity_conflict' });
        expect((await itemsDAO.findByOwnerAndId(orphan._id ?? '', userId))?.status).toBe('inbox');
    });
});

describe('PATCH /v1/items/:id — null clears optional fields', () => {
    async function seedWaitingFor(userId: string): Promise<ItemInterface> {
        const item = await seedItem({ userId, title: 'waiting', status: 'waitingFor', createdTs: '2025-01-01T00:00:00.000Z' });
        await db
            .collection('items')
            .updateOne({ _id: item._id } as never, { $set: { waitingForPersonId: 'p-1', peopleIds: ['p-1', 'p-2'], expectedBy: '2099-01-01' } });
        return item;
    }

    it('null unsets waitingForPersonId; status, _id and createdTs are untouched and the key is absent', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedWaitingFor(userId);
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { waitingForPersonId: null } });
        expect(res.status).toBe(200);
        const body = (await res.json()) as PublicItem;
        expect(body).not.toHaveProperty('waitingForPersonId');
        expect(body.status).toBe('waitingFor');
        expect(body._id).toBe(item._id);
        expect(body.createdTs).toBe('2025-01-01T00:00:00.000Z');
        // The other fields that were not mentioned survive the merge.
        expect(body.peopleIds).toEqual(['p-1', 'p-2']);
        expect(body.expectedBy).toBe('2099-01-01');
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored).not.toBeNull();
        expect(stored).not.toHaveProperty('waitingForPersonId');
        expect(stored?.status).toBe('waitingFor');
    });

    it('the recorded op snapshot omits the cleared key, so the clear is a real LWW change for other devices', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedWaitingFor(userId);
        const before = dayjs().toISOString();
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { waitingForPersonId: null } });
        expect(res.status).toBe(200);
        const ops = await db
            .collection<OperationInterface>('operations')
            .find({ user: userId, entityId: item._id ?? '', opType: 'update' })
            .toArray();
        expect(ops).toHaveLength(1);
        const [op] = ops;
        if (!op) throw new Error('expected one update op');
        const { snapshot } = op;
        // `snapshot` is a union of every synced entity; only an item snapshot carries `status`.
        if (!snapshot || !('status' in snapshot)) throw new Error('expected an item snapshot');
        expect(snapshot).not.toHaveProperty('waitingForPersonId');
        expect(snapshot.status).toBe('waitingFor');
        // updatedTs moved forward — a device holding the pre-clear copy loses LWW to this snapshot.
        expect(dayjs(snapshot.updatedTs).isAfter(dayjs(before).subtract(1, 'second'))).toBe(true);
        expect(dayjs(snapshot.updatedTs).isAfter(dayjs(item.updatedTs).subtract(1, 'millisecond'))).toBe(true);
    });

    it('re-applying a pre-clear snapshot through the pipeline loses LWW to the cleared row', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedWaitingFor(userId);
        const staleCopy = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        if (!staleCopy) throw new Error('expected seeded item');
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { waitingForPersonId: null } });
        expect(res.status).toBe(200);
        // A device that never pulled the clear replays its stale full snapshot (older updatedTs).
        const { applyAndPublishOperation } = await import('../lib/applyOperation.js');
        await applyAndPublishOperation(
            userId,
            { entityType: 'item', opType: 'update', entityId: item._id ?? '', snapshot: staleCopy },
            { deviceId: 'stale-device' },
        );
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored).not.toHaveProperty('waitingForPersonId');
    });

    it('clears every optional field type: arrays, dates, enum, number, booleans, notes', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'na', status: 'nextAction', notes: 'some notes' });
        await db.collection('items').updateOne({ _id: item._id } as never, {
            $set: {
                workContextIds: ['wc-1'],
                peopleIds: ['p-1'],
                energy: 'high',
                time: 30,
                urgent: true,
                expectedBy: '2099-01-01',
                ignoreBefore: '2098-12-01',
            },
        });
        const cleared = {
            notes: null,
            workContextIds: null,
            peopleIds: null,
            energy: null,
            time: null,
            urgent: null,
            expectedBy: null,
            ignoreBefore: null,
        };
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: cleared });
        expect(res.status).toBe(200);
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored).not.toBeNull();
        for (const field of Object.keys(cleared)) {
            expect(stored, field).not.toHaveProperty(field);
        }
        expect(stored?.status).toBe('nextAction');
        expect(stored?.title).toBe('na');
    });

    it('clears timeEnd on a calendar item but refuses to clear GCal linkage ids — no op is recorded', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'cal', status: 'calendar' });
        await db.collection('items').updateOne({ _id: item._id } as never, {
            $set: {
                timeStart: '2099-04-01T10:00:00',
                timeEnd: '2099-04-01T11:00:00',
                calendarEventId: 'ev-1',
                calendarIntegrationId: 'int-1',
                calendarSyncConfigId: 'cfg-1',
            },
        });
        // Clearing linkage while the item stays `calendar` would make pushback mint a second GCal
        // event, so each linkage id is refused up front and nothing reaches the apply pipeline.
        for (const field of ['calendarEventId', 'calendarIntegrationId', 'calendarSyncConfigId']) {
            const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { [field]: null } });
            expect(res.status, field).toBe(400);
            const body = (await res.json()) as { code: string; path?: string[]; error: string };
            expect(body.code).toBe('not_clearable');
            expect(body.path).toEqual([field]);
            expect(body.error).toContain('status');
        }
        const ops = await db
            .collection('operations')
            .find({ user: userId, entityId: item._id } as never)
            .toArray();
        expect(ops).toHaveLength(0);
        const untouched = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(untouched?.calendarEventId).toBe('ev-1');
        expect(untouched?.calendarIntegrationId).toBe('int-1');

        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { timeEnd: null } });
        expect(res.status).toBe(200);
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored?.timeStart).toBe('2099-04-01T10:00:00');
        expect(stored).not.toHaveProperty('timeEnd');
        expect(stored?.calendarEventId).toBe('ev-1');
    });

    it('false and 0 are assignments, not clears — the keys stay present', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'na', status: 'nextAction' });
        await db.collection('items').updateOne({ _id: item._id } as never, { $set: { urgent: true, time: 30, energy: 'low' } });
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { urgent: false, time: 0 } });
        expect(res.status).toBe(200);
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored?.urgent).toBe(false);
        expect(stored?.time).toBe(0);
        // An untouched key stays put.
        expect(stored?.energy).toBe('low');
    });

    // ── rank (priority order) + deprecated focus ──────────────────────────────────────────

    it("a created item carries a rank, minted above the user's existing ones", async () => {
        const { userId, plaintext } = await newUserWithToken();
        const first = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'first' } });
        const firstBody = (await first.json()) as { _id: string; rank: string };
        expect(firstBody.rank).toBe('a0');
        const second = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'second' } });
        const secondBody = (await second.json()) as { rank: string };
        expect(secondBody.rank < firstBody.rank).toBe(true);
        expect((await itemsDAO.findByOwnerAndId(firstBody._id, userId))?.rank).toBe('a0');
    });

    it('PATCH rejects rank with forbidden_field (read-only on this surface)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'na', status: 'nextAction' });
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { rank: 'a0' } });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('forbidden_field');
    });

    it('PATCH accepts and drops the deprecated focus flag — as an assignment and as a null clear', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'na', status: 'nextAction' });
        const set = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { focus: true, urgent: true } });
        expect(set.status).toBe(200);
        expect(await set.json()).not.toHaveProperty('focus');
        expect(await itemsDAO.findByOwnerAndId(item._id ?? '', userId)).not.toHaveProperty('focus');
        const clear = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { focus: null, time: 5 } });
        expect(clear.status).toBe(200);
        expect(((await clear.json()) as { time: number }).time).toBe(5);
    });

    it('a PATCH body made only of focus is a no-op: 200 with the current row and no new op', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'na', status: 'nextAction' });
        const before = await db.collection('operations').countDocuments({ user: userId });
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { focus: false } });
        expect(res.status).toBe(200);
        expect(((await res.json()) as { title: string }).title).toBe('na');
        expect(await db.collection('operations').countDocuments({ user: userId })).toBe(before);
    });

    it('PATCH inbox → nextAction mints a rank for an unranked item', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const unranked = await seedItem({ userId, title: 'inbox', status: 'inbox' });
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${unranked._id}`, token: plaintext, body: { status: 'nextAction' } });
        expect(res.status).toBe(200);
        expect(((await res.json()) as { rank: string }).rank).toBe('a0');
    });

    it('PATCH inbox → nextAction replaces an old key with a FRESH top key (clarifying is when a capture becomes actionable)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        await seedItem({ userId, title: 'existing', status: 'nextAction' });
        await db.collection('items').updateOne({ title: 'existing', user: userId } as never, { $set: { rank: 'a0' } });
        const captured = await seedItem({ userId, title: 'captured', status: 'inbox' });
        await db.collection('items').updateOne({ _id: captured._id } as never, { $set: { rank: 'a1' } });
        const clarified = await callApi({ method: 'PATCH', path: `/v1/items/${captured._id}`, token: plaintext, body: { status: 'nextAction' } });
        expect(((await clarified.json()) as { rank: string }).rank).toBe('Zz');
    });

    it("PATCH into nextAction from any other status keeps the item's key", async () => {
        const { userId, plaintext } = await newUserWithToken();
        const parked = await seedItem({ userId, title: 'parked', status: 'somedayMaybe' });
        await db.collection('items').updateOne({ _id: parked._id } as never, { $set: { rank: 'a1' } });
        const kept = await callApi({ method: 'PATCH', path: `/v1/items/${parked._id}`, token: plaintext, body: { status: 'nextAction' } });
        expect(((await kept.json()) as { rank: string }).rank).toBe('a1');
    });

    it('a plain PATCH never mints: an inbox edit stays unranked', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const inbox = await seedItem({ userId, title: 'stay', status: 'inbox' });
        const edited = await callApi({ method: 'PATCH', path: `/v1/items/${inbox._id}`, token: plaintext, body: { title: 'stay edited' } });
        expect(await edited.json()).not.toHaveProperty('rank');
    });

    it('a plain PATCH never mints: an unranked item already in nextAction keeps its place in the unranked group', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const legacy = await seedItem({ userId, title: 'legacy', status: 'nextAction' });
        const retitled = await callApi({ method: 'PATCH', path: `/v1/items/${legacy._id}`, token: plaintext, body: { title: 'legacy edited' } });
        expect(await retitled.json()).not.toHaveProperty('rank');
    });

    it('bulk import mints one distinct rank per row, in request order, above the existing keys', async () => {
        const { userId, plaintext } = await newUserWithToken();
        await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'existing' } }); // a0
        const items = Array.from({ length: 5 }, (_, i) => ({ title: `bulk ${i}`, externalId: `bulk-${i}` }));
        const res = await callApi({ method: 'POST', path: '/v1/items/bulk', token: plaintext, body: { items, chunkSize: 2 } });
        expect(res.status).toBe(200);
        const rows = await itemsDAO.findArray({ user: userId, externalId: { $exists: true } });
        const ranks = items.map((row) => rows.find((stored) => stored.externalId === row.externalId)?.rank ?? '');
        expect(ranks.every(Boolean)).toBe(true);
        expect(new Set(ranks).size).toBe(5);
        for (let idx = 1; idx < ranks.length; idx++) {
            expect((ranks[idx - 1] ?? '') < (ranks[idx] ?? '')).toBe(true);
        }
        expect((ranks[4] ?? '') < 'a0').toBe(true);
    });

    it('a malformed STORED rank does not break minting (rejection on write is covered in v1OperationsBatch.test.ts)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const bad = await seedItem({ userId, title: 'bad', status: 'nextAction' });
        await db.collection('items').updateOne({ _id: bad._id } as never, { $set: { rank: 'A' } });
        const created = await callApi({ method: 'POST', path: '/v1/items', token: plaintext, body: { title: 'still mints' } });
        expect(created.status).toBe(201);
        expect(((await created.json()) as { rank: string }).rank).toBe('a0');
    });

    it('peopleIds: [] stores a present empty array while peopleIds: null removes the key', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedWaitingFor(userId);
        const emptied = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { peopleIds: [] } });
        expect(emptied.status).toBe(200);
        const afterEmpty = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(afterEmpty?.peopleIds).toEqual([]);
        const cleared = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { peopleIds: null } });
        expect(cleared.status).toBe(200);
        const afterClear = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(afterClear).not.toHaveProperty('peopleIds');
    });

    it('clears preserved metadata on an archival done item (the matrix allows every field there)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'finished', status: 'done' });
        await db.collection('items').updateOne({ _id: item._id } as never, { $set: { timeStart: '2099-04-01T10:00:00', energy: 'low' } });
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { energy: null } });
        expect(res.status).toBe(200);
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored).not.toHaveProperty('energy');
        expect(stored?.timeStart).toBe('2099-04-01T10:00:00');
        expect(stored?.status).toBe('done');
    });

    it('clearing a field alongside a transition to a status that disallows it is a no-op 200, not a violation', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedWaitingFor(userId);
        // waitingForPersonId is not allowed on nextAction; stale-sanitization would have dropped
        // it anyway, and an explicit null must not be mistaken for a caller-supplied value.
        const res = await callApi({
            method: 'PATCH',
            path: `/v1/items/${item._id}`,
            token: plaintext,
            body: { status: 'nextAction', waitingForPersonId: null },
        });
        expect(res.status).toBe(200);
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored?.status).toBe('nextAction');
        expect(stored).not.toHaveProperty('waitingForPersonId');
        expect(stored?.expectedBy).toBe('2099-01-01');
    });

    it('mixes clears and assignments in one body', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedWaitingFor(userId);
        const res = await callApi({
            method: 'PATCH',
            path: `/v1/items/${item._id}`,
            token: plaintext,
            body: { waitingForPersonId: null, expectedBy: '2099-06-01', title: 'renamed' },
        });
        expect(res.status).toBe(200);
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored).not.toHaveProperty('waitingForPersonId');
        expect(stored?.expectedBy).toBe('2099-06-01');
        expect(stored?.title).toBe('renamed');
    });

    it('clearing a field that is already absent is a no-op 200 (idempotent)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'w', status: 'waitingFor' });
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { waitingForPersonId: null } });
        expect(res.status).toBe(200);
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored).not.toHaveProperty('waitingForPersonId');
        expect(stored?.status).toBe('waitingFor');
    });

    it('a null-only body is not an empty body', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedWaitingFor(userId);
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { expectedBy: null } });
        expect(res.status).toBe(200);
    });

    it('title: null and status: null are rejected with not_clearable and the row is untouched', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedWaitingFor(userId);
        for (const field of ['title', 'status']) {
            const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { [field]: null } });
            expect(res.status, field).toBe(400);
            const body = (await res.json()) as { code: string; path?: string[] };
            expect(body.code).toBe('not_clearable');
            expect(body.path).toEqual([field]);
        }
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored?.title).toBe('waiting');
        expect(stored?.waitingForPersonId).toBe('p-1');
    });

    it('null on a server-managed field is still forbidden_field', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedWaitingFor(userId);
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { routineId: null } });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('forbidden_field');
    });

    it('an empty string is still rejected by the schema — "" is not a clear', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedWaitingFor(userId);
        const res = await callApi({ method: 'PATCH', path: `/v1/items/${item._id}`, token: plaintext, body: { waitingForPersonId: '' } });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { code: string; path?: string[] };
        expect(body.code).toBe('invalid_operation');
        expect(body.path).toEqual(['snapshot', 'waitingForPersonId']);
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored?.waitingForPersonId).toBe('p-1');
    });

    it('clearing a field alongside a status transition still lets the matrix reject caller-supplied incompatible fields', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedWaitingFor(userId);
        // waitingFor → calendar: clear the person (fine), but `expectedBy` explicitly supplied is not allowed on calendar.
        const res = await callApi({
            method: 'PATCH',
            path: `/v1/items/${item._id}`,
            token: plaintext,
            body: {
                status: 'calendar',
                timeStart: '2099-04-01T10:00:00Z',
                timeEnd: '2099-04-01T11:00:00Z',
                waitingForPersonId: null,
                expectedBy: '2099-01-01',
            },
        });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('status_field_violation');
    });
});

describe('/v1/items — all-day calendar items', () => {
    async function seedCalendarItem(userId: string, overrides: Partial<ItemInterface>): Promise<ItemInterface> {
        const now = dayjs().toISOString();
        const item: ItemInterface = {
            _id: crypto.randomUUID(),
            user: userId,
            status: 'calendar',
            title: 'event',
            timeStart: '2099-04-01T10:00:00',
            timeEnd: '2099-04-01T11:00:00',
            createdTs: now,
            updatedTs: now,
            ...overrides,
        };
        await db.collection('items').insertOne(item as never);
        return item;
    }

    async function patchItem(token: string, id: string, body: Record<string, unknown>) {
        return callApi({ method: 'PATCH', path: `/v1/items/${id}`, token, body });
    }

    async function errorCodeOf(res: Response) {
        return ((await res.json()) as { code: string }).code;
    }

    it('GET exposes allDay on an all-day item', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedCalendarItem(userId, { allDay: true, timeStart: '2099-04-01', timeEnd: '2099-04-02' });
        const res = await callApi({ method: 'GET', path: `/v1/items/${item._id}`, token: plaintext });
        expect(((await res.json()) as PublicItem).allDay).toBe(true);
    });

    it('view=compact keeps allDay so a scan can tell an all-day event from a timed one', async () => {
        const { userId, plaintext } = await newUserWithToken();
        await seedCalendarItem(userId, { allDay: true, timeStart: '2099-04-01', timeEnd: '2099-04-02' });
        const res = await callApi({ method: 'GET', path: '/v1/items?view=compact&status=calendar', token: plaintext });
        const { items } = (await res.json()) as { items: Record<string, unknown>[] };
        expect(items).toEqual([expect.objectContaining({ allDay: true, timeStart: '2099-04-01', timeEnd: '2099-04-02' })]);
    });

    it('PATCH turns a timed calendar item all-day', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedCalendarItem(userId, {});
        const res = await patchItem(plaintext, item._id ?? '', { allDay: true, timeStart: '2099-04-01', timeEnd: '2099-04-02' });
        expect(res.status).toBe(200);
        expect(await itemsDAO.findByOwnerAndId(item._id ?? '', userId)).toMatchObject({ allDay: true, timeStart: '2099-04-01', timeEnd: '2099-04-02' });
    });

    it('PATCH clarifies an inbox item straight into an all-day calendar item', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 'birthday' });
        const res = await patchItem(plaintext, item._id ?? '', { status: 'calendar', allDay: true, timeStart: '2099-11-27', timeEnd: '2099-11-28' });
        expect(res.status).toBe(200);
        expect(await itemsDAO.findByOwnerAndId(item._id ?? '', userId)).toMatchObject({ status: 'calendar', allDay: true, timeStart: '2099-11-27' });
    });

    it('PATCH allDay: null turns an all-day item timed', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedCalendarItem(userId, { allDay: true, timeStart: '2099-04-01', timeEnd: '2099-04-02' });
        const res = await patchItem(plaintext, item._id ?? '', { allDay: null, timeStart: '2099-04-01T09:00:00', timeEnd: '2099-04-01T10:00:00' });
        expect(res.status).toBe(200);
        const stored = await itemsDAO.findByOwnerAndId(item._id ?? '', userId);
        expect(stored).toMatchObject({ timeStart: '2099-04-01T09:00:00', timeEnd: '2099-04-01T10:00:00' });
        expect(stored).not.toHaveProperty('allDay');
    });

    it('PATCH allDay: false is the same as clearing it — no false flag is stored', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedCalendarItem(userId, { allDay: true, timeStart: '2099-04-01', timeEnd: '2099-04-02' });
        const res = await patchItem(plaintext, item._id ?? '', { allDay: false, timeStart: '2099-04-01T09:00:00', timeEnd: '2099-04-01T10:00:00' });
        expect(res.status).toBe(200);
        expect(await itemsDAO.findByOwnerAndId(item._id ?? '', userId)).not.toHaveProperty('allDay');
    });

    it('rejects allDay: true with date-time times (invalid_all_day_times)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedCalendarItem(userId, {});
        const res = await patchItem(plaintext, item._id ?? '', { allDay: true });
        expect(res.status).toBe(400);
        expect(await errorCodeOf(res)).toBe('invalid_all_day_times');
    });

    it('rejects date-only times on a timed item (invalid_all_day_times) — the 00:00–24:00 trap', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedCalendarItem(userId, {});
        const res = await patchItem(plaintext, item._id ?? '', { timeStart: '2099-04-01', timeEnd: '2099-04-02' });
        expect(res.status).toBe(400);
        expect(await errorCodeOf(res)).toBe('invalid_all_day_times');
    });

    it('rejects an all-day range whose end is not after its start (end date is exclusive)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedCalendarItem(userId, {});
        const res = await patchItem(plaintext, item._id ?? '', { allDay: true, timeStart: '2099-04-01', timeEnd: '2099-04-01' });
        expect(res.status).toBe(400);
        expect(await errorCodeOf(res)).toBe('invalid_all_day_times');
    });

    it('a patch that does not touch the timing leaves a legacy date-only row editable', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedCalendarItem(userId, { timeStart: '2099-04-01', timeEnd: '2099-04-02' });
        const res = await patchItem(plaintext, item._id ?? '', { title: 'renamed' });
        expect(res.status).toBe(200);
        expect(await itemsDAO.findByOwnerAndId(item._id ?? '', userId)).toMatchObject({ title: 'renamed', timeStart: '2099-04-01', timeEnd: '2099-04-02' });
    });

    it('accepts a multi-day all-day range', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedCalendarItem(userId, {});
        const res = await patchItem(plaintext, item._id ?? '', { allDay: true, timeStart: '2099-04-01', timeEnd: '2099-04-04' });
        expect(res.status).toBe(200);
        expect(await itemsDAO.findByOwnerAndId(item._id ?? '', userId)).toMatchObject({ allDay: true, timeEnd: '2099-04-04' });
    });

    it('reopening a done all-day item keeps it all-day', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedCalendarItem(userId, { status: 'done', allDay: true, timeStart: '2099-04-01', timeEnd: '2099-04-02' });
        const res = await patchItem(plaintext, item._id ?? '', { status: 'calendar' });
        expect(res.status).toBe(200);
        expect(await itemsDAO.findByOwnerAndId(item._id ?? '', userId)).toMatchObject({ status: 'calendar', allDay: true, timeStart: '2099-04-01' });
    });

    it('a non-boolean allDay is a schema error (invalid_operation), not a time-shape error', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedCalendarItem(userId, {});
        const res = await patchItem(plaintext, item._id ?? '', { allDay: 'yes' });
        expect(res.status).toBe(400);
        expect(await errorCodeOf(res)).toBe('invalid_operation');
    });

    it('rejects allDay on a non-calendar status (status_field_violation)', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedItem({ userId, title: 't' });
        const res = await patchItem(plaintext, item._id ?? '', { status: 'nextAction', allDay: true });
        expect(res.status).toBe(400);
        expect(await errorCodeOf(res)).toBe('status_field_violation');
    });

    it('leaving calendar drops a stored allDay flag', async () => {
        const { userId, plaintext } = await newUserWithToken();
        const item = await seedCalendarItem(userId, { allDay: true, timeStart: '2099-04-01', timeEnd: '2099-04-02' });
        const res = await patchItem(plaintext, item._id ?? '', { status: 'somedayMaybe' });
        expect(res.status).toBe(200);
        expect(await itemsDAO.findByOwnerAndId(item._id ?? '', userId)).not.toHaveProperty('allDay');
    });
});
