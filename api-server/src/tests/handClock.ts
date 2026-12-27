/** A clock a test moves by hand: `nowMs` for a `TransactionPolicy`. */
export function handClock() {
    const state = { ms: 0 };
    const advance = (ms: number) => {
        state.ms += ms;
    };
    return { nowMs: () => state.ms, advance };
}
