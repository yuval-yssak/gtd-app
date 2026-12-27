# API Server Deployment

## Infrastructure

| Component | Service | Details |
|---|---|---|
| **Backend** | Google Cloud Run | `gtd-api` (production), `gtd-api-staging` (staging), region `us-central1` |
| **Container images** | Google Artifact Registry | Built from `api-server/Dockerfile`, pushed per deploy |
| **Database** | MongoDB Atlas | Shared cluster, separate databases per environment |
| **API proxy** | Cloudflare Worker | `workers/api-proxy/` routes custom domains to Cloud Run |
| **Frontend** | Cloudflare Pages | Static SPA build from `client/` |

### Environments

| Environment | App URL | API URL |
|---|---|---|
| production | https://getting-things-done.app | https://api.getting-things-done.app |
| staging | https://staging.getting-things-done.app | https://api-staging.getting-things-done.app |

---

## How to Deploy

### Push-triggered (recommended)

Push to the `staging` or `production` branch when `api-server/**` files have changed. This triggers `.github/workflows/deploy-api.yml` automatically.

```bash
git push origin main:staging       # deploy to staging
git push origin main:production    # deploy to production (requires reviewer approval)
```

### Manual dispatch

```bash
./scripts/deploy.sh api staging       # triggers workflow via gh workflow run
./scripts/deploy.sh api production
```

