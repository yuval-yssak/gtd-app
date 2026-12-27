import dayjs from 'dayjs';
import { useEffect, useState } from 'react';

/** The current time, refreshed every `everyMs` — for text like "3 minutes ago" that must not stand still. */
export function useNow(everyMs: number) {
    const [now, setNow] = useState(() => dayjs());
    useEffect(() => {
        const timer = setInterval(() => setNow(dayjs()), everyMs);
        return () => clearInterval(timer);
    }, [everyMs]);
    return now;
}
