import Anthropic from '@anthropic-ai/sdk';
import type { BriefVariants } from '../../types/entities.js';
import { classifyAgentError } from '../claude/agentError.js';
import { getAnthropicClient } from '../claude/anthropicClient.js';
import { type BriefSourceItem, buildBriefRequest } from './briefPrompt.js';

/** One model answer: the standard text plus the other two lengths, or a decline (no text, no variants). */
export type ParsedBrief = { text: string; variants: BriefVariants } | { text: null; variants?: never };

export type GeneratedBrief = ParsedBrief & {
    /** Model id that produced it (`'fake'` under the test seam). */
    model: string;
};

/** The model's raw three-length answer, before trimming. */
interface BriefTexts {
    short: string;
    standard: string;
    detailed: string;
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

const FAKE_SHORT_WORDS = 6;

/** Deterministic stand-in for e2e (`BRIEF_FAKE_MODEL=1`); production refuses to boot with the flag set (config.ts). */
function fakeBrief(item: BriefSourceItem): GeneratedBrief {
    const sentence = firstSentence(item.notes);
    if (sentence === null) {
        return { text: null, model: FAKE_MODEL };
    }
    // Tagged per length, so a spec can see which rendering is on screen.
    const headline = sentence.split(/\s+/).slice(0, FAKE_SHORT_WORDS).join(' ');
    return { text: `[fake] ${sentence}`, variants: { short: `[fake short] ${headline}`, detailed: `[fake detailed] ${sentence}` }, model: FAKE_MODEL };
}

/**
 * Normalizes what the model returned: trims, and collapses empty-after-trim to `null` (same
 * meaning as the model's explicit null).
 *
 * The prompt's length targets (`briefPrompt.ts`) are SOFT limits
 * — the prompt asks for it, but an overlong brief is
 * stored whole. Truncating used to append an ellipsis, which told the reader "this abstraction is
 * incomplete, go open the notes" — the exact opposite of a brief's job. A slightly long but
 * complete sentence beats a chopped one.
 */
export function fitBriefText(raw: string | null): string | null {
    const trimmed = (raw ?? '').trim();
    return trimmed.length === 0 ? null : trimmed;
}

function parseBriefOutput(response: Anthropic.Message): BriefTexts | null {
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

function isBriefTexts(value: unknown): value is BriefTexts {
    if (!value || typeof value !== 'object') {
        return false;
    }
    const candidate: Partial<Record<keyof BriefTexts, unknown>> = value;
    return typeof candidate.short === 'string' && typeof candidate.standard === 'string' && typeof candidate.detailed === 'string';
}

function parseBriefJson(text: string): BriefTexts | null {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || !('brief' in parsed)) {
        throw new BriefGenerationError('malformed_output', 'response JSON is not { brief }');
    }
    const { brief } = parsed;
    // A bare string is the pre-rewrite one-length answer — a batch built before the deploy. Refusing
    // it leaves the item marked, so the next sweep asks again with the current prompt.
    if (brief !== null && !isBriefTexts(brief)) {
        throw new BriefGenerationError('malformed_output', 'brief must be { short, standard, detailed } or null');
    }
    return brief;
}

/**
 * Trims every length. An empty standard means the model had nothing to say — the whole brief is a
 * decline; an empty short or detailed borrows the standard text rather than store a blank length.
 */
export function fitBriefTexts(texts: BriefTexts | null): ParsedBrief {
    const standard = fitBriefText(texts?.standard ?? null);
    if (texts === null || standard === null) {
        return { text: null };
    }
    return { text: standard, variants: { short: fitBriefText(texts.short) ?? standard, detailed: fitBriefText(texts.detailed) ?? standard } };
}

/**
 * The brief out of ONE model message, every length trimmed (the length targets are soft — see
 * `fitBriefText`). Shared by the direct call below and the Message Batches harvest
 * (`briefBatch.ts`), so a batch result is interpreted exactly like a synchronous one. Throws
 * `BriefGenerationError` for a refusal or an unusable payload (a JSON parse failure is folded
 * into `malformed_output`).
 */
export function parseBriefResponse(response: Anthropic.Message): ParsedBrief {
    try {
        return fitBriefTexts(parseBriefOutput(response));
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
export async function generateBriefText(item: BriefSourceItem): Promise<GeneratedBrief> {
    if (process.env.BRIEF_FAKE_MODEL === '1') {
        return fakeBrief(item);
    }
    const request = buildBriefRequest(item);
    const response = await getAnthropicClient().messages.create(request);
    return { ...parseBriefResponse(response), model: request.model };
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