Or directly in the GitHub Actions UI: [Deploy API workflow](https://github.com/yuval-yssak/gtd-app/actions/workflows/deploy-api.yml) -> "Run workflow" -> select environment.

### Monitor progress

```bash
gh run list --workflow=deploy-api.yml
gh run watch <run-id>
```

Or visit: https://github.com/yuval-yssak/gtd-app/actions/workflows/deploy-api.yml

---

## GitHub Environments

Configured at https://github.com/yuval-yssak/gtd-app/settings/environments

Each environment (`production`, `staging`) holds its own set of secrets and variables. The `production` environment has required reviewers enabled — pushes to the `production` branch require approval before the deploy job runs.

### Secrets (per environment)

| Secret | Purpose |
|---|---|
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | Workload Identity Federation provider for keyless auth |
| `GCP_SERVICE_ACCOUNT` | Service account email for Cloud Run deploys |
| `MONGO_DB_URL` | MongoDB Atlas connection string |
| `GOOGLE_OAUTH_APP_CLIENT_ID` | Google OAuth client ID |
| `GOOGLE_OAUTH_APP_CLIENT_SECRET` | Google OAuth client secret |
| `GH_OAUTH_CLIENT_ID` | GitHub OAuth client ID |
| `GH_OAUTH_CLIENT_SECRET` | GitHub OAuth client secret |
| `BETTER_AUTH_SECRET` | Session signing key (64+ chars); also encrypts the Google/GitHub sign-in tokens Better Auth stores — rotating it signs every user out and invalidates those tokens |
| `VAPID_PRIVATE_KEY` | Web Push VAPID private key |
| `CALENDAR_ENCRYPTION_KEY` | AES key encrypting stored Google OAuth tokens |
| `CRON_SECRET` | Shared secret every Cloud Scheduler job sends as `x-cron-secret` — webhook renewal and the brief sweep (see "Calendar webhook renewal" and "Brief sweep" below). Renamed from `CALENDAR_WEBHOOK_CRON_SECRET` on 2026-09-21; see "Operator steps for the rename" |
| `ANTHROPIC_API_KEY` | Item-brief generation (sweep + on-demand) |

### Variables (per environment)

| Variable | Example |
|---|---|
| `GCP_PROJECT_ID` | `gtd-app` |
| `MONGO_DB_NAME` | `gtd` / `gtd_staging` |
| `BETTER_AUTH_URL` | `https://api.getting-things-done.app` |
| `CLIENT_URL` | `https://getting-things-done.app` |
| `VAPID_PUBLIC_KEY` | (base64url-encoded public key) |
| `VAPID_SUBJECT` | `mailto:admin@getting-things-done.app` |
| `CALENDAR_WEBHOOK_URL` | `https://api.getting-things-done.app/calendar/webhooks/google` |
| `WEBHOOKS_ENABLED` | `true` (outbound webhook delivery worker; empty = off) |
| `MCP_PRIVATE_USER_IDS` | (optional) comma-separated Done user ids allowed on `/mcp/private`, the MCP endpoint whose tools carry no destructive flag; empty = closed to everyone |
| `BRIEF_REVIEW_SWEEP_COOLDOWN_MS` | (optional) minimum gap between two `POST /maintenance/briefs/sweep-mine` runs for one user; defaults to 10 minutes (`600000`) |
| `BRIEF_GENERATE_PER_10MIN` | (optional) per-user cap on model calls for brief generation — `POST /v1/items/:id/brief/generate` AND the inline hook share it; defaults to `30` |
| `BRIEF_INLINE_ON_WRITE` | **Operator switch, not set anywhere.** `1` regenerates an item's brief ~30 s after each first-party / API edit (write-path escape hatch, `lib/brief/briefInlineHook.ts`). Server-originated writes (GCal inbound, routine generator, brief writes) never trigger it; inline generations charge the same per-user cap as the endpoint and run strictly one at a time, so a large `/sync/push` flush cannot fan out into a burst of model calls. Leave unset: the Message Batches sweep is the primary path. |
| `CLAUDE_ROUTINE_FAKE` | **Test-only — never set in a deployed environment.** `1` makes starting a Claude routine ("Ask Claude") return a fake `https://claude.ai/code/session_fake_<askId>` session without calling Anthropic (used by the e2e API webServer). The server refuses to boot with it under `NODE_ENV=production` (`config.ts`). |
| `BRIEF_FAKE_MODEL` | **Test-only — never set in a deployed environment.** `1` makes brief generation return `[fake] <first sentence of the notes>` without calling Anthropic (used by the e2e API webServer). The server refuses to boot with it under `NODE_ENV=production` (`config.ts`). |

**The deploy replaces the full env-var set.** `deploy-api.yml` writes every entry above into `env.yaml` and deploys with `--env-vars-file`, so a value set out-of-band with `gcloud run services update` survives only until the next deploy. Every permanent env var MUST live in the GitHub environment; a missing secret deploys as an empty string (it does not preserve the previous value).

---

## Dockerfile

Multi-stage build in `api-server/Dockerfile`:

1. **Builder stage** (Node 24 Alpine): installs all deps, compiles TypeScript to `build/`
2. **Runtime stage** (Node 24 Alpine): installs production deps only, copies compiled output, exposes port 8080

Cloud Run sets `PORT=8080` automatically. The app reads `process.env.PORT` and defaults to 4000 for local dev.

**Note:** The Dockerfile uses `npm install` instead of `npm ci` because optional WASM dependencies (`@emnapi/*`) resolve differently on macOS vs Linux, causing `npm ci` to fail when the lock file was generated on macOS.

---

## Workflow Details (`deploy-api.yml`)

The workflow:

1. Checks out the repo
2. Authenticates to GCP via **Workload Identity Federation** (keyless — no service account key file)
3. Configures Docker to push to Artifact Registry
4. Builds the image from repo root (`docker build -f api-server/Dockerfile .`) and tags it with the commit SHA
5. Pushes the image to Artifact Registry
6. Deploys to Cloud Run with environment variables written to a YAML file (avoids shell escaping issues with special characters in secrets)
7. Registers `GET /health` as the revision's **startup probe** (`--startup-probe`, 5 s period, 48 attempts = the default 240 s budget). The endpoint round-trips a 2 s-bounded Mongo `ping` (`api-server/src/routes/health.ts`). A Mongo that is unreachable at boot already fails the revision on its own — `start()` rejects before the port opens and logs one `[boot] startup failed` line with the cause (grep for it under the failed revision) — so the probe's value is the pool dying between boot and readiness, and giving uptime checks a URL that means "can serve" rather than "process is up" (`/version`).

The environment selection (`production` or `staging`) determines:
- Which GitHub Environment's secrets/variables are used
- Which Cloud Run service to deploy to (`gtd-api` vs `gtd-api-staging`)

---

## API Proxy (Cloudflare Worker)

The `workers/api-proxy/` Cloudflare Worker routes requests from the custom domains to the Cloud Run services:

- `api.getting-things-done.app` -> `gtd-api` Cloud Run service
- `api-staging.getting-things-done.app` -> `gtd-api-staging` Cloud Run service

This provides a stable domain with Cloudflare's edge network in front of Cloud Run.

---

## Calendar webhook renewal (Cloud Scheduler)

GCal→GTD sync is push-driven: Google POSTs to `/calendar/webhooks/google` whenever a watched
calendar changes. Watch channels expire after ~7 days, so something must renew them — and because
Cloud Run scales to zero, the renewal must survive the server being asleep. Two layers exist:

1. **In-process timer** (`api-server/src/lib/webhookRenewal.ts`) — hourly sweep + one sweep at every
   cold start. Since 2026-09-26 `config.ts` `shouldStartWebhookRenewalTimer` turns it off in deployed
   environments (`NODE_ENV=production`) **once `CRON_SECRET` is set** — the sign that layer 2 can run — so a
   production deploy that has not been provisioned yet keeps this best-effort path instead of losing renewal.
2. **Cloud Scheduler job** — Google-managed cron that POSTs
   `https://<api-domain>/calendar/webhooks/renew` hourly with the `x-cron-secret` header.
   The incoming request wakes a sleeping instance, which is the whole point.

Both layers renew expiring/lapsed channels and, when a channel had already lapsed (a notification
gap existed), run a catch-up sync to drain changes Google made while no webhooks were flowing.

### The shared secret

**Create both jobs together when provisioning an environment:** once `CRON_SECRET` is set the server turns
its in-process renewal fallback off (`config.ts` `shouldStartWebhookRenewalTimer`, boot log
`[boot] webhook renewal timer off`), so a secret set for the brief sweep alone leaves nothing renewing watch channels.

`CRON_SECRET` is ONE secret per environment shared by every scheduler-driven endpoint (webhook
renewal here, the brief sweep below — both gate on `auth/cronSecret.ts` `requireCronSecret`). It
must hold the same value in **three places**:

| Place | Set via |
|---|---|
| Cloud Scheduler job header (every job) | `gcloud scheduler jobs update http <job> --update-headers "x-cron-secret=<value>"` |
| Cloud Run env var | GitHub environment secret → next deploy (see env-replacement warning above) |
| GitHub environment secret | `gh secret set CRON_SECRET --env staging\|production` |

To rotate: generate (`openssl rand -hex 32`), update the GitHub secret, deploy, then update EVERY
scheduler job's header. The endpoints 401 any mismatch (and every caller while the env var is
empty), so rotate the job headers last.

