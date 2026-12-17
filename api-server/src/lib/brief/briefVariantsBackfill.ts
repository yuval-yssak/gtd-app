import itemBriefsDAO from '../../dataAccess/itemBriefsDAO.js';
import itemsDAO from '../../dataAccess/itemsDAO.js';

const LOG_PREFIX = '[brief-variants-backfill]';

/**
 * Boot-time pass for the switch to writing every brief length at once (2026-12-17). A `model`
 * brief written before it has its standard text but no `variants`, so the length switch would
 * show the same words at every setting. This marks those briefs' OPEN items `briefStale`; the
 * normal sweep then sees them as targets (`lacksBriefVariants`) and rewrites them at every length.
 *
 * CONVERGENT, so it is safe on every cold start: an item is marked only while it is not already
 * marked, and a rewritten brief carries `variants` and drops out of the brief query. Briefs on
 * closed items keep matching that query forever (they are never regenerated), but the marking
 * filter excludes closed items. The read side therefore never converges: every boot scans the
 * whole `itemBriefs` collection unindexed (a few thousand rows today, milliseconds). It also heals
 * a deploy overlap, where the old instance harvests a pre-rewrite batch after this pass ran.
 *
 * TODO(remove after 2027-01-31): once production shows zero open items with single-length briefs,
 * delete this pass and its call in `mainLoader.ts`; the sweep's `lacksBriefVariants` rule stays.
 */
export async function requeueSingleLengthBriefs(): Promise<number> {
    const itemIds = await itemBriefsDAO.findSingleLengthModelBriefIds();
    const marked = await itemsDAO.markOpenItemsBriefStaleByIds(itemIds);
    if (marked > 0) {
        console.log(`${LOG_PREFIX} re-queued open items with single-length briefs`, { marked });
    }
    return marked;
}
