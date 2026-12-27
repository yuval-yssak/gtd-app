import { vi } from 'vitest';
import type * as actual from './syncClient.ts';

// Re-exported as-is (not mocked) — it's a plain error class, not a network call, and tests need to
// construct real instances to simulate a 401 (e.g. `mockRejectedValueOnce(new SyncAuthError(...))`).
// Imported from its own module rather than from syncClient.ts: re-exporting a value from the real
// module being mocked pulls its runtime code into the mock's module graph and wedges Vitest's
// module resolution across the whole suite (observed as every worker hanging with near-zero CPU).
export { BootstrapRequiredError } from './bootstrapRequiredError';
export { HttpStatusError } from './httpStatusError';

import { ReplicaCheckUnsupportedError } from './replicaCheckUnsupportedError';

export { REPLICA_BUCKETS_PER_REQUEST, REPLICA_REPORT_ROWS_MAX, REPLICA_ROWS_PER_REQUEST } from './replicaLimits';
export { SessionUserMismatchError } from './sessionUserMismatchError';
export { SyncAuthError } from './syncAuthError';
// Plain constants — real values so the flush under test chunks and times out exactly like production.
export { PUSH_BATCH_MAX, PUSH_TIMEOUT_MS } from './syncPushLimits';
export { ReplicaCheckUnsupportedError };

// Automatically resolved instead of the real syncClient in test runs via the "test"
// condition in package.json imports. Each export matches the real function's type so
// vi.mocked() calls in tests remain fully type-safe.
export const pushSyncOps: typeof actual.pushSyncOps = vi.fn().mockResolvedValue([]);
export const fetchBootstrap: typeof actual.fetchBootstrap = vi.fn();
export const fetchSyncOps: typeof actual.fetchSyncOps = vi.fn();
// Defaults to "registered" so pre-existing sync tests never trip the reaped-device recovery path.
export const fetchDeviceStatus: typeof actual.fetchDeviceStatus = vi.fn().mockResolvedValue({ registered: true });
export const fetchVapidConfig: typeof actual.fetchVapidConfig = vi.fn().mockResolvedValue({ vapidPublicKey: null });
export const registerPushEndpoint: typeof actual.registerPushEndpoint = vi.fn().mockResolvedValue(undefined);
// The replica check: unsupported by default, as against a server without the routes — a sync test
// that completes a pull then runs no check unless it stubs these.
export const fetchReplicaDigest: typeof actual.fetchReplicaDigest = vi.fn().mockRejectedValue(new ReplicaCheckUnsupportedError('GET /sync/digest'));
export const fetchReplicaVersions: typeof actual.fetchReplicaVersions = vi.fn();
export const fetchReplicaRows: typeof actual.fetchReplicaRows = vi.fn();
export const reportReplicaCheck: typeof actual.reportReplicaCheck = vi.fn().mockResolvedValue(undefined);
