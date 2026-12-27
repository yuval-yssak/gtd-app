import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import type { IDBPDatabase } from 'idb';
import { isSameManualOrderList } from '../lib/routineGrouping';
import { addUntilToRrule } from '../lib/routineSplitUtils';
import type { MyDB, StoredRoutine } from '../types/MyDB';
import { commitLocalChanges, rowCreated, rowUpdated } from './localWrite';
import {
    createNextRoutineItem,
    futureItemsRemovedFromDate,
    type HorizonPlan,
    nativeItemsTrashedForTypeSwitch,
    planCalendarItemsToHorizon,
    RruleExhaustedError,
} from './routineItemHelpers';
import { withoutExceptionsFrom } from './routineMutations';

dayjs.extend(utc);

/**
 * Split a routine at `splitDate`: cap the original with UNTIL and mark it inactive, delete
 * its future items from that date, create a new tail routine with the edited properties and a
 * calendar tail's items — all in ONE local write, so a tab that dies cannot leave a capped
 * routine without its tail, or a calendar tail without items. Works for both `calendar` and `nextAction` routines —
 * calendar tails generate items up to the horizon; nextAction tails seed exactly one pending
 * item (or skip generation when the tail's startDate is in the future — the boot-tick will
 * materialize it).
 */
export async function splitRoutine(
    db: IDBPDatabase<MyDB>,
    userId: string,
    original: StoredRoutine,
    editedFields: Omit<StoredRoutine, '_id' | 'userId' | 'createdTs' | 'updatedTs' | 'active'>,
    splitDate: string,
): Promise<StoredRoutine> {
    const now = dayjs().toISOString();

    // 1. Cap the original routine's rrule with UNTIL. Prune exceptions that reference dates
    //    the capped routine no longer generates — otherwise they're orphaned references to
    //    never-materialized instances and drift through sync forever.
    const cappedOriginal: StoredRoutine = {
        ...withoutExceptionsFrom(original, splitDate),
        rrule: addUntilToRrule(original.rrule, splitDate),
        active: false,
        updatedTs: now,
    };

    // 2. Delete future items from the original after the split point. For a nextAction head the
    //    open native item must be trashed too (any date — the tail seeds its replacement below);
    //    deleteFutureItemsFromDate only covers calendar-status items, so without this the open
    //    next action survives on the capped head and duplicates the tail's seed.
    const futureItemsRemoved = await futureItemsRemovedFromDate(db, { userId, routineId: original._id, fromDate: splitDate });
    // Same native-item sweep the in-place type switch uses (trash + update op, any date).
    const nativeItemsTrashed = original.routineType === 'nextAction' ? await nativeItemsTrashedForTypeSwitch(db, original) : [];

    // 3. Create the tail routine — createdTs = splitDate to anchor DTSTART.
    //    Build explicitly to avoid carrying over original-series fields like calendarEventId.
    const tail: StoredRoutine = {
        _id: crypto.randomUUID(),
        userId,
        title: editedFields.title,
        routineType: editedFields.routineType,
        rrule: editedFields.rrule,
        template: editedFields.template,
        active: true,
        splitFromRoutineId: original._id,
        createdTs: dayjs.utc(splitDate).startOf('day').toISOString(),
        updatedTs: now,
        ...(editedFields.calendarItemTemplate ? { calendarItemTemplate: editedFields.calendarItemTemplate } : {}),
        ...(editedFields.calendarIntegrationId ? { calendarIntegrationId: editedFields.calendarIntegrationId } : {}),
        ...(editedFields.calendarSyncConfigId ? { calendarSyncConfigId: editedFields.calendarSyncConfigId } : {}),
        ...(editedFields.startDate ? { startDate: editedFields.startDate } : {}),
        // The tail takes the routine's place in the /routines manual order — while it stays in that list.
        ...(original.rank !== undefined && isSameManualOrderList(original, editedFields) ? { rank: original.rank } : {}),
    };
    // 4. The tail's first item(s). A calendar tail's items up to the horizon go into the same write
    //    as the tail: a tab that dies cannot leave a calendar routine with no items, which nothing
    //    would generate later. A nextAction tail is seeded after it (the boot-tick is its backstop).
    const seeded = await calendarTailWithItems(db, tail);
    await commitLocalChanges(db, [
        rowUpdated('routine', cappedOriginal),
        ...futureItemsRemoved,
        ...nativeItemsTrashed,
        rowCreated('routine', seeded.routine),
        ...seeded.newItems.map((item) => rowCreated('item', item)),
    ]);
    if (seeded.exhausted) {
        throw seeded.exhausted;
    }
    if (tail.routineType === 'nextAction') {
        await seedNextActionTail(db, userId, tail);
    }
    return seeded.routine;
}

/**
 * A calendar tail and its horizon items. A tail whose rule has no occurrence left is still
 * created, without items, and the exhaustion reported once the split is written — as it was when
 * the items were generated in a step of their own.
 */
async function calendarTailWithItems(db: IDBPDatabase<MyDB>, tail: StoredRoutine): Promise<HorizonPlan & { exhausted?: RruleExhaustedError }> {
    if (tail.routineType !== 'calendar') {
        return { routine: tail, newItems: [] };
    }
    try {
        return await planCalendarItemsToHorizon(db, tail.userId, tail);
    } catch (err) {
        if (!(err instanceof RruleExhaustedError)) {
            throw err;
        }
        return { routine: tail, newItems: [], exhausted: err };
    }
}

async function seedNextActionTail(db: IDBPDatabase<MyDB>, userId: string, tail: StoredRoutine): Promise<void> {
    // Skip when startDate is in the future — boot-tick materializes it on the day.
    const todayStr = dayjs().startOf('day').format('YYYY-MM-DD');
    if (tail.startDate && tail.startDate > todayStr) {
        return;
    }
    await createNextRoutineItem(db, userId, tail, dayjs().toDate());
}
