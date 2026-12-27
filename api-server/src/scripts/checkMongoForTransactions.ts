/**
 * Says whether the MongoDB named by MONGO_DB_URL can run transactions, and how to fix it when it
 * cannot (`lib/mongoDeployment.ts`). The e2e global setup runs it before any spec, because the
 * suite's API is started with its output discarded: a server that fails on its first commit would
 * otherwise show up as timeouts in unrelated specs.
 *
 * Usage (from api-server/; the URL comes from .env or the environment and is never printed):
 *   npx tsx src/scripts/checkMongoForTransactions.ts
 *
 * Exit code 0 when transactions can run, 1 with one line on stderr when they cannot.
 */
import 'dotenv/config';
import { assertSupportsTransactions } from '../lib/mongoDeployment.js';

async function run(): Promise<void> {
    const url = process.env.MONGO_DB_URL;
    if (!url) {
        throw new Error('MONGO_DB_URL is not set (api-server/.env).');
    }
    await assertSupportsTransactions(url);
}

run().catch((err: unknown) => {
    console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
});
