/** A device and the server are compared by `(id, updatedTs)`, so a write to a synced row is one
 * of two things: a change a device must see — stamped by `lib/monotonicStamp.ts` (or carrying the
 * stamp of the op being applied) with an op recorded from the stored row — or server bookkeeping
 * that touches nothing but `SERVER_ONLY_FIELDS`. This scans every direct write to the seven synced
 * collections and compares it with the inventory below, so a new write site fails here until it
 * is classified. The scan is inverted: it takes EVERY mention of a write method in `src/` — the
 * methods of the seven DAO classes that are not on a read-only list, plus the raw collection
 * writes; called, bound or passed along — reads back from the method to what it is called on, and
 * leaves a mention out only when that is a named non-synced DAO. Anything else is a site, named by
 * its receiver as written, and a receiver the scan cannot read fails the test. A `serverOnly` site
 * is also checked field by field.
 *
 * The scan reads the source with regular expressions, not a parser (the TypeScript 7 package
 * ships no compiler API): comments and string text are blanked first, and a receiver it cannot
 * read is listed as unreadable and fails.
 *
 * The scan sees call sites, not data flow: it cannot prove that a stamped write is followed by
 * its op. That is what each site's own tests are for. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import claudeAsksDAO from '../dataAccess/claudeAsksDAO.js';
import itemBriefsDAO from '../dataAccess/itemBriefsDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import peopleDAO from '../dataAccess/peopleDAO.js';
import reviewInboxesDAO from '../dataAccess/reviewInboxesDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import workContextsDAO from '../dataAccess/workContextsDAO.js';
import { SERVER_ONLY_FIELDS } from '../lib/serverOnlyFields.js';

const SRC_DIR = fileURLToPath(new URL('..', import.meta.url));
/** Tests seed rows freely; `devLogin.ts` is the dev-only reset/seed router, never mounted in production. */
const SKIPPED_DIRS = new Set(['tests', 'tests-sync-audit']);
const SKIPPED_FILES = new Set(['routes/devLogin.ts']);

const SYNCED_DAOS = { claudeAsksDAO, itemBriefsDAO, itemsDAO, peopleDAO, reviewInboxesDAO, routinesDAO, workContextsDAO };
const DAO_FILES = readdirSync(join(SRC_DIR, 'dataAccess')).map((file) => file.replace(/\.ts$/, ''));
/** Every DAO that is not one of the seven: a write through one of these names cannot reach a synced row. */
const NON_SYNCED_DAOS = new Set(DAO_FILES.filter((name) => name.endsWith('DAO') && name !== 'abstractDAO' && !(name in SYNCED_DAOS)));

/** Methods of the seven DAO classes (own and inherited) that only read, or that set the DAO up. Everything else is taken for a write. */
const READ_ONLY_DAO_METHODS = new Set([
    'constructor',
    'init',
    'ensureCollectionExists',
    'ensureUniqueActiveSeriesIndex',
    'ensureUniqueCalendarEventIndex',
    'distinctOwners',
    'findOne',
    'findArray',
    'findSequence',
    'aggregateArray',
    'aggregateSequence',
    'countDocuments',
    'findByOwnerAndId',
    'findByOwnerAndIds',
    'findVersionsByOwner',
    'versionsCursor',
    'findSingleLengthModelBriefIds',
]);
/** Writes on a raw Mongo collection that no DAO method of the same name wraps. */
const RAW_COLLECTION_WRITES = ['replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete', 'findOneAndReplace'];

function methodsOf(instance: object): string[] {
    const prototype: object | null = Object.getPrototypeOf(instance);
    if (!prototype || prototype === Object.prototype) return [];
    const own = Object.entries(Object.getOwnPropertyDescriptors(prototype)).flatMap(([name, descriptor]) =>
        typeof descriptor.value === 'function' ? [name] : [],
    );
    return [...own, ...methodsOf(prototype)];
}

const DAO_WRITE_METHODS = [...new Set(Object.values(SYNCED_DAOS).flatMap(methodsOf))].filter((method) => !READ_ONLY_DAO_METHODS.has(method));
const WRITE_METHODS = [...new Set([...DAO_WRITE_METHODS, ...RAW_COLLECTION_WRITES])];
const METHOD_NAMES = WRITE_METHODS.join('|');
/**
 * A write method named as a member of something: `x.updateOne`, `x?.updateOne`, `x['updateOne']`.
 * Not only calls — `x.updateOne.bind(x)` and a method handed on as a value write just the same.
 * A method DEFINED (`async updateOne(` in a class) has nothing before it and is not matched.
 */
