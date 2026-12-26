import { useSyncExternalStore } from 'react';
import { Spinner, Text } from '../designSystem';
import { useOnline } from '../hooks/useOnline';
import { refreshStatus, subscribeToRefreshStatus } from '../lib/refreshStatus';
import styles from './RefreshStatusLabel.module.css';

/**
 * Says whether the screen still shows the copy saved on this device: being updated, or not reachable
 * right now. A server that never answers ends up there too: each request waits a limited time for one.
 * Renders nothing once the data is current, which is nearly always.
 */
export function RefreshStatusLabel() {
    const isOnline = useOnline();
    const status = useSyncExternalStore(subscribeToRefreshStatus, refreshStatus);

    if (isOnline && status === 'current') {
        return null;
    }
    const isUpdating = isOnline && status === 'updating';
    return (
        <span className={styles.root} role="status" data-testid="refreshStatus" data-updating={isUpdating || undefined}>
            {isUpdating && <Spinner size={12} tone="inherit" label="" aria-hidden="true" />}
            <Text variant="caption" tone="secondary">
                {isUpdating ? 'Updating…' : isOnline ? "Can't reach server" : 'Offline'}
            </Text>
        </span>
    );
}
