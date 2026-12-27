import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import type { MyDB, StoredWorkContext } from '../types/MyDB';
import { commitLocalChange, rowCreated, rowRemoved, rowUpdated } from './localWrite';

function nowIso(): string {
    return dayjs().toISOString();
}

export type NewWorkContextFields = Omit<StoredWorkContext, '_id' | 'createdTs' | 'updatedTs'>;

export async function createWorkContext(db: IDBPDatabase<MyDB>, fields: NewWorkContextFields): Promise<StoredWorkContext> {
    const now = nowIso();
    const workContext: StoredWorkContext = { ...fields, _id: crypto.randomUUID(), createdTs: now, updatedTs: now };
    await commitLocalChange(db, rowCreated('workContext', workContext));
    return workContext;
}

export async function updateWorkContext(db: IDBPDatabase<MyDB>, workContext: StoredWorkContext): Promise<StoredWorkContext> {
    const updated: StoredWorkContext = { ...workContext, updatedTs: nowIso() };
    await commitLocalChange(db, rowUpdated('workContext', updated));
    return updated;
}

export async function removeWorkContext(db: IDBPDatabase<MyDB>, workContextId: string): Promise<void> {
    // Read the owning userId before delete so the queued delete op is scoped to the right account.
    const existing = await db.get('workContexts', workContextId);
    await commitLocalChange(db, rowRemoved('workContext', workContextId, existing?.userId));
}
