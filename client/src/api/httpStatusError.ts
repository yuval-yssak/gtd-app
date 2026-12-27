/**
 * The server answered, with a status that is neither success nor one of the refusals that have
 * their own error (401 `SyncAuthError`, 412 `SessionUserMismatchError`). Carrying the status lets
 * a caller tell "the server said no" from "the server could not be reached".
 *
 * In its own module so syncClient.mock.ts can re-export it (see syncAuthError.ts for why).
 */
export class HttpStatusError extends Error {
    readonly status: number;

    constructor(context: string, status: number) {
        super(`${context} ${status}`);
        this.name = 'HttpStatusError';
        this.status = status;
    }
}
