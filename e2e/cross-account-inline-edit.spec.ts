import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import dayjs from 'dayjs';
import type { StoredItem } from '../client/src/types/MyDB';
import { resetServerForEmails, withTwoAccountsOnOneDevice } from './helpers/context';
import { deferred } from './helpers/deferred';
import { API_URL, CLIENT_URL } from './helpers/env';
import { gtd } from './helpers/gtd';
import { uniqueStamp } from './helpers/uniqueStamp';

// Regression: editing an item owned by a non-active Better Auth account through the regular
// inline-edit path (not the cross-account reassign flow) used to fail with `POST /sync/push 400`
// because the local write fired its immediate flush under the active session. The server's misroute
// guard (`api-server/src/routes/sync.ts` ≈196) compares `snapshot.userId` to `session.user.id`
// and rejects the batch when they disagree. The fix routes the immediate flush through
// `syncSingleUser`, which pivots the cookie via `multiSession.setActive` before the push.
//
// This spec drives the failure mode end-to-end: a multi-session device with active=alice, an
// item owned by bob in IDB, an inline edit via `__gtd.updateItem`. Pre-fix, the recorded sync
// push response was 400. Post-fix, it is 200 and the server reflects the edit.

const DEV_SEED_ENTITY_URL = `${API_URL}/dev/reassign/seed-entity`;
const DEV_FIND_ENTITY_URL = `${API_URL}/dev/reassign/find-entity`;
const INBOX_URL = `${CLIENT_URL}/inbox`;

interface ServerItem {
    _id: string;
    user: string;
    title: string;
}

async function seedItemOnServer(userId: string, title: string): Promise<string> {
    const id = `seed-${Math.random().toString(36).slice(2, 10)}`;
    const now = dayjs().toISOString();
    const doc = { _id: id, user: userId, status: 'inbox', title, createdTs: now, updatedTs: now };
    const res = await fetch(DEV_SEED_ENTITY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'items', doc }),
    });
    if (!res.ok) {
        throw new Error(`seed item ${res.status}: ${await res.text()}`);
    }
    return id;
}

async function fetchServerItem(entityId: string): Promise<ServerItem | null> {
    const res = await fetch(`${DEV_FIND_ENTITY_URL}?collection=items&entityId=${entityId}`);
    if (!res.ok) {
        return null;
    }
    const body = (await res.json()) as { doc: ServerItem | null };
    return body.doc;
}

/**
 * Records every `POST /sync/push` response so the test can assert no 400 was returned during
 * the inline edit. Pre-fix, the bad request happened during the fire-and-forget flush kicked
 * off by the local write, so it never surfaced as a thrown error in the test — but the server
 * silently dropped the op and the user saw a stale UI until the next mount-time orchestrator pass.
 */
function captureSyncPushResponses(page: Page): { responses: number[] } {
    const captured: number[] = [];
    page.on('response', (res) => {
        const url = res.url();
        if (url.endsWith('/sync/push')) {
            captured.push(res.status());
        }
    });
    return { responses: captured };
}

/** Waits until both per-user SSE channels are open so subsequent sync ops have a stable baseline. */
async function waitForBothSseChannels(page: Page, userIdA: string, userIdB: string): Promise<void> {
    await page.waitForFunction(
        ([a, b]) => {
            // __gtd mounts from a lazy chunk after boot; a predicate that throws aborts the wait
            // instead of retrying, so report "not yet" until the harness exists.
            const harness = (window as unknown as { __gtd?: { sseChannelUserIds(): string[] } }).__gtd;
            const ids = new Set(harness?.sseChannelUserIds() ?? []);
            return ids.has(a as string) && ids.has(b as string);
        },
        [userIdA, userIdB] as const,
        { timeout: 10_000 },
    );
}

