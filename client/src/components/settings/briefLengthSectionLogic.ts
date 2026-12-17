import { BriefPreferencesApiError } from '../../api/briefPreferencesApi';
import type { RadioOption } from '../../designSystem';
import type { BriefLength } from '../../lib/briefLength';

/** Shortest first. The descriptions say what each length holds — the server asks the model for a target, not a hard cap. */
export const BRIEF_LENGTH_OPTIONS: readonly RadioOption<BriefLength>[] = [
    { value: 'short', label: 'Short', description: 'A headline of a few words', 'data-testid': 'briefLength-short' },
    { value: 'standard', label: 'Standard', description: 'One sentence', 'data-testid': 'briefLength-standard' },
    { value: 'detailed', label: 'Detailed', description: 'Up to two sentences', 'data-testid': 'briefLength-detailed' },
];

export const BRIEF_LENGTH_LOAD_ERROR = "Couldn't load your brief length.";
export const BRIEF_LENGTH_SAVE_ERROR = "Couldn't save your brief length. Try again.";

/** Status 0 is a request that never got an answer (offline, timeout). */
function isUnreachable(err: unknown): boolean {
    return err instanceof BriefPreferencesApiError && err.status === 0;
}

export function describeBriefLengthLoadError(err: unknown): string {
    return isUnreachable(err) ? "Couldn't reach Done's server to load your brief length." : BRIEF_LENGTH_LOAD_ERROR;
}

export function describeBriefLengthSaveError(err: unknown): string {
    return isUnreachable(err) ? "Couldn't reach Done's server, so your brief length wasn't saved." : BRIEF_LENGTH_SAVE_ERROR;
}

/** The default lives on the server (it follows the account across devices), so it cannot change offline, and one save runs at a time. */
export function isBriefLengthLocked({ isOnline, isPending }: { isOnline: boolean; isPending: boolean }): boolean {
    return !isOnline || isPending;
}

/** The preset to save when the user picks `next`; `null` while the first read is pending or when it is already the choice. */
export function choiceToSave(current: BriefLength | null, next: BriefLength): BriefLength | null {
    return current === null || next === current ? null : next;
}

interface DisplayedLengthInput {
    /** The server's answer for this visit, or null until it arrives. */
    loaded: BriefLength | null;
    /** This device's cached copy of the default. */
    cached: BriefLength;
    isOnline: boolean;
}

/**
 * The radio's value. Online it waits for the server (the cache may be stale and a flash of the
 * wrong choice would invite a wrong click); offline the cached default is the best answer there
 * is, shown read-only because the choice is locked without a connection.
 */
export function displayedBriefLength({ loaded, cached, isOnline }: DisplayedLengthInput): BriefLength | null {
    if (loaded !== null) {
        return loaded;
    }
    return isOnline ? null : cached;
}

interface LoadVerdictInput {
    isMounted: boolean;
    /** The account the read was issued for, and the one showing now. */
    forAccountId: string | undefined;
    currentAccountId: string | undefined;
    /** How many saves had started when the read began, and how many have by now. */
    savesAtStart: number;
    savesNow: number;
}

/**
 * Whether a read's answer may be shown. A read that began before a save (the reconnect re-read
 * racing a click) carries the OLD default: adopting it would put the radio back — and cache the
 * old value for every page — while the server holds the new choice.
 */
export function shouldAdoptLoad({ isMounted, forAccountId, currentAccountId, savesAtStart, savesNow }: LoadVerdictInput): boolean {
    return isMounted && forAccountId === currentAccountId && savesAtStart === savesNow;
}