### Operator steps for the rename (`CALENDAR_WEBHOOK_CRON_SECRET` → `CRON_SECRET`)

The code on `feat/item-brief` reads only `CRON_SECRET` and only the `x-cron-secret` header. Until
these steps are done in an environment, deploying that code there 401s the renewal job. Per
environment (staging first, production when calendar sync goes live there):

1. Create the GitHub environment secret with the **same value** the old one holds (no rotation
   yet — one moving part at a time):
   `gh secret set CRON_SECRET --env staging --body "$(gh secret get … )"` is not possible (secrets
   are write-only), so copy the value from your password manager / the scheduler job:
   `gcloud scheduler jobs describe gtd-staging-calendar-webhook-renew --project gtd-app-project-491308 --location us-central1 --format="value(httpTarget.headers)"`
   then `gh secret set CRON_SECRET --env staging`.
2. Switch the renewal job's header name (add the new, drop the old):
   ```bash
   gcloud scheduler jobs update http gtd-staging-calendar-webhook-renew \
     --project gtd-app-project-491308 --location us-central1 \
     --update-headers "x-cron-secret=<value>" --remove-headers "x-webhook-cron-secret"
   ```
   The old server code ignores the new header and 401s the job until step 3 lands — an hour of
   missed renewals is harmless (channels last ~7 days).
3. Deploy (`./scripts/deploy.sh api staging`) — `deploy-api.yml` now writes `CRON_SECRET`.
4. Verify: the `curl` in "Verify it works" below returns 200 with `-H "x-cron-secret: $SECRET"`
   and 401 without.
