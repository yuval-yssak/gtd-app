import dayjs from 'dayjs';
import type { IDBPDatabase, IDBPTransaction } from 'idb';
import { clearCachedBriefLength } from '../lib/briefDisplayLength';
import type { MyDB, OAuthProvider, StoredAccount } from '../types/MyDB';
import { intendedActiveUserId, isPivotInFlight } from './activeAccountChoice';
import { SYNC_APPLY_LOCK, withCrossContextLock } from './crossContextLock';
import { wipeReplicaCheckData } from './replicaCheckStore';

/**
 * Upserts an account row, reconciling on the unique `email` index. The store is keyed by `id`
 * (Better Auth userId), but `email` carries a unique index — so a plain `put` throws
 * `ConstraintError` when the same email already exists under a DIFFERENT `id` (re-login where an
 * email now maps to a new userId, or a stale row from a prior identity). We delete any same-email
 * row whose `id` differs before writing the new one, all inside a single readwrite transaction so a
 * concurrent read never sees the email mapped to zero or two rows.
 *
 * Callers fan this out concurrently via `Promise.all` (useAccounts mirrors every device session,
 * AppDataProvider re-hydrates on load). That's safe: IDB serializes overlapping readwrite
 * transactions on the same store, and `listDeviceSessions` never returns two sessions sharing an
 * email — so no two concurrent upserts contend for the same email row.
 *
 * Note: this reconciles the `accounts` store only. If the deleted stale row happened to be the
 * `activeAccount` pointer, the caller's `setActiveAccount` (re-login) or session list (multi-session
 * mirror) is what re-points it — kept out of here to preserve single responsibility.
 */
export async function upsertAccount(account: StoredAccount, db: IDBPDatabase<MyDB>): Promise<void> {
    const tx = db.transaction('accounts', 'readwrite');
    const store = tx.objectStore('accounts');
    const existingByEmail = await store.index('email').get(account.email);
    if (existingByEmail && existingByEmail.id !== account.id) {
        await store.delete(existingByEmail.id);
    }
    await store.put(account);
    await tx.done;
}

/** Shape of the Better Auth `getSession()` user object we care about. Keep `image` permissive
 *  (string | null | undefined) to match Better Auth's actual return type, which uses an
 *  optional null-or-string field. `provider` is widened with a defensive cast at the call
 *  site since Better Auth doesn't expose it on the session user. */
export type SessionLike = { user: { id: string; email: string; name: string; image?: string | null | undefined } };

/**
 * Write the local `accounts` + `activeAccount` records from a Better Auth session. Shared by
 * the OAuth callback path (auth.callback.tsx) and the authenticated-route guard's recovery
 * path that handles "user cleared site data while the server cookie remained" — both must
 * mirror the same persisted shape so subsequent boots converge.
 */
export async function hydrateAccountFromSession(db: IDBPDatabase<MyDB>, session: SessionLike): Promise<void> {
    // Better Auth doesn't expose the OAuth provider on the session user; default to 'google'.
    // The chosen value is cosmetic — server-side account-link logic is what actually drives
    // identity, so a wrong default here only affects the local UI hint.
    const provider: OAuthProvider = (session.user as { provider?: OAuthProvider }).provider ?? 'google';
    await upsertAccount(
        {
            id: session.user.id,
            email: session.user.email,
            name: session.user.name,
            image: session.user.image ?? null,
            provider,
            addedAt: dayjs().valueOf(),
        },
        db,
    );
    await setActiveAccount(session.user.id, db);
}

/** Makes `userId` the active account. Also ends any pivot record: this is where the device now stands. */
export async function setActiveAccount(userId: string, db: IDBPDatabase<MyDB>): Promise<void> {
    const tx = db.transaction('activeAccount', 'readwrite');
    await Promise.all([tx.store.put({ userId }, 'active'), tx.store.delete('beforePivot'), tx.done]);
}

/** A sync pass moving the active pointer: the account it syncs now, and the one the user is on. */
export interface ActiveAccountPivot {
    toUserId: string;
    fromUserId: string | undefined;
}

/** The account the user was on when a pass pivoted, and the account the pass pointed the device at. */
type PivotRecord = { userId: string; toUserId?: string };

