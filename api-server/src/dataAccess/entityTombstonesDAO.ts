import type { MongoClient } from 'mongodb';
import type { EntityTombstoneInterface } from '../types/entities.js';
import AbstractDAO from './abstractDAO.js';

/** Tombstones of deleted and moved-away rows. Written only inside the commit transaction of `lib/commitEntityChanges.ts`. */
class EntityTombstonesDAO extends AbstractDAO<EntityTombstoneInterface> {
    override COLLECTION_NAME = 'entityTombstones';

    override async init(client: MongoClient, dbName: string) {
        await super.init(client, dbName);
        // "Everything of this account after rev N", in rev order: the read Phase 3's pull makes.
        // It also serves account deletion and the export, which select by `user`.
        await this._collection.createIndexes([{ key: { user: 1, rev: 1 } }]);
    }
}

export default new EntityTombstonesDAO();
