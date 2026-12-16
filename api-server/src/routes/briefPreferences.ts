import { Hono } from 'hono';
import { authenticateRequest } from '../auth/middleware.js';
import { parseBriefLength } from '../lib/brief/briefLength.js';
import { loadBriefLength, saveBriefLength } from '../lib/brief/briefLengthPreference.js';
import type { AuthVariables } from '../types/authTypes.js';
import { BRIEF_LENGTHS } from '../types/entities.js';

/** The `briefLength` out of a `{ briefLength }` body, or `null` when the body is not one. */
function readBriefLength(body: unknown) {
    return body && typeof body === 'object' && 'briefLength' in body ? parseBriefLength(body.briefLength) : null;
}

/**
 * Session-authed (cookie) brief preferences — Settings → Weekly review. Not under /v1: the preset
 * decides how the server spends model calls on the whole account, which is the user's choice to
 * make in the app, not an agent's.
 */
export const briefPreferencesRoutes = new Hono<{ Variables: AuthVariables }>()
    .use('*', authenticateRequest)

    // GET /account/brief-preferences — the caller's brief length preset.
    .get('/', async (c) => c.json({ briefLength: await loadBriefLength(c.get('session').user.id) }))

    // PUT /account/brief-preferences — change it; the brief sweep rewrites the open items' briefs.
    .put('/', async (c) => {
        const briefLength = readBriefLength(await c.req.json<unknown>().catch(() => null));
        if (briefLength === null) {
            return c.json({ error: `briefLength must be one of: ${BRIEF_LENGTHS.join(', ')}`, code: 'invalid_brief_length' }, 400);
        }
        await saveBriefLength(c.get('session').user.id, briefLength);
        return c.json({ briefLength });
    });
