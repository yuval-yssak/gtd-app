/**
 * Render-free coverage for the SyncIssuesPanel row presentation (`syncIssueRowLogic.ts`) — same
 * pattern as `calendarRowMeta.test.ts`. No jsdom: the helper is pure, so every display edge case
 * (missing title, whitespace title, retryable detail gate, timestamp fallbacks) is a plain assert.
 */
import { describe, expect, it } from 'vitest';
import type { SyncIssue } from '../api/syncApi';
import { collapseRepeatedPushes, syncIssueRowText } from '../components/syncIssueRowLogic';
import type { EntityType } from '../types/MyDB';

function makeIssue(overrides: Partial<SyncIssue> = {}): SyncIssue {
    return {
        _id: 'op-1',
        ts: '2026-08-15T14:48:20.621Z',
        opType: 'update',
        entityType: 'item',
        entityId: 'item-1',
        failureReason: 'entity_missing',
        retryable: false,
        ...overrides,
    };
}

describe('syncIssueRowText — title', () => {
    it('quotes the entity title when present', () => {
        expect(syncIssueRowText(makeIssue({ entityTitle: 'Best Invest breakdown' })).title).toBe('“Best Invest breakdown”');
    });

    it('falls back to the entity-type label when the server could not resolve a title', () => {
        expect(syncIssueRowText(makeIssue({ entityType: 'item' })).title).toBe('Item');
        expect(syncIssueRowText(makeIssue({ entityType: 'workContext' })).title).toBe('Work context');
    });

    it('treats a whitespace-only title as missing', () => {
        expect(syncIssueRowText(makeIssue({ entityTitle: '   ' })).title).toBe('Item');
    });

    it('renders an unknown (forward-compat) entity type as its raw value', () => {
        // Cast is deliberate: simulates a server that added an entity type this build predates.
        const futureType = 'gizmo' as EntityType;
        expect(syncIssueRowText(makeIssue({ entityType: futureType })).title).toBe('gizmo');
    });
});

describe('syncIssueRowText — reason', () => {
    it('combines the op verb with the failure label', () => {
        const { reason } = syncIssueRowText(makeIssue({ opType: 'rsvp', failureReason: 'scope_missing' }));
        expect(reason).toBe('RSVP failed — Google needs additional permissions to complete this change.');
    });

    it('explains an entity_conflict quarantine (a second item linked to an event another row owns) and points at the owner', () => {
        const { reason, showDetail } = syncIssueRowText(makeIssue({ failureReason: 'entity_conflict', failureDetail: 'raw server detail' }));
        expect(reason).toBe(
            'Update failed — Another item or routine is already linked to this calendar event, so the change was not applied — edit that one instead.',
        );
        // Dismiss-only rows hide the raw server detail; the label already says what to do.
        expect(showDetail).toBe(false);
    });

    it('reads sensibly for a routine row too — routines share the calendarEventId unique index and reach the same quarantine', () => {
        const { title, reason } = syncIssueRowText(makeIssue({ entityType: 'routine', failureReason: 'entity_conflict' }));
        expect(title).toBe('Routine');
        expect(reason).toContain('Another item or routine is already linked');
    });
});

describe('syncIssueRowText — meta timestamp', () => {
    it('prefers failedTs over ts (ts mutates on retry)', () => {
        const { meta } = syncIssueRowText(makeIssue({ ts: '2026-08-15T20:00:00.000Z', failedTs: '2026-08-14T10:30:00.000Z' }));
        expect(meta).toContain('Aug 14');
        expect(meta).not.toContain('Aug 15');
    });

    it('falls back to ts on legacy rows without failedTs', () => {
        expect(syncIssueRowText(makeIssue()).meta).toContain('Aug 15');
    });

    it("degrades to 'unknown time' on an unparseable timestamp instead of rendering Invalid Date", () => {
        expect(syncIssueRowText(makeIssue({ ts: 'garbage' })).meta).toBe('Item · unknown time');
    });
});

describe('syncIssueRowText — detail gate', () => {
    const detail = 'Google Calendar API: insufficient scope';

    it('shows the raw server detail only for retryable failures', () => {
        expect(syncIssueRowText(makeIssue({ retryable: true, failureDetail: detail })).showDetail).toBe(true);
        expect(syncIssueRowText(makeIssue({ retryable: false, failureDetail: detail })).showDetail).toBe(false);
        expect(syncIssueRowText(makeIssue({ retryable: true })).showDetail).toBe(false); // no detail to show
    });
});

describe('collapseRepeatedPushes — one push the server received twice is one row', () => {
    const SNAPSHOT_TS = '2026-08-15T14:00:00.000Z';
    const pushedTwice = (id: string, overrides: Partial<SyncIssue> = {}) => makeIssue({ _id: id, snapshotUpdatedTs: SNAPSHOT_TS, ...overrides });
    const opIdsPerRow = (issues: SyncIssue[]) => collapseRepeatedPushes(issues).map((row) => row.opIds);

    it('folds ops that share entity, op type, reason and snapshot updatedTs, keeping the first as the row shown', () => {
        const rows = collapseRepeatedPushes([pushedTwice('op-1'), pushedTwice('op-2'), pushedTwice('op-3')]);

        expect(rows).toEqual([{ issue: pushedTwice('op-1'), opIds: ['op-1', 'op-2', 'op-3'] }]);
    });

    it('keeps the order of the rows as the server sent them', () => {
        const other = makeIssue({ _id: 'op-x', entityId: 'item-2' });

        expect(opIdsPerRow([pushedTwice('op-1'), other, pushedTwice('op-2')])).toEqual([['op-1', 'op-2'], ['op-x']]);
    });

    it.each([
        ['entity', { entityId: 'item-2' }],
        ['entity type', { entityType: 'routine' }],
        ['op type', { opType: 'create' }],
        ['reason', { failureReason: 'entity_conflict' }],
        ['snapshot updatedTs', { snapshotUpdatedTs: '2026-08-15T15:00:00.000Z' }],
    ] satisfies [string, Partial<SyncIssue>][])('keeps ops apart that differ in %s', (_what, difference) => {
        expect(opIdsPerRow([pushedTwice('op-1'), pushedTwice('op-2', difference)])).toEqual([['op-1'], ['op-2']]);
    });

    it('never folds ops whose snapshot time is unknown: two RSVPs or deletes are two actions, and an older server does not say', () => {
        const rsvp = (id: string) => makeIssue({ _id: id, opType: 'rsvp' });

        expect(opIdsPerRow([rsvp('op-1'), rsvp('op-2')])).toEqual([['op-1'], ['op-2']]);
    });
});
