/** Shared by the commit-door tests: a committer over this file's database, the state it leaves,
 * and the one seam the door has no need for in production — a write that lands between its read
 * and its write. */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { type ClientSession, type Document, type FindCursor, MongoClient } from 'mongodb';
import { createEntityCommitter, type EntityCommitStore, type EntityCommitter, entityCommitStoreIn } from '../lib/commitEntityChanges.js';
import type { EntityChange } from '../lib/commitPlan.js';
import type { TransactionPolicy } from '../lib/transactionRetry.js';
import { db } from '../loaders/mainLoader.js';
import type {
    DeletedUserTombstone,
    EntityTombstoneInterface,
    EntityType,
    ItemInterface,
    OperationInterface,
    UserSyncStateInterface,
} from '../types/entities.js';

export const CREATED = '2026-03-01T10:00:00.000Z';
export const SERVER = { deviceId: 'server' };

/** A user no other test of the file has: the tests share collections and never wipe them. */
export const newUserId = () => `commit-${randomUUID()}`;

export const liveStore = () => entityCommitStoreIn(db);

/** One server instance. Two of them over one store conflict in Mongo, as two instances do; one queues its own commits. */
export const newCommitter = (policy: Partial<TransactionPolicy> = {}, store: EntityCommitStore = liveStore()) => createEntityCommitter(() => store, policy);

export const itemOf = (userId: string, overrides: Partial<ItemInterface> = {}): ItemInterface => ({
    _id: randomUUID(),
    user: userId,
    status: 'inbox',
    title: 'Call the bank',
    createdTs: CREATED,
    updatedTs: CREATED,
    ...overrides,
});

type ItemDecision = ReturnType<Extract<EntityChange, { entityType: 'item' }>['change']>;

export const itemChange = (entityId: string, change: (current: ItemInterface | null) => ItemDecision): EntityChange => ({
    entityType: 'item',
    entityId,
    change,
});

/** Creates the item when the account has none under that id. */
export const createItem = (item: ItemInterface) => itemChange(item._id ?? '', (current) => current ?? item);

export const retitleItem = (entityId: string, title: string) => itemChange(entityId, (current) => (current ? { ...current, title } : 'unchanged'));

export const deleteItem = (entityId: string) => itemChange(entityId, () => 'delete');

const collectionOf = <T extends Document>(name: string) => db.collection<T>(name);

export const storedItems = (userId: string) => collectionOf<ItemInterface>('items').find({ user: userId }).toArray();
export const storedItem = (entityId: string) => collectionOf<ItemInterface>('items').findOne({ _id: entityId });
export const headOf = async (userId: string) => (await collectionOf<UserSyncStateInterface>('userSyncState').findOne({ _id: userId }))?.head ?? null;
export const tombstonesOf = (userId: string) => collectionOf<EntityTombstoneInterface>('entityTombstones').find({ user: userId }).sort({ rev: 1 }).toArray();
export const markDeleted = (userId: string) => collectionOf<DeletedUserTombstone>('deletedUsers').insertOne({ _id: userId, deletedAt: CREATED });
export const opsOf = (userId: string) => collectionOf<OperationInterface>('operations').find({ user: userId }).sort({ ts: 1, _id: 1 }).toArray();

/** `1, 2, … count`. */
export const firstRevs = (count: number) => Array.from({ length: count }, (_, index) => index + 1);

export const ascending = (numbers: readonly number[]) => [...numbers].sort((a, b) => a - b);

/**
 * `store` with a hook that runs right after the door has read rows of `entityType` — inside its
 * transaction, before it writes — for the next `times` reads. What the hook writes is a writer
 * that got in between, which timing alone cannot arrange.
 */
export function withWriteAfterRead(store: EntityCommitStore, entityType: EntityType, times: number, write: () => Promise<unknown>): EntityCommitStore {
    const budget = { remaining: times };
    const readThenWrite = async (cursor: FindCursor) => {
        const rows = await cursor.toArray();
        if (budget.remaining > 0) {
            budget.remaining -= 1;
            await write();
        }
        return rows;
    };
    const collection = store.rows[entityType];
    const hooked = new Proxy(collection, {
        get(target, property, receiver) {
            if (property !== 'find') {
                return Reflect.get(target, property, receiver);
            }
            return (...args: Parameters<typeof target.find>) => ({ toArray: () => readThenWrite(target.find(...args)) });
        },
    });
    return { ...store, rows: { ...store.rows, [entityType]: hooked } };
}

/** `store` whose reads of `entityType` each take `delaysMs[n]` longer, for as many reads as there are entries: a connection that stalls. */
export function withSlowRead(store: EntityCommitStore, entityType: EntityType, delaysMs: readonly number[]): EntityCommitStore {
    const pending = [...delaysMs];
    return withWriteAfterRead(store, entityType, delaysMs.length, () => sleepFor(pending.shift() ?? 0));
}

type CommitCall = ClientSession['commitTransaction'];

/**
 * `store` whose sessions commit through `commitVia`, which gets the real commit to call (or not).
 * The session is the driver's own with one method replaced: a wrapper object would not pass for a
 * session inside the driver.
 */
export function withCommit(store: EntityCommitStore, commitVia: (commit: CommitCall) => ReturnType<CommitCall>): EntityCommitStore {
    const startSession = () => {
        const session = store.client.startSession();
        const commit = session.commitTransaction.bind(session);
        session.commitTransaction = () => commitVia(commit);
        return session;
    };
    return { ...store, client: { startSession } };
}

/** `store` whose op insert goes through and then fails — a crash at the last step before the commit. */
export function failingAfterOpInsert(store: EntityCommitStore, failure: Error): EntityCommitStore {
    const operations = new Proxy(store.operations, {
        get(target, property, receiver) {
            if (property !== 'insertMany') {
                return Reflect.get(target, property, receiver);
            }
            return async (...args: Parameters<typeof target.insertMany>) => {
                await target.insertMany(...args);
                throw failure;
            };
        },
    });
    return { ...store, operations };
}

/** One command as the driver sent it: its name, and the time the server was given for it (absent: no limit). */
export interface SentCommand {
    name: string;
    maxTimeMS: number | undefined;
}

/**
 * The commands `work` sends over a store, seen at the wire through a client of its own that
 * reports them — the only place that shows what an operation really carried.
 */
export async function commandsSentOver(work: (store: EntityCommitStore) => Promise<unknown>): Promise<SentCommand[]> {
    const client = new MongoClient(process.env.MONGO_DB_URL ?? '', { monitorCommands: true });
    const sent: SentCommand[] = [];
    client.on('commandStarted', ({ commandName, command }) => {
        const { maxTimeMS }: { maxTimeMS?: unknown } = command;
        sent.push({ name: commandName, maxTimeMS: typeof maxTimeMS === 'number' ? maxTimeMS : undefined });
    });
    try {
        // Opens the connection and the session pool before counting.
        await client.db(db.databaseName).command({ ping: 1 });
        sent.length = 0;
        await work(entityCommitStoreIn(client.db(db.databaseName)));
        return sent.filter(({ name }) => name !== 'hello' && name !== 'ping');
    } finally {
        await client.close();
    }
}

/** The commands `commit` makes a committer with `policy` send. */
export const commandsSentBy = (policy: Partial<TransactionPolicy>, commit: (committer: EntityCommitter) => Promise<unknown>) =>
    commandsSentOver((store) => commit(newCommitter(policy, store)));
