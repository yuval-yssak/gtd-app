import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ApiClient } from '../apiClient.js';
import { SERVER_INSTRUCTIONS } from '../serverInstructions.js';
import { registerAllTools } from '../tools/catalog.js';
import { WAY_OF_WORKING } from '../tools/wayOfWorking.js';

/**
 * An assistant must work the Done way from this server alone — no skill, no personal instructions.
 * These tests pin WHERE each rule is stated: clients load tools on demand and cut long text off at
 * the end, so a rule only counts where it is read before the write it governs.
 */

/** Clients have been seen cutting longer descriptions and instructions off with "…". */
const CLIENT_TEXT_LIMIT = 2000;

interface ListedTool {
    description: string;
    properties: Record<string, { description?: string }>;
}

function listTools(): Map<string, ListedTool> {
    const listed = new Map<string, ListedTool>();
    const server = {
        registerTool: (name: string, config: { description: string; inputSchema: z.ZodRawShape }) => {
            const { properties = {} } = z.toJSONSchema(z.object(config.inputSchema), { io: 'input' }) as Partial<ListedTool>;
            listed.set(name, { description: config.description, properties });
        },
    } as unknown as McpServer;
    registerAllTools(server, { supportsMultipleAccounts: () => true } as ApiClient);
    return listed;
}

const tools = listTools();

function toolNamed(name: string): ListedTool {
    const tool = tools.get(name);
    if (!tool) throw new Error(`no such tool: ${name}`);
    return tool;
}

const fieldOf = (toolName: string, field: string) => toolNamed(toolName).properties[field]?.description ?? '';

describe('text that survives a client cutting it short', () => {
    it.each([...tools.entries()])('%s fits its whole description', (_name, { description }) => {
        expect(description.length).toBeLessThanOrEqual(CLIENT_TEXT_LIMIT);
    });

    it('the server instructions open with the way of working, all of it inside the limit', () => {
        expect(SERVER_INSTRUCTIONS.startsWith(WAY_OF_WORKING)).toBe(true);
        expect(WAY_OF_WORKING.length).toBeLessThanOrEqual(CLIENT_TEXT_LIMIT);
    });
});

describe('whole-system rules in the server instructions', () => {
    it.each([
        ['Done is the one trusted system', /single, private place/],
        ['capture as you go', /never hold a list for the end/],
        ['clarify now, inbox only for what needs the user', /Decide: …/],
        ['search before creating', /Search before creating/],
        ['"Done" is a name, not a verb', /"Done" is the app's name/],
        ['report overdue waiting-fors', /overdue/],
        ['cite by title, never by id', /by its title as a link/],
        ['keep Done links inside Done', /Never put a Done link/],
    ])('states: %s', (_rule, wording) => {
        expect(WAY_OF_WORKING).toMatch(wording);
    });

    it('speaks to any user, not to one person', () => {
        const everything = [SERVER_INSTRUCTIONS, ...[...tools.values()].map((tool) => JSON.stringify(tool))].join('\n');
        expect(everything).not.toMatch(/Yuval|Givatayim|Jerusalem/);
    });
});

describe('rules at the point of use', () => {
    it('done_capture opens with searching first, then clarifying in the same call', () => {
        const { description } = toolNamed('done_capture');
        expect(description.slice(0, 200)).toContain('search');
        expect(description).toContain('`status`');
        expect(description).toContain('Decide: …');
    });

    it.each(['done_complete_item', 'done_trash_item'])('%s asks for a closing note, except on uneventful routine items', (name) => {
        expect(toolNamed(name).description).toContain('`closingNote`');
        expect(toolNamed(name).description).toMatch(/routine/);
        expect(fieldOf(name, 'closingNote')).toMatch(/how it ended/i);
        expect(fieldOf(name, 'closingNote')).toMatch(/guests can read/);
    });

    it('done_complete_item closes only on plain wording about finishing', () => {
        expect(toolNamed('done_complete_item').description).toMatch(/"Done item …"/);
    });

    it('done_move_item reorders only when asked', () => {
        expect(toolNamed('done_move_item').description).toMatch(/only when the user asks/i);
    });

    // Both write tools take the same fields, so both must carry the same rules.
    it.each(['done_capture', 'done_update_item'])('%s states each field rule on the field', (name) => {
        expect(fieldOf(name, 'expectedBy')).toMatch(/real external deadline/);
        expect(fieldOf(name, 'expectedBy')).toMatch(/never a reminder/);
        expect(fieldOf(name, 'ignoreBefore')).toMatch(/not before/);
        expect(fieldOf(name, 'ignoreBefore')).toMatch(/scheduled message/);
        expect(fieldOf(name, 'energy')).toMatch(/low = .*tired/);
        expect(fieldOf(name, 'urgent')).toMatch(/not the priority/);
        expect(fieldOf(name, 'status')).toMatch(/only if the user agrees/);
        expect(fieldOf(name, 'notes')).toMatch(/outcome first/i);
        expect(fieldOf(name, 'notes')).toMatch(/No secrets/);
    });
});
