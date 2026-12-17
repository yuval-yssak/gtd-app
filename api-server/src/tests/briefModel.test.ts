/** generateBriefText (lib/brief/briefModel.ts) with the Anthropic client mocked at the seam, plus
 * the error → HTTP mapping, the trim/null fit rule (160 is a SOFT prompt target, never truncated
 * server-side), the fake seam and its production guard. */
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertBriefFakeModelNotInProduction } from '../config.js';
import { BriefGenerationError, briefErrorToHttp, fitBriefText, generateBriefText } from '../lib/brief/briefModel.js';
import { BRIEF_MODEL, buildBriefRequest } from '../lib/brief/briefPrompt.js';

const messagesCreate = vi.fn();
vi.mock('../lib/claude/anthropicClient.js', () => ({
    getAnthropicClient: () => {
        if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not configured');
        return { messages: { create: messagesCreate } };
    },
}));

const LONG_NOTES = 'Expires in March; need photos and the old passport. The consulate only takes appointments on weekday mornings. Book early.';
const ITEM = { title: 'Renew passport', notes: LONG_NOTES, status: 'nextAction' as const };

function modelReply(text: string, stop_reason = 'end_turn') {
    return { stop_reason, content: [{ type: 'text', text }] };
}

afterEach(() => {
    vi.unstubAllEnvs();
    messagesCreate.mockReset();
});

const TEXTS = {
    short: 'Passport renewal',
    standard: 'Passport renewal still blocked on photos.',
    detailed: 'Passport renewal is still blocked on new photos; the consulate only books weekday mornings.',
};

/** What `generateBriefText` returns for TEXTS: standard as `text`, the other two as variants. */
const GENERATED = { text: TEXTS.standard, variants: { short: TEXTS.short, detailed: TEXTS.detailed }, model: BRIEF_MODEL };