const WRITE_MENTION = new RegExp(`(?:\\?\\.|\\.)\\s*(${METHOD_NAMES})\\b|(?:\\?\\.)?\\[\\s*['"\`](${METHOD_NAMES})['"\`]\\s*\\]`, 'g');

/** A string literal or a comment. */
const STRING_OR_COMMENT = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;

const blanked = (text: string) => text.replace(/[^\n]/g, ' ');

/** `x['updateOne']` names a method through a string; any other string is prose or data. */
const isQuotedName = (literal: string) => /^.[\w$]+.$/.test(literal);

/** A template literal with its text blanked and the code of its `${…}` expressions kept. */
function templateCodeOnly(body: string): string {
    const kept = [...body].reduce<{ depth: number; text: string }>(
        ({ depth, text }, char, index) => {
            const opens = depth > 0 ? char === '{' : char === '{' && body[index - 1] === '$';
            const next = opens ? depth + 1 : char === '}' && depth > 0 ? depth - 1 : depth;
            return { depth: next, text: text + (depth > 0 && next > 0 ? char : blanked(char)) };
        },
        { depth: 0, text: '' },
    );
    return kept.text;
}

/**
 * The source with comments and the text of string literals replaced by spaces — prose that names a
 * method (`'operations.insertOne failed'`) is not a write — so positions and line breaks stay
 * where they were. The expressions inside a template literal stay: they are code.
 */
function codeOnly(source: string): string {
    return source.replace(STRING_OR_COMMENT, (match, literal?: string) => {
        if (!literal) return blanked(match);
        if (isQuotedName(literal)) return literal;
        const body = literal.slice(1, -1);
        return `${literal[0]}${literal.startsWith('`') ? templateCodeOnly(body) : blanked(body)}${literal.at(-1)}`;
    });
}

const OPENER_OF: Record<string, string> = { ')': '(', ']': '[', '>': '<' };

/** The index of the bracket that opens the group closing at `closeAt`, or -1 when the source runs out first. */
function openerOf(source: string, closeAt: number): number {
    const closer = source[closeAt] ?? '';
    const depths = Array.from({ length: closeAt + 1 }, (_, back) => closeAt - back).reduce<{ depth: number; opener: number }>(
        (seen, index) => {
            if (seen.opener >= 0) return seen;
            const depth = seen.depth + (source[index] === closer ? 1 : source[index] === OPENER_OF[closer] ? -1 : 0);
            return { depth, opener: depth === 0 ? index : -1 };
        },
        { depth: 0, opener: -1 },
    );
    return depths.opener;
}

/**
 * Reads backwards from `end` over one receiver expression and returns where it starts: names
 * joined by `.`, `?.` or `!.` (across line breaks), and whole `(…)`, `[…]` and `<…>` groups with
 * the name they directly follow (`daoFor(t)`, `DAO_BY_TYPE[t]`, `db.collection<T>('items')`).
 * Returns `end` when nothing readable ends there.
 */
function receiverStart(source: string, end: number): number {
    const readable = source.slice(0, end).trimEnd().replace(/!$/, '');
    const last = readable.at(-1) ?? '';
    if (last in OPENER_OF) {
        const opener = openerOf(source, readable.length - 1);
        return opener < 0 ? end : groupStart(source, opener);
    }
    const name = /[\w$]+$/.exec(readable);
    return name ? nameStart(source, readable.length - name[0].length) : end;
}

/** A group belongs with the name or group it touches (`f(…)`, `x[…]`, `f<T>(…)`); otherwise the receiver starts at the group. */
function groupStart(source: string, opener: number): number {
    return /[\w$)\]>!]$/.test(source.slice(0, opener)) ? receiverStart(source, opener) : opener;
}

/** A name continues the receiver to its left only across a member dot — not across `...`, and not across a space (`await dao`). */
function nameStart(source: string, start: number): number {
    const dot = /(?<!\.)(?:\?\.|\.)\s*$/.exec(source.slice(0, start));
    if (!dot) {
        return start;
    }
    const beforeDot = source.slice(0, dot.index).trimEnd().length;
    const left = receiverStart(source, beforeDot);
    return left === beforeDot ? start : left;
}

