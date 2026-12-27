import { describe, expect, it } from 'vitest';
import { observeUrlStage, requestUrlStage, type StageUrlMirror, stageUrlMirrorAt, type UrlStage } from '../components/weeklyReview/stageUrlMirror';

/** Asks the URL to follow each stage in turn, as the review jumps through them before any navigation lands. */
function afterJumpsTo(mirror: StageUrlMirror, stages: UrlStage[]) {
    return stages.reduce((current, stage) => requestUrlStage(current, stage).mirror, mirror);
}

/** Feeds the URL values successive renders see; returns the mirror and which of them read as the user's move. */
function afterSeeing(mirror: StageUrlMirror, urlStages: UrlStage[]) {
    return urlStages.reduce(
        (state, urlStage) => {
            const observed = observeUrlStage(state.mirror, urlStage);
            return { mirror: observed.mirror, userMoves: observed.isUserMove ? [...state.userMoves, urlStage] : state.userMoves };
        },
        { mirror, userMoves: [] as UrlStage[] },
    );
}

describe('the review stage mirrored into the URL', () => {
    it('asks the URL to follow a jump, and not when the URL is already there', () => {
        const atCalendar = stageUrlMirrorAt('calendar');

        expect(requestUrlStage(atCalendar, 'waitingFor').shouldNavigate).toBe(true);
        expect(requestUrlStage(atCalendar, 'calendar')).toEqual({ shouldNavigate: false, mirror: atCalendar });
    });

    it('a URL that still names the stage just left is not the user going back', () => {
        const jumped = afterJumpsTo(stageUrlMirrorAt('calendar'), ['waitingFor']);

        expect(afterSeeing(jumped, ['calendar', 'calendar']).userMoves).toEqual([]);
    });

    it('two jumps before either navigation lands: neither landing is the user', () => {
        const jumped = afterJumpsTo(stageUrlMirrorAt('calendar'), ['waitingFor', 'nextActions']);

        const { mirror, userMoves } = afterSeeing(jumped, ['calendar', 'waitingFor', 'nextActions']);

        expect(userMoves).toEqual([]);
        expect(mirror).toEqual(stageUrlMirrorAt('nextActions'));
    });

    it('the router dropping the first navigation for the second settles both', () => {
        const jumped = afterJumpsTo(stageUrlMirrorAt('calendar'), ['waitingFor', 'nextActions']);

        expect(afterSeeing(jumped, ['nextActions']).mirror).toEqual(stageUrlMirrorAt('nextActions'));
    });

    it('a jump is compared with where the URL is headed, not with where it still is', () => {
        const jumped = afterJumpsTo(stageUrlMirrorAt('calendar'), ['waitingFor']);

        // Back to Calendar before the first navigation landed: the URL still says Calendar, and
        // would end on Waiting For unless it is asked again.
        expect(requestUrlStage(jumped, 'calendar').shouldNavigate).toBe(true);
        expect(requestUrlStage(jumped, 'waitingFor').shouldNavigate).toBe(false);
    });

    it('away and back before anything landed, and the URL never moves: nothing stays awaited', () => {
        const jumped = afterJumpsTo(stageUrlMirrorAt('calendar'), ['waitingFor', 'calendar']);

        const { mirror, userMoves } = afterSeeing(jumped, ['calendar']);

        expect(userMoves).toEqual([]);
        expect(mirror).toEqual(stageUrlMirrorAt('calendar'));
        // So a later Back to Waiting For is the user's, not an echo.
        expect(observeUrlStage(mirror, 'waitingFor').isUserMove).toBe(true);
    });

    // Forward, on, and back again before anything landed: the stage awaited first is awaited again
    // last, and it is where the review is. The URL showing it means the URL has caught up — the
    // router may have dropped the two navigations before — so nothing is awaited any more, and the
    // user's next move, even to a stage this page asked for a moment ago, is theirs.
    it('a stage awaited twice: seeing it settles everything asked, up to its last asking', () => {
        const jumped = afterJumpsTo(stageUrlMirrorAt('calendar'), ['waitingFor', 'nextActions', 'waitingFor']);

        const { mirror, userMoves } = afterSeeing(jumped, ['waitingFor']);

        expect(userMoves).toEqual([]);
        expect(mirror).toEqual(stageUrlMirrorAt('waitingFor'));
        expect(afterSeeing(mirror, ['nextActions']).userMoves).toEqual(['nextActions']);
    });

    // "No stage" is a value the URL can be headed for, not the absence of one.
    it('headed for no stage: a jump back to the stage still in the URL must be asked for', () => {
        const leaving = afterJumpsTo(stageUrlMirrorAt('finalSweep'), [undefined]);

        expect(requestUrlStage(leaving, 'finalSweep').shouldNavigate).toBe(true);
        expect(requestUrlStage(leaving, undefined).shouldNavigate).toBe(false);
    });

    it('a stage nobody asked for is the user: back, forward or an edited link', () => {
        expect(observeUrlStage(stageUrlMirrorAt('calendar'), 'tickler')).toEqual({ isUserMove: true, mirror: stageUrlMirrorAt('tickler') });
    });

    it('the stage leaving the URL (review over) is awaited like any other', () => {
        const finished = afterJumpsTo(stageUrlMirrorAt('finalSweep'), [undefined]);

        expect(afterSeeing(finished, ['finalSweep', undefined])).toEqual({ mirror: stageUrlMirrorAt(undefined), userMoves: [] });
    });

    it('the user moving while a navigation is on its way wins, and the late landing is followed', () => {
        const jumped = afterJumpsTo(stageUrlMirrorAt('calendar'), ['waitingFor']);

        const { mirror, userMoves } = afterSeeing(jumped, ['clarify', 'waitingFor']);

        expect(userMoves).toEqual(['clarify', 'waitingFor']);
        expect(mirror).toEqual(stageUrlMirrorAt('waitingFor'));
    });
});