describe('generateBriefText', () => {
    it('parses all three lengths from the text block: standard is the text, short and detailed are variants', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', 'k');
        messagesCreate.mockResolvedValue(modelReply(JSON.stringify({ brief: TEXTS })));
        await expect(generateBriefText(ITEM)).resolves.toEqual(GENERATED);
        expect(messagesCreate).toHaveBeenCalledWith(buildBriefRequest(ITEM));
    });

    it('reads the text block when adaptive thinking precedes it', async () => {
        // Haiku 5.5 thinks by default, so the answer is no longer content[0].
        vi.stubEnv('ANTHROPIC_API_KEY', 'k');
        messagesCreate.mockResolvedValue({
            stop_reason: 'end_turn',
            content: [
                { type: 'thinking', thinking: '', signature: 'sig' },
                { type: 'text', text: JSON.stringify({ brief: TEXTS }) },
            ],
        });
        await expect(generateBriefText(ITEM)).resolves.toEqual(GENERATED);
    });

    it('returns a null brief with no variants when the model says the title already covers it', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', 'k');
        messagesCreate.mockResolvedValue(modelReply(JSON.stringify({ brief: null })));
        await expect(generateBriefText(ITEM)).resolves.toEqual({ text: null, model: BRIEF_MODEL });
    });

    it('trims every length and treats an empty standard as a decline', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', 'k');
        messagesCreate.mockResolvedValueOnce(modelReply(JSON.stringify({ brief: { short: '  A  ', standard: ' B ', detailed: ' C ' } })));
        await expect(generateBriefText(ITEM)).resolves.toEqual({ text: 'B', variants: { short: 'A', detailed: 'C' }, model: BRIEF_MODEL });
        messagesCreate.mockResolvedValueOnce(modelReply(JSON.stringify({ brief: { short: 'A', standard: '   ', detailed: 'C' } })));
        await expect(generateBriefText(ITEM)).resolves.toEqual({ text: null, model: BRIEF_MODEL });
    });

    it('falls back to the standard text for an empty short or detailed, never storing a blank length', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', 'k');
        messagesCreate.mockResolvedValue(modelReply(JSON.stringify({ brief: { short: '', standard: 'B', detailed: ' ' } })));
        await expect(generateBriefText(ITEM)).resolves.toEqual({ text: 'B', variants: { short: 'B', detailed: 'B' }, model: BRIEF_MODEL });
    });

    it('passes an overlong length through whole rather than truncating it', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', 'k');
        const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
        expect(words.length).toBeGreaterThan(160);
        messagesCreate.mockResolvedValue(modelReply(JSON.stringify({ brief: { ...TEXTS, standard: words } })));
        await expect(generateBriefText(ITEM)).resolves.toMatchObject({ text: words });
    });

    it('names a max_tokens stop instead of surfacing it as an opaque JSON parse failure', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', 'k');
        // Newly reachable once nothing caps the length: the budget cuts the JSON mid-string.
        messagesCreate.mockResolvedValue({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"brief": {"short": "half a sen' }] });
        await expect(generateBriefText(ITEM)).rejects.toMatchObject({
            name: 'BriefGenerationError',
            code: 'malformed_output',
            message: expect.stringContaining('token budget'),
        });
    });

    it('throws a refusal BriefGenerationError on stop_reason refusal', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', 'k');
        messagesCreate.mockResolvedValue({ stop_reason: 'refusal', content: [] });
        await expect(generateBriefText(ITEM)).rejects.toMatchObject({ name: 'BriefGenerationError', code: 'refusal' });
    });

    it('throws malformed_output on unparseable JSON, a missing text block, or a wrong shape', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', 'k');
        messagesCreate.mockResolvedValueOnce(modelReply('not json'));
        await expect(generateBriefText(ITEM)).rejects.toMatchObject({ code: 'malformed_output' });
        messagesCreate.mockResolvedValueOnce({ stop_reason: 'end_turn', content: [] });
        await expect(generateBriefText(ITEM)).rejects.toMatchObject({ code: 'malformed_output' });
        messagesCreate.mockResolvedValueOnce(modelReply(JSON.stringify({ brief: 42 })));
        await expect(generateBriefText(ITEM)).rejects.toMatchObject({ code: 'malformed_output' });
        messagesCreate.mockResolvedValueOnce(modelReply(JSON.stringify({ brief: { short: 'A', standard: 'B' } })));
        await expect(generateBriefText(ITEM)).rejects.toMatchObject({ code: 'malformed_output' });
    });

    it('rejects the pre-rewrite single-string answer, so a batch built with the old prompt is retried, not stored half-done', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', 'k');
        messagesCreate.mockResolvedValue(modelReply(JSON.stringify({ brief: 'Passport renewal still blocked on photos.' })));
        await expect(generateBriefText(ITEM)).rejects.toMatchObject({ code: 'malformed_output' });
    });

    it('maps a missing API key to 503 agent_unavailable', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', '');
        const err = await generateBriefText(ITEM).catch((e: unknown) => e);
        expect(briefErrorToHttp(err)).toMatchObject({ status: 503, code: 'agent_unavailable' });
        expect(messagesCreate).not.toHaveBeenCalled();
    });

    it('fake seam: "[fake] <first sentence>" as the text, tagged short and detailed variants, never touching the SDK', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', '');
        vi.stubEnv('BRIEF_FAKE_MODEL', '1');
        await expect(generateBriefText(ITEM)).resolves.toEqual({
            text: '[fake] Expires in March; need photos and the old passport',
            variants: {
                short: '[fake short] Expires in March; need photos and',
                detailed: '[fake detailed] Expires in March; need photos and the old passport',
            },
            model: 'fake',
        });
        await expect(generateBriefText({ ...ITEM, notes: 'Call Dana!\nThen book.' })).resolves.toEqual({
            text: '[fake] Call Dana',
            variants: { short: '[fake short] Call Dana', detailed: '[fake detailed] Call Dana' },
            model: 'fake',
        });
        await expect(generateBriefText({ ...ITEM, notes: '   ' })).resolves.toEqual({ text: null, model: 'fake' });
        const giant = 'a'.repeat(400);
        const { text } = await generateBriefText({ ...ITEM, notes: giant });
        expect(text).toBe(`[fake] ${'a'.repeat(150)}`);
        expect(messagesCreate).not.toHaveBeenCalled();
    });
});