/** The receiver as the inventory names it: no whitespace, no `?` of an optional chain, no `!`. */
const normalizedReceiver = (text: string) =>
    text
        .replace(/\s+/g, '')
        .replace(/\?\.|!\./g, '.')
        .replace(/!$/, '');

/** `Collection<Item>['updateOne']` in a type position looks up a method's type; nothing is written. */
const isTypeLookup = (receiver: string, mention: string) => mention.includes('[') && /^[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*(?:<.*>)?$/.test(receiver);

/**
 * A bulk-write descriptor (`{ updateOne: { filter, update } }`) has keys named like the methods.
 * Two shapes prove the name is that data and not a method: a member read off it
 * (`operation.updateOne.filter` — unless the member is the method's own `bind` / `call` /
 * `apply`), and a spread of it (`...operation.updateOne`).
 */
const hasMemberReadOff = (after: string) => /^\s*\??\.\s*(?!(?:bind|call|apply)\b)[\w$]/.test(after);
const isSpread = (before: string) => /\.\.\.\s*$/.test(before);

/**
 * A mention is left out only when it provably cannot reach a synced collection: its receiver is a
 * plain dotted name ending in a non-synced DAO, or it is that DAO's own code (`this.` / `super.`
 * inside its file). A receiver that is computed — an index, a call, a cast — proves nothing and
 * stays in. The shared base class is left out too — its methods are the plumbing every call goes through.
 */
function cannotReachSyncedRow(file: string, receiver: string): boolean {
    const daoOfFile = /^dataAccess\/(\w+)\.ts$/.exec(file)?.[1];
    if (daoOfFile === 'abstractDAO') {
        return true;
    }
    if (!/^[\w$]+(?:\.[\w$]+)*$/.test(receiver)) {
        return false;
    }
    const ownCode = /^(this|super)\b/.test(receiver);
    return ownCode ? daoOfFile !== undefined && NON_SYNCED_DAOS.has(daoOfFile) : NON_SYNCED_DAOS.has(receiver.split('.').at(-1) ?? '');
}

/** What a receiver the scan could not read is listed as — no inventory entry can excuse it. */
const UNREADABLE_RECEIVER = '<unreadable receiver>';

type WriteKind =
    /** `stampedUpdatePipeline`: strict `updatedTs`, level anchors, pinned notes anchor. The caller records the op. */
    | 'stamped'
    /** The LWW apply: the row is replaced by the snapshot of the op being logged, under compare-and-set. */
    | 'applied'
    /** A new row, or a whole-row replacement, written with its own stamp and logged as an op by the caller. */
    | 'wholeRowWithOp'
    /** A row removed; the caller logs the delete op (or is the delete op's own apply). */
    | 'delete'
    /** Touches only `SERVER_ONLY_FIELDS` — no stamp, no op, by design. Checked field by field below. */
    | 'serverOnly'
    /** A replicated field written WITHOUT moving `updatedTs`. Each one is a named, reported exception. */
    | 'unstampedReplicated'
    /** Boot-time one-off repair of legacy data: stamps by hand and logs no op. */
    | 'bootMigration'
    /** Operator CLI under `scripts/`, run by hand against a named account. */
    | 'operatorCli'
    /** The DAO's own pass-through or override; classified at its callers. */
    | 'daoPlumbing'
    /** The account is being deleted: its rows in every collection go, and so does its op log. */
    | 'accountDeletion'
    /**
     * The commit door (`lib/commitEntityChanges.ts`): rows, their revision, the account's counter, tombstones and ops in one
     * transaction, the stamp assigned by the door itself. The kind every other row write is to become (Phase 2 step 4).
     */
    | 'commitDoor'
    /** A receiver the scan cannot name (a variable, a raw collection) that holds a collection which is not one of the seven. */
    | 'notSynced';

/** Per file, per call: the kind of each occurrence, in source order. */
type Inventory = Record<string, Record<string, WriteKind[]>>;

const INVENTORY: Inventory = {
    'dataAccess/itemsDAO.ts': {
        'super.bulkWrite': ['daoPlumbing'],
        'super.findOneAndUpdate': ['daoPlumbing'],
        'super.insertMany': ['daoPlumbing'],
        'super.insertOne': ['daoPlumbing'],
        'super.replaceById': ['daoPlumbing'],
        'super.replaceByOwner': ['daoPlumbing'],
        'super.replaceWhere': ['daoPlumbing'],
        // The updateMany override, then the three `briefStale` writers.
        'super.updateMany': ['daoPlumbing', 'serverOnly', 'serverOnly', 'serverOnly'],
        // The updateOne override, then markBriefStale and clearBriefStale.
        'super.updateOne': ['daoPlumbing', 'serverOnly', 'serverOnly'],
        'this.collection.replaceOne': ['daoPlumbing'],
    },
    'lib/applyOpToStoredRow.ts': {
        'applier.dao.replaceWhere': ['applied'],
        'dao.deleteByOwner': ['delete'],
        'dao.insertOne': ['applied'],
    },
    'lib/brief/briefStaleBackfill.ts': { 'itemsDAO.markUnmarkedItemsStale': ['serverOnly'] },
    'lib/brief/briefTargets.ts': { 'itemsDAO.clearBriefStaleBatch': ['serverOnly'] },
    'lib/brief/briefVariantsBackfill.ts': { 'itemsDAO.markOpenItemsBriefStaleByIds': ['serverOnly'] },
    'lib/brief/briefWriter.ts': { 'itemsDAO.clearBriefStale': ['serverOnly'] },
    'lib/calendarPushback.ts': {
        // persistHealedLink: `calendarIntegrationId` + `calendarSyncConfigId` repointed after a reconnect.
        // An op IS recorded, at the row's unchanged `updatedTs`; stamping it would let a sweep-time
        // heal reject an offline edit made before it (calendar.reconnect.test.ts pins that).
        'dao.updateOne': ['unstampedReplicated'],
        // storeInstanceEventId: the legacy backfill of `calendarInstanceEventId`. Like the heal, an op
        // is recorded at the unchanged `updatedTs`, so an offline edit made since still wins.
        'itemsDAO.findOneAndUpdate': ['unstampedReplicated'],
        // stampItemLastPushed, stampRejectedRepush
        'itemsDAO.updateOne': ['serverOnly', 'serverOnly'],
        'routinesDAO.updateOne': ['serverOnly'],
    },
    'lib/claudeAskCascade.ts': { 'claudeAsksDAO.deleteByOwner': ['delete'] },
    // The door's one bulk write per collection is the row write; the others are its own collections, written in the same transaction.
    'lib/commitEntityChanges.ts': {
        // `closeAccountToCommits`: the account's counter, written and removed while the account is being deleted.
        'store.heads.deleteOne': ['notSynced'],
        'store.heads.updateOne': ['notSynced'],
        'store.operations.insertMany': ['notSynced'],
        'store.tombstones.bulkWrite': ['notSynced'],
        'transaction.store.heads.bulkWrite': ['notSynced'],
        'transaction.store.heads.findOneAndUpdate': ['notSynced'],
        'transaction.store.rows[entityType].bulkWrite': ['commitDoor'],
    },
    // Account deletion: every collection of the inventory, rows and op log alike — no device is left to tell.
    'lib/deleteUserCompletely.ts': { 'db.collection(collection).deleteMany': ['accountDeletion'] },
    'lib/itemBriefCascade.ts': { 'itemBriefsDAO.deleteByOwner': ['delete'] },
    'lib/itemBriefs.ts': { 'itemsDAO.markBriefStale': ['serverOnly', 'serverOnly'] },
    'lib/monotonicStamp.ts': { 'dao.findOneAndUpdate': ['stamped'], 'dao.updateMany': ['stamped'] },
    'lib/ownerMove.ts': { 'dao.replaceByOwner': ['wholeRowWithOp'] },
    'lib/routineItemRegeneration.ts': { 'itemsDAO.insertOne': ['wholeRowWithOp'], 'itemsDAO.replaceIfUnchanged': ['wholeRowWithOp'] },
    // The poisoned-watermark repair: a row stamped in the future is re-stamped to now, on purpose backwards.
    'lib/syncDoctor.ts': { 'dao.replaceById': ['wholeRowWithOp'] },
    // Boot-time backfill of `expiresAt` on the TTL collections (tokens, auth codes, brief batches).
    'lib/ttlExpiry.ts': { 'collection.updateMany': ['notSynced'] },
    'loaders/apiTokenScopeMigration.ts': { 'coll.updateMany': ['notSynced', 'notSynced'] },
    'loaders/calendarItemDuplicateMigration.ts': { 'coll.updateMany': ['bootMigration'] },
    'loaders/deviceSyncStateMigration.ts': { 'coll.deleteOne': ['notSynced'], 'coll.updateOne': ['notSynced'] },
    'loaders/routineDuplicateMigration.ts': { 'coll.updateMany': ['bootMigration'] },
    'routes/calendar.ts': {
        // renameCalendarLinkFieldsToLastKnown, unsetUnpushedCalendarLinkFields
        'dao.updateMany': ['stamped', 'stamped'],
        'itemsDAO.insertOne': ['wholeRowWithOp', 'wholeRowWithOp', 'wholeRowWithOp'],
        'itemsDAO.updateMany': ['stamped'],
        // The content no-op branch of updateExistingCalendarItem: `lastSyncedFromGCalTs` alone.
        'itemsDAO.updateOne': ['serverOnly'],
        'routinesDAO.insertOne': ['wholeRowWithOp'],
        'routinesDAO.updateMany': ['stamped'],
    },
    'routes/v1/items.ts': { 'itemsDAO.insertOne': ['wholeRowWithOp'] },
    'scripts/backfillCalendarInstanceEventIds.ts': { 'itemsDAO.bulkWrite': ['operatorCli'] },
    'scripts/backfillItemRanks.ts': {
        'itemsDAO.bulkWrite': ['operatorCli', 'operatorCli'],
        'itemsDAO.updateMany': ['operatorCli'],
        'routinesDAO.updateMany': ['operatorCli'],
    },
    'scripts/backfillSplitFromRoutineId.ts': { 'routinesDAO.replaceById': ['operatorCli'] },
    // The speed test: only collections under its own `zz_commit_speed_test_` prefix, which it creates and drops.
    'scripts/commitSpeedTest.ts': {
        'db.collection(name).drop': ['notSynced'],
        'store.operations.insertOne': ['notSynced'],
        'bench.store.rows.item.insertMany': ['notSynced'],
        'store.rows.item.replaceOne': ['notSynced'],
    },
    'scripts/deleteCalendarItems.ts': { 'itemsDAO.deleteByOwner': ['operatorCli'], 'routinesDAO.deleteByOwner': ['operatorCli'] },
    'scripts/deleteCloneRoutines.ts': { 'itemsDAO.deleteByOwner': ['operatorCli'], 'routinesDAO.deleteByOwner': ['operatorCli'] },
    'scripts/demoteTrashedCalendarInstanceEventIds.ts': { 'itemsDAO.updateOne': ['operatorCli'] },
    // Better Auth's `account` collection: OAuth tokens, no synced row.
    'scripts/encryptBetterAuthTokens.ts': { "database.collection<AccountRow>('account').bulkWrite": ['notSynced'] },
    'scripts/normalizeRoutineCalendarEventIds.ts': { 'routinesDAO.replaceById': ['operatorCli'] },
    'scripts/retireOrphanedSeriesSuccessor.ts': { 'itemsDAO.updateMany': ['operatorCli'], 'routinesDAO.replaceById': ['operatorCli', 'operatorCli'] },
};

function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) return SKIPPED_DIRS.has(entry) ? [] : sourceFiles(path);
        return path.endsWith('.ts') ? [path] : [];
    });
}

