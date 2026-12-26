import { describe, expect, it } from 'vitest';
import { hasSameContent } from '../lib/sameContent';

describe('hasSameContent', () => {
    it('is true for the same content with keys in another order, at any depth', () => {
        expect(hasSameContent({ a: 1, b: { c: [1, { d: 2, e: 3 }] } }, { b: { c: [1, { e: 3, d: 2 }] }, a: 1 })).toBe(true);
    });

    it.each([
        ['a changed value', { a: 1 }, { a: 2 }],
        ['an added key', { a: 1 }, { a: 1, b: 2 }],
        ['a reordered list', { a: [1, 2] }, { a: [2, 1] }],
        ['a nested change', { a: { b: 1 } }, { a: { b: 2 } }],
        ['a missing value', { a: 1 }, undefined],
    ])('is false for %s', (_case, left, right) => {
        expect(hasSameContent(left, right)).toBe(false);
    });

    it('treats a key holding undefined as absent', () => {
        expect(hasSameContent({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    });

    it('is true for two missing values', () => {
        expect(hasSameContent(undefined, undefined)).toBe(true);
    });
});
