import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleCalendarProvider } from '../calendarProviders/GoogleCalendarProvider.js';
import { makeIntegration, spyOnGCalEventsApi } from './calendarTestKit.js';

const WINDOW = { timeMin: '2026-12-13T00:00:00.000Z', timeMax: '2027-06-13T23:59:59.999Z' };

afterEach(() => {
    vi.restoreAllMocks();
});

describe('GoogleCalendarProvider.listLiveInstanceIds', () => {
    // A loop that stopped after page one would leave every later occurrence trashed, with no error.
    it('collects the live instance ids from every page of events.instances', async () => {
        const { instancesSpy } = spyOnGCalEventsApi();
        instancesSpy
            .mockResolvedValueOnce({ data: { items: [{ id: 'm_1' }, { id: 'm_2' }], nextPageToken: 'page-2' } as never })
            .mockResolvedValueOnce({ data: { items: [{ id: 'm_3' }] } });
        const provider = new GoogleCalendarProvider(makeIntegration('user-1'), vi.fn());

        const ids = await provider.listLiveInstanceIds('m', 'primary', WINDOW);

        expect([...ids].sort()).toEqual(['m_1', 'm_2', 'm_3']);
        expect(instancesSpy).toHaveBeenCalledTimes(2);
        expect(instancesSpy).toHaveBeenNthCalledWith(1, expect.objectContaining({ eventId: 'm', calendarId: 'primary', showDeleted: false, ...WINDOW }));
        expect(instancesSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({ pageToken: 'page-2', showDeleted: false, ...WINDOW }));
    });
});
