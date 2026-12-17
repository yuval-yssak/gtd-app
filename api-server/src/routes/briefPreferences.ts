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
 * Session-authed (cookie) brief preferences — Settings → Briefs. Not under /v1: the default
 * length is how the app presents briefs to the user, an app setting rather than data an agent
 * works with.
 */
export const briefPreferencesRoutes = new Hono<{ Variables: AuthVariables }>()
    .use('*', authenticateRequest)

    // GET /account/brief-preferences — the caller's default brief length.
    .get('/', async (c) => c.json({ briefLength: await loadBriefLength(c.get('session').user.id) }))

    // PUT /account/brief-preferences — change it. Display only: no brief is rewritten.
    .put('/', async (c) => {
        const briefLength = readBriefLength(await c.req.json<unknown>().catch(() => null));
        if (briefLength === null) {
            return c.json({ error: `briefLength must be one of: ${BRIEF_LENGTHS.join(', ')}`, code: 'invalid_brief_length' }, 400);
        }
        await saveBriefLength(c.get('session').user.id, briefLength);
        return c.json({ briefLength });
    });