interface WriteSite {
    file: string;
    call: string;
    /** Which occurrence of this call in the file, in source order. */
    occurrence: number;
    /** The call up to the end of its statement — enough to read the fields of a literal update. */
    statement: string;
}

/** One mention of a write method, with the receiver read back from it. */
interface WriteMention {
    receiver: string;
    method: string;
    index: number;
}

function writeMentionsIn(code: string): WriteMention[] {
    return [...code.matchAll(WRITE_MENTION)]
        .map((match) => ({ match, start: receiverStart(code, match.index) }))
        .filter(({ match, start }) => !hasMemberReadOff(code.slice(match.index + match[0].length)) && !isSpread(code.slice(0, start)))
        .map(({ match, start }) => ({
            mention: match[0],
            receiver: normalizedReceiver(code.slice(start, match.index)),
            method: match[1] ?? match[2] ?? '',
            index: match.index,
        }))
        .filter(({ receiver, mention }) => !isTypeLookup(receiver, mention));
}

/** The sites of one source text as the inventory would list them: `receiver.method`, in source order. */
const callsIn = (file: string, source: string) => writeSitesIn(file, source).map(({ call }) => call);

function writeSitesIn(file: string, source: string): WriteSite[] {
    const code = codeOnly(source);
    const matches = writeMentionsIn(code)
        .filter(({ receiver }) => !cannotReachSyncedRow(file, receiver))
        .map(({ receiver, method, index }) => ({ call: `${receiver || UNREADABLE_RECEIVER}.${method}`, index }));
    return matches.map(({ call, index }, position) => ({
        file,
        call,
        occurrence: matches.slice(0, position).filter((earlier) => earlier.call === call).length,
        statement: code.slice(index, code.indexOf(';', index)),
    }));
}

