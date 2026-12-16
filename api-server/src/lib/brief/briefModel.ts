import Anthropic from '@anthropic-ai/sdk';
import type { BriefLength } from '../../types/entities.js';
import { classifyAgentError } from '../claude/agentError.js';
import { getAnthropicClient } from '../claude/anthropicClient.js';
import { DEFAULT_BRIEF_LENGTH } from './briefLength.js';
import { type BriefSourceItem, buildBriefRequest } from './briefPrompt.js';

export interface GeneratedBrief {
    /** The one-line brief, or `null` when the model judged the title already says it all. */
    text: string | null;
    /** Model id that produced it (`'fake'` under the test seam). */
    model: string;
    /** The length preset the text was asked for — stamped onto the stored row. */
    length: BriefLength;
}

export type BriefGenerationErrorCode = 'refusal' | 'malformed_output';

/** The model answered but not with a usable brief (refused, or emitted something we cannot parse). */
export class BriefGenerationError extends Error {
    readonly code: BriefGenerationErrorCode;
    constructor(code: BriefGenerationErrorCode, message: string) {
        super(message);
        this.name = 'BriefGenerationError';
        this.code = code;
    }
}

const FAKE_MODEL = 'fake';
const FAKE_FIRST_SENTENCE_MAX_CHARS = 150;

/** Text up to the first sentence terminator or newline, trimmed and capped; `null` for empty notes. */
function firstSentence(notes: string | undefined): string | null {
    const trimmed = (notes ?? '').trim();
    if (trimmed.length === 0) {
        return null;
    }
    const [head = ''] = trimmed.split(/[.!?\n]/, 1);
    return head.trim().slice(0, FAKE_FIRST_SENTENCE_MAX_CHARS);
}

/** `[fake]` for the default; any other preset is named, so a spec can see which one wrote the brief. */
function fakeTag(length: BriefLength): string {
    return length === DEFAULT_BRIEF_LENGTH ? '[fake]' : `[fake ${length}]`;
}

/** Deterministic stand-in for e2e (`BRIEF_FAKE_MODEL=1`); production refuses to boot with the flag set (config.ts). */
function fakeBrief(item: BriefSourceItem, length: BriefLength): GeneratedBrief {
    const sentence = firstSentence(item.notes);
    return { text: sentence === null ? null : `${fakeTag(length)} ${sentence}`, model: FAKE_MODEL, length };
}

/**
 * Normalizes what the model returned: trims, and collapses empty-after-trim to `null` (same
 * meaning as the model's explicit null).
 *
 * The prompt's length target (`BRIEF_LENGTH_TARGET_CHARS` in `briefLength.ts`) is a SOFT limit
 * — the prompt asks for it, but an overlong brief is
 * stored whole. Truncating used to append an ellipsis, which told the reader "this abstraction is
 * incomplete, go open the notes" — the exact opposite of a brief's job. A slightly long but
 * complete sentence beats a chopped one.
 */
export function fitBriefText(raw: string | null): string | null {
    const trimmed = (raw ?? '').trim();
    return trimmed.length === 0 ? null : trimmed;
}

function parseBriefOutput(response: Anthropic.Message): string | null {
    if (response.stop_reason === 'refusal') {
        throw new BriefGenerationError('refusal', 'the model refused to produce a brief');
    }
    // Reachable now that nothing caps the brief's length: a `max_tokens` stop cuts the structured
    // output mid-JSON, so `JSON.parse` would fail anyway — named explicitly so the log says
    // "budget ran out" instead of an opaque "not JSON". Degrades safely: the sweeper retries.
    if (response.stop_reason === 'max_tokens') {
        throw new BriefGenerationError('malformed_output', 'the model hit its token budget before finishing the brief JSON');
    }
    const textBlock = response.content.find((block): block is Anthropic.TextBlock => block.type === 'text');
    if (!textBlock) {
        throw new BriefGenerationError('malformed_output', `no text block in the response (stop_reason=${response.stop_reason})`);
    }
    return parseBriefJson(textBlock.text);
}

