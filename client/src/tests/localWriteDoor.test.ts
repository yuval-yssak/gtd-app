/**
 * A local edit reaches IndexedDB through one door: `commitLocalChanges` (db/localWrite.ts), which
 * writes the row and the op that carries it to the server in ONE transaction. A row written
 * without its op is an edit the server never hears of; an op queued in a second step can be lost
 * to a closed tab; a delete queued after the row is removed lets a pull resurrect the entity.
 *
 * A source scan, because the next write path is written by someone who has never heard of those
 * races. Every module that writes a synced store or the queue is listed here with the reason it
 * may, and how many writes it holds — a new one fails the test until it is routed through the
 * helper or justified below.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ENTITY_STORE_BY_TYPE } from '../lib/entityStores';

const SRC_DIR = path.resolve(__dirname, '..');
const GUARDED_STORES = [...Object.values(ENTITY_STORE_BY_TYPE), 'syncOperations'];
const STORE_LITERAL = `'(?:${GUARDED_STORES.join('|')})'`;

// `db.put('items', …)`, `db.delete('syncOperations', …)`, `db.clear('people')`.
const DIRECT_WRITE = new RegExp(`\\.(?:put|add|delete|clear)\\(\\s*${STORE_LITERAL}`, 'g');
// `db.put(ENTITY_STORE_BY_TYPE[type], row)`: a write on a database handle whose store the scan
// cannot read. Told from `set.add(x)` or `dayjs().add(1, 'day')` by the receiver, which by the
// codebase's naming ends in db, database or connection.
const UNREADABLE_DIRECT_WRITE = /\b\w*(?:db|database|connection)\.(?:put|add|delete|clear)\(\s*(?!['\s)])/gi;
// A readwrite transaction: over a guarded store, or over stores the scan cannot read (a variable).
const READWRITE_TRANSACTION = /\.transaction\(([^;]*?),\s*'readwrite'/g;
const QUOTED = /'[^']*'/g;
const IDENTIFIER = /\w/;

interface DoorException {
    writes: number;
    why: string;
}

const WRITERS_BESIDE_THE_DOOR: Record<string, DoorException> = {
    'db/localWrite.ts': { writes: 1, why: 'the door itself: one transaction over the queue and the stores of the rows written' },
    'db/syncHelpers.ts': {
        writes: 10,
        why: 'the other direction — server state coming in (bootstrap, pulled ops) and the push settlement that removes sent ops; none of it is a local edit',
    },
    'db/pushAttempts.ts': { writes: 1, why: 'marks queue rows as carried by a push, before the request is sent; changes no row and queues nothing' },
    'db/accountHelpers.ts': { writes: 1, why: 'wipeUserData: an account leaving the device takes its rows and queue with it' },
    'db/syncRecoveryActions.ts': { writes: 1, why: 'recovery discards the queue and the rows of its never-pushed creates, in one transaction' },
    'db/devTools.ts': {
        writes: 3,
        why: 'dev-only: seeds a brief as if the server had written it; corruptRow damages a row on purpose, for the replica check to repair',
    },
    'db/verifyReplica.ts': {
        writes: 1,
        why: "the replica check: one transaction that replaces a row with the server's — server state coming in — only after reading, inside it, that the row has no queued op and is unchanged",
    },
};

function productionSourceFiles(): string[] {
    return readdirSync(SRC_DIR, { recursive: true, encoding: 'utf8' }).filter(
        (file) => /\.tsx?$/.test(file) && !/\.(test|stories|mock)\.tsx?$/.test(file) && !file.startsWith('tests'),
    );
}

const isGuardedTransaction = (storeArgument: string) => new RegExp(STORE_LITERAL).test(storeArgument) || IDENTIFIER.test(storeArgument.replace(QUOTED, ''));

export function guardedWrites(source: string): number {
    const transactions = [...source.matchAll(READWRITE_TRANSACTION)].filter(([, storeArgument]) => isGuardedTransaction(storeArgument ?? ''));
    return [...source.matchAll(DIRECT_WRITE), ...source.matchAll(UNREADABLE_DIRECT_WRITE)].length + transactions.length;
}

function writersFound(): Record<string, number> {
    const counted = productionSourceFiles().map((file) => [file, guardedWrites(readFileSync(path.join(SRC_DIR, file), 'utf8'))] as const);
    return Object.fromEntries(counted.filter(([, writes]) => writes > 0));
}

describe('local writes go through commitLocalChanges', () => {
    it('only the listed modules write a synced store or the queue, each as often as listed', () => {
        const allowed = Object.fromEntries(Object.entries(WRITERS_BESIDE_THE_DOOR).map(([file, { writes }]) => [file, writes]));
        expect(writersFound()).toEqual(allowed);
    });

    it('the op-without-row test entry is named by no application module', () => {
        const namers = productionSourceFiles().filter((file) => readFileSync(path.join(SRC_DIR, file), 'utf8').includes('__queueOpWithoutRowForTests'));
        expect(namers).toEqual(['db/localWrite.ts']);
    });

    it.each([
        ["await db.put('items', item);", 1],
        ["await db.delete('syncOperations', id);", 1],
        ["const tx = db.transaction('items', 'readwrite');", 1],
        ["const tx = db.transaction(['syncOperations', ...stores], 'readwrite');", 1],
        ["const tx = db.transaction(storeNames, 'readwrite');", 1],
        ['await db.put(ENTITY_STORE_BY_TYPE[type], row);', 1],
        ['await idbDb.delete(storeName, id);', 1],
        ['await this.db.clear(store);', 1],
        ["await db.put('drafts', draft); seen.add(id); dayjs().add(1, 'day'); byId.delete(key);", 0],
        ["const tx = db.transaction(['drafts', 'deviceMeta'], 'readwrite');", 0],
        ["const tx = db.transaction('items', 'readonly'); await db.put('drafts', draft);", 0],
    ])('the scan reads %s as %i guarded write(s)', (source, expected) => {
        expect(guardedWrites(source)).toBe(expected);
    });
});
