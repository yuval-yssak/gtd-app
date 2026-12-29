/**
 * The closing note an assistant sends with complete / trash: how the item ended and where the result
 * lives. Written in the same op as the status change, so an item can never be closed with its note lost.
 */

type ClosingNoteParse = { ok: true; value: string | null } | { ok: false; code: 'invalid_closing_note'; message: string };

// Assistants know the stored format and sometimes send the heading along; the server's own date wins.
const OWN_HEADING = /^\**closed \(\d{4}-\d{2}-\d{2}\)(?::\**|\**:)\s*/i;

function closingNoteFieldOf(body: unknown): unknown {
    return typeof body === 'object' && body !== null && 'closingNote' in body ? body.closingNote : null;
}

/** Reads `closingNote` off a request body. No body, or no such field, means no note. Pure. */
export function parseClosingNote(body: unknown): ClosingNoteParse {
    const raw = closingNoteFieldOf(body);
    if (raw === null || raw === undefined) {
        return { ok: true, value: null };
    }
    const text = typeof raw === 'string' ? raw.trim().replace(OWN_HEADING, '') : '';
    if (text === '') {
        return { ok: false, code: 'invalid_closing_note', message: 'closingNote must be a non-empty string when provided' };
    }
    return { ok: true, value: text };
}

/** The notes with a dated "Closed" section on top; the existing notes stay below it, untouched. Pure. */
export function withClosingNote(notes: string | undefined, closing: { text: string; date: string }): string {
    const section = `**Closed (${closing.date}):** ${closing.text}`;
    return notes?.trim() ? `${section}\n\n${notes}` : section;
}
