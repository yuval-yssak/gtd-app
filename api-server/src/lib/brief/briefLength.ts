import { BRIEF_LENGTHS, type BriefLength, type ItemBriefInterface } from '../../types/entities.js';

/**
 * The user's brief length preset (Settings → Weekly review). A preset, not a word count: the model
 * treats length as a target and overshoots, so a number would promise a precision it cannot keep.
 *
 * Length is deliberately NOT part of `briefSourceHash`. Folding it in would hide every brief the
 * moment the preset changed (the client gates display on the hash) and mislabel pinned briefs as
 * stale. Instead each model row records the length it was written under, the sweep regenerates
 * the ones that differ, and the old text stays on screen until its replacement lands.
 */
export const DEFAULT_BRIEF_LENGTH: BriefLength = 'standard';

/**
 * Soft character targets — the prompt asks, nothing truncates (`fitBriefText`). `standard` is the
 * 160 every brief was written to before the preset existed; moving it would not regenerate those
 * rows, only make new ones inconsistent with them.
 */
export const BRIEF_LENGTH_TARGET_CHARS: Record<BriefLength, number> = { short: 80, standard: 160, detailed: 280 };

/** What each preset adds to the bare character target. */
const LENGTH_GUIDANCE: Record<BriefLength, string> = {
    short: ' — a headline that names the commitment and nothing else',
    standard: '',
    detailed: '; a second sentence is allowed at this length when the notes need it',
};

export function parseBriefLength(value: unknown): BriefLength | null {
    return BRIEF_LENGTHS.find((length) => length === value) ?? null;
}

/**
 * The length a stored row — a brief, or the batch request that will become one — was stamped
 * with; an unstamped row is `standard`.
 */
export function stampedBriefLength(row: Pick<ItemBriefInterface, 'length'>): BriefLength {
    return row.length ?? DEFAULT_BRIEF_LENGTH;
}

/** The `length` field to persist: nothing for `standard`, so default rows keep their old shape. */
export function briefLengthStamp(length: BriefLength): Pick<ItemBriefInterface, 'length'> {
    return length === DEFAULT_BRIEF_LENGTH ? {} : { length };
}

/**
 * True for a model-written brief whose text was produced under a different preset than `wanted`.
 * A row without text (the model declined, or the notes were too short) has no length to be wrong,
 * and an authored brief is the user's own wording.
 */
export function isWrittenAtAnotherLength(brief: Pick<ItemBriefInterface, 'origin' | 'text' | 'length'>, wanted: BriefLength): boolean {
    return brief.origin === 'model' && brief.text !== null && stampedBriefLength(brief) !== wanted;
}

/** The body of the prompt's `<length>` tag for one preset. */
export function briefLengthInstruction(length: BriefLength): string {
    return `at most ${BRIEF_LENGTH_TARGET_CHARS[length]} characters${LENGTH_GUIDANCE[length]}`;
}