test.describe('Cross-account inline edit dispatches through syncSingleUser', () => {
    test('editing a non-active account’s item routes the flush through the session pivot — push returns 200, server reflects the edit', async ({ browser }) => {
        const stamp = uniqueStamp();
        const aliceEmail = `inline-edit-alice-${stamp}@example.com`;
        const bobEmail = `inline-edit-bob-${stamp}@example.com`;
        await resetServerForEmails([aliceEmail, bobEmail]);
        await withTwoAccountsOnOneDevice(browser, [aliceEmail, bobEmail], async (page, { active: alice, secondary: bob }) => {
            const pushSpy = captureSyncPushResponses(page);

            // Seed an item owned by bob directly on the server. The boot-time multi-account pull
            // brings it into IDB under bob's userId on this device — even though the active session
            // is alice. That asymmetry is exactly the failure mode the dispatch guard fixes.
            const itemId = await seedItemOnServer(bob.userId, 'Original title');

            await page.goto(INBOX_URL);
            await waitForBothSseChannels(page, alice.userId, bob.userId);
            // Force a multi-account pull so the seeded item lands in IDB under bob.
            await gtd.pull(page);

            // Read the row directly from IDB. `gtd.listItems` filters by the *active* user — that's
            // alice here, so it would never see bob's row. We need bob's full StoredItem to drive
            // `updateItem` with the snapshot the local write will tag with `userId=bob`.
            // The native indexedDB API is callback-based; wrap it in a Promise inline so the
            // helper stays self-contained (no extra fixture or harness method to maintain).
            const bobItem = await page.evaluate<StoredItem | undefined, string>(
                (id) =>
                    new Promise<StoredItem | undefined>((resolve, reject) => {
                        const open = indexedDB.open('gtd-app');
                        open.onerror = () => reject(open.error);
                        open.onsuccess = () => {
                            const db = open.result;
                            const tx = db.transaction('items', 'readonly');
                            const req = tx.objectStore('items').get(id);
                            req.onerror = () => reject(req.error);
                            req.onsuccess = () => resolve(req.result as StoredItem | undefined);
                        };
                    }),
                itemId,
            );
            expect(bobItem).toBeDefined();
            expect(bobItem?.userId).toBe(bob.userId);
            // Narrowing guard: the previous `expect(bobItem).toBeDefined()` already throws if it
            // is undefined, so by this line `bobItem` is guaranteed to be a StoredItem.
            if (!bobItem) {
                throw new Error('unreachable — toBeDefined would have thrown');
            }

            // The active session at this point is alice. Drive the inline edit through the harness
            // — same code path as a calendar/inbox UI edit, which calls `updateItem(db, item)` and
            // queues an op tagged with `userId: bob.userId`.
            const beforeUpdateCallCount = pushSpy.responses.length;
            const updated: StoredItem = { ...bobItem, title: 'Inline-edited via alice session' };
            await gtd.updateItem(page, updated);

            // Don't call `gtd.flush` — its harness implementation runs an unscoped flushSyncQueue
            // which would itself hit the misroute guard for the same reason this spec is regressing
            // against. Instead, rely on the dispatch fired by the local write to drive the round-trip:
            // it routes through `syncSingleUser`, which pivots the cookie to bob, pushes scoped to
            // bob's userId, and restores alice's session before resolving.

            // Server-side: poll until the seeded row reflects the edit. Pre-fix the push returned
            // 400 and the title never changed; post-fix the title flips because the dispatch's
            // `syncSingleUser` pushed under bob's session.
            await expect.poll(async () => (await fetchServerItem(itemId))?.title, { timeout: 10_000 }).toBe('Inline-edited via alice session');
            const moved = await fetchServerItem(itemId);
            expect(moved?.user).toBe(bob.userId);

            // The new push must have happened and must have succeeded. Pre-fix every push during
            // this window came back 400 with the misroute-guard error; post-fix the dispatch
            // pivots the cookie to bob first so all responses are 200.
            // Polled: the server stores the edit before it answers the push, so the title above can
            // be read while the push's response has not reached this listener yet.
            await expect.poll(() => pushSpy.responses.length).toBeGreaterThan(beforeUpdateCallCount);
            const newResponses = pushSpy.responses.slice(beforeUpdateCallCount);
            for (const status of newResponses) {
                expect(status).toBe(200);
            }

            // The active session must be restored to alice — `syncSingleUser`'s try/finally puts
            // the cookie back so subsequent UI work continues under the user-selected account. Polled:
            // the server reflects the edit as soon as bob's push lands, but the restore runs in that
            // pass's `finally`, after its pull — and a concurrent sync pass pivots the same pointer.
            await expect.poll(async () => await gtd.getActiveAccountId(page)).toBe(alice.userId);
        });
    });
});

/** IndexedDB's own active-account pointer, unlike `gtd.getActiveAccountId`, which sees past a pass in flight. */
function storedActiveAccountId(page: Page) {
    return page.evaluate(
        () =>
            new Promise<string | undefined>((resolve, reject) => {
                const open = indexedDB.open('gtd-app');
                open.onerror = () => reject(open.error);
                open.onsuccess = () => {
                    const request = open.result.transaction('activeAccount', 'readonly').objectStore('activeAccount').get('active');
                    request.onerror = () => reject(request.error);
                    request.onsuccess = () => {
                        open.result.close();
                        resolve((request.result as { userId: string } | undefined)?.userId);
                    };
                };
            }),
    );
}

