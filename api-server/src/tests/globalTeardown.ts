import 'dotenv/config'; // globalSetup runs in the parent process, where the per-worker setupFiles (incl. dotenv) never ran
import { MongoClient } from 'mongodb';
import { assertSupportsTransactions } from '../lib/mongoDeployment.js';

// Vitest globalSetup: the default export runs once before the suite; the function it RETURNS runs
// once after the whole run finishes (teardown).
//
// Before: the suite needs a replica set (synced rows are committed in transactions). Against a
// standalone mongod — a container started with the old `docker run … mongo:8.0` — the run stops
// here with the command that replaces it, instead of failing somewhere inside the first test that
// commits.
//
// After: dropping the per-run test databases this invocation created. Worker processes namespace
// their test DBs by `process.ppid` + worker id (see mainLoader.namespaceTestDB); that ppid equals
// THIS (parent) process's pid, so we can find and drop every `*_p<pid>_w<worker>` database the run
// leaked. Without this, each `npm run test` would leave behind a fresh set of databases.
export default async function setup() {
    const url = process.env.MONGO_DB_URL;
    if (url) {
        await assertSupportsTransactions(url).catch(failWithPlainMessage);
    }
    return async function teardown() {
        // Same var as config.mongoDBConfig.DBUrl; read directly since config.ts isn't init'd in the parent process.
        if (!url) {
            return;
        }

        const runMarker = `_p${process.pid}_w`;
        // Polling monitor: the default streaming one cancels an in-flight hello on close, and since
        // mongodb 7.2 the resulting error formats its stack eagerly — after vitest tore down the module
        // runner whose prepareStackTrace hook then throws, crashing the run with exit 1.
        const client = new MongoClient(url, { serverMonitoringMode: 'poll' });
        try {
            await client.connect();
            const { databases } = await client.db().admin().listDatabases({ nameOnly: true });
            const ours = databases.filter((d) => d.name.includes(runMarker));
            await Promise.all(ours.map((d) => client.db(d.name).dropDatabase()));
        } finally {
            await client.close();
        }
    };
}

/**
 * Rethrows with the message as the whole stack. Vitest prints a startup error through a
 * source-mapping hook that throws on this process's own frames ("code.charCodeAt is not a
 * function"), which would bury the one line the developer needs under an unrelated stack.
 */
function failWithPlainMessage(err: unknown): never {
    const failure = new Error(err instanceof Error ? err.message : String(err));
    failure.stack = failure.message;
    throw failure;
}
