// What one replica-check request may carry. Mirrors of DIGEST_ROWS_BUCKETS_MAX, ROW_REFS_MAX and
// REPORT_ROWS_MAX in api-server/src/routes/syncReplica.ts — a larger request is answered 400.
export const REPLICA_BUCKETS_PER_REQUEST = 64;
export const REPLICA_ROWS_PER_REQUEST = 200;
export const REPLICA_REPORT_ROWS_MAX = 200;
