import type dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useAppData } from '../../contexts/AppDataProvider';
import { downloadReplacedRows } from '../../db/exportRecoveryData';
import { checkReplicaNow } from '../../db/replicaCheckRunner';
import { readReplacedRows } from '../../db/replicaCheckStore';
import { Button, Text } from '../../designSystem';
import { useNow } from '../../hooks/useNow';
import { type ReplicaCheckStatus, replicaCheckStatusOf, replicaCheckStatusVersion, subscribeToReplicaCheckStatus } from '../../lib/replicaCheckStatus';
import type { MyDB } from '../../types/MyDB';
import styles from './SyncCheckSection.module.css';
import { describeSyncCheck, overallSyncCheck } from './syncCheckSectionLogic';

/** How often "Checked 3 minutes ago" is brought up to date. */
const CLOCK_TICK_MS = 30_000;

async function countReplacedRows(userIds: readonly string[]): Promise<number> {
    const copies = await Promise.all(userIds.map((userId) => readReplacedRows(userId).catch(() => [])));
    return copies.flat().length;
}

/** How many replaced entries the device still keeps for these accounts; re-read whenever a check reports. */
function useReplacedCount(userIds: readonly string[]): number {
    const [count, setCount] = useState(0);
    useEffect(() => {
        const reader = { isCurrent: true };
        const read = () => void countReplacedRows(userIds).then((counted) => reader.isCurrent && setCount(counted));
        read();
        const unsubscribe = subscribeToReplicaCheckStatus(read);
        return () => {
            reader.isCurrent = false;
            unsubscribe();
        };
    }, [userIds]);
    return count;
}

/**
 * Settings → Connected devices → "Check sync now": compares everything on this device with the
 * server's and corrects what differs (db/verifyReplica.ts). The same check runs by itself after a
 * sync, once per app start and then hourly; this is the way to ask for it.
 */
export function SyncCheckSection({ db }: { db: IDBPDatabase<MyDB> }) {
    const { loggedInUserIds } = useAppData();
    // The version is the snapshot; the statuses are read from the store it versions.
    useSyncExternalStore(subscribeToReplicaCheckStatus, replicaCheckStatusVersion);
    const status = overallSyncCheck(loggedInUserIds.map(replicaCheckStatusOf));
    return (
        <SyncCheckSectionView
            status={status}
            now={useNow(CLOCK_TICK_MS)}
            replacedCount={useReplacedCount(loggedInUserIds)}
            onCheckRequested={() => void checkReplicaNow(db)}
            onReplacedDownloadRequested={() => void downloadReplacedRows(loggedInUserIds)}
        />
    );
}

interface SyncCheckSectionViewProps {
    status: ReplicaCheckStatus;
    /** The time "Checked … ago" is counted from; the current time when absent. */
    now?: dayjs.Dayjs;
    /** Entries the check replaced or removed whose earlier version the device still keeps. */
    replacedCount?: number;
    onCheckRequested: () => void;
    onReplacedDownloadRequested?: () => void;
}

/** The control for a given status — split out so every status has a story. */
export function SyncCheckSectionView({ status, now, replacedCount = 0, onCheckRequested, onReplacedDownloadRequested }: SyncCheckSectionViewProps) {
    const { text, tone, checkedAgo } = describeSyncCheck(status, now);
    const isChecking = status.phase === 'checking';
    return (
        <div className={styles.root} data-testid="syncCheckSection" data-phase={status.phase}>
            <div className={styles.status}>
                {/* role=status: the result arrives seconds after the click, with focus still on the button. */}
                <Text variant="bodySm" tone={tone} role="status" data-testid="syncCheckStatus">
                    {text}
                </Text>
                {/* Outside the live region: a time that ticks must not be announced every minute. */}
                {checkedAgo && (
                    <Text variant="caption" tone="secondary" data-testid="syncCheckedAgo">
                        {checkedAgo}
                    </Text>
                )}
                {replacedCount > 0 && <ReplacedCopies count={replacedCount} onDownloadRequested={onReplacedDownloadRequested} />}
            </div>
            {/* Focusable while disabled: the user who pressed it with the keyboard is still on it when the result arrives. */}
            <Button size="sm" onClick={onCheckRequested} disabled={isChecking} focusableWhenDisabled data-testid="checkSyncNowButton">
                {isChecking ? 'Checking…' : 'Check sync now'}
            </Button>
        </div>
    );
}

/** What the check replaced is not gone: the device keeps each earlier version for 30 days, and hands them over here. */
function ReplacedCopies({ count, onDownloadRequested }: { count: number; onDownloadRequested: (() => void) | undefined }) {
    return (
        <div className={styles.replaced} data-testid="syncCheckReplaced">
            <Text variant="caption" tone="secondary">
                {count === 1
                    ? 'The earlier version of 1 corrected entry is kept on this device for 30 days.'
                    : `The earlier versions of ${count} corrected entries are kept on this device for 30 days.`}
            </Text>
            <Button size="sm" onClick={onDownloadRequested} data-testid="downloadReplacedButton">
                Download them
            </Button>
        </div>
    );
}
