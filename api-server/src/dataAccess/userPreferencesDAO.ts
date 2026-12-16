import type { MongoClient } from 'mongodb';
import type { UserPreferencesInterface } from '../types/entities.js';
import AbstractDAO from './abstractDAO.js';

class UserPreferencesDAO extends AbstractDAO<UserPreferencesInterface> {
    override COLLECTION_NAME = 'userPreferences';

    override async init(client: MongoClient, dbName: string) {
        await super.init(client, dbName);
        // One row per user; account deletion and the export select by `user`.
        await this._collection.createIndexes([{ key: { user: 1 }, unique: true }]);
    }
}

export default new UserPreferencesDAO();
