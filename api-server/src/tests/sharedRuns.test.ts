import { describe, expect, it, vi } from 'vitest';
import { SharedRuns } from '../lib/sharedRuns.js';

/** A task whose runs the test finishes by hand. */
function controllableTask() {
    const finishers: Array<{ resolve: (value: string) => void; reject: (err: Error) => void }> = [];
    const task = vi.fn(() => new Promise<string>((resolve, reject) => finishers.push({ resolve, reject })));
    const finish = (index: number) => {
        const finisher = finishers[index];
        if (!finisher) {
            throw new Error(`run ${index} has not started`);
        }
        return finisher;
    };
    return { task, finish };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('SharedRuns.runFresh', () => {
    it('serves every request made during a run with one run that starts after it', async () => {
        const runs = new SharedRuns<string>();
        const { task, finish } = controllableTask();

        const first = runs.runFresh('cal', task);
        const waiting = [runs.runFresh('cal', task), runs.runFresh('cal', task), runs.runFresh('cal', task)];
        finish(0).resolve('first');
        await first;
        await settle();
        finish(1).resolve('second');

        expect(await Promise.all(waiting)).toEqual(['second', 'second', 'second']);
        expect(task).toHaveBeenCalledTimes(2);
    });

    it('starts the waiting run even when the one before it failed', async () => {
        const runs = new SharedRuns<string>();
        const { task, finish } = controllableTask();

        const first = runs.runFresh('cal', task);
        const waiting = runs.runFresh('cal', task);
        finish(0).reject(new Error('google is down'));
        await expect(first).rejects.toThrow('google is down');
        await settle();
        finish(1).resolve('second');

        expect(await waiting).toBe('second');
    });

    it('runs different keys side by side', () => {
        const runs = new SharedRuns<string>();
        const { task } = controllableTask();

        void runs.runFresh('cal-a', task);
        void runs.runFresh('cal-b', task);

        expect(task).toHaveBeenCalledTimes(2);
    });
});

describe('SharedRuns.runIfDue', () => {
    const MINUTE = 60_000;

    it('joins the run in progress instead of queueing another', async () => {
        const runs = new SharedRuns<string>();
        const { task, finish } = controllableTask();

        const first = runs.runFresh('cal', task);
        const joined = runs.runIfDue('cal', task, 5 * MINUTE);
        finish(0).resolve('first');

        expect(await joined).toBe('first');
        await first;
        expect(task).toHaveBeenCalledTimes(1);
    });

    it('skips while the last successful run is recent, and runs again once it is not', async () => {
        const clock = { now: 0 };
        const runs = new SharedRuns<string>(() => clock.now);
        const task = vi.fn(async () => 'ran');

        expect(await runs.runIfDue('cal', task, 5 * MINUTE)).toBe('ran');
        clock.now = 4 * MINUTE;
        expect(await runs.runIfDue('cal', task, 5 * MINUTE)).toBeUndefined();
        clock.now = 5 * MINUTE;
        expect(await runs.runIfDue('cal', task, 5 * MINUTE)).toBe('ran');
    });

    it('does not count a failed run as recent', async () => {
        const runs = new SharedRuns<string>(() => 0);
        await expect(runs.runIfDue('cal', () => Promise.reject(new Error('down')), MINUTE)).rejects.toThrow('down');

        expect(await runs.runIfDue('cal', async () => 'ran', MINUTE)).toBe('ran');
    });

    it('never holds back a request for a fresh run', async () => {
        const runs = new SharedRuns<string>(() => 0);
        const task = vi.fn(async () => 'ran');
        await runs.runIfDue('cal', task, MINUTE);

        await runs.runFresh('cal', task);

        expect(task).toHaveBeenCalledTimes(2);
    });
});