function scannedWriteSites(): WriteSite[] {
    return sourceFiles(SRC_DIR)
        .map((path) => ({ file: relative(SRC_DIR, path), source: readFileSync(path, 'utf8') }))
        .filter(({ file }) => !SKIPPED_FILES.has(file))
        .flatMap(({ file, source }) => writeSitesIn(file, source));
}

const countPerCall = (sites: WriteSite[]) =>
    Object.fromEntries([...new Set(sites.map(({ call }) => call))].map((call) => [call, sites.filter((site) => site.call === call).length]));

function countsByFileAndCall(sites: WriteSite[]): Record<string, Record<string, number>> {
    const files = [...new Set(sites.map(({ file }) => file))];
    return Object.fromEntries(files.map((file) => [file, countPerCall(sites.filter((site) => site.file === file))]));
}

const kindOf = ({ file, call, occurrence }: WriteSite) => INVENTORY[file]?.[call]?.[occurrence];

/** The top-level keys of a `$set: { … }` / `$unset: { … }` literal in the statement; spreads are followed one level. */
function literalUpdateFields(statement: string): string[] {
    return [...statement.matchAll(/\$(?:set|unset):\s*\{([^}]*)\}/g)].flatMap((match) =>
        [...(match[1] ?? '').matchAll(/(?:^|[,{(]|\?\s*\{)\s*([A-Za-z_]\w*)\s*(?=[:,}]|$)/g)].map((field) => field[1] ?? ''),
    );
}

const ALL_SERVER_ONLY_FIELDS: ReadonlySet<string> = new Set(Object.values(SERVER_ONLY_FIELDS).flat());

/** Source text of a template literal and of a placeholder in one, spelled so this file holds neither. */
const templateLiteral = (...parts: string[]) => ['`', ...parts, '`'].join('');
const placeholder = (code: string) => ['$', '{', code, '}'].join('');

describe('the scan — every way a write method can be reached', () => {
    it.each([
        ['a DAO by name', 'await itemsDAO.updateOne(filter, update);', ['itemsDAO.updateOne']],
        ['a DAO picked from a table', 'await DAO_BY_TYPE[entityType].updateOne(filter, update);', ['DAO_BY_TYPE[entityType].updateOne']],
        ['an optional chain', 'await dao?.updateOne(filter, update);', ['dao.updateOne']],
        ['a non-null assertion on a call', 'await daoFor(entityType)!.updateOne(filter, update);', ['daoFor(entityType).updateOne']],
        ['an awaited expression', '(await resolveDao()).updateOne(filter, update);', ['(awaitresolveDao()).updateOne']],
        [
            'a chain over several lines',
            'await itemsDAO\n    // the stored row\n    .collection\n    .updateOne(filter, update);',
            ['itemsDAO.collection.updateOne'],
        ],
        [
            'a raw collection with a type argument',
            "await db.collection<ItemInterface>('items').deleteMany({});",
            ["db.collection<ItemInterface>('items').deleteMany"],
        ],
        ['a bound method', 'const write = itemsDAO.updateOne.bind(itemsDAO);', ['itemsDAO.updateOne']],
        ['a method handed on as a value', 'await retried(routinesDAO.insertOne, routine);', ['routinesDAO.insertOne']],
        ['a method named by a string', "await itemsDAO['updateOne'](filter, update);", ['itemsDAO.updateOne']],
        [
            'a call inside a template literal',
            `const line = ${templateLiteral('wrote ', placeholder('await itemsDAO.updateOne(filter, { $set: { a: 1 } })'), ' rows')};`,
            ['itemsDAO.updateOne'],
        ],
        ['a method named by a string on an optional chain', 'await dao?.["replaceOne"](filter, row);', ['dao.replaceOne']],
        ['a cast receiver', '(dao as AbstractDAO<ItemInterface>).updateMany(filter, update);', ['(daoasAbstractDAO<ItemInterface>).updateMany']],
        ['nothing readable before the method', 'await (<T>() => dao)<Item>``.updateOne(filter, update);', [`${UNREADABLE_RECEIVER}.updateOne`]],
    ])('%s is a site', (_shape, source, calls) => {
        expect(callsIn('lib/example.ts', source)).toEqual(calls);
    });

    it.each([
        ['a non-synced DAO by name', 'await operationsDAO.insertOne(op);'],
        ['a non-synced DAO through an object', 'await daos.operationsDAO.insertOne(op);'],
        ['a method being defined', 'async updateOne(filter: Filter, update: Update) {}'],
        ['a method named in a comment', '// itemsDAO.updateOne would lose the stamp\nconst a = 1;'],
        ['a method named in a message', "console.warn('[x] itemsDAO.updateOne failed', { id });"],
        ['a method named in a template message', `console.warn(${templateLiteral('itemsDAO.updateOne failed for ', placeholder('id'))});`],
        ['the type of a method', "type Options = Parameters<Collection<ItemInterface>['updateOne']>[2];"],
        ['a bulk-write descriptor read as data', 'const filter = operation.updateOne.filter;'],
        ['a bulk-write descriptor spread', 'return { updateOne: { ...operation.updateOne, update } };'],
    ])('%s is not', (_shape, source) => {
        expect(callsIn('lib/example.ts', source)).toEqual([]);
    });

    it('does not take a computed receiver for a non-synced DAO, whatever name it ends in', () => {
        expect(callsIn('lib/example.ts', 'await pick(operationsDAO, itemsDAO).insertOne(row);')).toEqual(['pick(operationsDAO,itemsDAO).insertOne']);
    });

    it("counts a non-synced DAO file's own writes out, and a synced one's in", () => {
        expect(callsIn('dataAccess/operationsDAO.ts', 'await this.collection.insertOne(op);')).toEqual([]);
        expect(callsIn('dataAccess/itemsDAO.ts', 'await this.collection.insertOne(row);')).toEqual(['this.collection.insertOne']);
    });
});

describe('writes to the seven synced collections', () => {
    const sites = scannedWriteSites();

    it('are all on a receiver the scan could read', () => {
        expect(sites.filter(({ call }) => call.startsWith(UNREADABLE_RECEIVER)).map(({ file, call }) => `${file} ${call}`)).toEqual([]);
    });

    it('are all classified: the scan and the inventory name the same call sites', () => {
        const inventoried = Object.fromEntries(
            Object.entries(INVENTORY).map(([file, calls]) => [file, Object.fromEntries(Object.entries(calls).map(([call, kinds]) => [call, kinds.length]))]),
        );
        expect(countsByFileAndCall(sites)).toEqual(inventoried);
    });

    it('touch nothing but server-only fields where they are classified as server bookkeeping', () => {
        // The DAO's own brief-stale writers pass a named constant or a `briefStale` literal; the callers' sites are checked by name.
        const literalSites = sites.filter((site) => kindOf(site) === 'serverOnly' && /\$(?:set|unset)/.test(site.statement));
        const offenders = literalSites.flatMap(({ file, call, statement }) =>
            literalUpdateFields(statement)
                .filter((field) => !ALL_SERVER_ONLY_FIELDS.has(field))
                .map((field) => `${file} ${call} writes ${field}`),
        );
        expect(offenders).toEqual([]);
        expect(literalSites.length).toBeGreaterThanOrEqual(6);
    });

    it('leave exactly two replicated writes unstamped, both named in the inventory', () => {
        expect(sites.filter((site) => kindOf(site) === 'unstampedReplicated').map(({ file, call }) => `${file} ${call}`)).toEqual([
            'lib/calendarPushback.ts dao.updateOne',
            'lib/calendarPushback.ts itemsDAO.findOneAndUpdate',
        ]);
    });
});
