import type { RoutineItemTemplate } from '../types/entities.js';

/** A partial template as a public-API caller sends it: a named field changes, `null` clears it, an absent one is kept. */
export type RoutineTemplatePatch = { [K in keyof RoutineItemTemplate]?: RoutineItemTemplate[K] | null };

/**
 * PATCH semantics for a routine's `template`. A template replaced wholesale silently wiped every
 * field the caller didn't resend (notes, energy, time, contexts) when an agent only meant to change
 * `peopleIds`, so the public API merges instead. Pure.
 */
export function applyRoutineTemplatePatch(template: RoutineItemTemplate, patch: RoutineTemplatePatch): RoutineItemTemplate {
    const merged: Record<string, unknown> = { ...template, ...patch };
    // fromEntries widens to a string-keyed record; the apply pipeline validates the result against the strict template schema.
    return Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== null && value !== undefined));
}

/** A template patch must be a plain object — `null`, an array or a scalar is refused rather than read as "clear everything". */
export function isRoutineTemplatePatch(value: unknown): value is RoutineTemplatePatch {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
