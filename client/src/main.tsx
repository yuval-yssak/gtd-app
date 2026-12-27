import { StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
// The layer order, tokens and document reset — loaded before any component stylesheet.
import './designSystem/tokens/base.css';
import App from './App';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { RouteFallback } from './components/RouteFallback';
import { recoverInterruptedPivot } from './db/accountHelpers';
import { openAppDB } from './db/indexedDB';
import { sweepKeptCopies } from './db/replicaCheckRunner';
import { selfHealingConnection } from './db/selfHealingDB';
import { ensureToastRegion } from './designSystem';
import { APP_NAME } from './lib/appName';
import { startColorSchemeSync } from './lib/colorScheme';
import { lazyChunkLoaders, scheduleLazyChunkWarmup } from './lib/lazyChunks';

// Stamp <html data-theme> before anything renders (including the pre-React upgrade notice), so the
// first paint is already in the user's scheme; it then follows the OS and other tabs for the page's life.
startColorSchemeSync();
// The toasts' live regions exist before any toast, so even the first one is announced.
ensureToastRegion('start');
ensureToastRegion('center');

// Pre-React notice: openAppDB is still awaiting a schema upgrade blocked by an older connection
// (a stale tab or PWA window running the previous bundle), so React cannot mount yet. Once the
// stale tab closes, the upgrade completes and the render below replaces this content.
function showUpgradeBlockedNotice() {
    const rootEl = document.getElementById('root');
    if (!rootEl) {
        return;
    }
    const notice = document.createElement('p');
    notice.className = 'dbUpgradeBlockedNotice';
    notice.setAttribute('data-testid', 'dbUpgradeBlockedNotice');
    notice.textContent =
        `A new version of ${APP_NAME} needs to update its local database. ` +
        'Close any other tabs or windows running this app — or fully close and reopen the app — to continue.';
    rootEl.replaceChildren(notice);
}

async function main() {
    const openWithUpgradeNotice = () => openAppDB({ onUpgradeBlocked: showUpgradeBlockedNotice });
    const db = selfHealingConnection(await openWithUpgradeNotice(), openWithUpgradeNotice);

    // Before anything reads the active account: a page killed in the middle of a sync pass (a
    // reload, a closed tab) left the device pointed at the account that pass was syncing.
    await recoverInterruptedPivot(db).catch((err: unknown) => console.warn('[accounts] could not check for an interrupted sync pass', { err }));

    if (import.meta.env.DEV || window.location.hostname === 'localhost') {
        const { mountDevTools } = await import('./db/devTools');
        mountDevTools(db);
    }

    // Copies the sync check kept for an account that has since left this device have no check left
    // to remove them (and none at all on the sign-in page): swept at every start, not awaited.
    void sweepKeptCopies(db).catch((err: unknown) => console.warn('[replica-check] could not tidy the kept copies', { err }));

    const rootEl = document.getElementById('root');
    if (!rootEl) {
        throw new Error('Root element not found');
    }

    // Outermost boundary catches any render/Suspense error before the router can render its own
    // error UI. Suspense fallback is the standard route fallback — once the data-resource layer
    // lands and starts suspending on boot, this is what the user sees during the first paint.
    createRoot(rootEl).render(
        <StrictMode>
            <AppErrorBoundary mode="page">
                <Suspense fallback={<RouteFallback testId="bootFallback" />}>
                    <App db={db} />
                </Suspense>
            </AppErrorBoundary>
        </StrictMode>,
    );
    scheduleLazyChunkWarmup(Object.values(lazyChunkLoaders));
}

// void: top-level await isn't available in this module context; discard the Promise explicitly
void main();
