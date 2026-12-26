/// <reference lib="webworker" />

import { clientsClaim } from 'workbox-core';
import { createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { SyncAuthError } from './api/syncClient';
import { fetchSessionUserId, flushQueueForSessionUser } from './db/backgroundSync';
// withAppDB (not a bare openAppDB) — the SW outlives individual events, and a connection left
// open here holds the schema version and blocks the next upgrade in every tab.
import { withAppDB } from './db/indexedDB';
import { refreshAccountsFromServer } from './db/refreshAccounts';
import { APP_NAME } from './lib/appName';
import { buildNotificationBody, parsePushPayload } from './lib/pushNotification';

/** Posted to open tabs so they can call `dispatchAccountNeedsReauth` — the SW has no `window` to dispatch on directly. */
interface AccountNeedsReauthMessage {
    type: 'account-needs-reauth';
    userId: string;
}

async function notifyClientsAccountNeedsReauth(userId: string): Promise<void> {
    const clients = await self.clients.matchAll({ type: 'window' });
    const message: AccountNeedsReauthMessage = { type: 'account-needs-reauth', userId };
    for (const client of clients) {
        client.postMessage(message);
    }
}

declare const self: ServiceWorkerGlobalScope;

// SyncEvent is not in the standard TypeScript DOM lib — define the subset we need
interface SyncEvent extends ExtendableEvent {
    readonly tag: string;
}

// Workbox injects the hashed precache manifest here at build time
precacheAndRoute(self.__WB_MANIFEST);

// Serve the cached index.html for all navigation requests (page loads and refreshes).
// Without this, only exact precache URL matches are served offline — deep-link routes
// like /inbox fall through to the network and show the browser's offline error page.
registerRoute(new NavigationRoute(createHandlerBoundToURL('/index.html')));

// Take over all open tabs immediately after activation so new code runs right away.
// Matches the previous autoUpdate behaviour.
self.skipWaiting();
clientsClaim();

// ---------------------------------------------------------------------------
// Background Sync — flush the offline queue when connectivity is restored.
// Fires even if the user hasn't reopened the app yet.
// ---------------------------------------------------------------------------
self.addEventListener('sync', (event) => {
    const syncEvent = event as SyncEvent;
    if (syncEvent.tag !== 'gtd-sync-queue') return;
    syncEvent.waitUntil(
        withAppDB(async (db) => {
            // Session-scoped, NOT IDB-scoped: after an offline account switch the cookie can still
            // point at the previous account until a foreground tab runs the cookie reconcile. An
            // unscoped flush here would push the new account's queued ops under the old session —
            // and `snapshot: null` delete ops bypass /sync/push's misroute guard, so that would be
            // silent cross-account misattribution, not just a rejected batch. Scoping to whoever
            // the cookie authenticates as makes this flush correct regardless of IDB drift; the
            // other account's ops flush on the next foreground pass after the reconcile.
            const sessionUserId = await fetchSessionUserId();
            if (!sessionUserId) {
                return; // no reachable/valid session — defer to the next foreground pass
            }
            try {
                await flushQueueForSessionUser(db, async () => sessionUserId);
            } catch (err) {
                if (err instanceof SyncAuthError) {
                    await notifyClientsAccountNeedsReauth(sessionUserId);
                    return;
                }
                throw err;
            }
        }),
    );
});

// ---------------------------------------------------------------------------
// Web Push — another device pushed changes. Runs even while the app is closed: pulls every account
// into IndexedDB, so the next open starts from fresh data instead of catching up on screen.
// ---------------------------------------------------------------------------

/** Pulls every account, then tells open tabs to re-read: without it they show the change only on their next mount. */
async function refreshInBackground(): Promise<void> {
    await withAppDB((db) => refreshAccountsFromServer(db));
    const clients = await self.clients.matchAll({ type: 'window' });
    for (const client of clients) {
        client.postMessage({ type: 'sync-complete' });
    }
}

self.addEventListener('push', (event) => {
    const notification = self.registration.showNotification(APP_NAME, {
        body: buildNotificationBody(parsePushPayload(event.data)),
        icon: '/icon.svg',
        // Unique tag per push so each notification is shown separately rather than
        // silently replacing the previous one.
        tag: `gtd-sync-update${Date.now()}`,
    });
    // Shown whatever becomes of the pull: iOS cancels the push subscription of an app whose push
    // events repeatedly show nothing, which would end background updates for good.
    const refresh = refreshInBackground().catch((err) => console.error('[sw-push] background refresh failed', { err }));
    event.waitUntil(Promise.all([notification, refresh]));
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
            const existing = clientList.find((c) => c.url.startsWith(self.location.origin));
            // Focus the existing tab if the app is already open; otherwise open a new one
            return existing ? existing.focus() : self.clients.openWindow('/');
        }),
    );
});
