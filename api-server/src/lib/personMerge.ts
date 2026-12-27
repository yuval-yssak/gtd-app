import dayjs from 'dayjs';
import itemsDAO from '../dataAccess/itemsDAO.js';
import peopleDAO from '../dataAccess/peopleDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import type { EntityType, ItemInterface, PersonInterface, RoutineInterface } from '../types/entities.js';
import { applyAndPublishOperation } from './applyOperation.js';
import { isMissedPush } from './calendarPushback.js';
import { writeStamped } from './monotonicStamp.js';
import { notifyChange } from './notifyChange.js';
import { recordOperation } from './operationHelpers.js';

/**
 * Merging two people: every reference to the duplicate (`fromId`) — on items in any status and on
 * routine templates — is repointed to the person kept (`intoId`), the kept person absorbs contact
 * details it lacks, and the duplicate is deleted. Deleting a person on its own strips its id and
 * breadcrumbs every referencing title (`referenceCascades.ts`); a merge must do neither, so the
 * references move first and the delete's cascade then finds nothing to touch.
 *
 * Retry-safe rather than transactional: each step is idempotent and the duplicate is deleted last,
 * so a merge that fails part-way is finished by calling it again.
 */

export interface PersonMerge {
    fromId: string;
    intoId: string;
}

export interface PersonMergeContext {
    userId: string;
    deviceId: string;
}

export type PersonMergeResult =
    | { ok: true; kept: PersonInterface; mergedFrom: { _id: string; name: string; itemsUpdated: number; routinesUpdated: number } }
    | { ok: false; status: 400 | 404 | 409; code: 'same_person' | 'not_found' | 'merge_target_gone'; message: string };

type PersonRefFields = Pick<ItemInterface, 'peopleIds' | 'waitingForPersonId'>;

/** The person-reference fields of `refs` after the merge, holding only the ones that change. Pure. */
export function repointedPersonFields(refs: PersonRefFields, fromId: string, intoId: string): PersonRefFields {
    return {
        ...(refs.peopleIds?.includes(fromId) ? { peopleIds: replaceId(refs.peopleIds, fromId, intoId) } : {}),
        ...(refs.waitingForPersonId === fromId ? { waitingForPersonId: intoId } : {}),
    };
}

/** `ids` with `fromId` swapped for `intoId` in place, never listing `intoId` twice. */
function replaceId(ids: string[], fromId: string, intoId: string): string[] {
    const swapped = ids.map((id) => (id === fromId ? intoId : id));
    return swapped.filter((id, index) => swapped.indexOf(id) === index);
}

const FILLABLE_DETAILS = ['email', 'phone', 'externalCalendarId'] as const;

/**
 * The fields the kept person gains from the merged one: contact details it lacks, and the merged
 * person's notes (appended under their name when both have notes). Never overwrites a kept value. Pure.
 */
export function mergedPersonDetails(kept: PersonInterface, merged: PersonInterface): Partial<PersonInterface> {
    const filled = FILLABLE_DETAILS.filter((field) => !kept[field] && merged[field]).map((field) => [field, merged[field]]);
    return { ...Object.fromEntries(filled), ...mergedNotes(kept, merged) };
}

// Notes the kept person already holds are not added again — that is what makes a retried merge safe.
function mergedNotes(kept: PersonInterface, merged: PersonInterface): Pick<PersonInterface, 'notes'> {
    if (!merged.notes || kept.notes?.includes(merged.notes)) {
        return {};
    }
    return { notes: kept.notes ? `${kept.notes}\n\nFrom ${merged.name}: ${merged.notes}` : merged.notes };
}

export async function mergePerson(ctx: PersonMergeContext, merge: PersonMerge): Promise<PersonMergeResult> {
    if (merge.fromId === merge.intoId) {
        return { ok: false, status: 400, code: 'same_person', message: 'a person cannot be merged into itself' };
    }
    const [from, into] = await Promise.all([peopleDAO.findByOwnerAndId(merge.fromId, ctx.userId), peopleDAO.findByOwnerAndId(merge.intoId, ctx.userId)]);
    if (!from || !into) {
        return { ok: false, status: 404, code: 'not_found', message: 'person not found' };
    }
    const moved = await repointReferences(ctx.userId, merge);
    const kept = await absorbDetails(ctx, merge.intoId, from);
    if (!kept) {
        return { ok: false, status: 409, code: 'merge_target_gone', message: 'the person to keep was deleted during the merge; the duplicate was kept' };
    }
    await deleteMergedPerson(ctx, from._id);
    return { ok: true, kept, mergedFrom: { _id: from._id, name: from.name, ...moved } };
}

