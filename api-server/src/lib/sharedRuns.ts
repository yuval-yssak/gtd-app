import dayjs from 'dayjs';

/** The runs of one key: at most one in progress and one waiting behind it. */
interface KeyRuns<T> {
    current?: Promise<T>;
    next?: Promise<T>;
    /** When the last run that succeeded had started: what it read is at least that fresh. */
    lastSuccessStartedMs?: number;
}

/**
 * Shares the runs of an expensive idempotent task between everyone asking for it. In-process state,
 * like `KeyedMutex`: Cloud Run runs one instance, and a cold start only costs one extra run.
 */
export class SharedRuns<T> {
    private readonly runsByKey = new Map<string, KeyRuns<T>>();

    private readonly nowMs: () => number;

    constructor(nowMs: () => number = () => dayjs().valueOf()) {
        this.nowMs = nowMs;
    }

    /**
     * A run that starts after this call. While one is in progress — it may already have read past the
     * caller's change — everyone who asks shares the single run queued behind it.
     */
    runFresh(key: string, task: () => Promise<T>): Promise<T> {
        const runs = this.runsOf(key);
        // Looked at first: between one run ending and the queued one starting, `current` is empty.
        if (runs.next) {
            return runs.next;
        }
        if (!runs.current) {
            return this.start(runs, task);
        }
        runs.next = runs.current.then(
            () => this.startNext(runs, task),
            () => this.startNext(runs, task),
        );
        return runs.next;
    }

    /** For periodic callers: joins a run in progress, and resolves undefined when one succeeded within `minGapMs`. */
    async runIfDue(key: string, task: () => Promise<T>, minGapMs: number): Promise<T | undefined> {
        const runs = this.runsOf(key);
        const underway = runs.current ?? runs.next;
        if (underway) {
            return underway;
        }
        const isRecent = runs.lastSuccessStartedMs !== undefined && this.nowMs() - runs.lastSuccessStartedMs < minGapMs;
        return isRecent ? undefined : this.start(runs, task);
    }

    private runsOf(key: string): KeyRuns<T> {
        const existing = this.runsByKey.get(key);
        if (existing) {
            return existing;
        }
        const created: KeyRuns<T> = {};
        this.runsByKey.set(key, created);
        return created;
    }

    private startNext(runs: KeyRuns<T>, task: () => Promise<T>): Promise<T> {
        delete runs.next;
        return this.start(runs, task);
    }

    private start(runs: KeyRuns<T>, task: () => Promise<T>): Promise<T> {
        const startedMs = this.nowMs();
        // Cleared inside the run's own promise, so a waiter chained on it always finds the slot free.
        const run = task().then(
            (result) => {
                runs.lastSuccessStartedMs = startedMs;
                delete runs.current;
                return result;
            },
            (err: unknown) => {
                delete runs.current;
                throw err;
            },
        );
        runs.current = run;
        return run;
    }
}
