import type { ReviewStageId } from './reviewFlowState';

/** What `?stage` holds: a stage, or nothing (no review stage on screen). */
export type UrlStage = ReviewStageId | undefined;

/**
 * The review writes its stage into `?stage` and follows `?stage` when the user moves it (back,
 * forward, a hand-edited link). The router commits a navigation some renders after it was asked
 * for, so the URL goes on naming the stage the review just left, and then shows — one commit at a
 * time — stages the review has already moved past. None of that is the user. Following it undid
 * stage jumps: two quick presses of "next stage" moved one stage.
 *
 * `seen` is the URL as last observed; `awaited` the stages this page asked for and has not seen yet.
 */
export interface StageUrlMirror {
    seen: UrlStage;
    awaited: ReadonlyArray<UrlStage>;
}

export const stageUrlMirrorAt = (seen: UrlStage): StageUrlMirror => ({ seen, awaited: [] });

/** Where the URL will stand once every navigation asked for has landed. */
function urlStageHeadedFor({ seen, awaited }: StageUrlMirror): UrlStage {
    // Not `at(-1) ?? seen`: `undefined` is a stage value here (no `?stage`), and can be the one awaited.
    return awaited.length === 0 ? seen : awaited.at(-1);
}

/** The review moved to `stage`: whether the URL must be asked to follow, and the mirror after asking. */
export function requestUrlStage(mirror: StageUrlMirror, stage: UrlStage) {
    if (urlStageHeadedFor(mirror) === stage) {
        return { shouldNavigate: false, mirror };
    }
    return { shouldNavigate: true, mirror: { ...mirror, awaited: [...mirror.awaited, stage] } };
}

/**
 * The URL as a render sees it. `isUserMove` only when it changed to a stage this page did not ask
 * for. The router may drop a navigation that a later one replaced, so seeing an awaited stage
 * settles every one asked before it, and seeing the last one settles them all — also when the URL
 * never moved (a jump away and back before either landed).
 */
export function observeUrlStage(mirror: StageUrlMirror, urlStage: UrlStage) {
    const position = mirror.awaited.lastIndexOf(urlStage);
    if (position !== -1) {
        return { isUserMove: false, mirror: { seen: urlStage, awaited: mirror.awaited.slice(position + 1) } };
    }
    if (urlStage === mirror.seen) {
        return { isUserMove: false, mirror };
    }
    // The user's move wins over what was still on its way: a later landing of one of this page's
    // own navigations then reads as a move too, and the review follows it — URL and review agree.
    return { isUserMove: true, mirror: stageUrlMirrorAt(urlStage) };
}
