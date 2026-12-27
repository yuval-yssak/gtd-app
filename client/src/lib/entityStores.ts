import type { EntityType } from '../types/MyDB';

/** The IndexedDB stores that hold synced entities. */
export type EntityStoreName = 'items' | 'routines' | 'people' | 'workContexts' | 'reviewInboxes' | 'itemBriefs' | 'claudeAsks';

/** The store each synced entity type lives in. A new `EntityType` fails to compile until it is given one. */
export const ENTITY_STORE_BY_TYPE: Record<EntityType, EntityStoreName> = {
    item: 'items',
    routine: 'routines',
    person: 'people',
    workContext: 'workContexts',
    reviewInbox: 'reviewInboxes',
    itemBrief: 'itemBriefs',
    claudeAsk: 'claudeAsks',
};

/** Narrows a value off the wire: a server deployed ahead of this build can name entity types it does not know. */
export function isKnownEntityType(value: unknown): value is EntityType {
    return typeof value === 'string' && Object.hasOwn(ENTITY_STORE_BY_TYPE, value);
}
