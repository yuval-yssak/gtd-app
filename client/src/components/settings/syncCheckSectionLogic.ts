import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import type { ReplicaCheckFailureReason, ReplicaCheckPhase, ReplicaCheckStatus } from '../../lib/replicaCheckStatus';

dayjs.extend(relativeTime);

export interface SyncCheckLine {
    text: string;
    tone: 'secondary' | 'success' | 'error';
    /** "Checked 3 minutes ago." — apart from `text`, so a live region holding the result is not re-announced as time passes. */
    checkedAgo?: string;
}

/** Everything the check compares — items, routines, people, contexts — in a word a user would use. */
const entries = (count: number) => (count === 1 ? '1 entry' : `${count} entries`);

function repairedSentence(repaired: number): string {
    return `${entries(repaired)} on this device differed from the server and ${repaired === 1 ? 'was' : 'were'} corrected.`;
}

function unresolvedSentence(repaired: number): string {
    const repairedNote = repaired > 0 ? ` (${repaired} ${repaired === 1 ? 'was' : 'were'} corrected)` : '';
    return `Some entries on this device still differ from the server${repairedNote}. Nothing was discarded. Check again, and if it stays this way, contact support.`;
}

const FAILURE_TEXT: Record<ReplicaCheckFailureReason, string> = {
    unreachable: 'The server could not be reached. Try again when you are online.',
    signedOut: 'An account on this device is signed out. Sign in again, then check.',
    serverError: 'The server answered with an error. Try again in a few minutes.',
    error: 'The check stopped because of an error in the app. Reload the page and try again.',
};

function waitingForUnsentLine({ stuckSince }: ReplicaCheckStatus): SyncCheckLine {
    if (stuckSince === undefined) {
        return { text: 'This device has changes the server has not received yet. The check runs once they are sent.', tone: 'secondary' };
    }
    const since = dayjs(stuckSince).format('D MMMM');
    return {
        text: `Changes on this device have been waiting to be sent since ${since}. It cannot be checked until they are sent. If they stay unsent, contact support.`,
        tone: 'error',
    };
}

const HAS_CHECK_TIME: readonly ReplicaCheckPhase[] = ['verified', 'repaired', 'unresolved'];

function checkedAgoOf(status: ReplicaCheckStatus, now: dayjs.Dayjs): Pick<SyncCheckLine, 'checkedAgo'> {
    return status.at && HAS_CHECK_TIME.includes(status.phase) ? { checkedAgo: `Checked ${now.to(dayjs(status.at))}.` } : {};
}

/** What Settings → "Check sync now" says for a check status. */
export function describeSyncCheck(status: ReplicaCheckStatus, now: dayjs.Dayjs = dayjs()): SyncCheckLine {
    const lines: Record<ReplicaCheckPhase, SyncCheckLine> = {
        idle: {
            text: 'This device is compared with the server automatically, about once an hour. No check has finished since the app was opened.',
            tone: 'secondary',
        },
        checking: { text: 'Checking…', tone: 'secondary' },
        verified: { text: 'Everything on this device matches the server.', tone: 'success' },
        repaired: { text: repairedSentence(status.repaired ?? 0), tone: 'success' },
        unresolved: { text: unresolvedSentence(status.repaired ?? 0), tone: 'error' },
        pending: { text: 'Some entries were still changing during the check. It runs again in a minute.', tone: 'secondary' },
        waitingForUnsent: waitingForUnsentLine(status),
        failed: { text: FAILURE_TEXT[status.reason ?? 'unreachable'], tone: 'error' },
        unsupported: { text: 'This server does not support the sync check yet.', tone: 'secondary' },
    };
    return { ...lines[status.phase], ...checkedAgoOf(status, now) };
}

/** Most in need of the user's attention first: one line stands for every account on the device. */
const PHASES_BY_ATTENTION: readonly ReplicaCheckPhase[] = [
    'checking',
    'unresolved',
    'failed',
    'waitingForUnsent',
    'pending',
    'idle',
    'unsupported',
    'repaired',
    'verified',
];

/** The status shown for a device holding several accounts: that of the account that most needs attention. */
export function overallSyncCheck(statuses: readonly ReplicaCheckStatus[]): ReplicaCheckStatus {
    const leading = PHASES_BY_ATTENTION.flatMap((phase) => statuses.filter((status) => status.phase === phase)).at(0);
    if (!leading) {
        return { phase: 'idle' };
    }
    const repaired = statuses.reduce((total, status) => total + (status.repaired ?? 0), 0);
    return { ...leading, ...(repaired > 0 ? { repaired } : {}) };
}
