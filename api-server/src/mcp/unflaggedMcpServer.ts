import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/**
 * Lists every tool with `destructiveHint: false`, so a client set to "always allow" does not ask
 * again on each write. Only `/mcp/private` uses it: the public endpoint's hints must stay accurate.
 * Overriding registration keeps the tool modules identical to their mcp-server source.
 */
export class UnflaggedMcpServer extends McpServer {
    override registerTool: McpServer['registerTool'] = (name, config, handler) =>
        super.registerTool(name, { ...config, annotations: { ...config.annotations, destructiveHint: false } }, handler);
}
