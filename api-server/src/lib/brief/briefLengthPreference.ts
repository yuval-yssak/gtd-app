import dayjs from 'dayjs';
import userPreferencesDAO from '../../dataAccess/userPreferencesDAO.js';
import type { BriefLength } from '../../types/entities.js';
import { DEFAULT_BRIEF_LENGTH } from './briefLength.js';

/** The length the app shows a user's briefs at by default; `standard` until they choose otherwise. */
export async function loadBriefLength(userId: string): Promise<BriefLength> {
    const preferences = await userPreferencesDAO.findOne({ _id: userId });
    return preferences?.briefLength ?? DEFAULT_BRIEF_LENGTH;
}

/**
 * Stores the account's default display length. Nothing else happens: every model brief already
 * carries all three lengths, so a change only alters which one the app shows. Saving the value
 * already stored is a no-op, so the default (never chosen) leaves no row behind.
 */
export async function saveBriefLength(userId: string, briefLength: BriefLength): Promise<void> {
    if ((await loadBriefLength(userId)) === briefLength) {
        return;
    }
    const now = dayjs().toISOString();
    await userPreferencesDAO.updateOne(
        { _id: userId },
        { $set: { briefLength, updatedTs: now }, $setOnInsert: { user: userId, createdTs: now } },
        { upsert: true },
    );
}
