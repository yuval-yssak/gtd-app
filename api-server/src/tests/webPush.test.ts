/** Tests for reactive push subscription cleanup on sendNotification failure. */
import dayjs from 'dayjs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Set VAPID env vars before webPush.ts captures them at module load
vi.hoisted(() => {
    process.env.VAPID_PUBLIC_KEY = 'test-vapid-public';
    process.env.VAPID_PRIVATE_KEY = 'test-vapid-private';
    process.env.VAPID_SUBJECT = 'mailto:test@example.com';
});

vi.mock('web-push', () => ({
    default: {
        setVapidDetails: vi.fn(),
        sendNotification: vi.fn(),
    },
}));

import webPush from 'web-push';
import deviceUsersDAO from '../dataAccess/deviceUsersDAO.js';
import pushSubscriptionsDAO from '../dataAccess/pushSubscriptionsDAO.js';
import { notifyViaWebPush } from '../lib/webPush.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import type { DeviceUserInterface, OperationInterface, PushSubscriptionRecord } from '../types/entities.js';

const mockSendNotification = vi.mocked(webPush.sendNotification);

const TEST_USER = 'test-user-id';

function makePushSub(deviceId: string) {
    return {
        _id: deviceId,
        user: TEST_USER,
        endpoint: `https://push.example.com/${deviceId}`,
        keys: { p256dh: 'test-p256dh', auth: 'test-auth' },
        updatedTs: dayjs().toISOString(),
    };
}

function makeOp(overrides: Partial<OperationInterface> = {}): OperationInterface {
    return {
        _id: crypto.randomUUID(),
        user: TEST_USER,
        deviceId: 'other-device',
        ts: dayjs().toISOString(),
        entityType: 'item',
        entityId: crypto.randomUUID(),
        opType: 'create',
        snapshot: { _id: 'x', user: TEST_USER, status: 'inbox', title: 'Test', createdTs: '', updatedTs: '' },
        ...overrides,
    };
}

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    await Promise.all([db.collection('pushSubscriptions').deleteMany({}), db.collection('deviceUsers').deleteMany({})]);
    mockSendNotification.mockReset();
});

// notifyViaWebPush now resolves target devices via the deviceUsers join, so seed BOTH the
// subscription row and the (deviceId, userId) join row for every device we expect to push to.
async function seedSubscribedDevice(deviceId: string) {
    await pushSubscriptionsDAO.upsert(makePushSub(deviceId));
    await deviceUsersDAO.upsert(deviceId, TEST_USER);
}

