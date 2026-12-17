import { vi } from 'vitest';

/**
 * The node test environment has no localStorage, window or StorageEvent. These install minimal
 * stand-ins backed by `store`, so storage-backed preferences can be tested without jsdom.
 */
export const store = new Map<string, string>();

export function installLocalStorage(overrides: Partial<Storage> = {}): void {
    const stub: Storage = {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
            store.set(key, value);
        },
        removeItem: (key: string) => {
            store.delete(key);
        },
        clear: () => store.clear(),
        get length() {
            return store.size;
        },
        key: () => null,
        ...overrides,
    };
    globalThis.localStorage = stub;
}

/** A tiny StorageEvent: only `key` and `newValue` are read by the code under test. */
class StubStorageEvent extends Event {
    readonly key: string | null;
    readonly newValue: string | null;
    constructor(type: string, init?: { key?: string; newValue?: string }) {
        super(type);
        this.key = init?.key ?? null;
        this.newValue = init?.newValue ?? null;
    }
}

/** Fresh storage plus a `window` whose `dispatchEvent` is a spy, and a StorageEvent when the runtime has none. */
export function installBrowserGlobals(): void {
    store.clear();
    installLocalStorage();
    vi.stubGlobal('window', { dispatchEvent: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() });
    if (typeof globalThis.StorageEvent === 'undefined') {
        vi.stubGlobal('StorageEvent', StubStorageEvent);
    }
}