test.describe('a page reloaded in the middle of a sync pass', () => {
    // A pass points the device at each account while it syncs it and puts the user's account back
    // when it ends. A reload between the two used to leave the device on the other account.
    test('comes back on the account the user was on, not the one being synced', async ({ browser }) => {
        const stamp = uniqueStamp();
        const emails: [string, string] = [`reload-alice-${stamp}@example.com`, `reload-bob-${stamp}@example.com`];
        await resetServerForEmails(emails);
        await withTwoAccountsOnOneDevice(browser, emails, async (page, { active: alice, secondary: bob }) => {
            // The boot pass is over once the gated read answers.
            await expect.poll(() => gtd.getActiveAccountId(page)).toBe(alice.userId);
            const held = deferred();
            const released = deferred();
            await page.route(
                // Bootstrap or pull, whichever bob's account is due: both run while the pass has the device on bob.
                (url) => /\/sync\/(pull|bootstrap)$/.test(url.pathname) && url.searchParams.get('expectUserId') === bob.userId,
                async (route) => {
                    held.resolve();
                    await released.promise;
                    await route.abort().catch(() => {});
                },
                { times: 1 },
            );
            // Rejects when the reload destroys the page: that is the point.
            void gtd.pull(page).catch(() => {});
            await held.promise;
            expect(await storedActiveAccountId(page)).toBe(bob.userId);

            await page.reload();
            released.resolve();

            await expect.poll(() => gtd.getActiveAccountId(page)).toBe(alice.userId);
            await expect.poll(() => storedActiveAccountId(page)).toBe(alice.userId);
        });
    });
});

/** Resolves once `page` has sent nothing to the sync or session routes for `quietMs`: its boot passes are over. */
async function untilNoSyncRequestFor(page: Page, quietMs: number): Promise<void> {
    const last = { at: dayjs() };
    const onRequest = (request: { url(): string }) => {
        if (/\/sync\/(push|pull|bootstrap)|\/auth\/(multi-session|get-session)/.test(request.url())) {
            last.at = dayjs();
        }
    };
    page.on('request', onRequest);
    await expect.poll(() => dayjs().diff(last.at), { timeout: 30_000 }).toBeGreaterThan(quietMs);
    page.off('request', onRequest);
}

test.describe('an edit in one tab while another tab’s sync pass has the session cookie', () => {
    // The cookie is shared by every tab; the list of passes in flight is not. Tab 2 has no pass of
    // its own, so nothing in it waits — and a push now would go out under the other account's
    // cookie and be refused. The edit must still be sent, without anyone triggering a sync.
    test('is not pushed under the other account’s cookie, and goes out by itself once that pass has ended', async ({ browser }) => {
        const stamp = uniqueStamp();
        const emails: [string, string] = [`two-tabs-alice-${stamp}@example.com`, `two-tabs-bob-${stamp}@example.com`];
        await resetServerForEmails(emails);
        await withTwoAccountsOnOneDevice(browser, emails, async (tab1, { active: alice, secondary: bob }) => {
            await expect.poll(() => gtd.getActiveAccountId(tab1)).toBe(alice.userId);
            const tab2 = await tab1.context().newPage();
            await tab2.goto(INBOX_URL);
            await expect.poll(() => gtd.getActiveAccountId(tab2)).toBe(alice.userId);
            await waitForBothSseChannels(tab2, alice.userId, bob.userId);
            // Tab 2's own boot passes pivot the cookie too, and would send the edit themselves.
            await untilNoSyncRequestFor(tab2, 2_000);
            const tab2Pushes = captureSyncPushResponses(tab2);

            // Tab 1's pass, stopped while it has the device — pointer and cookie — on bob.
            const held = deferred();
            const released = deferred();
            await tab1.route(
                (url) => /\/sync\/(pull|bootstrap)$/.test(url.pathname) && url.searchParams.get('expectUserId') === bob.userId,
                async (route) => {
                    held.resolve();
                    await released.promise;
                    await route.continue().catch(() => {});
                },
                { times: 1 },
            );
            const tab1Pass = gtd.pull(tab1);
            await held.promise;
            expect(await storedActiveAccountId(tab1)).toBe(bob.userId);

            // The user is on alice in tab 2, whatever the pointer says, and captures there.
            const captured = await gtd.collect(tab2, `Captured in tab 2 ${stamp}`);
            expect(captured.userId).toBe(alice.userId);
            await tab2.waitForTimeout(1_000);
            expect(tab2Pushes.responses).toEqual([]);
            expect((await gtd.queuedOps(tab2)).map((op) => op.entityId)).toEqual([captured._id]);

            released.resolve();
            await tab1Pass;

            // Nobody syncs from here on: the send that was scheduled does it.
            await expect.poll(async () => (await gtd.queuedOps(tab2)).length, { timeout: 15_000 }).toBe(0);
            expect(tab2Pushes.responses.filter((status) => status !== 200)).toEqual([]);
            expect((await fetchServerItem(captured._id))?.user).toBe(alice.userId);
        });
    });
});
