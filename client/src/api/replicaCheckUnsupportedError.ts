/**
 * The server has no replica-check routes (404): it predates them, or was rolled back past them.
 * Not a failure — the device simply cannot prove anything against this server, and says nothing.
 */
export class ReplicaCheckUnsupportedError extends Error {
    constructor(context: string) {
        super(`${context} 404: this server has no replica check`);
        this.name = 'ReplicaCheckUnsupportedError';
    }
}
