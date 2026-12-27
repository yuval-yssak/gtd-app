/**
 * How far behind the wall clock the advertised pull/bootstrap cursor is held. Op `(ts, _id)`
 * identities are allocated at write time (see lib/opIdentity.ts), but allocation and the Mongo
 * commit are not atomic: a concurrently-built batch, an event-loop stall, or cross-instance clock
 * skew can land an op in the collection AFTER a pull has already read past its `ts`. Because the
 * client cursor is strictly forward-only, that op would be permanently skipped. Holding the
 * advertised cursor this far back means every op committed within the window is re-checked by the
 * next pull — re-delivery is idempotent (LWW snapshots), losing an op is not. Five seconds
 * comfortably covers commit lag and NTP-level skew without meaningfully growing pull payloads.
 *
 * The commit door (`lib/commitEntityChanges.ts`) stamps its ops inside a transaction, where they
 * stay invisible until the commit: its time limits (`lib/transactionRetry.ts`) are set against
 * this number, and it reports a commit that took longer.
 */
export const CURSOR_HOLDBACK_SECONDS = 5;