/**
 * A pivot record is believed only while the active pointer still names the account the pass
 * pointed it at. Whatever moves the pointer and knows of the record ends the record with it
 * (`setActiveAccount`); a pointer that moved while the record stayed was moved by a build that
 * knows nothing of it — a rollback — and the record describes a pivot long over. Not an age: a
 * phone app killed mid-pass is reopened hours later, and must still come back on the user's account.
 */
const isBelievablePivot = (record: PivotRecord | undefined, activeUserId: string | undefined): record is PivotRecord =>
    record?.toUserId !== undefined && record.toUserId === activeUserId;

/**
 * Points the active account at the one a sync pass is syncing, and records — in the same
 * transaction — the account the user is on. The pass puts that account back when it ends, but a
 * reload or a closed tab can kill the page between the two writes; without the record the device
 * would come back on whichever account was being synced, and another tab reads the pointer as the
 * user's account. A believable record keeps its account (its target moves along): it was written
 * by an older pass still in flight, here or in another tab, and names the user's account.
 */
export async function pivotActiveAccount(db: IDBPDatabase<MyDB>, { toUserId, fromUserId }: ActiveAccountPivot): Promise<void> {
    const tx = db.transaction('activeAccount', 'readwrite');
    const [recorded, active] = await Promise.all([tx.store.get('beforePivot'), tx.store.get('active')]);
    const isPassInFlight = isBelievablePivot(recorded, active?.userId);
    const userOfRecord = isPassInFlight ? recorded.userId : fromUserId;
    if (userOfRecord && (userOfRecord !== toUserId || isPassInFlight)) {
        void tx.store.put({ userId: userOfRecord, toUserId }, 'beforePivot');
    } else {
        void tx.store.delete('beforePivot');
    }
    await Promise.all([tx.store.put({ userId: toUserId }, 'active'), tx.done]);
}

/**
 * Run once at startup, before anything reads the active account: a pivot record still there means
 * the last page died in the middle of a sync pass, and the active pointer names the account that
 * pass was syncing rather than the user's. Puts the user's account back when the record is
 * believable and the account still on the device; drops the record either way. Returns whether it did.
 */
export async function recoverInterruptedPivot(db: IDBPDatabase<MyDB>): Promise<boolean> {
    const tx = db.transaction(['activeAccount', 'accounts'], 'readwrite');
    const pointers = tx.objectStore('activeAccount');
    const [recorded, active] = await Promise.all([pointers.get('beforePivot'), pointers.get('active')]);
    const isRecoverable = isBelievablePivot(recorded, active?.userId) && (await tx.objectStore('accounts').get(recorded.userId)) !== undefined;
    if (recorded && isRecoverable) {
        void pointers.put({ userId: recorded.userId }, 'active');
    }
    await Promise.all([pointers.delete('beforePivot'), tx.done]);
    return isRecoverable;
}

/**
 * True while a sync pass in ANOTHER page has the pointer — and the session cookie — on the account
 * it is syncing. Also true for a page that died mid-pass, until a page starts or an account is
 * made active: nothing here can tell the two apart.
 */
export async function isPassPivotingElsewhere(db: IDBPDatabase<MyDB>): Promise<boolean> {
    return (await accountLeftByAPassElsewhere(db)) !== undefined;
}

export async function getActiveAccount(db: IDBPDatabase<MyDB>): Promise<StoredAccount | undefined> {
    const active = await db.get('activeAccount', 'active');
    if (!active) return undefined;
    return db.get('accounts', active.userId);
}

/**
 * The account the user is on. Differs from `getActiveAccount` only while a sync pass has IDB pivoted
 * to another account — readable mid-pass once a slow pass outlives the session gate's timeout.
 */
export async function getIntendedActiveAccount(db: IDBPDatabase<MyDB>): Promise<StoredAccount | undefined> {
    const stored = await getActiveAccount(db);
    const intendedId = intendedActiveUserId((await accountLeftByAPassElsewhere(db)) ?? stored?.id);
    if (!intendedId || intendedId === stored?.id) {
        return stored;
    }
    // The intended account can be gone (signed out mid-pass); the stored pointer is then the best answer.
    return (await db.get('accounts', intendedId)) ?? stored;
}