function parseBriefJson(text: string): string | null {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || !('brief' in parsed)) {
        throw new BriefGenerationError('malformed_output', 'response JSON is not { brief }');
    }
    const { brief } = parsed;
    if (brief !== null && typeof brief !== 'string') {
        throw new BriefGenerationError('malformed_output', 'brief must be a string or null');
    }
    return brief;
}

/**
 * The brief text out of ONE model message, trimmed (the length target is soft — see
 * `fitBriefText`). Shared by the direct call below and the Message Batches harvest
 * (`briefBatch.ts`), so a batch result is interpreted exactly like a synchronous one. Throws
 * `BriefGenerationError` for a refusal or an unusable payload (a JSON parse failure is folded
 * into `malformed_output`).
 */
export function parseBriefResponse(response: Anthropic.Message): string | null {
    try {
        return fitBriefText(parseBriefOutput(response));
    } catch (err) {
        if (err instanceof SyntaxError) {
            // The parser's message quotes a snippet of the input — model output derived from item text — and
            // this detail ends up in the sweep logs, so report the failure class only.
            throw new BriefGenerationError('malformed_output', `response text is not JSON (${err.name})`);
        }
        throw err;
    }
}

/** One direct `messages.create` call; the request itself comes from the shared pure builder. */
export async function generateBriefText(item: BriefSourceItem, length: BriefLength): Promise<GeneratedBrief> {
    if (process.env.BRIEF_FAKE_MODEL === '1') {
        return fakeBrief(item, length);
    }
    const request = buildBriefRequest(item, length);
    const response = await getAnthropicClient().messages.create(request);
    return { text: parseBriefResponse(response), model: request.model, length };
}

export interface BriefHttpError {
    status: 422 | 429 | 500 | 503;
    code: 'rate_limited' | 'brief_generation_failed' | 'agent_unavailable';
    message: string;
    /** Seconds, passed through from Anthropic's `retry-after` when it sent one. */
    retryAfterSec?: number;
    /** Operator-facing detail for the server log. */
    logLine: string;
}

function retryAfterSeconds(headers: Headers): number | undefined {
    const raw = Number(headers.get('retry-after'));
    return Number.isFinite(raw) && raw > 0 ? Math.ceil(raw) : undefined;
}

/**
 * Maps a generation failure to an HTTP response. Anthropic-side outages (missing key, out of
 * credits, 5xx) reuse `classifyAgentError`'s 503 `agent_unavailable`; an Anthropic 429 is
 * surfaced as our own 429 with its Retry-After so a client backs off instead of hammering;
 * a content failure (`BriefGenerationError`: refusal, malformed output) is 422 — this item's content
 * could not be turned into a brief; anything else (a connection drop, a bad request we built, a bug)
 * is 500 and retryable. Never 502: the Cloudflare proxy swaps an origin 502/504 for its own HTML
 * error page, so the JSON `code` would never reach the client (see root CLAUDE.md).
 */
export function briefErrorToHttp(err: unknown): BriefHttpError {
    if (err instanceof Anthropic.RateLimitError) {
        const retryAfterSec = retryAfterSeconds(err.headers);
        return {
            status: 429,
            code: 'rate_limited',
            message: 'Brief generation is rate-limited upstream. Please retry shortly.',
            ...(retryAfterSec === undefined ? {} : { retryAfterSec }),
            logLine: `Anthropic rate limit (request_id=${err.requestID ?? 'unknown'}): ${err.message}`,
        };
    }
    const classified = classifyAgentError(err);
    if (classified.status === 503) {
        return { status: 503, code: 'agent_unavailable', message: classified.message, logLine: classified.logLine };
    }
    const isContentFailure = err instanceof BriefGenerationError;
    const detail = isContentFailure ? `${err.code}: ${err.message}` : classified.logLine;
    return { status: isContentFailure ? 422 : 500, code: 'brief_generation_failed', message: 'Could not generate a brief for this item.', logLine: detail };
}
