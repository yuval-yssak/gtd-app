import type { UserSyncStateInterface } from '../types/entities.js';
import AbstractDAO from './abstractDAO.js';

/**
 * The per-account change counter (`head`). `_id` is the user id, so the one lookup a commit makes
 * needs no index of its own. Written only inside the commit transaction of
 * `lib/commitEntityChanges.ts`.
 */
class UserSyncStateDAO extends AbstractDAO<UserSyncStateInterface> {
    override COLLECTION_NAME = 'userSyncState';
}

export default new UserSyncStateDAO();
