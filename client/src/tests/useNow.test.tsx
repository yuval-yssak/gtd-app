// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import dayjs from 'dayjs';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNow } from '../hooks/useNow';

const START = '2026-12-26T10:00:00.000Z';

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(dayjs(START).toDate());
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

describe('useNow', () => {
    it('is the current time, and moves on at each interval so relative times keep up', () => {
        const { result } = renderHook(() => useNow(30_000));
        expect(result.current.toISOString()).toBe(START);

        act(() => vi.advanceTimersByTime(60_000));

        expect(result.current.toISOString()).toBe('2026-12-26T10:01:00.000Z');
    });

    it('stops its timer when the component leaves', () => {
        const { unmount } = renderHook(() => useNow(30_000));

        unmount();

        expect(vi.getTimerCount()).toBe(0);
    });
});
