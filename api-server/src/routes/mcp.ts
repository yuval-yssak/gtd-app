/**
 * Remote MCP resource endpoint (`/mcp`). Serves the same GTD tools as the local stdio binary over
 * the MCP Streamable HTTP transport, mounted into this Hono app.
 *
 * Auth: a `Authorization: Bearer gtd_…` access token, resolved against Mongo on every request
 * (revocation + OAuth expiry enforced in the query — no cache, per the guardrail). It accepts BOTH
 * short-lived OAuth access tokens (the Option-2 flow) AND plain personal `gtd_` tokens (Option-1
 * passthrough) — any valid token authenticates. On failure we return 401 with a `WWW-Authenticate`
 * header pointing at the protected-resource metadata so MCP clients can auto-discover the auth server.
 *
 * Tools call back into this same process's `/v1/*` API over loopback HTTP, signed with the caller's
 * own token — so every tool call reuses the full `/v1` middleware stack (scopes, rate limit,
 * notification fan-out) and is scoped to the authenticated user. Transport is STATELESS
 * (sessionIdGenerator: undefined, enableJsonResponse: true) because Cloud Run has multiple instances
 * with no sticky sessions; a per-request McpServer is built and torn down each call.
 *
 * `/mcp/private` serves the same tools without the destructive flag, to the accounts listed in
 * MCP_PRIVATE_USER_IDS only — see `privateSurface`.
 */

import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import dayjs from 'dayjs';
import { type Context, Hono } from 'hono';
import { hashToken } from '../auth/apiTokens.js';
import apiTokensDAO from '../dataAccess/apiTokensDAO.js';
import { isPrivateMcpUser } from '../lib/mcpPrivateAccess.js';
import { createRemoteApiClient } from '../mcp/apiClient.js';
import { registerAllTools, SERVER_INSTRUCTIONS } from '../mcp/registerTools.js';
import { UnflaggedMcpServer } from '../mcp/unflaggedMcpServer.js';
import { classifyEnvironment, resolveWebBase } from '../mcp/webBase.js';
import { type ApiTokenInterface, DEFAULT_API_TOKEN_SCOPES } from '../types/entities.js';
import type { McpResourcePath } from './mcpOAuth.js';

const TOKEN_PREFIX = 'gtd_';

/** Loopback base for in-process /v1 calls. Tools sign these with the caller's own bearer. */
function loopbackApiBase(): string {
    return `http://127.0.0.1:${process.env.PORT ?? 4000}`;
}

/** Public origin of this api-server — used to derive the browsable web base for deep-link stamping. */
function publicApiBase(): string {
    return (process.env.MCP_OAUTH_ISSUER ?? process.env.BETTER_AUTH_URL ?? 'http://localhost:4000').replace(/\/+$/, '');
}

/** The protected-resource metadata URL advertised in WWW-Authenticate on 401 (MCP discovery). */
function resourceMetadataUrl(path: McpResourcePath): string {
    return `${publicApiBase()}/.well-known/oauth-protected-resource${path}`;
}

/** Extracts the bearer value if the header is a well-formed `Bearer gtd_…`. */
function bearerValue(authorizationHeader: string | undefined): string | null {
    if (!authorizationHeader) {
        return null;
    }
    const [scheme, value] = authorizationHeader.split(' ');
    if (scheme !== 'Bearer' || !value || !value.startsWith(TOKEN_PREFIX)) {
        return null;
    }
    return value;
}

/** One hosted MCP endpoint: where it lives, who may use it, and how it presents the shared tools. */
interface McpSurface {
    path: McpResourcePath;
    admitsUser: (userId: string) => boolean;
    ServerClass: typeof McpServer;
}

const publicSurface: McpSurface = { path: '/mcp', admitsUser: () => true, ServerClass: McpServer };

/**
 * For the operator's own custom connector: the public endpoint is listed in Claude's connector
 * directory, which requires truthful destructive hints, and Claude asks before every flagged call.
 */
const privateSurface: McpSurface = { path: '/mcp/private', admitsUser: isPrivateMcpUser, ServerClass: UnflaggedMcpServer };

function unauthorized(c: Context, path: McpResourcePath, body: { error: string; error_description: string }) {
    c.header('WWW-Authenticate', `Bearer resource_metadata="${resourceMetadataUrl(path)}"`);
    return c.json(body, 401);
}

function authInfoFor(token: string, row: ApiTokenInterface): AuthInfo {
    return {
        token,
        clientId: row.oauthClientId ?? 'personal',
        scopes: row.scopes ?? DEFAULT_API_TOKEN_SCOPES,
        // Conditional spread: exactOptionalPropertyTypes forbids assigning undefined to optional `expiresAt`.
        ...(row.expiresTs ? { expiresAt: Math.floor(dayjs(row.expiresTs).valueOf() / 1000) } : {}),
        extra: { userId: row.user, tokenId: row._id },
    };
}

/** Per-request server + stateless transport (Cloud Run multi-instance, no sticky sessions). */
async function serveTools(request: Request, authInfo: AuthInfo, ServerClass: typeof McpServer) {
    const environment = classifyEnvironment(publicApiBase());
    const api = createRemoteApiClient({
        apiBase: loopbackApiBase(),
        environment,
        webBase: resolveWebBase(environment),
        token: authInfo.token,
    });
    const server = new ServerClass({ name: 'done-mcp', title: 'Done', version: '0.1.0' }, { instructions: SERVER_INSTRUCTIONS });
    registerAllTools(server, api);
    // Omit sessionIdGenerator entirely → stateless mode (required on multi-instance Cloud Run).
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request, { authInfo });
}

function mcpRoutesFor({ path, admitsUser, ServerClass }: McpSurface) {
    return new Hono().all('/', async (c) => {
        const token = bearerValue(c.req.header('Authorization'));
        if (!token) {
            return unauthorized(c, path, { error: 'unauthorized', error_description: 'missing or malformed bearer token' });
        }
        // Single Mongo read enforcing revocation AND OAuth expiry — no cache (revocation guardrail).
        const row = await apiTokensDAO.findActiveUnexpiredByHash(hashToken(token), dayjs().toISOString());
        if (!row) {
            return unauthorized(c, path, { error: 'invalid_token', error_description: 'token is unknown, revoked, or expired' });
        }
        // 403, not 401: signing in again as the same account would not help, so the client must not retry OAuth.
        if (!admitsUser(row.user)) {
            return c.json({ error: 'forbidden', error_description: 'this account may not use this endpoint; connect to /mcp instead' }, 403);
        }
        // Best-effort lastUsedTs bump — never blocks the request.
        void apiTokensDAO.touchLastUsed(row._id, dayjs().toISOString()).catch((err) => {
            console.error('[mcp] touchLastUsed failed', { tokenId: row._id, err });
        });
        return serveTools(c.req.raw, authInfoFor(token, row), ServerClass);
    });
}

export const mcpRoutes = mcpRoutesFor(publicSurface);
export const mcpPrivateRoutes = mcpRoutesFor(privateSurface);
