import type { AggregateOptions, AnyBulkWriteOperation, Collection, Document, Filter, MongoClient, OptionalUnlessRequiredId, WithId } from 'mongodb';

/**
 * The index behind the replica check (`lib/replicaRows.ts`), on each of the seven synced
 * collections. `_id` is IN the key so the `(id, updatedTs)` of every row of a user is answered
 * from the index alone — a covered query, no document loaded. It also serves every query the
 * `{ user, updatedTs }` index it replaced did (that one is its prefix).
 */
export const REPLICA_VERSION_INDEX = { user: 1, updatedTs: 1, _id: 1 } as const;

/** A row as the replica check's fingerprint reads it. */
export interface RowVersion {
    _id: string;
    updatedTs?: string | null;
}

class AbstractDAO<S extends Document> {
    databaseName!: string;
    dbClient!: MongoClient;
    _collection!: Collection<S>;
    COLLECTION_NAME!: string;

    async init(client: MongoClient, dbName: string) {
        this.databaseName = dbName;
        this.dbClient = client;
        await this.ensureCollectionExists(dbName);
        this._collection = client.db(dbName).collection<S>(this.COLLECTION_NAME);
    }

    private async ensureCollectionExists(dbName: string): Promise<void> {
        const existing: Collection[] = await this.dbClient.db(dbName).collections();
        const alreadyExists = existing.some((c) => c.collectionName === this.COLLECTION_NAME);
        if (!alreadyExists) {
            await this.dbClient.db(dbName).createCollection(this.COLLECTION_NAME);
        }
    }

    async bulkWrite(operations: AnyBulkWriteOperation<S>[], options?: Parameters<Collection<S>['bulkWrite']>[1]) {
        return await this._collection.bulkWrite(operations, options ?? {});
    }

    async deleteAll() {
        if (!this.databaseName.match(/test/))
            /* c8 ignore next */
            throw new Error('delete all documents should only be used in test mode');
        await this._collection.deleteMany({});
    }

    async drop() {
        if (!this.databaseName.match(/test/))
            /* c8 ignore next */
            throw new Error(`drop ${this.COLLECTION_NAME} should only be used in test mode`);
        await this._collection.drop();
    }

    async findOne(filter: Filter<S>, options?: Parameters<Collection<S>['findOne']>[1]) {
        return await this._collection.findOne(filter, options);
    }

    // this should only be used when the expected result can be contained in memory as one chunk
    async findArray<T = S>(filter: Filter<S> = {}, options: Parameters<Collection<S>['find']>[1] = {}) {
        return await this._collection.find<WithId<T>>(filter, options).toArray();
    }

    async *findSequence<T = S>(filter: Filter<S>, options: Parameters<Collection<S>['find']>[1] = {}): AsyncGenerator<WithId<T>> {
        for await (const doc of this._collection.find<WithId<T>>(filter, options)) {
            yield doc;
        }
    }

    // this should only be used when the expected result can be contained in memory as one chunk
    async aggregateArray<T extends Document = Document>(pipeline: Document[], options: AggregateOptions = {}) {
        return await this._collection.aggregate<T>(pipeline, options).toArray();
    }

    async *aggregateSequence<T extends Document = Document>(pipeline: Document[], options: AggregateOptions = {}): AsyncGenerator<T> {
        for await (const doc of this._collection.aggregate<T>(pipeline, options)) {
            yield doc;
        }
    }

    async updateOne(filter: Filter<S>, update: Parameters<Collection<S>['updateOne']>[1], updateOptions?: Parameters<Collection<S>['updateOne']>[2]) {
        return await this._collection.updateOne(filter, update, updateOptions ?? {});
    }

    async updateMany(filter: Filter<S>, update: Parameters<Collection<S>['updateMany']>[1], updateOptions?: Parameters<Collection<S>['updateMany']>[2]) {
        return await this._collection.updateMany(filter, update, updateOptions ?? {});
    }

    /** Updates one document and returns it as stored afterwards, or null when nothing matched. Never upserts. */
    async findOneAndUpdate(filter: Filter<S>, update: Parameters<Collection<S>['findOneAndUpdate']>[1]): Promise<WithId<S> | null> {
        return await this._collection.findOneAndUpdate(filter, update, { returnDocument: 'after', upsert: false });
    }

