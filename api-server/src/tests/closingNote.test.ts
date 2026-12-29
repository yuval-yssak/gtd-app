import { describe, expect, it } from 'vitest';
import { parseClosingNote, withClosingNote } from '../lib/closingNote.js';

describe('parseClosingNote', () => {
    it.each([[null], [{}], [{ closingNote: null }], [[]]])('reads %j as no note, so a bodyless call keeps working', (body) => {
        expect(parseClosingNote(body)).toEqual({ ok: true, value: null });
    });

    it('trims the text', () => {
        expect(parseClosingNote({ closingNote: '  Paid online. ' })).toEqual({ ok: true, value: 'Paid online.' });
    });

    it.each([[''], ['   '], [42], [{}]])('refuses %j', (closingNote) => {
        expect(parseClosingNote({ closingNote })).toMatchObject({ ok: false, code: 'invalid_closing_note' });
    });

    it.each(['Closed (2026-01-02): Paid online.', '**Closed (2026-01-02):** Paid online.', '**Closed (2026-01-02)**: Paid online.'])(
        'drops a heading the caller wrote itself, so it is not doubled: %s',
        (closingNote) => {
            expect(parseClosingNote({ closingNote })).toEqual({ ok: true, value: 'Paid online.' });
        },
    );

    it.each(['Closed (superseded): moved to the new item', 'Closed (lost) deal with Acme', 'Closed (won)', 'Closed (2026-01-02) and paid'])(
        'keeps text that merely starts like the heading: %s',
        (closingNote) => {
            expect(parseClosingNote({ closingNote })).toEqual({ ok: true, value: closingNote });
        },
    );

    it('refuses a note that is only the heading', () => {
        expect(parseClosingNote({ closingNote: 'Closed (2026-01-02):' })).toMatchObject({ ok: false });
    });
});

describe('withClosingNote', () => {
    it('puts the dated section above the existing notes and keeps them verbatim', () => {
        expect(withClosingNote('**Outcome:** paid\n\n1. Pay', { text: 'Paid online.', date: '2026-12-29' })).toBe(
            '**Closed (2026-12-29):** Paid online.\n\n**Outcome:** paid\n\n1. Pay',
        );
    });

    it.each([undefined, '', '  '])('is the whole body when there were no notes (%j)', (notes) => {
        expect(withClosingNote(notes, { text: 'Paid online.', date: '2026-12-29' })).toBe('**Closed (2026-12-29):** Paid online.');
    });
});
