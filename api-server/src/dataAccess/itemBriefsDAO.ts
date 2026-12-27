import type { MongoClient } from 'mongodb';
import type { ItemBriefInterface } from '../types/entities.js';
import AbstractDAO, { REPLICA_VERSION_INDEX } from './abstractDAO.js';

class ItemBriefsDAO extends AbstractDAO<ItemBriefInterface> {
    override COLLECTION_NAME = 'itemBriefs';

    override async init(client: MongoClient, dbName: string) {
        await super.init(client, dbName);
        // `_id` (=== item._id) is the implicit unique key. `{ user, sourceHash }` serves the
        // generation sweep's "is this brief still current" lookups once Phase 2 lands.
        await this._collection.createIndexes([{ key: { user: 1 } }, { key: { user: 1, sourceHash: 1 } }, { key: REPLICA_VERSION_INDEX }]);
    }

    /**
     * Item ids of `model` briefs written at one length only — text but no `variants`
     * (`lib/brief/briefVariantsBackfill.ts`). Unindexed on purpose: a full scan once per boot of a
     * collection of a few thousand rows costs milliseconds, while an index would be maintained on
     * every brief write. Revisit if the collection grows by orders of magnitude.
     */
    async findSingleLengthModelBriefIds(): Promise<string[]> {
        const ids = await this._collection.distinct('_id', { origin: 'model', text: { $type: 'string' }, variants: { $exists: false } });
        return ids.filter((id): id is string => typeof id === 'string');
    }
}

export default new ItemBriefsDAO();
