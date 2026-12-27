import { type Db, MongoClient } from 'mongodb';
import { type Auth, createAuth } from '../auth/betterAuth.js';
import { mongoDBConfig } from '../config.js';
import apiTokensDAO from '../dataAccess/apiTokensDAO.js';
import briefBatchesDAO from '../dataAccess/briefBatchesDAO.js';
import briefBatchRequestsDAO from '../dataAccess/briefBatchRequestsDAO.js';
import calendarIntegrationsDAO from '../dataAccess/calendarIntegrationsDAO.js';
import calendarSyncConfigsDAO from '../dataAccess/calendarSyncConfigsDAO.js';
import claudeAsksDAO from '../dataAccess/claudeAsksDAO.js';
import claudeRoutineConnectionsDAO from '../dataAccess/claudeRoutineConnectionsDAO.js';
import deletedUsersDAO from '../dataAccess/deletedUsersDAO.js';
import deviceSyncStateDAO from '../dataAccess/deviceSyncStateDAO.js';
import deviceUsersDAO from '../dataAccess/deviceUsersDAO.js';
import entityMovesDAO from '../dataAccess/entityMovesDAO.js';
import entityTombstonesDAO from '../dataAccess/entityTombstonesDAO.js';
import itemBriefsDAO from '../dataAccess/itemBriefsDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import oauthAuthCodesDAO from '../dataAccess/oauthAuthCodesDAO.js';
import oauthClientsDAO from '../dataAccess/oauthClientsDAO.js';
import oauthRefreshTokensDAO from '../dataAccess/oauthRefreshTokensDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import peopleDAO from '../dataAccess/peopleDAO.js';
import pushSubscriptionsDAO from '../dataAccess/pushSubscriptionsDAO.js';
import reviewInboxesDAO from '../dataAccess/reviewInboxesDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import sentEmailsDAO from '../dataAccess/sentEmailsDAO.js';
import userPreferencesDAO from '../dataAccess/userPreferencesDAO.js';
import userSyncStateDAO from '../dataAccess/userSyncStateDAO.js';
import webhookDeliveriesDAO from '../dataAccess/webhookDeliveriesDAO.js';
import webhookSubscriptionsDAO from '../dataAccess/webhookSubscriptionsDAO.js';
import workContextsDAO from '../dataAccess/workContextsDAO.js';
import { backfillBriefStaleMarkers } from '../lib/brief/briefStaleBackfill.js';
import { requeueSingleLengthBriefs } from '../lib/brief/briefVariantsBackfill.js';
import { migrateLegacyClarifyScope } from './apiTokenScopeMigration.js';
import { dedupeCalendarItemsPerEvent } from './calendarItemDuplicateMigration.js';
import { migrateDeviceSyncStateToPerUserCursor } from './deviceSyncStateMigration.js';
import { dedupeActiveRoutinesPerGCalSeries } from './routineDuplicateMigration.js';

// Assigned in loadDataAccess(); kept as let so closeDataAccess() can close it
let dbClient: MongoClient;

// Exported as live ESM bindings — assigned inside loadDataAccess() before any requests are served
export let auth!: Auth;
export let db!: Db;

// Under vitest the api-server unit suite, the client suite, and the e2e suite (which boots its own
// api-server against the same local Mongo) can all run at once via the stop-hook. That saturation
// made the driver's server-monitor heartbeat time out and clear the pool mid-query
// (PoolClearedOnNetworkError / "server monitor timeout"), failing otherwise-passing tests. Widen the
// monitor + selection budgets and lean on retryable reads/writes ONLY in tests, so a transient stall
// under load is ridden out instead of killing in-flight operations. Production keeps the driver
// defaults (no behavior change off the test path).
function mongoClientOptions() {
    if (process.env.NODE_ENV !== 'test') return undefined;
    return {
        serverSelectionTimeoutMS: 60_000,
        heartbeatFrequencyMS: 30_000,
        socketTimeoutMS: 60_000,
        retryReads: true,
        retryWrites: true,
    } as const;
}

async function mongoConnect() {
    const client = new MongoClient(mongoDBConfig.DBUrl, mongoClientOptions());
    await client.connect();

    // Strip password from URL before logging
    console.log('MongoDB: Connected successfully to server', mongoDBConfig.DBUrl.replace(/:\w+@/, '@'));

    return client;
}

