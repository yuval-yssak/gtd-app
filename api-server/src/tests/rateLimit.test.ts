/** Token-bucket rate limiter unit tests.
 *
 * The middleware is exercised via a small Hono harness rather than against the real /v1 router,
 * so we can drive the bucket precisely with a fake `now()`. The /v1 integration (auth ordering,
 * Retry-After header) is verified once at the end with the real router wired up.
 */
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { issueApiToken } from '../auth/apiTokens.js';
import type { BearerVariables } from '../auth/bearerMiddleware.js';
import {
    __resetDefaultStoreForTests,
    ANON_BUCKET,
    anonymousRateLimit,
    authenticatedRateLimit,
    InMemoryStore as BoundedInMemoryStore,
    type BucketState,
    classifyRequest,
    ipRateLimit,
    type RateLimitStore,
    READ_BUCKET,
    tryConsume,
    USER_STATUS_BUCKET,
    WRITE_BUCKET,
} from '../auth/rateLimitMiddleware.js';
import { auth, closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { v1ItemsRoutes } from '../routes/v1/items.js';
import { oauthLogin } from './helpers.js';

// Backing store the test owns so each test starts from an empty state without resetting modules.
class InMemoryStore implements RateLimitStore {
    private readonly map = new Map<string, BucketState>();
    get(key: string): BucketState | undefined {
        return this.map.get(key);
    }
    set(key: string, state: BucketState): void {
        this.map.set(key, state);
    }
}

describe('classifyRequest', () => {
    it('routes the four /v1 endpoints into the correct bucket', () => {
        expect(classifyRequest('POST', '/v1/items')).toBe('write');
        expect(classifyRequest('PUT', '/v1/claude-asks/ask-1/result')).toBe('write');
        expect(classifyRequest('POST', '/v1/items/abc-123/complete')).toBe('write');
        expect(classifyRequest('POST', '/v1/items/abc-123/trash')).toBe('write');
        expect(classifyRequest('PUT', '/v1/items/abc-123/brief')).toBe('write');
        expect(classifyRequest('POST', '/v1/items/abc-123/brief/generate')).toBe('write');
        expect(classifyRequest('GET', '/v1/items')).toBe('read');
        expect(classifyRequest('GET', '/v1/items/abc-123')).toBe('read');
    });

    // Phase 2 step 4-6: composite, reassign, and batch endpoints all bucket as `write`.
    it('routes the Phase 2 composite/reassign/batch endpoints into write', () => {
        expect(classifyRequest('POST', '/v1/routines/r-1/pause')).toBe('write');
        expect(classifyRequest('POST', '/v1/routines/r-1/resume')).toBe('write');
        expect(classifyRequest('POST', '/v1/routines/r-1/split')).toBe('write');
        expect(classifyRequest('POST', '/v1/reassign')).toBe('write');
        expect(classifyRequest('POST', '/v1/operations/batch')).toBe('write');
    });

    // Phase 2 step 3 CRUD paths land in the right buckets.
    it('routes the Phase 2 entity CRUD endpoints into the correct buckets', () => {
        expect(classifyRequest('POST', '/v1/people')).toBe('write');
        expect(classifyRequest('POST', '/v1/people/p1/merge')).toBe('write');
        expect(classifyRequest('PATCH', '/v1/people/p-1')).toBe('write');
        expect(classifyRequest('DELETE', '/v1/people/p-1')).toBe('write');
        expect(classifyRequest('GET', '/v1/people')).toBe('read');
        expect(classifyRequest('GET', '/v1/people/p-1')).toBe('read');

        expect(classifyRequest('POST', '/v1/work-contexts')).toBe('write');
        expect(classifyRequest('PATCH', '/v1/work-contexts/wc-1')).toBe('write');
        expect(classifyRequest('DELETE', '/v1/work-contexts/wc-1')).toBe('write');
        expect(classifyRequest('GET', '/v1/work-contexts/wc-1')).toBe('read');

        expect(classifyRequest('POST', '/v1/routines')).toBe('write');
        expect(classifyRequest('PATCH', '/v1/routines/r-1')).toBe('write');
        expect(classifyRequest('DELETE', '/v1/routines/r-1')).toBe('write');
        expect(classifyRequest('GET', '/v1/routines')).toBe('read');
        expect(classifyRequest('GET', '/v1/routines/r-1')).toBe('read');
    });

    it('returns null for paths not under /v1/items', () => {
        expect(classifyRequest('GET', '/account/tokens')).toBeNull();
        expect(classifyRequest('POST', '/sync/push')).toBeNull();
    });
});

describe('tryConsume', () => {
    it('grants until capacity is exhausted, then refuses with retryAfterSec >= 1', () => {
        const store = new InMemoryStore();
        const config = { capacity: 3, refillPerSec: 1 };
        const t0 = 1_000_000;
        for (let i = 0; i < 3; i++) {
            expect(tryConsume(store, 'k', config, t0).allowed).toBe(true);
        }
        const denied = tryConsume(store, 'k', config, t0);
        expect(denied.allowed).toBe(false);
        expect(denied.retryAfterSec).toBeGreaterThanOrEqual(1);
    });

    it('refills tokens lazily based on elapsed time', () => {
        const store = new InMemoryStore();
        const config = { capacity: 2, refillPerSec: 1 };
        const t0 = 1_000_000;
        // Drain the bucket.
        tryConsume(store, 'k', config, t0);
        tryConsume(store, 'k', config, t0);
        expect(tryConsume(store, 'k', config, t0).allowed).toBe(false);
        // 2 seconds later: 2 tokens refilled, both consumable, capped at capacity.
        const later = t0 + 2_000;
        expect(tryConsume(store, 'k', config, later).allowed).toBe(true);
        expect(tryConsume(store, 'k', config, later).allowed).toBe(true);
        expect(tryConsume(store, 'k', config, later).allowed).toBe(false);
    });

    it('keeps separate buckets per key', () => {
        const store = new InMemoryStore();
        const config = { capacity: 1, refillPerSec: 1 };
        const t0 = 1_000_000;
        expect(tryConsume(store, 'a', config, t0).allowed).toBe(true);
        // 'b' has its own bucket and should not be affected.
        expect(tryConsume(store, 'b', config, t0).allowed).toBe(true);
    });
});

describe('authenticatedRateLimit middleware', () => {
    function buildApp(store: RateLimitStore, now: () => number) {
        // Stub authenticateBearer with a static apiAuth so we don't need real tokens for these tests.
        return new Hono<{ Variables: BearerVariables }>()
            .use('*', async (c, next) => {
                c.set('apiAuth', { userId: 'u1', tokenId: 'tok-1', scopes: [] });
                await next();
            })
            .use('*', authenticatedRateLimit({ store, now }))
            .post('/v1/items', (c) => c.json({ ok: true }))
            .get('/v1/items', (c) => c.json({ items: [] }))
            .post('/v1/items/:id/complete', (c) => c.json({ ok: true }))
            .get('/v1/items/:id', (c) => c.json({ item: {} }))
            .get('/account/tokens', (c) => c.json({ tokens: [] }));
    }

    let now: number;
    const advanceTo = (ms: number) => {
        now = ms;
    };

    beforeEach(() => {
        now = 1_000_000;
    });

    it('write bucket: 60th call allowed, 61st returns 429 with Retry-After', async () => {
        const store = new InMemoryStore();
        const app = buildApp(store, () => now);
        for (let i = 0; i < WRITE_BUCKET.capacity; i++) {
            const res = await app.request('/v1/items', { method: 'POST' });
            expect(res.status).toBe(200);
        }
        const denied = await app.request('/v1/items', { method: 'POST' });
        expect(denied.status).toBe(429);
        expect(denied.headers.get('Retry-After')).not.toBeNull();
        const body = (await denied.json()) as { code: string };
        expect(body.code).toBe('rate_limited');
    });

    it('read bucket is independent of the write bucket', async () => {
        const store = new InMemoryStore();
        const app = buildApp(store, () => now);
        // Drain the write bucket.
        for (let i = 0; i < WRITE_BUCKET.capacity; i++) {
            await app.request('/v1/items', { method: 'POST' });
        }
        expect((await app.request('/v1/items', { method: 'POST' })).status).toBe(429);
        // Read still has full capacity.
        const read = await app.request('/v1/items');
        expect(read.status).toBe(200);
    });

    it('refills after the configured window so eventually allows again', async () => {
        const store = new InMemoryStore();
        const app = buildApp(store, () => now);
        for (let i = 0; i < WRITE_BUCKET.capacity; i++) {
            await app.request('/v1/items', { method: 'POST' });
        }
        expect((await app.request('/v1/items', { method: 'POST' })).status).toBe(429);
        // Advance one minute → bucket fully refilled.
        advanceTo(now + 60_000);
        expect((await app.request('/v1/items', { method: 'POST' })).status).toBe(200);
    });

    it('does not consume tokens for unrelated routes', async () => {
        const store = new InMemoryStore();
        const app = buildApp(store, () => now);
        // /account/tokens is not under /v1/items, so the limiter should pass through.
        for (let i = 0; i < 100; i++) {
            const res = await app.request('/account/tokens');
            expect(res.status).toBe(200);
        }
    });
});

describe('anonymousRateLimit middleware', () => {
    function buildApp(store: RateLimitStore, now: () => number) {
        return new Hono().use('*', anonymousRateLimit({ store, now })).get('/v1/items', (c) => c.json({ items: [] }));
    }

    it('30th call allowed, 31st returns 429, distinct ips bucketed independently', async () => {
        const store = new InMemoryStore();
        const app = buildApp(store, () => 1_000_000);
        for (let i = 0; i < ANON_BUCKET.capacity; i++) {
            expect((await app.request('/v1/items', { headers: { 'X-Forwarded-For': '1.1.1.1' } })).status).toBe(200);
        }
        expect((await app.request('/v1/items', { headers: { 'X-Forwarded-For': '1.1.1.1' } })).status).toBe(429);
        // Different IP → fresh bucket.
        expect((await app.request('/v1/items', { headers: { 'X-Forwarded-For': '2.2.2.2' } })).status).toBe(200);
    });

    it('falls back to a single bucket when no proxy header is present', async () => {
        const store = new InMemoryStore();
        const app = buildApp(store, () => 1_000_000);
        for (let i = 0; i < ANON_BUCKET.capacity; i++) {
            expect((await app.request('/v1/items')).status).toBe(200);
        }
        expect((await app.request('/v1/items')).status).toBe(429);
    });
});

describe('integration with the real /v1 router', () => {
    const app = new Hono().on(['GET', 'POST'], '/auth/*', (c) => auth.handler(c.req.raw)).route('/v1', v1ItemsRoutes);

    beforeEach(async () => {
        await loadDataAccess('gtd_test');
        await Promise.all([
            db.collection('user').deleteMany({}),
            db.collection('session').deleteMany({}),
            db.collection('account').deleteMany({}),
            db.collection('verification').deleteMany({}),
            db.collection('items').deleteMany({}),
            db.collection('operations').deleteMany({}),
            db.collection('apiTokens').deleteMany({}),
        ]);
        // Reset the in-process bucket counters so this test doesn't leak state into other files.
        __resetDefaultStoreForTests();
        vi.restoreAllMocks();
    });

    afterEach(async () => {
        __resetDefaultStoreForTests();
        await closeDataAccess();
    });

    it('returns 429 with Retry-After once the read bucket is exhausted', async () => {
        const { sessionCookie } = await oauthLogin(app, 'google');
        const sessionRes = await app.fetch(
            new Request('http://localhost:4000/auth/get-session', { headers: { Cookie: `better-auth.session_token=${sessionCookie}` } }),
        );
        const { user } = (await sessionRes.json()) as { user: { id: string } };
        const { plaintext } = await issueApiToken(user.id, 'rate-limit-test');

        const headers = { Authorization: `Bearer ${plaintext}` };
        // Drain the read bucket. The bucket continuously refills (10 tok/s for the read bucket),
        // so the simple `for capacity+1` loop can't outrun the refill on a fast machine.
        // Fire requests in parallel to deplete faster than the refill rate, then repeat until
        // we observe a 429. With an in-memory limiter and Hono's tiny per-request overhead,
        // 600 parallel reads run in well under a second — comfortably faster than the
        // 600/min refill could replenish.
        let attempts = 0;
        while (attempts < 5) {
            const responses = await Promise.all(
                Array.from({ length: READ_BUCKET.capacity + 50 }, () => app.fetch(new Request('http://localhost:4000/v1/items', { headers }))),
            );
            const limited = responses.find((r) => r.status === 429);
            if (limited) {
                expect(limited.headers.get('Retry-After')).not.toBeNull();
                expect(((await limited.json()) as { code: string }).code).toBe('rate_limited');
                return;
            }
            attempts++;
        }
        throw new Error('Read bucket never exhausted after 5 parallel waves');
    });
});

describe('ipRateLimit (generic IP bucket — GET /auth/user-status)', () => {
    function buildApp(store: RateLimitStore, now: () => number) {
        return new Hono()
            .use('*', ipRateLimit({ bucket: USER_STATUS_BUCKET, keyPrefix: 'user-status', store, now }))
            .get('/auth/user-status', (c) => c.json({ status: 'unknown' }));
    }

    it('allows 120 probes per minute per IP, 429s the 121st, and keeps its own bucket apart from the anon one', async () => {
        const store = new InMemoryStore();
        const now = () => 1_700_000_000_000;
        const app = buildApp(store, now);
        const probe = () => app.fetch(new Request('http://localhost/auth/user-status?userId=u', { headers: { 'x-forwarded-for': '9.9.9.9' } }));
        for (let i = 0; i < 120; i++) {
            expect((await probe()).status).toBe(200);
        }
        const limited = await probe();
        expect(limited.status).toBe(429);
        expect(limited.headers.get('Retry-After')).toBeTruthy();
        // The anon bucket for the same IP is untouched: different keyPrefix, different budget.
        expect(store.get('anon:9.9.9.9')).toBeUndefined();
        expect(store.get('user-status:9.9.9.9')?.tokens).toBeLessThan(1);
    });
});

describe('bounded in-memory store', () => {
    it('evicts the oldest key once the cap is reached instead of growing without bound (or resetting everyone)', () => {
        const store = new BoundedInMemoryStore(3);
        store.set('a', { tokens: 1, lastRefillMs: 0 });
        store.set('b', { tokens: 2, lastRefillMs: 0 });
        store.set('c', { tokens: 3, lastRefillMs: 0 });
        store.set('d', { tokens: 4, lastRefillMs: 0 });
        expect(store.get('a')).toBeUndefined();
        expect(store.get('b')?.tokens).toBe(2);
        expect(store.get('d')?.tokens).toBe(4);
        // Updating an existing key never evicts.
        store.set('b', { tokens: 9, lastRefillMs: 0 });
        expect(store.get('c')?.tokens).toBe(3);
    });
});

describe('client IP header precedence', () => {
    it('keys the bucket by cf-connecting-ip when both it and x-forwarded-for are present', async () => {
        const store = new InMemoryStore();
        const app = new Hono().use('*', ipRateLimit({ bucket: USER_STATUS_BUCKET, keyPrefix: 'probe', store, now: () => 0 })).get('/', (c) => c.text('ok'));
        await app.fetch(new Request('http://localhost/', { headers: { 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '203.0.113.1, 10.0.0.1' } }));
        expect(store.get('probe:198.51.100.7')).toBeDefined();
        expect(store.get('probe:203.0.113.1')).toBeUndefined();
    });
});