5. Create the brief-sweep job (next section) with the same header.
6. Delete the old GitHub secret: `gh secret delete CALENDAR_WEBHOOK_CRON_SECRET --env staging`.
7. Rotate last, once everything is green, following "To rotate" above.

### Current jobs

| Environment | Job | Schedule | Status |
|---|---|---|---|
| staging | `gtd-staging-calendar-webhook-renew` (project `gtd-app-project-491308`, `us-central1`) | `17 * * * *` UTC | live since 2026-07-02 |
| production | `gtd-prod-calendar-webhook-renew` (same project + region) | `17 * * * *` UTC | live since 2026-09-26 (manual run → 200). Created with `gcloud scheduler jobs create http gtd-prod-calendar-webhook-renew --project gtd-app-project-491308 --location us-central1 --schedule "17 * * * *" --time-zone UTC --uri https://api.getting-things-done.app/calendar/webhooks/renew --http-method POST --attempt-deadline 300s --headers "x-cron-secret=<production CRON_SECRET>"`; the production `CRON_SECRET` is a distinct value from staging's |

### Verify it works

```bash
# Auth + endpoint check (200 with the secret, 401 without):
curl -sS -w "\n%{http_code}\n" -X POST https://api-staging.getting-things-done.app/calendar/webhooks/renew \
  -H "x-cron-secret: $SECRET"                # → {"renewed":N,"failed":M} 200

# Force a run:
gcloud scheduler jobs run gtd-staging-calendar-webhook-renew \
  --project gtd-app-project-491308 --location us-central1

# Confirm hourly hits are landing (user-agent Google-Cloud-Scheduler, status 200):
gcloud logging read 'resource.type="cloud_run_revision" resource.labels.service_name="gtd-api-staging" httpRequest.requestUrl:"webhooks/renew"' \
  --project gtd-app-project-491308 --limit 5 \
  --format="value(timestamp,httpRequest.status,httpRequest.userAgent)"
```

---

## Brief sweep (Cloud Scheduler)

Item briefs (`docs/plans/item-brief.md`) are generated primarily through the Anthropic **Message
Batches** API at half price: every tick, `POST /maintenance/briefs/sweep` harvests any batch that
has ended (writing `origin: 'model'` rows through the compare-and-set writer, so a result whose
item changed meanwhile is discarded and an authored brief is never overwritten) and then submits
ONE new batch of up to 2 000 targets across all users (skip-rule rows for short notes are written
locally and never sent). While a batch is `processing` the sweep submits nothing, so the cadence
can be as tight as you like without piling up requests. Bookkeeping lives in the `briefBatches` /
`briefBatchRequests` collections (`docs/DATA_MODEL.md`).

**Only OPEN items are targeted** — `inbox`, `nextAction`, `calendar`, `waitingFor`, `somedayMaybe`.
A brief is a Weekly-Review affordance and a `done` / `trash` item is never reviewed, so generating
one is spend that can never be read. Briefs already written for closed items are kept (an item can
be revived), they are simply never regenerated. See `docs/plans/item-brief.md` § Targeting scope.

**Target selection is an indexed lookup, not a scan.** `items.briefStale` marks the items whose
title/notes/status may have moved since their brief row; `ItemsDAO` stamps it on every write and
the brief writers settle it, so the sweep reads only what is marked, through the partial index
`brief_stale_targets` (`{user, briefStale, status}`). Settled items carry `briefStale: false`,
which the partial filter excludes — in the steady state the index holds zero keys and the selection
examines zero documents.

The endpoint is gated by `requireCronSecret` — the same `CRON_SECRET` / `x-cron-secret` pair as
webhook renewal — and is NOT session-authed. Body `{ "limit": N }` (1–2000, default 2000) is
optional. Two overlapping hits serialize in-process; the later one finds the batch in flight.

The companion `POST /maintenance/briefs/sweep-mine` is session-authed (the Weekly Review calls it
on open): it writes skip rows for the caller's stale short-note live items and generates at most
50 briefs for live items whose title + notes checksum changed, in the background, one at a time,
at most once per user per `BRIEF_REVIEW_SWEEP_COOLDOWN_MS` (10 min). It never touches the batch
pipeline and does not charge the on-demand per-user cap.

