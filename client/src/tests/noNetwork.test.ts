import { describe, expect, it } from 'vitest';

describe('the test harness', () => {
    it('refuses a network request no test stubbed, instead of reaching a server on the API port', async () => {
        await expect(fetch('http://localhost:4000/auth/user-status')).rejects.toThrow(/tests make no network requests/);
    });
});
