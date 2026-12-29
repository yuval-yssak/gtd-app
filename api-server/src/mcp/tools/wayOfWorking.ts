// COPIED from mcp-server/src/tools/wayOfWorking.ts — source of truth. Keep in sync (see mcpToolParity.test.ts).
/**
 * Done's opinionated way of working, for every user of the MCP. An assistant should need no skill or
 * personal instructions to follow it, so each rule is stated where it is read before the write it
 * governs: whole-system rules here (they open the server instructions), field rules on the fields
 * below, action rules in the tool descriptions. Clients load tools on demand and cut long text off at
 * the end — keep the key rule first and the text short (`wayOfWorking.test.ts` pins both).
 */
export const WAY_OF_WORKING = [
    "Done is the user's trusted system: the single, private place for every commitment — next actions, waiting-fors,",
    'calendar, tickler, someday/maybe, routines. It works only when nothing is left in their head or in a chat.',
    '"Done" is the app\'s name. "Done item …", "done task …", "gtd …" and "in Done" mean: open that item and do the work',
    'its notes describe. Complete or trash only when the wording is plainly about finishing ("mark it done", "I finished',
    'X"); if ambiguous, ask.',
    'Capture as you go: the moment a commitment, promise, follow-up, deadline or undecided finding comes up, write it to',
    'Done; never hold a list for the end of the chat. If work stops midway, save its current state in the item. When the',
    'user promises someone something, offer an item for it.',
    'Search before creating (done_list_items by topic `q` or `personId`) and update the existing item, not a near-duplicate.',
    'Clarify now when you have the context: create the finished item. The inbox is only for what cannot be clarified',
    'without the user; title it "Decide: …" when a decision is open.',
    'When a chat touches a topic or person, check its waiting-fors and tell the user about an overdue one.',
    'Citing: in text, cite an item by its title as a link to its `url`, never by a shortened id; in voice, say the title',
    'and never read out an id or link. Never put a Done link outside Done (messages, email, shared docs): others cannot',
    'open it, so restate the point instead.',
].join(' ');

/**
 * What each clarifying field means. Shared by done_capture and done_update_item, so an item follows
 * the same rules whichever tool writes it.
 */
export const FIELD_RULES = {
    status:
        'The list the item belongs to. `calendar` is for things with a real date or time; to block time for a must-do ' +
        'in the next day or two, propose it, and do it only if the user agrees.',
    workContextIds:
        'Work-context ids (from done_list_work_contexts) the item needs — the condition under which it can be done. ' +
        'Every nextAction should carry one (usually exactly one).',
    peopleIds: 'Ids (from done_list_people) of the people the item involves.',
    waitingForPersonId: 'Person the waitingFor item is blocked on.',
    energy: 'low = doable when tired or unfocused, medium = in between, high = needs full concentration. Every nextAction should carry one.',
    time: 'Estimated duration in minutes. Every nextAction should carry one.',
    urgent: 'Only when it truly is. A flag, not the priority: that is the `expectedBy` day, then the manual order.',
    expectedBy:
        'YYYY-MM-DD or ISO datetime. On a nextAction: only a real external deadline or a date the user asked for, never a ' +
        'reminder ("not before" is `ignoreBefore`). Every waitingFor should carry one: the day to nudge. Also allowed on somedayMaybe.',
    ignoreBefore:
        'YYYY-MM-DD. Tickler, for "not before": hides the item until this date. Waiting-fors stay visible, so set it on one ' +
        "only when the result truly can't arrive earlier — e.g. a request in a scheduled message: ignoreBefore = the send " +
        'date, expectedBy = a working day or two after. Also allowed on nextAction and somedayMaybe.',
    timeStart: 'Floating ISO datetime, or YYYY-MM-DD when allDay. Calendar items only.',
    timeEnd: 'Floating ISO datetime, or YYYY-MM-DD (exclusive: the day after the last day) when allDay. Calendar items only.',
    allDay:
        'Calendar items only. true = all-day event: date-only timeStart/timeEnd, timeEnd exclusive (a one-day event on 27 Nov ' +
        'is "2027-11-27" to "2027-11-28"). Never fake one as 00:00–24:00.',
} as const;

/** Leads the `notes` description on items: a later session often starts from an item alone. */
export const ITEM_NOTES_RULE =
    'A prompt for the next agent, who has no memory of this chat. Outcome first, with links; state at hand-off (date) with ' +
    'exact references; numbered next steps; waiting on / open questions. For a call or visit: address, hours the phone is ' +
    'answered, what to bring. Rewrite to the current state instead of appending a log, but keep text the user wrote. No ' +
    'secrets or tokens. On an item synced with Google Calendar the notes are also the event description, which guests can read.';

/** Shared by done_complete_item and done_trash_item. */
export const CLOSING_NOTE_RULE =
    'Send a `closingNote` with it: a closed item is the record the user checks later. Skip it only for routine items ' +
    '(readings, vitamins) where nothing unusual happened.';

export const CLOSING_NOTE_DESCRIPTION =
    "One or two lines: how it ended (done, superseded, cancelled, moved), why if it wasn't simply done, and where the result " +
    'lives (sent message, doc, follow-up item) as Markdown links. The server puts it on top of the notes under a dated ' +
    '"Closed" heading and keeps the notes below, so send the text only. On an item synced with Google Calendar it also ' +
    'lands in the event description, which guests can read: no Done links or private remarks there.';
