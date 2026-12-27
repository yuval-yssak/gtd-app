import type { MongoClient } from 'mongodb';
import type { ReviewInboxInterface } from '../types/entities.js';
import AbstractDAO, { REPLICA_VERSION_INDEX } from './abstractDAO.js';

class ReviewInboxesDAO extends AbstractDAO<ReviewInboxInterface> {
    override COLLECTION_NAME = 'reviewInboxes';

    override async init(client: MongoClient, dbName: string) {
        await super.init(client, dbName);
        await this._collection.createIndexes([
            { key: { user: 1 } },
            { key: REPLICA_VERSION_INDEX }, // the replica check's fingerprint, answered from the index alone
        ]);
    }
}

export default new ReviewInboxesDAO();
