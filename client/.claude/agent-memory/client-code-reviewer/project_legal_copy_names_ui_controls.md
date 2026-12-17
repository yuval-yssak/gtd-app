---
name: legal-copy-names-ui-controls
description: privacy-policy.md names Settings controls by label and describes their effect (pinned by legalDocuments.test.ts); UI relabels/relocations leave the policy naming a control that no longer exists.
metadata:
  type: project
---

The privacy policy quotes Settings control labels and states what they do ("the 'Show briefs' switch in Settings hides them on that device"), and `client/src/tests/legalDocuments.test.ts` pins that exact phrase. A copy-only relabel of the control (feat/brief-length-preset, 2026-12-17: "Show briefs" → "Fold notes behind the brief", section Weekly review → Briefs) touched settings, e2e, CLAUDE.md and DATA_MODEL.md but not the policy — which was also factually wrong (the switch never hid briefs, it folded notes).

Section renames also strand "Settings → <Section>" breadcrumbs in api-server comments and docs/PUBLIC_API.md, which the client-only diff never greps.

**Why:** the policy is user-facing legal text; a stale control name is a promise users cannot find. The policy also promises to bump the effective date (`LEGAL_EFFECTIVE_DATE`) on any change.
**How to apply:** on any Settings label/section rename, `grep -rn` the old label across client/src/legal, docs/, api-server/src, mcp-server/src — not just client and e2e. Related: [[legal-copy-calendar-items-omit-routines]].
