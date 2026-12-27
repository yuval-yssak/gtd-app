import { vi } from 'vitest';
import {
    fetchReplicaDigest,
    fetchReplicaRows,
    fetchReplicaVersions,
    fetchSyncOps,
    type ReplicaCheckAccount,
    type ReplicaCheckReport,
    type ReplicaRowRef,
    reportReplicaCheck,
    type ServerOp,
} from '#api/syncClient';
import { bucketOf, digestOf } from '../lib/replicaDigest';
import type { EntityType } from '../types/MyDB';

/** A row as the server stores it: owned through `user`. */
export type ServerRow = Record<string, unknown> & { _id: string; user: string; updatedTs: string };

const keyOf = (entityType: string, entityId: string) => `${entityType}:${entityId}`;

type Step = 'digest' | 'versions' | 'rows' | 'pull' | 'report';

/**
 * The server as the replica check sees it, in memory: rows per account, the op log a pull reads,
 * and the four check routes — answered with the real digest code (its parity with the server's is
 * pinned by the two replicaDigest tests). `before(step, …)` runs a callback when a request arrives,
 * which is how a test lands an edit in the middle of a check.
 */
export class FakeReplicaServer {
    private readonly rows = new Map<string, { entityType: EntityType; row: ServerRow }>();
    private readonly undelivered = new Map<string, ServerOp[]>();
    private readonly interceptors = new Map<Step, Array<() => Promise<void> | void>>();
    /** The entity types this server replicates; a build from before a type leaves it out. */
    servedTypes: readonly string[] = ['item', 'routine', 'person', 'workContext', 'reviewInbox', 'itemBrief', 'claudeAsk'];
    readonly requests = { digest: 0, versions: [] as number[][], rows: [] as ReplicaRowRef[][], pulls: 0 };
    readonly reports: Array<ReplicaCheckReport & { expectUserId: string }> = [];
    readonly verifiedUserIds: string[] = [];

    /** A row that is simply there: no op announces it (bootstrap state, or a write a device missed). */
    store(entityType: EntityType, row: ServerRow): void {
        this.rows.set(keyOf(entityType, row._id), { entityType, row });
    }

    /** Removes a row without an op, as for a device that missed the delete. */
    remove(entityType: EntityType, entityId: string): void {
        this.rows.delete(keyOf(entityType, entityId));
    }

    /** A write by another device: the row changes now and its op reaches this device at the next pull. */
    writeFromElsewhere(entityType: EntityType, row: ServerRow): void {
        this.store(entityType, row);
        this.log(row.user, { entityType, entityId: row._id, opType: 'update', snapshot: row });
    }

    deleteFromElsewhere(entityType: EntityType, entityId: string, userId: string): void {
        this.remove(entityType, entityId);
        this.log(userId, { entityType, entityId, opType: 'delete', snapshot: null });
    }

    private log(userId: string, op: ServerOp): void {
        this.undelivered.set(userId, [...(this.undelivered.get(userId) ?? []), op]);
    }

    rowsOf(userId: string): Array<{ entityType: EntityType; row: ServerRow }> {
        return [...this.rows.values()].filter(({ row }) => row.user === userId);
    }

    /** Runs `callback` when the `occurrence`-th request of that kind arrives (1 = the next one), before it is answered. */
    before(step: Step, callback: () => Promise<void> | void, occurrence = 1): void {
        const queued = this.interceptors.get(step) ?? [];
        this.interceptors.set(step, [...queued, ...Array.from({ length: occurrence - 1 }, () => () => {}), callback]);
    }

    /** Drops callbacks whose request never arrived, so they cannot fire in a later check. */
    forgetInterceptors(): void {
        this.interceptors.clear();
    }

    private async arrive(step: Step): Promise<void> {
        const [next, ...rest] = this.interceptors.get(step) ?? [];
        this.interceptors.set(step, rest);
        await next?.();
    }

    private versionsOf(userId: string, types: readonly string[]) {
        return this.rowsOf(userId)
            .filter(({ entityType }) => types.includes(entityType) && this.servedTypes.includes(entityType))
            .map(({ entityType, row }) => ({ entityType, entityId: row._id, version: row.updatedTs }));
    }

    private async digest({ expectUserId }: ReplicaCheckAccount, { types, localDigest }: { types: readonly string[]; localDigest: string }) {
        await this.arrive('digest');
        this.requests.digest += 1;
        const digest = await digestOf(this.versionsOf(expectUserId, types));
        const matched = digest.digest === localDigest;
        if (matched) {
            this.verifiedUserIds.push(expectUserId);
        }
        return { ...digest, types: types.filter((entityType) => this.servedTypes.includes(entityType)), matched };
    }

    private async versions({ expectUserId }: ReplicaCheckAccount, { types, buckets }: { types: readonly string[]; buckets: readonly number[] }) {
        await this.arrive('versions');
        this.requests.versions.push([...buckets]);
        return this.versionsOf(expectUserId, types).filter((version) => buckets.includes(bucketOf(version.entityId)));
    }

    private async fetchRows({ expectUserId }: ReplicaCheckAccount, refs: readonly ReplicaRowRef[]) {
        await this.arrive('rows');
        this.requests.rows.push([...refs]);
        const held = (ref: ReplicaRowRef) => this.rows.get(keyOf(ref.entityType, ref.entityId));
        const isOwned = (ref: ReplicaRowRef) => held(ref)?.row.user === expectUserId;
        return {
            rows: refs.filter(isOwned).flatMap((ref) => held(ref) ?? []),
            absent: refs.filter((ref) => !isOwned(ref)),
        };
    }

    private async pull({ expectUserId, cursor }: { expectUserId: string; cursor: { ts: string; id: string } }) {
        await this.arrive('pull');
        this.requests.pulls += 1;
        const ops = this.undelivered.get(expectUserId) ?? [];
        this.undelivered.delete(expectUserId);
        // The cursor is echoed back: these tests are about rows, and a check must not move it.
        return { ops, serverTs: cursor.ts, serverId: cursor.id, hasMore: false };
    }

    private async report({ expectUserId }: ReplicaCheckAccount, report: ReplicaCheckReport) {
        await this.arrive('report');
        this.reports.push({ ...report, expectUserId });
        // As the server does: a device that left rows uncompared is healed of what it found, not verified.
        if ((report.outcome === 'matched' || report.outcome === 'healed') && !report.rowsNotCompared) {
            this.verifiedUserIds.push(expectUserId);
        }
    }

    /** Routes the mocked API client to this server. */
    install(): void {
        vi.mocked(fetchReplicaDigest).mockImplementation((account, request) => this.digest(account, request));
        vi.mocked(fetchReplicaVersions).mockImplementation((account, request) => this.versions(account, request));
        vi.mocked(fetchReplicaRows).mockImplementation((account, refs) => this.fetchRows(account, refs));
        vi.mocked(fetchSyncOps).mockImplementation((request) => this.pull(request));
        vi.mocked(reportReplicaCheck).mockImplementation((account, report) => this.report(account, report));
    }
}
