import dayjs from 'dayjs';
import itemsDAO from '../dataAccess/itemsDAO.js';
import type { ItemInterface, OperationInterface, RoutineInterface } from '../types/entities.js';
import type { PushContext } from './calendarPushback.js';
import { writeStamped } from './monotonicStamp.js';
import { recordOperation } from './operationHelpers.js';
import { generationHorizonEnd } from './routineItemRegeneration.js';

/** A resume whose series push just reached Google: the routine as stored, its push context and the pass's write time. */
export interface PushedResume {
    routine: RoutineInterface & { calendarEventId: string };
    userId: string;
    ctx: PushContext;
    now: string;
}

/**
 * Frees `calendarInstanceEventId` on the routine's future trashed occurrences that Google still shows
 * live in the resumed series, so the regeneration right after revives them. A pause from a build
 * before `gcalMeta.seriesCapped` kept those ids, which made the resume skip every such date while
 * Google ran it again. Google is the evidence: an occurrence the user skipped is cancelled there and
 * keeps its id (and its skip). Runs only after the resume's series push succeeded — before that, the
 * capped series shows nothing past the pause and says nothing about the trashed rows.
 */
export async function releaseOccurrencesLiveInGoogle(resume: PushedResume): Promise<OperationInterface[]> {
    const held = await futureTrashHoldingInstance(resume);
    if (!held.length) {
        return [];
    }
    const liveIds = await resume.ctx.provider.listLiveInstanceIds(resume.routine.calendarEventId, resume.ctx.config.calendarId, {
        timeMin: dayjs().startOf('day').toISOString(),
        timeMax: generationHorizonEnd().toISOString(),
    });
    return releaseInstanceIds(resume, occurrencesLiveIn(held, liveIds));
}

/**
 * From the start of today, matching the regeneration's window. Known narrow edge: an occurrence marked
 * Missed earlier today keeps its Google instance, so a pause and resume later the same day brings it back.
 */
async function futureTrashHoldingInstance({ routine, userId }: PushedResume): Promise<ItemInterface[]> {
    const todayStr = dayjs().startOf('day').format('YYYY-MM-DD');
    const trashed = await itemsDAO.findArray({ user: userId, routineId: routine._id, status: 'trash', timeStart: { $gte: todayStr } });
    return trashed.filter((item) => item.calendarInstanceEventId);
}

/** The trashed occurrences whose instance Google lists as live. Pure; exported for unit tests. */
export function occurrencesLiveIn(trashed: ItemInterface[], liveIds: ReadonlySet<string>): ItemInterface[] {
    return trashed.filter((item) => item.calendarInstanceEventId !== undefined && liveIds.has(item.calendarInstanceEventId));
}

/** Unsets the instance id on each row and records the release, so devices drop it too. */
async function releaseInstanceIds(resume: PushedResume, items: ItemInterface[]): Promise<OperationInterface[]> {
    const ops = await Promise.all(items.map((item) => releaseInstanceId(resume, item)));
    return ops.filter((op): op is OperationInterface => op !== null);
}

/**
 * Releases one row — only while it is still the trashed row read before the Google round trip. A
 * device that restored or edited it meanwhile keeps its row, and no stale trash op is recorded over it.
 */
async function releaseInstanceId({ userId, now }: PushedResume, item: ItemInterface): Promise<OperationInterface | null> {
    const { _id: itemId, calendarInstanceEventId } = item;
    if (!itemId || calendarInstanceEventId === undefined) {
        return null;
    }
    const released = await writeStamped(itemsDAO, {
        filter: { _id: itemId, user: userId, status: 'trash', updatedTs: item.updatedTs, calendarInstanceEventId },
        unset: ['calendarInstanceEventId'],
        clock: now,
    });
    if (!released) {
        return null;
    }
    return recordOperation(userId, { entityType: 'item', entityId: itemId, snapshot: released, opType: 'update', now });
}