describe('Reactive push subscription cleanup', () => {
    it('deletes subscription when sendNotification returns 410 Gone', async () => {
        await seedSubscribedDevice('dev-gone');
        mockSendNotification.mockRejectedValueOnce(Object.assign(new Error('Gone'), { statusCode: 410 }));

        await notifyViaWebPush(TEST_USER, null, [makeOp()], dayjs().toISOString());
        // The cleanup is fire-and-forget.
        await vi.waitFor(async () => expect(await db.collection<PushSubscriptionRecord>('pushSubscriptions').countDocuments({ _id: 'dev-gone' })).toBe(0));
    });

    it('deletes subscription when sendNotification returns 404 Not Found', async () => {
        await seedSubscribedDevice('dev-404');
        mockSendNotification.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { statusCode: 404 }));

        await notifyViaWebPush(TEST_USER, null, [makeOp()], dayjs().toISOString());
        // The cleanup is fire-and-forget.
        await vi.waitFor(async () => expect(await db.collection<PushSubscriptionRecord>('pushSubscriptions').countDocuments({ _id: 'dev-404' })).toBe(0));
    });

    it('does NOT delete subscription for other errors (e.g. 500)', async () => {
        await seedSubscribedDevice('dev-500');
        mockSendNotification.mockRejectedValueOnce(Object.assign(new Error('Internal'), { statusCode: 500 }));

        await notifyViaWebPush(TEST_USER, null, [makeOp()], dayjs().toISOString());
        await new Promise<void>((r) => setTimeout(r, 5));

        expect(await db.collection<PushSubscriptionRecord>('pushSubscriptions').countDocuments({ _id: 'dev-500' })).toBe(1);
    });

    it('also removes deviceUsers join rows when subscription is gone (410)', async () => {
        // Two accounts share this device — both join rows must be cleared so neither account's
        // future fan-out targets the dead endpoint again.
        await pushSubscriptionsDAO.upsert(makePushSub('dev-shared'));
        await deviceUsersDAO.upsert('dev-shared', TEST_USER);
        await deviceUsersDAO.upsert('dev-shared', 'other-user');
        mockSendNotification.mockRejectedValueOnce(Object.assign(new Error('Gone'), { statusCode: 410 }));

        await notifyViaWebPush(TEST_USER, null, [makeOp()], dayjs().toISOString());
        // The cleanup is fire-and-forget.
        await vi.waitFor(async () => expect(await db.collection<PushSubscriptionRecord>('pushSubscriptions').countDocuments({ _id: 'dev-shared' })).toBe(0));
        expect(await db.collection<DeviceUserInterface>('deviceUsers').countDocuments({ deviceId: 'dev-shared' })).toBe(0);
    });

    it('also removes deviceUsers join rows when subscription returns 404', async () => {
        // 404 has the same "endpoint is gone" semantics as 410 — both must clear deviceUsers.
        await pushSubscriptionsDAO.upsert(makePushSub('dev-404-multi'));
        await deviceUsersDAO.upsert('dev-404-multi', TEST_USER);
        await deviceUsersDAO.upsert('dev-404-multi', 'other-user');
        mockSendNotification.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { statusCode: 404 }));

        await notifyViaWebPush(TEST_USER, null, [makeOp()], dayjs().toISOString());
        // The cleanup is fire-and-forget.
        await vi.waitFor(async () => expect(await db.collection<PushSubscriptionRecord>('pushSubscriptions').countDocuments({ _id: 'dev-404-multi' })).toBe(0));
        expect(await db.collection<DeviceUserInterface>('deviceUsers').countDocuments({ deviceId: 'dev-404-multi' })).toBe(0);
    });

    it('does NOT remove deviceUsers rows on a 5xx (transient error must not invalidate registration)', async () => {
        await pushSubscriptionsDAO.upsert(makePushSub('dev-500-multi'));
        await deviceUsersDAO.upsert('dev-500-multi', TEST_USER);
        mockSendNotification.mockRejectedValueOnce(Object.assign(new Error('Internal'), { statusCode: 500 }));

        await notifyViaWebPush(TEST_USER, null, [makeOp()], dayjs().toISOString());
        await new Promise<void>((r) => setTimeout(r, 5));

        expect(await db.collection<PushSubscriptionRecord>('pushSubscriptions').countDocuments({ _id: 'dev-500-multi' })).toBe(1);
        expect(await db.collection<DeviceUserInterface>('deviceUsers').countDocuments({ deviceId: 'dev-500-multi' })).toBe(1);
    });
});

