---
name: reconnect-reload-clobbers-optimistic-save
description: Settings server-preference hooks copied from useClaudeRoutineConnection re-run their GET on every online flip; once made optimistic, that GET can land after the PUT and overwrite the new value with the old one.
metadata:
  type: project
---

Settings hooks for server-held preferences (useClaudeRoutineConnection, then useBriefLengthPreference, Dec 2026) share a template: `useEffect(() => load(), [accountId, isOnline, load])` plus an account-id ref that drops responses after an account switch. The guard only checks the ACCOUNT, never request order. When the hook became optimistic (radio moves at once, PUT in background), a reconnect-triggered GET still in flight can resolve after the user's choice and either flicker it back or leave the old value on screen while the server holds the new one.

Also: the account-switch reset in these hooks is near-dead — AppDataProvider's `account` is sticky to boot (switching reloads the tab), so accountId never changes on a mounted page. Don't rate findings that depend on a mid-life account switch as high.

Base UI 1.7 RadioGroup: arrow keys SELECT (onFocus → click), and Radio.Root is non-native, so `disabled` = aria-disabled + tabIndex -1 — focus is NOT lost, but each arrow step is a save.

**Why:** the template is copied for each new server-side preference; the order race only appears once the copy adds an optimistic update.
**How to apply:** when a new Settings preference hook appears, check whether load results are dropped once a save started after the load began (a request-sequence ref), not just on account change. Related: [[no-dom-hook-test-gap]].
