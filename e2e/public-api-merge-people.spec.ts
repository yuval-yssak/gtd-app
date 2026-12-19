import { type APIRequestContext, expect, test } from '@playwright/test';
import { withOneLoggedInDevice } from './helpers/context';
import { API_URL } from './helpers/env';
import { gtd } from './helpers/gtd';
import { uniqueStamp } from './helpers/uniqueStamp';

// `POST /v1/people/:id/merge` (MCP done_merge_people) folds a duplicate person into another. The app
// must show the result after a pull: one person, the item's chip on the kept one, and — unlike a
// plain delete — no `[person removed: …]` breadcrumb on the item title.

async function mintPeopleToken(request: APIRequestContext): Promise<string> {
    const res = await request.post(`${API_URL}/account/tokens`, { data: { label: 'merge-people', scopes: ['people.read', 'people.write'] } });
    expect(res.status()).toBe(200);
    return ((await res.json()) as { plaintext: string }).plaintext;
}

test.describe('public /v1/people merge', () => {
    test('a merged duplicate disappears and its items move to the kept person without breadcrumbs', async ({ browser }) => {
        await withOneLoggedInDevice(browser, `merge-people-${uniqueStamp()}@example.com`, async (page) => {
            const kept = await gtd.createPerson(page, { name: 'Gilad' });
            const duplicate = await gtd.createPerson(page, { name: 'Gilad K' });
            await gtd.clarifyToNextAction(page, await gtd.collect(page, 'Plan the pen test'), { peopleIds: [duplicate._id] });
            await gtd.flush(page);

            const token = await mintPeopleToken(page.context().request);
            const res = await page.context().request.post(`${API_URL}/v1/people/${duplicate._id}/merge`, {
                headers: { Authorization: `Bearer ${token}` },
                data: { intoId: kept._id },
            });
            expect(res.status()).toBe(200);
            await gtd.pull(page);

            await page.goto('/next-actions');
            await expect(page.getByText('Plan the pen test', { exact: true })).toBeVisible();
            await expect(page.getByTestId('nextActionsPersonFilterChip')).toHaveText(['Gilad']);
            await expect(page.getByText(/person removed/)).toHaveCount(0);
            expect((await gtd.listPeople(page)).map((person) => person.name)).toEqual(['Gilad']);
        });
    });
});