describe('Push fan-out via deviceUsers join', () => {
    it('a user with two registered devices receives one push per device', async () => {
        // Two devices share the same user — both join rows AND both subscription rows are present.
        await seedSubscribedDevice('dev-a');
        await seedSubscribedDevice('dev-b');
        mockSendNotification.mockResolvedValue(undefined as unknown as never);

        await notifyViaWebPush(TEST_USER, null, [makeOp()], dayjs().toISOString());

        expect(mockSendNotification).toHaveBeenCalledTimes(2);
        const targetedEndpoints = mockSendNotification.mock.calls.map((call) => (call[0] as { endpoint: string }).endpoint).sort();
        expect(targetedEndpoints).toEqual(['https://push.example.com/dev-a', 'https://push.example.com/dev-b']);
    });

    it('a user with zero deviceUsers rows receives no push, even if a subscription row exists', async () => {
        // Subscription is present but the join row is missing — fan-out resolves zero targets.
        // This models the post-410 cleanup window where deviceUsers was wiped before the
        // subscription row was deleted (or vice versa during a partial failure).
        await pushSubscriptionsDAO.upsert(makePushSub('dev-orphan'));
        // intentionally not calling deviceUsersDAO.upsert
        mockSendNotification.mockResolvedValue(undefined as unknown as never);

        await notifyViaWebPush(TEST_USER, null, [makeOp()], dayjs().toISOString());

        expect(mockSendNotification).not.toHaveBeenCalled();
    });

    it('never pushes for itemBrief ops (derived metadata), but still announces the other ops in the batch', async () => {
        await seedSubscribedDevice('device-1');
        mockSendNotification.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
        const briefOp = makeOp({
            entityType: 'itemBrief',
            opType: 'create',
            snapshot: {
                _id: 'x',
                user: TEST_USER,
                itemId: 'x',
                text: 'Passport renewal still blocked',
                origin: 'agent',
                sourceHash: 'h',
                generatedTs: '',
                createdTs: '',
                updatedTs: '',
            },
        });

        await notifyViaWebPush(TEST_USER, null, [briefOp], dayjs().toISOString());
        expect(mockSendNotification).not.toHaveBeenCalled();

        await notifyViaWebPush(TEST_USER, null, [briefOp, makeOp()], dayjs().toISOString());
        expect(mockSendNotification).toHaveBeenCalledTimes(1);
        const payload = JSON.parse(String(mockSendNotification.mock.calls[0]?.[1])) as { ops: Array<{ entityType: string; name: string | null }> };
        expect(payload.ops).toEqual([{ entityType: 'item', opType: 'create', name: 'Test' }]);
    });

    it('never pushes for claudeAsk ops (side records of an item)', async () => {
        await seedSubscribedDevice('device-ask');
        mockSendNotification.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
        const askOp = makeOp({
            entityType: 'claudeAsk',
            opType: 'update',
            snapshot: {
                _id: 'a',
                user: TEST_USER,
                itemId: 'x',
                prompt: 'Rename it',
                sessionId: 's',
                sessionUrl: 'https://claude.ai/code/s',
                createdTs: '',
                updatedTs: '',
            },
        });

        await notifyViaWebPush(TEST_USER, null, [askOp], dayjs().toISOString());
        expect(mockSendNotification).not.toHaveBeenCalled();
    });

    it('sends no push when called with zero ops, even with subscribed devices', async () => {
        // A 0-op webhook sync (GCal fired but nothing changed locally) must not buzz any device.
        // This is the chokepoint guard for the staging notification storm — see notifyViaWebPush.
        await seedSubscribedDevice('dev-zero-ops');
        mockSendNotification.mockResolvedValue(undefined as unknown as never);

        await notifyViaWebPush(TEST_USER, null, [], dayjs().toISOString());

        expect(mockSendNotification).not.toHaveBeenCalled();
    });

    it('excludeDeviceId filters out the originating device on multi-device fan-out', async () => {
        await seedSubscribedDevice('dev-source');
        await seedSubscribedDevice('dev-target');
        mockSendNotification.mockResolvedValue(undefined as unknown as never);

        await notifyViaWebPush(TEST_USER, 'dev-source', [makeOp()], dayjs().toISOString());

        expect(mockSendNotification).toHaveBeenCalledTimes(1);
        const [call] = mockSendNotification.mock.calls;
        if (!call) {
            throw new Error('expected one sendNotification call');
        }
        expect(call[0].endpoint).toBe('https://push.example.com/dev-target');
    });

    // Push services refuse a payload over 4 KB (413) for every device, so a big batch announced nothing.
    it('announces a large batch as a few previews and a total, inside the 4 KB push limit', async () => {
        await seedSubscribedDevice('dev-big-batch');
        mockSendNotification.mockResolvedValue(undefined as unknown as never);
        const longTitle = 'שלום '.repeat(400);
        const batch = Array.from({ length: 81 }, () =>
            makeOp({ snapshot: { _id: 'x', user: TEST_USER, status: 'inbox', title: longTitle, createdTs: '', updatedTs: '' } }),
        );

        await notifyViaWebPush(TEST_USER, null, batch, dayjs().toISOString());

        const [call] = mockSendNotification.mock.calls;
        if (!call) {
            throw new Error('expected one sendNotification call');
        }
        const payload = String(call[1]);
        expect(Buffer.byteLength(payload)).toBeLessThan(3000);
        expect(JSON.parse(payload)).toMatchObject({ type: 'update', opCount: 81 });
    });
});