    /**
     * As `findOneAndUpdate`, but returns the document as it was BEFORE the update: for an update
     * that takes a value and resets it in one step (a counter read and zeroed), where the
     * post-image no longer holds what was taken.
     */
    async findOneAndUpdateReturningPrevious(filter: Filter<S>, update: Parameters<Collection<S>['findOneAndUpdate']>[1]): Promise<WithId<S> | null> {
        return await this._collection.findOneAndUpdate(filter, update, { returnDocument: 'before', upsert: false });
    }

    async insertOne(doc: OptionalUnlessRequiredId<S>, options?: Parameters<Collection<S>['insertOne']>[1]) {
        return await this._collection.insertOne(doc, options ?? {});
    }

    async insertMany(docs: OptionalUnlessRequiredId<S>[], options?: Parameters<Collection<S>['insertMany']>[1]) {
        return await this._collection.insertMany(docs, options ?? {});
    }

    async countDocuments(filter: Filter<S> = {}, options?: Parameters<Collection<S>['countDocuments']>[1]) {
        return await this._collection.countDocuments(filter, options ?? {});
    }

    initializeUnorderedBulkOp() {
        return this._collection.initializeUnorderedBulkOp();
    }

    // Cast filter/update objects to `never` to work around MongoDB driver's `InferIdType`
    // widening `_id` to `ObjectId` when the collection schema declares it optional.
    // Centralized here so callers never need their own `as never` casts.

    async deleteByOwner(entityId: string, userId: string): Promise<void> {
        await this._collection.deleteOne({ _id: entityId, user: userId } as never);
    }

    async findByOwnerAndId(entityId: string, userId: string): Promise<WithId<S> | null> {
        return this._collection.findOne({ _id: entityId, user: userId } as never);
    }

    /**
     * `(id, updatedTs)` of every row the user owns, for the seven synced collections. Hinted to
     * `REPLICA_VERSION_INDEX` and projected to its keys, so it reads no document — a large account's
     * fingerprint must not page its rows into the cache. `tests/replicaRows.test.ts` holds the plan.
     */
    async findVersionsByOwner(userId: string): Promise<RowVersion[]> {
        return this.versionsCursor(userId).toArray();
    }

    /** The cursor behind `findVersionsByOwner`, exposed so a test can ask Mongo how it runs. */
    versionsCursor(userId: string) {
        return this._collection.find<RowVersion>({ user: userId } as never, { projection: { _id: 1, updatedTs: 1 }, hint: REPLICA_VERSION_INDEX });
    }

    /** The rows among `entityIds` that the user owns. */
    async findByOwnerAndIds(entityIds: readonly string[], userId: string): Promise<WithId<S>[]> {
        return this._collection.find({ _id: { $in: entityIds }, user: userId } as never).toArray();
    }

    async replaceById(entityId: string, doc: S): Promise<void> {
        await this._collection.replaceOne({ _id: entityId } as never, doc, { upsert: true });
    }

    /**
     * Owner-guarded full-document replace with NO upsert — the atomic primitive behind
     * cross-account entity moves. Matching on `{ _id, user: ownerId }` makes "the entity is still
     * owned by ownerId" and "flip it to the new owner in `doc`" one Mongo operation, so a
     * concurrent move (or a crash between two separate delete/create writes) can never leave the
     * entity missing from both accounts. Returns `matchedCount` (0 ⇒ the source owner no longer
     * holds the row).
     */
    async replaceByOwner(entityId: string, ownerId: string, doc: S): Promise<number> {
        const result = await this._collection.replaceOne({ _id: entityId, user: ownerId } as never, doc, { upsert: false });
        return result.matchedCount;
    }

    /**
     * Full-document replace of the one row matching `filter`, with NO upsert. The compare-and-set
     * behind the apply pipeline: the filter names the row as it was read, so a write that landed
     * in between makes this a miss instead of being overwritten, and a row deleted in between is
     * not resurrected. Returns whether a row matched.
     */
    async replaceWhere(filter: Filter<S>, doc: S): Promise<boolean> {
        const result = await this._collection.replaceOne(filter, doc, { upsert: false });
        return result.matchedCount > 0;
    }

    // protected so subclasses can still access the raw collection for operations not covered
    // by the generic helpers above (e.g. custom indexes, upsert by non-_id key)
    protected get collection() {
        return this._collection;
    }
}

export default AbstractDAO;
