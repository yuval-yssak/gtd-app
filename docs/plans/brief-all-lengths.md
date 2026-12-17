# Briefs at all three lengths

Replaces the per-account generation preset shipped in 03b6446 / cc6051d. The preset decided which
ONE length the model wrote; changing it re-marked every open item and the sweep rewrote them, and
a Short brief overran its 80-char target (122 chars on 2b4a5437-aecf-445b-b29b-c13bf6e7f996,
because the system prompt still asked "why is it still open" and allowed running over).

## Decisions

1. **One model call writes all three lengths.** The response is `{ brief: null }` or
   `{ brief: { short, standard, detailed } }`. The notes are sent once, so the cost is close to one
   length. The length instructions move into the (cached) system prompt; the user turn carries no
   per-user part any more.
2. **Short is a headline: at most 8 words, usually 5–6**, naming the commitment only — no reason,
   no blocker. Standard stays one sentence ≈160 chars (what + why still open). Detailed ≈280 chars,
   a second sentence allowed.
3. **Storage stays backward compatible.** `itemBriefs.text` keeps the STANDARD text (old clients,
   `/v1`, MCP and pinned briefs keep working unchanged). New optional `variants: { short, detailed }`
   on `model` rows. Pinned (`user` / `agent`) briefs are one text, shown at every length.
4. **The display length is a view choice, not a generation input.** Settings keeps a per-account
   default (the existing `/account/brief-preferences` endpoint, now "Default brief length"); saving
   it no longer re-marks items or rewrites anything. The client caches the default per account so
   it applies offline.
5. **Per-page override.** A Short / Standard / Detailed switch on each page that shows briefs (the
   Weekly Review header, the item editor's Brief section) flips every brief on that page at once.
   It is a temporary override: it resets to the account default when you leave the page or reload.
6. **Migration.** A boot-time, convergent pass marks open items whose `model` brief has text but no
   `variants`; the normal sweep regenerates them. `length` on brief rows and batch requests becomes
   read-only legacy (kept in the snapshot schema — it must stay a superset of what old clients push).
7. **In-flight batches built with the old prompt** parse as `malformed_output` at harvest → counted
   `errored`; the item keeps its marker and is resubmitted with the new prompt.
8. **Public API / MCP:** `brief` gains `variants` (`{ short, detailed }` or absent). `text` is
   unchanged (standard).