### Jobs

The job targets the **public API domain** with a normal deadline. It did not always: between
2026-09-21 and the `briefStale` fix below it had to bypass Cloudflare via the raw Cloud Run URL
with a 900 s deadline, because selection re-derived the whole backlog on every tick.

<details>
<summary>History — why the raw-Cloud-Run workaround existed, and why it is gone</summary>

Measured on staging on 2026-09-21, hitting Cloud Run directly: 300.0 s → **504**, 249.3 s → 200,
103.0 s → 200, 88.5 s → 200, 300.0 s → **504**. Roughly half of all attempts hit Cloud Run's own
`timeoutSeconds: 300`, and the Cloudflare Worker fronting both API domains cut at 100 s well
before that. An 89 s run did **zero** work (`harvested: 0`, `submitted: 0`, `inFlight: true`) —
the cost was target selection, not generation.

Root cause: "does this item need a brief?" could not be a database predicate. The comparison hash
was computed in Node from the item's title + notes, so `findBriefTargets` fetched and hashed EVERY
item of every user on every tick — 23 852 documents per tick on the staging corpus (11 926 items
across 2 users, walked once per status group), ~12 MB over the wire from a throttled Atlas M0.

Fixed by two changes that compose: the `items.briefStale` marker (selection is now a bounded
indexed lookup) and restricting targeting to open statuses (90 % of the staging corpus is
`done`/`trash`). On the same seeded corpus, documents examined per tick went 23 852 → 1 204 with
work to do → **0** in the steady state.
</details>

```bash
# staging
gcloud scheduler jobs create http gtd-staging-brief-sweep \
  --project gtd-app-project-491308 --location us-central1 \
  --schedule="*/15 * * * *" --time-zone="Etc/UTC" \
  --uri="https://api-staging.getting-things-done.app/maintenance/briefs/sweep" \
  --http-method=POST \
  --headers "x-cron-secret=<value>,Content-Type=application/json" \
  --message-body='{}' \
  --attempt-deadline=300s

# production (create only once ANTHROPIC_API_KEY + CRON_SECRET are set there)
gcloud scheduler jobs create http gtd-production-brief-sweep \
  --project <production-project> --location us-central1 \
  --schedule="*/15 * * * *" --time-zone="Etc/UTC" \
  --uri="https://api.getting-things-done.app/maintenance/briefs/sweep" \
  --http-method=POST \
  --headers "x-cron-secret=<value>,Content-Type=application/json" \
  --message-body='{}' \
  --attempt-deadline=300s
```

Selection is now negligible, so what is left to bound is the HARVEST: 2 000 results is 2 000
sequential compare-and-set writes on an M0 cluster. 300 s is ample for that and matches Cloud
Run's own ceiling; if an attempt ever approaches it, lower `limit` in the message body
(`{"limit":500}`) rather than loosening the schedule.

**The staging job is currently PAUSED** — it was paused while half its attempts 504'd. Resume it
after deploying this fix:

```bash
gcloud scheduler jobs resume gtd-staging-brief-sweep --project gtd-app-project-491308 --location us-central1
# and point it back at the public domain with a normal deadline:
gcloud scheduler jobs update http gtd-staging-brief-sweep \
  --project gtd-app-project-491308 --location us-central1 \
  --uri="https://api-staging.getting-things-done.app/maintenance/briefs/sweep" \
  --attempt-deadline=300s
```

The first tick after the deploy has more to do than usual: the boot-time backfill marks every
pre-existing item, and the sweep then drains that backlog 2 000 at a time over the following ticks.
Selection stays bounded throughout — the backlog lives in the index, not in a scan.

| Environment | Job | Schedule | Status |
|---|---|---|---|
| staging | `gtd-staging-brief-sweep` | `*/15 * * * *` UTC | **live** (ENABLED, public domain, 300 s deadline — verified 2026-09-26) |
| production | `gtd-prod-brief-sweep` | `*/15 * * * *` UTC | live since 2026-09-26 (manual run → 200); same flags as the staging job with `--uri https://api.getting-things-done.app/maintenance/briefs/sweep` and the production `CRON_SECRET` |