async function repointReferences(userId: string, merge: PersonMerge): Promise<{ itemsUpdated: number; routinesUpdated: number }> {
    return { itemsUpdated: await repointItems(userId, merge), routinesUpdated: await repointRoutineTemplates(userId, merge) };
}

/** Nothing references the duplicate any more, so the delete's reference cascade finds no title to breadcrumb. */
async function deleteMergedPerson(ctx: PersonMergeContext, personId: string): Promise<void> {
    await applyAndPublishOperation(
        ctx.userId,
        { entityType: 'person', opType: 'delete', entityId: personId, snapshot: null },
        { deviceId: ctx.deviceId, strict: true },
    );
}

/**
 * Rewrites only the person fields, from a read taken just before: a concurrent change to those same
 * fields in between is lost (the trade-off `referenceCascades.ts` makes for titles), while edits to
 * every other field survive. Archived (done/trash) items move too — they are the person's history.
 * An offline device's older edit to one of these items, pushed after the merge, loses last-write-wins
 * to it — the same trade-off as the delete cascade.
 */
async function repointItems(userId: string, merge: PersonMerge): Promise<number> {
    const items = await itemsDAO.findArray({ user: userId, $or: [{ peopleIds: merge.fromId }, { waitingForPersonId: merge.fromId }] });
    for (const item of items) {
        const repointed = await writeStamped(itemsDAO, {
            filter: { _id: item._id, user: userId },
            set: repointedPersonFields(item, merge.fromId, merge.intoId),
            stampedWithUpdatedTs: isInSyncWithGoogle(item) ? ['lastPushedToGCalTs'] : [],
            clock: dayjs().toISOString(),
        });
        await publishRepoint(userId, 'item', repointed);
    }
    return items.length;
}

/**
 * People never reach Google, so an item that was in sync with its Google event stays in sync after the
 * repoint. Without moving its push anchor along with `updatedTs`, the missed-push sweep would read the
 * repoint as an edit Google never got and re-patch every linked event. An item already behind keeps its
 * anchor, so its real pending edit is still pushed.
 */
function isInSyncWithGoogle(item: ItemInterface): boolean {
    const hasPushAnchor = Boolean(item.lastPushedToGCalTs || item.lastSyncedFromGCalTs);
    return hasPushAnchor && !isMissedPush(item);
}

async function repointRoutineTemplates(userId: string, merge: PersonMerge): Promise<number> {
    const routines = await routinesDAO.findArray({ user: userId, 'template.peopleIds': merge.fromId });
    for (const routine of routines) {
        const { peopleIds } = repointedPersonFields(routine.template, merge.fromId, merge.intoId);
        // One update for the list and its stamp: a list written ahead of a stamp that never follows is
        // a template that changed with no op for any device. `setPath` keeps the write scoped to the
        // people list, so an edit made to the rest of the template since the read survives.
        const repointed = await writeStamped(routinesDAO, {
            filter: { _id: routine._id, user: userId },
            setPath: { 'template.peopleIds': peopleIds },
            clock: dayjs().toISOString(),
        });
        await publishRepoint(userId, 'routine', repointed);
    }
    return routines.length;
}

/**
 * Records the `update` op other devices pull. Google pushback is suppressed: a person reference is
 * Done-side metadata, and a routine template change would otherwise re-patch its whole Google series.
 */
async function publishRepoint(
    userId: string,
    entityType: Extract<EntityType, 'item' | 'routine'>,
    updated: ItemInterface | RoutineInterface | null,
): Promise<void> {
    if (!updated?._id) {
        // Deleted between the repoint and this read — nothing left to publish.
        return;
    }
    const op = await recordOperation(userId, {
        entityType,
        entityId: updated._id,
        opType: 'update',
        snapshot: updated,
        now: updated.updatedTs,
        deviceId: 'server:person-merge',
    });
    await notifyChange(op, { suppressGCalPushback: true });
}

/** Re-reads the kept person so a concurrent edit to it is not overwritten; null when it was deleted meanwhile. */
async function absorbDetails(ctx: PersonMergeContext, intoId: string, from: PersonInterface): Promise<PersonInterface | null> {
    const into = await peopleDAO.findByOwnerAndId(intoId, ctx.userId);
    if (!into) {
        return null;
    }
    const details = mergedPersonDetails(into, from);
    if (Object.keys(details).length === 0) {
        return into;
    }
    const now = dayjs().toISOString();
    const snapshot: PersonInterface = { ...into, ...details, updatedTs: now };
    await applyAndPublishOperation(
        ctx.userId,
        { entityType: 'person', opType: 'update', entityId: into._id, snapshot },
        { deviceId: ctx.deviceId, now, strict: true },
    );
    return snapshot;
}