// Under vitest, namespace each test DB by the runner's parent PID, the worker id and the test file so that
// (a) two concurrent `npm run test` processes (e.g. a manual run racing the stop-hook's parallel
//     api-server check) never share a `gtd_test` database — `process.ppid` is identical across all
//     worker processes of one run but differs between separate runs;
// (b) files running in parallel workers of the same run never share one either (`VITEST_POOL_ID`);
// (c) files that run one after another in the same reused worker process (the 'shared' vitest
//     project) never share one: fire-and-forget work a previous file left in flight (web push,
//     auth-escalation emails, routine regeneration) would otherwise land in the next file's
//     collections. `TEST_FILE_ID` is stamped by src/tests/setup.ts before the file's hooks run.
// globalTeardown.ts drops every `*_p<ppid>_w*` database once the run finishes.
function namespaceTestDB(name: string) {
    if (process.env.NODE_ENV !== 'test') return name;
    const fileId = process.env.TEST_FILE_ID;
    if (!fileId) {
        // setup.ts stamps this in beforeAll; unset means loadDataAccess ran at module-evaluation time,
        // which would silently share a database with the previous file on this worker.
        throw new Error('[tests] loadDataAccess() called before beforeAll — move it into a beforeAll hook');
    }
    return `${name}_p${process.ppid}_w${process.env.VITEST_POOL_ID ?? '0'}_f${fileId}`;
}

async function loadDataAccess(customDBName?: string) {
    const resolvedDBName = namespaceTestDB(customDBName ?? mongoDBConfig.dbName);

    dbClient = await mongoConnect();
    db = dbClient.db(resolvedDBName);
    await Promise.all([
        itemsDAO.init(dbClient, resolvedDBName),
        operationsDAO.init(dbClient, resolvedDBName),
        deviceSyncStateDAO.init(dbClient, resolvedDBName),
        deviceUsersDAO.init(dbClient, resolvedDBName),
        entityMovesDAO.init(dbClient, resolvedDBName),
        userSyncStateDAO.init(dbClient, resolvedDBName),
        entityTombstonesDAO.init(dbClient, resolvedDBName),
        pushSubscriptionsDAO.init(dbClient, resolvedDBName),
        routinesDAO.init(dbClient, resolvedDBName),
        peopleDAO.init(dbClient, resolvedDBName),
        workContextsDAO.init(dbClient, resolvedDBName),
        reviewInboxesDAO.init(dbClient, resolvedDBName),
        itemBriefsDAO.init(dbClient, resolvedDBName),
        claudeAsksDAO.init(dbClient, resolvedDBName),
        claudeRoutineConnectionsDAO.init(dbClient, resolvedDBName),
        userPreferencesDAO.init(dbClient, resolvedDBName),
        briefBatchesDAO.init(dbClient, resolvedDBName),
        briefBatchRequestsDAO.init(dbClient, resolvedDBName),
        calendarIntegrationsDAO.init(dbClient, resolvedDBName),
        calendarSyncConfigsDAO.init(dbClient, resolvedDBName),
        sentEmailsDAO.init(dbClient, resolvedDBName),
        apiTokensDAO.init(dbClient, resolvedDBName),
        webhookSubscriptionsDAO.init(dbClient, resolvedDBName),
        webhookDeliveriesDAO.init(dbClient, resolvedDBName),
        oauthClientsDAO.init(dbClient, resolvedDBName),
        oauthAuthCodesDAO.init(dbClient, resolvedDBName),
        oauthRefreshTokensDAO.init(dbClient, resolvedDBName),
        deletedUsersDAO.init(dbClient, resolvedDBName),
    ]);
    // Persist the legacy items.clarify → items.write scope rewrite so stored tokens match what auth
    // enforces (the in-memory backfill bridge has been removed). Idempotent + boot-only.
    await migrateLegacyClarifyScope(db);
    // Convert any legacy single-cursor-per-device rows to per-(device, user) shape.
    // Idempotent + boot-only — see deviceSyncStateMigration.ts.
    await migrateDeviceSyncStateToPerUserCursor(db);
    // Collapse any duplicate active routines on the same GCal series, THEN build the unique index that
    // forbids them. Order matters: the index build would crash boot if violating data still existed.
    await dedupeActiveRoutinesPerGCalSeries(db);
    await routinesDAO.ensureUniqueActiveSeriesIndex();
    // Same dedupe-then-index ordering for standalone calendar items: collapse duplicate live items on
    // the same GCal event before building the unique index that forbids them.
    await dedupeCalendarItemsPerEvent(db);
    await itemsDAO.ensureUniqueCalendarEventIndex();
    // Bring items written before the `briefStale` marker into the marker world so the brief sweep
    // can select by index instead of walking the collection. One server-side updateMany; idempotent
    // and a no-op once converged — see briefStaleBackfill.ts.
    await backfillBriefStaleMarkers();
    // Hand briefs written at one length back to the sweep so it rewrites them at every length.
    // Convergent and cheap once done — see briefVariantsBackfill.ts.
    await requeueSingleLengthBriefs();
    auth = createAuth(db);
}

async function closeDataAccess() {
    await dbClient.close();
    console.log('MongoDB: Connection successfully closed');
}

export { closeDataAccess, loadDataAccess };
