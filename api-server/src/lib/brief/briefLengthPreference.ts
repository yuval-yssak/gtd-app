import dayjs from 'dayjs';
import itemsDAO from '../../dataAccess/itemsDAO.js';
import userPreferencesDAO from '../../dataAccess/userPreferencesDAO.js';
import type { BriefLength } from '../../types/entities.js';
import { DEFAULT_BRIEF_LENGTH } from './briefLength.js';

/** The preset a user's briefs should be written at; `standard` until they choose otherwise. */
export async function loadBriefLength(userId: string): Promise<BriefLength> {
    const preferences = await userPreferencesDAO.findOne({ _id: userId });
    return preferences?.briefLength ?? DEFAULT_BRIEF_LENGTH;
}

async function storeBriefLength(userId: string, briefLength: BriefLength): Promise<void> {
    const now = dayjs().toISOString();
    await userPreferencesDAO.updateOne(
        { _id: userId },
        { $set: { briefLength, updatedTs: now }, $setOnInsert: { user: userId, createdTs: now } },
        { upsert: true },
    );
}

/**
 * Stores the preset and hands the user's open items back to the brief sweep, which regenerates
 * every model brief written at another length (`isBriefTarget`) on its next tick. Nothing is
 * generated here, and nothing at all happens when the preset is the one already stored: the
 * scheduled Message Batches sweep is the cheapest path and survives a restart, and a user trying
 * each preset in turn then costs one regeneration instead of three.
 *
 * ORDER MATTERS — the preset is stored BEFORE the items are re-queued. A brief write that lands in
 * between settles its item and then re-reads the preset (`briefWriter`); with the opposite order
 * it could settle an item after the re-queue while still seeing the old preset, stranding a brief
 * at the wrong length with nothing to bring it back.
 */
export async function saveBriefLength(userId: string, briefLength: BriefLength): Promise<void> {
    if ((await loadBriefLength(userId)) === briefLength) {
        return;
    }
    await storeBriefLength(userId, briefLength);
    await itemsDAO.markOpenItemsBriefStale(userId);
}
