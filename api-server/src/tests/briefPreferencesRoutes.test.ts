/** `GET/PUT /account/brief-preferences` — the session-authed Settings endpoint for the brief length preset. */
import dayjs from 'dayjs';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import itemsDAO from '../dataAccess/itemsDAO.js';
import { auth, closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { briefPreferencesRoutes } from '../routes/briefPreferences.js';
import type { ItemInterface } from '../types/entities.js';
import { authenticatedRequest, oauthLogin, SESSION_COOKIE } from './helpers.js';

const app = new Hono().on(['GET', 'POST'], '/auth/*', (c) => auth.handler(c.req.raw)).route('/account/brief-preferences', briefPreferencesRoutes);

beforeAll(async () => {
    await loadDataAccess('gtd_test_brief_preferences_routes');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    await Promise.all(['user', 'session', 'account', 'verification', 'items', 'userPreferences'].map((name) => db.collection(name).deleteMany({})));
    vi.restoreAllMocks();
});

interface Session {
    cookie: string;
    userId: string;
}

async function login(provider: 'google' | 'github' = 'google', overrides: Record<string, unknown> = {}): Promise<Session> {
    const { sessionCookie } = await oauthLogin(app, provider, overrides);
    if (!sessionCookie) throw new Error('expected a session cookie');
    const res = await app.fetch(new Request('http://localhost:4000/auth/get-session', { headers: { Cookie: `${SESSION_COOKIE}=${sessionCookie}` } }));
    const { user } = (await res.json()) as { user: { id: string } };
    return { cookie: sessionCookie, userId: user.id };
}

function request(session: Session, method: 'GET' | 'PUT', body?: unknown) {
    return authenticatedRequest(app, { method, path: '/account/brief-preferences', sessionCookie: session.cookie, body });
}

async function seedSettledItem(userId: string): Promise<string> {
    const now = dayjs().toISOString();
    const item: ItemInterface & { _id: string } = {
        _id: `item-${userId}`,
        user: userId,
        status: 'nextAction',
        title: 'Renew passport',
        createdTs: now,
        updatedTs: now,
    };
    await itemsDAO.insertOne(item);
    await db.collection('items').updateOne({ _id: item._id } as never, { $set: { briefStale: false } });
    return item._id;
}

async function markerOf(itemId: string): Promise<boolean | undefined> {
    const row = await db.collection<ItemInterface>('items').findOne({ _id: itemId } as never);
    return row?.briefStale;
}

describe('GET /account/brief-preferences', () => {
    it('rejects a request with no session', async () => {
        const res = await app.fetch(new Request('http://localhost:4000/account/brief-preferences'));
        expect(res.status).toBe(401);
    });

    it('answers standard for a user who never chose', async () => {
        const session = await login();
        const res = await request(session, 'GET');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ briefLength: 'standard' });
    });
});

describe('PUT /account/brief-preferences', () => {
    it('stores the default, echoes it and leaves the caller’s items settled — it is a display choice', async () => {
        const session = await login();
        const itemId = await seedSettledItem(session.userId);

        const res = await request(session, 'PUT', { briefLength: 'short' });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ briefLength: 'short' });
        expect(await (await request(session, 'GET')).json()).toEqual({ briefLength: 'short' });
        expect(await markerOf(itemId)).toBe(false);
    });

    it('keeps each account’s preset separate', async () => {
        const first = await login('google');
        const second = await login('github');
        const theirItemId = await seedSettledItem(second.userId);

        await request(first, 'PUT', { briefLength: 'detailed' });

        expect(await (await request(second, 'GET')).json()).toEqual({ briefLength: 'standard' });
        expect(await markerOf(theirItemId)).toBe(false);
    });

    it('rejects an unknown preset or a malformed body with 400 and stores nothing', async () => {
        const session = await login();
        for (const body of [{ briefLength: 'tiny' }, { briefLength: 40 }, {}, 'short', null]) {
            const res = await request(session, 'PUT', body);
            expect(res.status).toBe(400);
            expect(await res.json()).toMatchObject({ code: 'invalid_brief_length' });
        }
        expect(await db.collection('userPreferences').countDocuments({})).toBe(0);
    });

    it('rejects a request with no session', async () => {
        const res = await app.fetch(
            new Request('http://localhost:4000/account/brief-preferences', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ briefLength: 'short' }),
            }),
        );
        expect(res.status).toBe(401);
    });
});
