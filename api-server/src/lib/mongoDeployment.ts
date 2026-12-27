import { MongoClient } from 'mongodb';

/**
 * What kind of MongoDB a URL leads to, as far as transactions care. The server commits synced
 * rows in multi-document transactions (`lib/commitEntityChanges.ts`), which need a replica set or
 * a sharded cluster: a standalone mongod refuses the first statement with "Transaction numbers are
 * only allowed on a replica set member or mongos", in the middle of whatever test or request got
 * there first. These checks say it up front, with the fix.
 *
 * Atlas is always a replica set; this is about the local container.
 */

/** The fields of a `hello` answer that tell a standalone, a replica-set member and a router apart. */
export interface DeploymentHello {
    setName?: string;
    /** `isdbgrid` from a mongos. */
    msg?: string;
    isWritablePrimary?: boolean;
    /** A mongod started with `--replSet` and never initiated has no set name yet, only this flag. */
    isreplicaset?: boolean;
    info?: string;
    /** The members a driver is told to connect to. */
    hosts?: string[];
}

const START_SCRIPT = './scripts/start-test-mongo.sh';
const REPLACE_CONTAINER = `docker rm -f gtd-test-mongo && ${START_SCRIPT}`;

/** Why transactions cannot run against the server that answered `hello`, with the fix — or null when they can. */
export function transactionSupportProblem(hello: DeploymentHello): string | null {
    if (hello.msg === 'isdbgrid') {
        return null;
    }
    if (hello.setName) {
        return hello.isWritablePrimary
            ? null
            : `MongoDB replica set "${hello.setName}" has no primary yet. Wait a few seconds, or run ${START_SCRIPT} (from the repo root).`;
    }
    if (hello.isreplicaset || hello.info?.includes('replica set config')) {
        return `MongoDB was started as a replica set that was never initiated. Run ${START_SCRIPT} (from the repo root): it initiates the set.`;
    }
    return `MongoDB is a standalone server, and transactions need a replica set. A local container holds only test data, so replace it (from the repo root): ${REPLACE_CONTAINER}`;
}

/** The message for a replica set whose members a driver on this machine cannot reach. */
export function unreachableMembersProblem(hosts: readonly string[]): string {
    return `MongoDB is a replica set whose members are named ${hosts.join(', ')}, which cannot be reached from here: it was initiated with the container's own host name. Replace it (from the repo root): ${REPLACE_CONTAINER}`;
}

interface DeploymentCheckOptions {
    /** How long to wait for a server to answer. */
    timeoutMs?: number;
}

const DEFAULT_CHECK_TIMEOUT_MS = 5000;

/**
 * Throws, with the fix, unless transactions can run against `url`. Never puts the URL (it may
 * carry credentials) into the message.
 *
 * Two connections on purpose. The first talks to the seed alone, so it gets an answer from a
 * standalone and from a replica set whose advertised member name does not resolve here. The
 * second connects the way the application does, which is what fails for that second case —
 * after the driver's full server-selection timeout and with an error that names a host nobody
 * configured, unless it is caught here.
 */
export async function assertSupportsTransactions(url: string, { timeoutMs = DEFAULT_CHECK_TIMEOUT_MS }: DeploymentCheckOptions = {}): Promise<void> {
    const hello = isSeedListUrl(url) ? await helloOf(url, { directConnection: true, timeoutMs }) : await helloOf(url, { directConnection: false, timeoutMs });
    const problem = transactionSupportProblem(hello);
    if (problem) {
        throw new Error(problem);
    }
    await assertMembersReachable(url, hello, timeoutMs);
}

/** `mongodb+srv://` names a cluster through DNS and cannot be told to talk to one seed only. */
const isSeedListUrl = (url: string) => !url.startsWith('mongodb+srv://');

interface HelloConnection {
    directConnection: boolean;
    timeoutMs: number;
}

async function helloOf(url: string, { directConnection, timeoutMs }: HelloConnection): Promise<DeploymentHello> {
    // Polling monitor: see tests/globalTeardown.ts — the streaming one fails noisily on close.
    const client = new MongoClient(url, { directConnection, serverSelectionTimeoutMS: timeoutMs, connectTimeoutMS: timeoutMs, serverMonitoringMode: 'poll' });
    try {
        return await client.db('admin').command({ hello: 1 });
    } catch {
        throw new Error(`No MongoDB answers at MONGO_DB_URL. Start the local one with ${START_SCRIPT} (from the repo root).`);
    } finally {
        await client.close();
    }
}

async function assertMembersReachable(url: string, hello: DeploymentHello, timeoutMs: number): Promise<void> {
    const client = new MongoClient(url, { serverSelectionTimeoutMS: timeoutMs, connectTimeoutMS: timeoutMs, serverMonitoringMode: 'poll' });
    try {
        await client.db('admin').command({ ping: 1 });
    } catch {
        throw new Error(unreachableMembersProblem(hello.hosts ?? []));
    } finally {
        await client.close();
    }
}
