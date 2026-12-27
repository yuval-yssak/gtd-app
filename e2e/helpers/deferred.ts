/** A promise the spec settles by hand, to hold the app at a chosen point (Promise.withResolvers is ES2024, past this package's lib). */
export function deferred<T = void>() {
    // let: the executor is the only place the resolver is handed out.
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((settle) => {
        resolve = settle;
    });
    return { promise, resolve };
}
