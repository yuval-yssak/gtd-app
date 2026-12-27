// The fingerprint query must be answered from the index alone: an account's check runs on every
// device at least hourly, and loading 20,000 documents each time would page the whole account
// through a 512 MB instance's cache.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REPLICA_ENTITY_TYPES, REPLICA_SOURCES, readReplicaRows, readReplicaVersions } from '../lib/replicaRows.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import type { EntityType } from '../types/entities.js';

const COLLECTION_OF: Record<EntityType, string> = {
    item: 'items',
    routine: 'routines',
    person: 'people',
    workContext: 'workContexts',
    reviewInbox: 'reviewInboxes',
    itemBrief: 'itemBriefs',
    claudeAsk: 'claudeAsks',
};

const USER = 'user-explained';
const ROWS_PER_COLLECTION = 50;

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    await Promise.all(Object.values(COLLECTION_OF).map((name) => db.collection(name).deleteMany({})));
});

/** Rows carrying only what the check reads, plus content it must never load. */
function rowsFor(entityType: EntityType, user: string) {
    return Array.from({ length: ROWS_PER_COLLECTION }, (_, index) => ({
        _id: `${entityType}-${user}-${index}`,
        user,
        // Unique per collection where an index demands it.
        itemId: `${entityType}-${user}-${index}`,
        title: 'content the fingerprint must not load',
        updatedTs: `2026-12-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
    }));
}

async function seed(entityType: EntityType, user = USER) {
    // Cast: synthetic rows, written past the DAO's row type on purpose.
    await db.collection(COLLECTION_OF[entityType]).insertMany(rowsFor(entityType, user) as never[]);
}

interface PlanStage {
    stage?: string;
    indexName?: string;
    inputStage?: PlanStage;
    inputStages?: PlanStage[];
}

function stagesOf(plan: PlanStage | undefined): PlanStage[] {
    if (!plan) {
        return [];
    }
    return [plan, ...stagesOf(plan.inputStage), ...(plan.inputStages ?? []).flatMap(stagesOf)];
}

describe('the fingerprint query', () => {
    it.each(REPLICA_ENTITY_TYPES)('%s: reads every version from the index and loads no document', async (entityType) => {
        await seed(entityType);
        await seed(entityType, 'someone-else');

        const explained = await REPLICA_SOURCES[entityType].versionsCursor(USER).explain('executionStats');

        // biome-ignore lint/complexity/useLiteralKeys: explain() answers an index-signature Document
        const stages = stagesOf(explained['queryPlanner'].winningPlan).map((stage) => stage.stage);
        expect(stages).toContain('IXSCAN');
        expect(stages).not.toContain('FETCH');
        expect(stages).not.toContain('COLLSCAN');
        // biome-ignore lint/complexity/useLiteralKeys: explain() answers an index-signature Document
        expect(explained['executionStats']).toMatchObject({ totalDocsExamined: 0, totalKeysExamined: ROWS_PER_COLLECTION, nReturned: ROWS_PER_COLLECTION });
    });
});

describe('readReplicaVersions', () => {
    it('lists the account’s rows of the named types only', async () => {
        await seed('item');
        await seed('person');
        await seed('item', 'someone-else');

        const versions = await readReplicaVersions(USER, ['item']);

        expect(versions).toHaveLength(ROWS_PER_COLLECTION);
        expect(versions).toContainEqual({ entityType: 'item', entityId: `item-${USER}-7`, version: '2026-12-01T00:00:07.000Z' });
    });
});

describe('readReplicaRows', () => {
    it('answers a ref named twice once', async () => {
        await seed('item');
        const ref = { entityType: 'item' as const, entityId: `item-${USER}-1` };

        const { rows, absent } = await readReplicaRows(USER, [ref, ref, { entityType: 'item', entityId: 'gone' }, { entityType: 'item', entityId: 'gone' }]);

        expect(rows).toHaveLength(1);
        expect(absent).toEqual([{ entityType: 'item', entityId: 'gone' }]);
    });
});