/**
 * The pointer is shared by every tab; the pivots in flight (`activeAccountChoice`) are this page's
 * own. With none of its own, a believable pivot record means a pass in another tab has the pointer
 * on the account it is syncing — the record names the account the user is on. A page that took the
 * pointer at its word wrote under the wrong account and started its own pass from there.
 */
async function accountLeftByAPassElsewhere(db: IDBPDatabase<MyDB>): Promise<string | undefined> {
    if (isPivotInFlight()) {
        return undefined;
    }
    const tx = db.transaction('activeAccount');
    const [recorded, active] = await Promise.all([tx.store.get('beforePivot'), tx.store.get('active')]);
    return isBelievablePivot(recorded, active?.userId) ? recorded.userId : undefined;
}

export async function getAllAccounts(db: IDBPDatabase<MyDB>): Promise<StoredAccount[]> {
    const all = await db.getAll('accounts');
    // Sort oldest-added first so order is stable across reads
    return all.sort((a, b) => a.addedAt - b.addedAt);
}

/**
 * Returns every account currently signed in on this device. Same as `getAllAccounts` semantically —
 * the IDB `accounts` store is mirrored from `multiSession.listDeviceSessions()` on every load
 * (see useAccounts.ts), so an account is in IDB iff a server-side session for it exists on this
 * device. The dedicated name is kept so call sites in the unified-view path can read as the
 * domain concept ("logged-in accounts") rather than "all known accounts".
 */
export async function getLoggedInAccounts(db: IDBPDatabase<MyDB>): Promise<StoredAccount[]> {
    return getAllAccounts(db);
}

export async function getLoggedInUserIds(db: IDBPDatabase<MyDB>): Promise<string[]> {
    const accounts = await getLoggedInAccounts(db);
    return accounts.map((a) => a.id);
}

export async function removeAccount(userId: string, db: IDBPDatabase<MyDB>): Promise<void> {
    await db.delete('accounts', userId);
    await forgetPointersTo(db, userId);
}

async function forgetPointersTo(db: IDBPDatabase<MyDB>, userId: string) {
    const tx = db.transaction('activeAccount', 'readwrite');
    const [active, beforePivot] = await Promise.all([tx.store.get('active'), tx.store.get('beforePivot')]);
    if (active?.userId === userId) {
        void tx.store.delete('active');
    }
    if (beforePivot?.userId === userId) {
        void tx.store.delete('beforePivot');
    }
    await tx.done;
}

export async function clearAllAccounts(db: IDBPDatabase<MyDB>): Promise<void> {
    await db.clear('accounts');
    await db.clear('activeAccount');
}

/**
 * Takes an account off this device: its rows, then its directory entry. Under the cross-context
 * apply lock, so a pull applying in another tab (or the Service Worker) lands either wholly before
 * the wipe — which then removes it — or after the account is gone, when the pull drops its result.
 */
export function removeAccountAndData(userId: string, db: IDBPDatabase<MyDB>): Promise<void> {
    return withCrossContextLock(SYNC_APPLY_LOCK, async () => {
        await wipeUserData(userId, db);
        await removeAccount(userId, db);
    });
}

/**
 * Runs a background write for an account only while it is still on this device. Under the same
 * lock as `removeAccountAndData`, so a sign-out lands wholly before the write (which then skips)
 * or after it (and wipes what it wrote). Without Web Locks only the existence check remains.
 */
export function writeIfAccountOnDevice(db: IDBPDatabase<MyDB>, userId: string, write: () => Promise<void>): Promise<void> {
    return withCrossContextLock(SYNC_APPLY_LOCK, async () => {
        if (!(await isAccountOnDevice(db, userId))) {
            return;
        }
        await write();
    });
}

export async function isAccountOnDevice(db: IDBPDatabase<MyDB>, userId: string) {
    return (await db.get('accounts', userId)) !== undefined;
}

/** Every account off this device, under the same lock as `removeAccountAndData`. */
export function removeAllAccountsAndData(db: IDBPDatabase<MyDB>): Promise<void> {
    return withCrossContextLock(SYNC_APPLY_LOCK, async () => {
        const accounts = await getAllAccounts(db);
        await Promise.all(accounts.map((account) => wipeUserData(account.id, db)));
        await clearAllAccounts(db);
    });
}

