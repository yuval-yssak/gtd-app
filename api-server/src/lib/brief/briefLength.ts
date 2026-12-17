import { BRIEF_LENGTHS, type BriefLength, type ItemBriefInterface } from '../../types/entities.js';

/**
 * The brief length presets are a DISPLAY choice: every model brief is written at all three
 * (`briefPrompt.ts`), and the account default (Settings → Briefs) only picks which one the app
 * shows. Changing it rewrites nothing.
 */
export const DEFAULT_BRIEF_LENGTH: BriefLength = 'standard';

export function parseBriefLength(value: unknown): BriefLength | null {
    return BRIEF_LENGTHS.find((length) => length === value) ?? null;
}

/**
 * True for a model-written brief from before all three lengths were generated: it has text but no
 * short/detailed renderings, so the length switch would show the same text at every setting. A row
 * without text (declined or skipped) has no lengths to miss, and an authored brief is the user's
 * own single wording.
 */
export function lacksBriefVariants(brief: Pick<ItemBriefInterface, 'origin' | 'text' | 'variants'>): boolean {
    return brief.origin === 'model' && brief.text !== null && brief.variants === undefined;
}