describe('fitBriefText', () => {
    it('trims, collapses empty to null, and leaves ≤ 160 chars untouched', () => {
        expect(fitBriefText('  hello  ')).toBe('hello');
        expect(fitBriefText('')).toBeNull();
        expect(fitBriefText('   ')).toBeNull();
        expect(fitBriefText(null)).toBeNull();
        expect(fitBriefText('x'.repeat(160))).toBe('x'.repeat(160));
    });

    it('keeps an overlong brief whole — 160 is a soft target, not a cap', () => {
        const overlong = `${'a'.repeat(159)} tail words`;
        expect(fitBriefText(overlong)).toBe(overlong);
        const single = 'y'.repeat(200);
        expect(fitBriefText(single)).toBe(single);
    });

    it('never appends an ellipsis — a chopped brief reads as "open the notes"', () => {
        // The regression this guards: a truncated enumeration ending in "and…" told the reader the
        // brief was partial, which is the opposite of what a brief is for.
        const enumeration = `Multiple latency threads pending: ${'detail '.repeat(40)}and a final one.`;
        const fitted = fitBriefText(enumeration);
        expect(fitted).not.toContain('…');
        expect(fitted).toBe(enumeration.trim());
    });
});

describe('briefErrorToHttp', () => {
    it('passes an Anthropic 429 through as 429 rate_limited with Retry-After', () => {
        const err = new Anthropic.RateLimitError(429, { type: 'error' }, 'slow down', new Headers({ 'retry-after': '17' }));
        expect(briefErrorToHttp(err)).toMatchObject({ status: 429, code: 'rate_limited', retryAfterSec: 17 });
        const noHeader = new Anthropic.RateLimitError(429, { type: 'error' }, 'slow down', new Headers());
        expect(briefErrorToHttp(noHeader).retryAfterSec).toBeUndefined();
    });

    it('maps a content failure (refusal / malformed output) to 422 and any other error to 500, both brief_generation_failed', () => {
        expect(briefErrorToHttp(new BriefGenerationError('refusal', 'no'))).toMatchObject({
            status: 422,
            code: 'brief_generation_failed',
            logLine: 'refusal: no',
        });
        // A bug or a dropped connection is not "this item can't be briefed" — retryable 500.
        expect(briefErrorToHttp(new Error('boom'))).toMatchObject({ status: 500, code: 'brief_generation_failed' });
        expect(briefErrorToHttp(new Anthropic.APIConnectionError({ message: 'socket hang up' }))).toMatchObject({
            status: 500,
            code: 'brief_generation_failed',
        });
    });

    it('maps an Anthropic 5xx / overloaded to 503 agent_unavailable', () => {
        const err = new Anthropic.InternalServerError(529, { type: 'error' }, 'overloaded', new Headers());
        expect(briefErrorToHttp(err)).toMatchObject({ status: 503, code: 'agent_unavailable' });
    });
});

describe('assertBriefFakeModelNotInProduction', () => {
    it('throws only when the fake flag is set under NODE_ENV=production', () => {
        expect(() => assertBriefFakeModelNotInProduction({ NODE_ENV: 'production', BRIEF_FAKE_MODEL: '1' })).toThrow(/test-only/);
        expect(() => assertBriefFakeModelNotInProduction({ NODE_ENV: 'production' })).not.toThrow();
        expect(() => assertBriefFakeModelNotInProduction({ NODE_ENV: 'development', BRIEF_FAKE_MODEL: '1' })).not.toThrow();
    });
});
