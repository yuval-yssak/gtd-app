/** The brief length presets, shortest first (Settings → Weekly review). Mirrors `BRIEF_LENGTHS` on the server. */
export const BRIEF_LENGTHS = ['short', 'standard', 'detailed'] as const;

export type BriefLength = (typeof BRIEF_LENGTHS)[number];