### Rollout + verify

```bash
# Auth + endpoint check (200 with the secret, 401 without):
curl -sS -w "\n%{http_code}\n" -X POST https://api-staging.getting-things-done.app/maintenance/briefs/sweep \
  -H "x-cron-secret: $SECRET" -H "Content-Type: application/json" -d '{"limit":50}'
# → {"harvest":{"harvested":0,"pending":0,...},"submit":{"submitted":N,"skipped":M,"inFlight":false,"batchId":"msgbatch_…"}}

# Force a tick:
gcloud scheduler jobs run gtd-staging-brief-sweep --project gtd-app-project-491308 --location us-central1 \
  --account <the GCP project owner's account>

# Watch the batch land (status flips processing → harvested within ~1 h typically, ≤ 24 h):
mongosh "$STAGING_URI" --quiet --eval 'db.getSiblingDB("gtdStagingDB").briefBatches.find().sort({createdTs:-1}).limit(3)'

# How much backlog is left (0 ⇒ converged; this is the sweep's own progress signal).
# Count open items only: a done or trashed item keeps `briefStale: true` forever because the
# sweep never briefs it, so an unfiltered count never reaches 0.
mongosh "$STAGING_URI" --quiet --eval 'db.getSiblingDB("gtdStagingDB").items.countDocuments({briefStale:true, status:{$nin:["done","trash"]}})'
```

The curl must return in **well under 10 s**, with or without work to do. If it does not, selection
has regressed — check that the `brief_stale_targets` index exists
(`db.items.getIndexes()`) and that `briefStale` is not set on the whole collection.

Backfill is automatic: `loadDataAccess` marks every pre-marker item at boot (one server-side
`updateMany`, no separate script) and the following ticks drain it 2 000 at a time. It is
**convergent**, not just idempotent — it claims only items that have never carried the field, so
the many cold starts a scale-to-zero service goes through never re-mark a settled item.
Check the Anthropic Console for spend after the first harvested batch before creating the
production job.

---

## Gotchas

- **SSE is single-process**: The in-memory SSE connection registry doesn't work across multiple Cloud Run instances. Cloud Run is configured with `max-instances=1` to avoid this. Scaling beyond one instance would require Redis pub/sub.
- **Deploys are two steps, and the second is required**: the workflow runs `gcloud run deploy --no-traffic` and then promotes with `gcloud run services update-traffic --to-latest`. `--no-traffic` pins traffic to the revision that was live before the deploy and turns off the service's float-to-LATEST behaviour, so if the promote step is ever removed or skipped the service keeps serving the *old* revision indefinitely while the job still reports success. A final step verifies the serving revision matches the latest ready one, so a stalled rollout fails the job. The split exists because `--max-instances=1` means a new revision cannot start until the old instance drains, and open SSE streams can hold that off for tens of minutes — a deploy on 2026-09-22 took 59m and `gcloud run deploy` timed out at ~56m even though the revision was healthy. See also the 120s SSE stream lifetime cap in `api-server/src/routes/sync.ts`, which bounds how long a tab can keep an instance busy.
- **Cold starts**: Cloud Run scales to zero. First request after idle may take 2-3 seconds for Node.js to start + MongoDB connection to establish.
- **`npm install` vs `npm ci`**: The Dockerfile intentionally uses `npm install` due to cross-platform lock file issues (see note above).
- **Production requires reviewer approval**: The `production` GitHub Environment has required reviewers. The workflow will pause and wait for approval before deploying.
- **Calendar encryption key**: Not currently in the deploy workflow env vars. Must be added to GitHub Environment secrets if calendar integration is deployed. Changing `CALENDAR_ENCRYPTION_KEY` invalidates all stored OAuth tokens.
- **Service Worker updates**: After deploying a new frontend build, the PWA service worker activates immediately (`skipWaiting`). Users need to reload once to pick up new JS/CSS. Offline users may see broken pages until they reload (see `client/README.md` for details).
