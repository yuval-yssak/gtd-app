import { vi } from 'vitest';
import type AbstractDAO from '../dataAccess/abstractDAO.js';

type WriteMethod = 'replaceById' | 'replaceWhere' | 'insertOne' | 'updateOne' | 'updateMany' | 'findOneAndUpdate';
const WRITE_METHODS: readonly WriteMethod[] = ['replaceById', 'replaceWhere', 'insertOne', 'updateOne', 'updateMany', 'findOneAndUpdate'];

interface InterleavingBudget {
    /** How many of the code under test's writes get a concurrent write in front of them. */
    writes: number;
}

/**
 * Fault injection for read-then-write races. Production code reads a row, decides, then writes;
 * a test cannot make another writer land in that gap by timing alone. This runs `concurrentWrite`
 * immediately before the code under test's next `writes` writes to the collection — i.e. AFTER it
 * read the row it is about to write. Every write method is wrapped, so the hook does not depend
 * on which one the code uses. Writes `concurrentWrite` itself makes are not intercepted.
 */
export function beforeWrites<T extends { updatedTs: string }>(dao: AbstractDAO<T>, budget: InterleavingBudget, concurrentWrite: () => Promise<void>): void {
    const state = { remaining: budget.writes, isInterleaving: false };
    for (const method of WRITE_METHODS) {
        const original = (dao[method] as (...args: unknown[]) => Promise<unknown>).bind(dao);
        vi.spyOn(dao, method).mockImplementation((async (...args: unknown[]) => {
            if (state.remaining > 0 && !state.isInterleaving) {
                state.remaining -= 1;
                state.isInterleaving = true;
                await concurrentWrite().finally(() => {
                    state.isInterleaving = false;
                });
            }
            return original(...args);
        }) as never);
    }
}

/** `beforeWrites` for the common case: one concurrent write, in front of the first write. */
export function beforeFirstWrite<T extends { updatedTs: string }>(dao: AbstractDAO<T>, concurrentWrite: () => Promise<void>): void {
    beforeWrites(dao, { writes: 1 }, concurrentWrite);
}
