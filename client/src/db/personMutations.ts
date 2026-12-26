import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import type { MyDB, StoredPerson } from '../types/MyDB';
import { commitLocalChange, rowCreated, rowRemoved, rowUpdated } from './localWrite';

function nowIso(): string {
    return dayjs().toISOString();
}

export type NewPersonFields = Omit<StoredPerson, '_id' | 'createdTs' | 'updatedTs'>;

export async function createPerson(db: IDBPDatabase<MyDB>, fields: NewPersonFields): Promise<StoredPerson> {
    const now = nowIso();
    const person: StoredPerson = { ...fields, _id: crypto.randomUUID(), createdTs: now, updatedTs: now };
    await commitLocalChange(db, rowCreated('person', person));
    return person;
}

export async function updatePerson(db: IDBPDatabase<MyDB>, person: StoredPerson): Promise<StoredPerson> {
    const updated: StoredPerson = { ...person, updatedTs: nowIso() };
    await commitLocalChange(db, rowUpdated('person', updated));
    return updated;
}

export async function removePerson(db: IDBPDatabase<MyDB>, personId: string): Promise<void> {
    // Read the owning userId before delete so the queued op is scoped to the right account
    // even when the person belongs to a non-active session.
    const existing = await db.get('people', personId);
    await commitLocalChange(db, rowRemoved('person', personId, existing?.userId));
}