/**
 * Wipes every IDB row owned by a single user when their session ends — items, routines, people,
 * workContexts, reviewInboxes, itemBriefs, claudeAsks, drafts, the stored calendar list, the per-user sync
 * cursor, any sync operations still queued under that userId, and (in their own database) the copies
 * the replica check kept of rows it replaced.
 * `deviceMeta` and other accounts' rows are intentionally untouched: the deviceId must outlive
 * any single sign-out so push subscriptions and operation log purges stay attached to the same
 * physical device, and other logged-in accounts on this browser must keep their data.
 *
 * Runs in a single multi-store readwrite transaction so a tab close mid-wipe can never leave
 * orphan rows belonging to a userId that's no longer in `accounts`.
 */
export async function wipeUserData(userId: string, db: IDBPDatabase<MyDB>): Promise<void> {
    const tx = db.transaction(
        [
            'items',
            'routines',
            'people',
            'workContexts',
            'reviewInboxes',
            'itemBriefs',
            'claudeAsks',
            'syncOperations',
            'syncCursors',
            'drafts',
            'calendarOptions',
        ],
        'readwrite',
    );
    await Promise.all([
        deleteByUserIdIndexInTx(tx, 'items', userId),
        deleteByUserIdIndexInTx(tx, 'routines', userId),
        deleteByUserIdIndexInTx(tx, 'people', userId),
        deleteByUserIdIndexInTx(tx, 'workContexts', userId),
        deleteByUserIdIndexInTx(tx, 'reviewInboxes', userId),
        deleteByUserIdIndexInTx(tx, 'itemBriefs', userId),
        deleteByUserIdIndexInTx(tx, 'claudeAsks', userId),
        deleteSyncOperationsForUserInTx(tx, userId),
        tx.objectStore('syncCursors').delete(userId),
        tx.objectStore('calendarOptions').delete(userId),
        deleteDraftsForUserInTx(tx, userId),
    ]);
    await tx.done;
    // The cached default brief length (Settings → Briefs) is the account's too; it lives in localStorage, not IDB.
    clearCachedBriefLength(userId);
    await wipeKeptCopies(userId);
}

/**
 * The copies the replica check kept of rows it replaced live in a database of their own (see
 * replicaCheckStore.ts for why), so they cannot join the transaction above. A failure here must not
 * fail the sign-out: the check sweeps copies of accounts no longer on the device at its next run.
 */
async function wipeKeptCopies(userId: string): Promise<void> {
    await wipeReplicaCheckData(userId).catch((err: unknown) => {
        console.warn('[account] could not remove the copies kept by the sync check; the next check removes them', { userId, err });
    });
}

type UserScopedStore = 'items' | 'routines' | 'people' | 'workContexts' | 'reviewInboxes' | 'itemBriefs' | 'claudeAsks';

type WipeStores = Array<UserScopedStore | 'syncOperations' | 'syncCursors' | 'drafts' | 'calendarOptions'>;
type WipeTx = IDBPTransaction<MyDB, WipeStores, 'readwrite'>;

async function deleteByUserIdIndexInTx(tx: WipeTx, store: UserScopedStore, userId: string): Promise<void> {
    let cursor = await tx.objectStore(store).index('userId').openCursor(IDBKeyRange.only(userId));
    while (cursor) {
        await cursor.delete();
        cursor = await cursor.continue();
    }
}

async function deleteDraftsForUserInTx(tx: WipeTx, userId: string): Promise<void> {
    // Drafts carry the user's unsaved text — they must not survive the account's sign-out.
    // No userId index; the store holds at most a handful of rows, so a full scan is fine.
    let cursor = await tx.objectStore('drafts').openCursor();
    while (cursor) {
        if (cursor.value.userId === userId) {
            await cursor.delete();
        }
        cursor = await cursor.continue();
    }
}

async function deleteSyncOperationsForUserInTx(tx: WipeTx, userId: string): Promise<void> {
    // syncOperations has no userId index — we iterate the whole store and drop matching rows.
    // The queue is normally tiny (only unflushed ops); a full scan is fine.
    let cursor = await tx.objectStore('syncOperations').openCursor();
    while (cursor) {
        if (cursor.value.userId === userId) {
            await cursor.delete();
        }
        cursor = await cursor.continue();
    }
}
