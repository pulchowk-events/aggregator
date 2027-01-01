# Operations

Day-2 operations: keeping the bot running, tuning it, diagnosing it, backing it up, and recovering from the things that will eventually go wrong. For the conceptual model — what the bot actually does — read [`architecture.md`](architecture.md) first.

**Contents**
- [Keeping the process alive](#keeping-the-process-alive)
- [Configuration reference](#configuration-reference)
- [Tuning constants](#tuning-constants)
- [Monitoring](#monitoring)
- [Batch pipeline operations](#batch-pipeline-operations)
- [Backups](#backups)
- [Migration from a legacy deployment](#migration-from-a-legacy-deployment)
- [Setup wizard](#setup-wizard)
- [Troubleshooting](#troubleshooting)
- [Alerts](#alerts)
- [Log rotation](#log-rotation)

---

## Keeping the process alive

`node src/index.js` is the entry point. Nothing in the code restarts the process on its own — the `process.on('SIGINT'/'SIGTERM')` handlers do a clean shutdown, but re-launching after a crash or reboot requires an external supervisor. This is deliberate: a supervisor gives you real restart behavior for crashes, OOM, and hangs. A self-restart command doesn't.

Three supported patterns, in order of preference.

### systemd (Linux)

The cleanest option. Handles reboot, crash restart, log rotation, and env isolation.

`/etc/systemd/system/pulchowk-events-bot.service`:

```ini
[Unit]
Description=Pulchowk Events Bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=YOUR_USER
WorkingDirectory=/path/to/repo
ExecStart=/usr/bin/node src/index.js
Restart=on-failure
RestartSec=10
StandardOutput=append:/var/log/pulchowk-events/bot.log
StandardError=append:/var/log/pulchowk-events/bot-error.log
Environment="NODE_ENV=production"

# Hardening (optional but recommended)
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/path/to/repo/data /var/log/pulchowk-events

[Install]
WantedBy=multi-user.target
```

Then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pulchowk-events-bot
sudo systemctl status pulchowk-events-bot
journalctl -u pulchowk-events-bot -f
```

`Restart=on-failure` restarts on crash but not on clean shutdown — so `/shutdown` (which exits 0) leaves the bot down until you manually start it again. That's the correct behavior; `/shutdown` is meant for operator intervention.

### Task Scheduler (Windows)

Used when the bot runs on a Windows host and benefits from a warm Brave/Chrome profile for Cloudflare-gated sites.

Create a task:

- **Trigger:** At startup, delay 2 minutes (allows network to come up before the bot tries to log in)
- **Action:** Start a program — `cmd.exe` — arguments: `/c "cd /d D:\path\to\repo && node src\index.js"`
- **Settings:** "Run whether user is logged on or not" (checked), "Restart the task if it fails" (checked, every 5 minutes, up to 3 attempts)
- **Start in:** `D:\path\to\repo`

The `start-events-bot.bat` script at repo root does the `cd` for you:

```bat
@echo off
cd /d "%~dp0"
node src\index.js
```

Point the task's action at that batch file if you prefer. Right-click → Run starts it immediately.

To kill it cleanly before an update: Task Scheduler → find the task → End. Or in PowerShell: `Get-Process node | Where-Object { $_.Path -like '*pulchowk-events*' } | Stop-Process`.

**After pulling new commits to the Windows checkout, restart the task.** The running process keeps the old code in memory until restarted. Editing files on disk does nothing to the running process — `require()` already loaded them. This is the single most common "my fix didn't work" trap on Windows: the fix is committed and pulled, but the process is still running pre-fix code.

**Also restart after every `batch deploy`.** New extractors only get discovered at boot — a running process won't see them until it re-loads the registry. See [Batch pipeline operations](#batch-pipeline-operations) below.

### pm2 (cross-platform alternative)

Simpler than systemd but adds a dependency. Good for dev boxes or when you're not on Linux.

```bash
npm install -g pm2
pm2 start src/index.js --name pulchowk-events-bot
pm2 save
pm2 startup
```

`pm2 startup` prints a command that installs a system service to run pm2 itself on boot. Run that command.

`pm2 logs pulchowk-events-bot` tails output. `pm2 restart pulchowk-events-bot` after edits. `pm2 stop pulchowk-events-bot` for clean shutdown.

### What NOT to do

Do not run the bot under `nohup ... &` or `screen`/`tmux` alone. Those survive a terminal close, but not a crash or reboot. They're fine for a temporary test; not for a 24/7 deployment.

---

## Configuration reference

Three config layers, all loaded at boot:

1. **`.env`** — secrets and deployment identifiers. Bot runtime settings are read via [`src/config/env.js`](../src/config/env.js) and validated at startup. `EXTENSION_TOKEN` is a CLI-only setting used by batch paste and the scraper update wizard's DeepSeek Connect mode.
2. **`src/config/constants.js`** — behavioral tunables. Read-only at process start (except where the code explicitly reads from `cache.settings` at runtime, which overrides).
3. **`src/config/emojis.js`** and **`src/config/roles.js`** — server-specific IDs (emoji assets, hardcoded ping roles). Edit these files when forking to a different Discord server.

### `.env` keys

Required for full function — the bot logs a warning at boot for each missing value:

| Var | Purpose | Notes |
|---|---|---|
| `DISCORD_TOKEN` | Bot token | Bot won't log in without it. |
| `HOME_GUILD_ID` | The one guild the bot responds in | All commands are guild-scoped to this. Without it, `/scrape`, `/pending`, `/shutdown` refuse in every guild. |
| `LOGS_CHANNEL_ID` | Curated human-facing feed (scrape progress, post results, recoveries) | Falls back to console-only if unset. |
| `AUDIT_LOG_CHANNEL_ID` | Exhaustive audit trail mirror | The local `audit-log.jsonl` is still written regardless; this only affects the Discord mirror. |

Channel IDs (one per category — 18 total, 9 main + 9 test):

| Main | Test |
|---|---|
| `SPORTS_CHANNEL_ID` | `TEST_SPORTS_CHANNEL_ID` |
| `SOFTWARE_CHANNEL_ID` | `TEST_SOFTWARE_CHANNEL_ID` |
| `HARDWARE_CHANNEL_ID` | `TEST_HARDWARE_CHANNEL_ID` |
| `GAMING_CHANNEL_ID` | `TEST_GAMING_CHANNEL_ID` |
| `MUSIC_CHANNEL_ID` | `TEST_MUSIC_CHANNEL_ID` |
| `BUSINESS_CHANNEL_ID` | `TEST_BUSINESS_CHANNEL_ID` |
| `MISC_CHANNEL_ID` | `TEST_MISC_CHANNEL_ID` |
| `JOBS_CHANNEL_ID` | `TEST_JOBS_CHANNEL_ID` |
| `SCHOLARSHIPS_CHANNEL_ID` | `TEST_SCHOLARSHIPS_CHANNEL_ID` |

Optional:

| Var | Default | Purpose |
|---|---|---|
| `ALERTS_CHANNEL_ID` | — | Source-failure alert destination. Falls back to audit-log-only if unset. |
| `ALERTS_PING_ROLE_ID` | — | Role to ping on alerts. If unset, alerts post without a ping. |
| `JOBS_PING_ROLE_ID` | — | Role pinged on live job posts. `null` = no ping. |
| `SCHOLARSHIPS_PING_ROLE_ID` | — | Role pinged on live scholarship posts. `null` = no ping. |
| `WEB_PORT` | `3001` | Express dashboard API port. Also used to construct placeholder-image URLs (`http://127.0.0.1:<port>/placeholders/<name>.png`). |
| `DASHBOARD_API_KEY` | — | If set, mutating `/api/*` routes require `X-API-Key: <key>`. Unset = those routes are unauthenticated. **Set this in production.** |
| `DASHBOARD_ALLOWED_ORIGINS` | — | Comma-separated list of origins for CORS. Unset = open CORS (any origin allowed). **Set this in production.** |
| `BROWSER_EXECUTABLE_PATH` | — | Windows only. Path to Brave/Chrome binary. Used by scrapers so they launch from a real browser profile rather than bundled Chromium. |
| `BROWSER_USER_DATA_DIR` | — | Windows only. Path to the browser profile (e.g. `C:/Users/you/AppData/Local/BraveSoftware/Brave-Browser/User Data/Profile 9`). |
| `JOB_BROWSER_EXECUTABLE_PATH` | falls back to `BROWSER_EXECUTABLE_PATH` | Optional browser override for job scrapers. |
| `JOB_BROWSER_USER_DATA_DIR` | falls back to `BROWSER_USER_DATA_DIR` | Optional profile override for job scrapers. |
| `SCRAPE_CRON` | `0 */6 * * *` | Default scrape schedule (5-field cron). Overridable at runtime via `/settings set-schedule`. |
| `DEV_MODE` | `false` | Blocks live posting, autopost, sync writes, and other production-only actions when `true`; invalid non-empty values fail closed as `true`. |
| `EXTENSION_TOKEN` | — | Optional token for the batch CLI extension transport and scraper update wizard. It is not a bot-runtime setting. |
| `TEST_TO_LIVE_PROMOTION_DELAY_MINUTES` | `30` | Delay before eligible test posts are promoted to live. |
| `TEST_TO_LIVE_PROMOTION_SWEEP_CRON` | `*/5 * * * *` | Schedule for the test-to-live promotion sweep. |

**Role-ID values** — the three role vars (`ALERTS_PING_ROLE_ID`, `SCHOLARSHIPS_PING_ROLE_ID`, `JOBS_PING_ROLE_ID`) accept both forms:

- raw snowflake: `123456789012345678`
- mention-wrapped: `<@&123456789012345678>`

The bot normalizes either form on read. If you paste the full right-click "Copy Role ID" output from some Discord clients that include the mention wrapper, the bot unwraps it and renders a single ping. It also rejects anything that isn't a valid snowflake after normalization (no accidental pings from copy-paste garbage).

Supabase — bot archival:

| Var | Purpose |
|---|---|
| `SUPABASE_URL` | Bot archival project URL (e.g. `https://abc.supabase.co`) |
| `SUPABASE_SERVICE_ROLE_KEY` | Service-role JWT (starts `eyJ...`, 100+ chars) |
| `SUPABASE_EVENTS_TABLE` | Default `events`. Jobs share this table via a `type` column. |
| `SUPABASE_SCHOLARSHIPS_TABLE` | Default `scholarships`. |
| `SUPABASE_AUTOSYNC_INTERVAL_MINUTES` | Default `60`. |
| `SUPABASE_UPSERT_BATCH_SIZE` | Default `500`. Rows per upsert call. |

Supabase — website sync:

| Var | Purpose |
|---|---|
| `WEBSITE_SUPABASE_URL` | Public site project URL |
| `WEBSITE_SUPABASE_SERVICE_ROLE_KEY` | Service-role JWT |
| `WEBSITE_PAGE_LINKS_ENABLED` | Default `false`. Enables direct links to public event/job/scholarship detail pages. The bot upserts the matching listing row before posting. |
| `WEBSITE_TEST_PAGE_LINKS_ENABLED` | Default `false`. In `DEV_MODE`, explicitly permits a test-mode post to upsert only its own detail row; it does not enable full sync or pruning. Requires `WEBSITE_PAGE_LINKS_ENABLED=true`. |
| `WEBSITE_PUBLIC_URL` | Public website origin used to build `/{category}/{id}` detail-page URLs. Required when page links are enabled. |
| `WEBSITE_SYNC_ENABLED` | Default `true`. Set to `false` to disable entirely. |
| `WEBSITE_SYNC_DRY_RUN` | Default `false`. Set to `true` to log what *would* sync without writing. |
| `WEBSITE_EVENTS_TABLE` | Default `events`. |
| `WEBSITE_JOBS_TABLE` | Default `jobs`. |
| `WEBSITE_JOBS_SYNC_ENABLED` | Default `true`. Set to `false` to skip job sync. |
| `WEBSITE_SCHOLARSHIPS_TABLE` | Default `scholarships`. |
| `WEBSITE_SCHOLARSHIPS_SYNC_ENABLED` | Default `true`. Set to `false` to skip scholarship sync. |
| `WEBSITE_SYNC_BATCH_SIZE` | Default `50`. |
| `WEBSITE_SYNC_BATCH_DELAY_MS` | Default `200`. Pause between batches. |
| `WEBSITE_SYNC_CRON` | Default `0 * * * *`. Hourly safety net. |
| `WEBSITE_REVALIDATE_URL` | Optional. On-demand ISR webhook URL. |
| `WEBSITE_REVALIDATE_SECRET` | Secret for `X-Revalidate-Secret` header. |

Everything after this section assumes `.env` is populated. The setup wizard (`pulchowk-events setup`) can generate `.env` interactively — see [Setup wizard](#setup-wizard).

### Website detail-page links

The public site already serves detail pages at `/events/{uuid}`, `/jobs/{uuid}`, and `/scholarships/{uuid}`. Set `WEBSITE_PUBLIC_URL` to the public site origin and enable `WEBSITE_PAGE_LINKS_ENABLED`. Before a new announcement is sent, the bot maps the item using the same mapper and deterministic row ID as regular website sync, upserts that row into the matching website table, and then posts the direct detail-page URL. The page itself retains the source/apply link. If the row cannot be prepared or the upsert fails, the bot records a fallback and keeps the original source URL.

Test-channel detail links are opt-in through `WEBSITE_TEST_PAGE_LINKS_ENABLED`. With `DEV_MODE=true`, this permits only the single test item's row upsert; it does not permit full listing sync, pruning, or live posts. `WEBSITE_SYNC_DRY_RUN=true` still blocks the write. The row is durable in the configured website project and is not automatically removed by the test post. Existing `/r/...` links from older messages still depend on the legacy route and redirect rows, but no new announcement links to `/r/...`.

For compatibility during rollout, `WEBSITE_REDIRECTS_ENABLED` and `WEBSITE_TEST_REDIRECTS_ENABLED` are accepted as aliases only when the corresponding new page-link setting is unset. Prefer the `WEBSITE_PAGE_LINKS_ENABLED` names in all environments.

### Server-specific config files

**`src/config/roles.js`** — ping role IDs for the 7 hardcoded categories (sports, software, hardware, gaming, music, business, miscellaneous). Jobs and scholarships read from `.env` instead. When forking the bot to a new Discord server, edit this file to match that server's roles.

**`src/config/emojis.js`** — all custom emoji asset references. Emoji IDs are server-specific; every `<:name:1234...>` reference in this file breaks on a server that didn't upload that emoji. Fork protocol: right-click each emoji in your Discord → Copy ID → paste into `emojis.js`.

If a fork skips this step, event messages will show literal `<:sagename:123...>` text instead of emoji. Ugly but not broken.

---

## Tuning constants

Read-only at boot, most overridable at runtime via `/settings`. Located in [`src/config/constants.js`](../src/config/constants.js).

### Timeouts and windows

| Constant | Default | What it does | Runtime override |
|---|---|---|---|
| `TARGET_TIMEZONE` | `Asia/Kathmandu` | All date math anchors here | No |
| `AUTOPOST_LIVE_WINDOW_START_HOUR` | `6` | Live autopost won't fire before this hour | No |
| `AUTOPOST_LIVE_WINDOW_END_HOUR` | `22` | Live autopost won't fire after this hour | No |
| `AUTOPOST_IDLE_RETRY_MS` | `30000` | At `interval_minutes: 0`, wait this long between idle ticks | No |
| `STALE_RESERVATION_MS` | `90000` | Marker reservations older than this get Discord-verified | No |
| `MISSED_SCRAPE_LOG_THROTTLE_MS` | `1800000` | Cap on "missed scrape detected" Discord message rate | No |

### Dedup

| Constant | Default | What it does | Runtime override |
|---|---|---|---|
| `FUZZY_TITLE_SIMILARITY_THRESHOLD` | `0.85` | Levenshtein similarity threshold for events/jobs | No |
| `SCHOLARSHIP_FUZZY_TITLE_SIMILARITY_THRESHOLD` | `0.93` | Stricter threshold for scholarships (titles share boilerplate) | No |

### Queue behavior

| Constant | Default | What it does | Runtime override |
|---|---|---|---|
| `DEFAULT_AUTOPOST_MIN_LEAD_DAYS` | `3` | Minimum days until event date for autopost to consider it | `/settings set-lead-days` |
| `DEFAULT_NEEDS_ATTENTION_EXPIRY_DAYS` | `14` | Days a stuck item sits in pending before archival | `/settings set-needs-attention-expiry-days` |
| `MARKER_RETENTION_MS` | `180 days` | How long confirmed markers are kept before daily cleanup | No |
| `CACHE_CAP` | `1000` | Max entries per cache array | No |

### Alerts

| Constant | Default | What it does | Runtime override |
|---|---|---|---|
| `DEFAULT_SOURCE_ALERT_THRESHOLD` | `3` | Consecutive failures before alerting | No (config not currently exposed) |
| `DEFAULT_SOURCE_ALERT_COOLDOWN_MINUTES` | `60` | Min gap between alerts for the same source | No (config not currently exposed) |

Changing constants in `constants.js` requires restarting the process. Changing anything via `/settings` is instant.

---

## Monitoring

The bot's operational state lives in four places: `data/audit-log.jsonl`, `data/cache.json`, the Discord logs channel, and the terminal output of the running process.

### What you see during a scrape

Since the styled-output refactor, `scrapeAll` prints one line per source as it completes, not a silent wait followed by a summary. Expected format:

```
▶ Scrape cycle
────────────────────────────────────────────────────────────────
  N source(s) running in parallel

  ✓ PASS  aarambhait                3 items  ok                 8.2s
  ✓ PASS  cloudfactory             68 items  ok                25.3s
  · SKIP  adex                      0 items  empty              4.1s
  ⚠ WARN  itonics-innovation        0 items  timeout           45.0s
  ...

──────────────────────────── Scrape summary ────────────────────────

  pass       58
  empty       3
  fail        1 -- see failures above
  items     210
  duration  182.4s
```

Sources run in parallel; the lines appear in whatever order they finish. A source that takes longer than 3 seconds prints "still running" heartbeats so you can see the scrape is progressing, not hung.

The same styled output lands in the logs channel if `LOGS_CHANNEL_ID` is set.

### What to check daily

**1. Scrape health.** Every scrape run logs a `scrape_all_complete` entry:

```bash
tail -200 data/audit-log.jsonl | jq -r 'select(.category=="scrape_all_complete") | "\(.timestamp)\t\(.message)"' | tail -5
```

Expected: at least one entry per active scrape cron (every 6 hours by default). If the last entry is >12 hours old, the bot is stale or down.

Note that `website_sync` runs on a separate hourly schedule and can fire even when `scrape_all_complete` hasn't run recently — sync writes from stale cache in that case. A fresh `website_sync` entry doesn't mean scrapes are healthy; the two are independent.

**2. Source verdicts.** Every source reports its outcome:

```bash
tail -1000 data/audit-log.jsonl | jq -r 'select(.category=="scrape_all_complete") | .data.perSource | to_entries[] | "\(.key)\t\(.value.verdict)\t\(.value.itemCount)"' | sort | uniq -c
```

Expected: mostly `ok` verdicts. Any `dom_drift_*`, `blocked`, or repeated `empty` needs investigation. For each failing source, `src/core/messages.js` has a human-readable explanation and fix. `pulchowk-events verify <name>` renders the label + explanation + fix directly.

**3. Source-failure streaks.** Alert state per source:

```bash
node -e "
const EventsBot = require('./src/bot');
const bot = new EventsBot();
const snap = require('./src/scrapers/alerts').getAlertSnapshot(bot);
for (const s of snap) console.log(s.source, 'failures:', s.consecutiveFailures, 'last alert:', s.lastAlertAt ? new Date(s.lastAlertAt).toISOString() : 'never');
"
```

Sources with `consecutiveFailures >= 3` are actively broken. Investigate with `pulchowk-events diagnose <name>`, or jump straight to `pulchowk-events fix <name>` if the diagnosis is likely unambiguous.

**4. Post failures.** Every failed post logs its reason:

```bash
tail -500 data/audit-log.jsonl | jq -r 'select(.category=="post_event_outcome" and .data.ok==false) | "\(.timestamp)\t\(.data.title)\t\(.data.reason)"' | tail -20
```

Common reasons and what they mean:

- `already_posted` — dedup caught a duplicate. The system working correctly, not a bug.
- `no_image` — live gate blocked an imageless item. Post to Test, or add an image via Customize.
- `data_quality_warning` — live gate blocked a flagged item. Fix the field via Customize, or force-post.
- `category_paused` — a `/category pause` is active.
- `send_failed` — actual Discord API error. Check `discord_api_error` entries for the full trace.

Every reason has a `{ label, explanation, fix }` entry in `src/core/messages.js`. `postEventToCategory` prints one human-readable line per attempt — check the console or logs channel for what just happened.

**5. Marker consistency.** The daily maintenance cron (3 AM by default) runs `consistency_check`:

```bash
tail -1000 data/audit-log.jsonl | jq -r 'select(.category=="consistency_check") | "\(.timestamp)\t\(.message)"' | tail -3
```

Expected: `No discrepancies between cache.postedEvents and marker files`. Discrepancies require investigation but aren't urgent — they usually reflect a very rare crash-recovery scenario and the next startup reconciliation will resolve them.

**6. Image enrichment coverage.** Every job that scrapes with a null image tries to derive one from `<meta og:image>` or a placeholder. Check the audit log for how often enrichment fires:

```bash
tail -500 data/audit-log.jsonl | jq -r 'select(.category=="sanitize_scraped_event" and (.data.image == null)) | "\(.data.source)\t\(.data.title)"' | head -20
```

If a source consistently fails enrichment, the site has no `og:image` meta and no favicon. That's expected for some sites — `assets/placeholders/<source>.png` should cover them. If a source shows null images *and* has no placeholder PNG, run `pulchowk-events placeholders --only <name>` to generate one.

### What to check when something feels wrong

**"Nothing is posting."** In order:

```bash
# Is the bot still running?
ps -ef | grep "node src/index.js" | grep -v grep

# Is autopost actually active?
node -e "const b = new (require('./src/bot'))(); console.log(JSON.stringify(b.autopostConfig, null, 2));"

# What's in the pending queue?
node -e "const b = new (require('./src/bot'))(); console.log('pending:', b.cache.pendingEvents.length, 'posted:', b.cache.postedEvents.length);"

# Why is autopost skipping?
tail -100 data/audit-log.jsonl | jq -r 'select(.category=="autopost_filter_skip") | "\(.data.title)\t\(.data.filter)"' | tail -20
```

The last command is the most useful. Filter names:
- `past_filter` — event date is in the past
- `too_soon_filter` — event is < `autopostMinLeadDays` away
- `has_image_filter` — item has no valid image (live only)

**"The bot is posting duplicates."** This should be impossible with the marker system, but if it happens:

```bash
# Count markers for a title
grep -l "target title" data/posted-channel-markers/*.json | wc -l

# What's in the marker?
grep -l "target title" data/posted-channel-markers/*.json | head -1 | xargs cat | jq .
```

If the marker exists with `postedAt` but the item was still re-posted, that's a marker-path bug (the second post didn't find the first marker). File it — that's a real code issue.

If the marker has a `reservedAt` but no `postedAt`, and it's older than 90 seconds, the marker is stale — reconciliation should have kicked in. Check `discord_reconciliation` entries for the story.

**"A source is producing 0 items."** Run:

```bash
pulchowk-events diagnose <name>
```

That reports every selector, which one broke, and what alternatives currently match. For a formal verdict that exercises the full extractor, `pulchowk-events verify <name>`. Then match the verdict to a fix:

- `dom_drift_listing` → listing selectors stale
- `dom_drift_detail` → detail selectors stale
- `blocked` → captcha / Cloudflare, needs warm browser profile
- `empty` → site genuinely has nothing
- `parse_failed` → runtime error, check console

`pulchowk-events fix <name>` automates the unambiguous cases. The repair path depends on the source's maintenance origin — see [`scrapers.md#when-a-source-drifts`](scrapers.md#when-a-source-drifts) for how to determine the origin and which path to use.

**"The website is out of sync with Discord."**

```bash
# In Discord
/website-sync health
/website-sync now  # to reconcile
```

The health command diffs the bot's eligible set against the website's rows for each of the three tables (events, jobs, scholarships). `missing` = should be on the site but isn't. `orphans` = on the site but shouldn't be. Both get reconciled by `now`.

**"Autopublish isn't crossposting new live posts."** The wrap fires on every successful live post, but only crossposts if the target channel is an Announcement channel and the just-posted message wasn't removed by the dedupe sweep. Check:

```bash
# Was autopublish even attempted?
tail -100 data/audit-log.jsonl | jq -r 'select(.category | test("autopublish")) | "\(.timestamp)\t\(.category)\t\(.message)"' | tail -20
```

What you might see:

- **`autopublish — Crossposted <messageId> in <channelId>`** — working correctly.
- **`autopublish_skipped` with `reason: not_crosspostable`** — the channel is a plain text channel, not an Announcement channel. Fix in Discord: Channel Settings → Overview → Channel Type → Announcement. Text channels cannot be crossposted; this isn't a bot bug.
- **`autopublish_skipped` with `reason: was_duplicate`** — the just-posted message was removed by the immediately-preceding dedupe sweep as a duplicate of an older message. The older one is already out; nothing to publish. This is the correct guard against re-publishing duplicates.
- **`autopublish_error`** — `message.crosspost()` threw. Usually rate limiting. The error payload names the Discord error code.
- **No `autopublish*` entries at all** — either `autopublishEnabled` is false (`/autopublish status`), or the post wasn't a live post (test-mode posts never trigger autopublish), or the extension didn't attach (check boot log for `🧩 [ext] Attached N command(s)`).

---

## Batch pipeline operations

The batch pipeline onboards many sources at once. It stores run state under `data/batch/<run-id>/` and copies verified-passing extractors into `src/scrapers/` only at deploy. Verification uses the normal scraper path and may warm `data/og-image-cache.json`. Full walkthrough is in [`batch.md`](batch.md); this section is the operator's view.

### When you run a batch

Typical operator workflow for onboarding a set of new job sources:

```bash
# 1. Prepare URLs (one per line)
cat > /tmp/new-companies.txt << 'EOF'
https://company-a.com/careers
https://company-b.com/jobs
...
EOF

# 2. Run the whole pipeline (init → discover → retry-rejected → generate → check → paste → auto → deploy → report)
pulchowk-events batch run /tmp/new-companies.txt --run 2026-11-15-companies
# Add --no-retry-rejected to skip automatic recovery of rejected URLs.

# 3. Review + commit the deployed extractors
git status src/scrapers/
git add src/scrapers/extractors/jobs/ src/scrapers/sources/jobs/
git commit -m "feat(scrapers): add N batch-generated job sources"

# 4. Restart the bot so it picks up the new sources
# (systemd / Task Scheduler / pm2 — see Keeping the process alive)
```

### What you see during a batch run

Batches share the styled output with `scrapeAll`:

```
▶ Batch Verify
────────────────────────────────────────────────────────────────
31 extractor(s) · 10 worker(s) · 60s timeout/site · est ~50s

  ░░░░░░░░░░░░░░░░░░░░░░░░  starting

  ▸ 10 worker(s) · dynamic queue · 31 site(s) · 60s timeout/site

  [+  0.0s] → dispatch aarambhait
  [+  0.0s] → dispatch aegishms
  ...
  [+ 12.4s]   PASS   aarambhait                3 items · ok               8.9s
  [+ 14.3s]   PASS   dlytica                   9 items · ok               8.2s
  [+ 16.8s]   FAIL   itonics-innovation        0 items · Took too long    45.0s
             The extractor did not finish within the per-site timeout.
             This usually means the site is slow, or the extractor is
             doing too many page loads. Next step: Run
             `pulchowk-events batch refine --only itonics-innovation`.
```

Per-source rows appear in real time as workers finish. Failures get the full human-readable explanation from `src/core/messages.js`, not a raw reason code.

### When a deployed batch-maintained source drifts

Batch-maintained and hand-maintained sources are structurally identical — same two-file shape, same `runSource()` orchestrator, same failure modes, same `{items, meta}` contract. The distinction matters only for **how you repair them**. Hand-maintained sources get fixed by hand; batch-maintained sources get regenerated with `batch refine` (do not hand-edit — refine preserves the ability to retry with the LLM in the loop). To determine which origin a source is, check its first commit — full walkthrough in [`scrapers.md#when-a-source-drifts`](scrapers.md#when-a-source-drifts).

If the source is batch-maintained:

```bash
# 1. Confirm the failure
pulchowk-events verify <name>

# 2. Find which batch run produced it
git log --oneline --follow src/scrapers/extractors/jobs/<name>.js | head -3

# 3. Refine in the original run
pulchowk-events batch refine --run <run-id> --only <name>
pulchowk-events batch paste  --run <run-id> --only <name>
pulchowk-events batch verify --run <run-id> --only <name>

# 4. If it passes, redeploy
pulchowk-events batch deploy --run <run-id> --only <name>
git add src/scrapers/
git commit -m "fix(scrapers): refine <name> after drift"

# 5. Restart the bot
```

The refine step appends the failure log to the prompt so the LLM sees its own error. Standalone `batch refine` defaults to two attempts and accepts `--max-attempts`; the `batch run` auto loop defaults to five attempts via its own `--max-attempts` flag. If the configured limit is reached, inspect the run's results and repair or remove the source deliberately.

### Inspecting a batch run

```bash
# Everything waiting on you
pulchowk-events batch status --run <run-id>

# Per-site audit trail
tail -50 data/batch/<run-id>/audit.jsonl | jq .

# Verify results per site
for f in data/batch/<run-id>/results/*.json; do
  jq -r '"\(.pass) \(.reason) \(.name)"' "$f"
done

# What templated vs pasted
jq -r 'to_entries[] | select(.value.templatedBy) | "\(.key) \(.value.templatedBy)"' data/batch/<run-id>/classes.json
```

### Batch deploy: safety

`batch deploy` will not overwrite existing extractors unless `--force`. If a source is already in `src/scrapers/`, either the batch is trying to deploy a site whose extractor was previously written by hand (review the situation manually) or you're re-deploying a refined extractor (use `--force` deliberately).

The deploy step runs `node --check` on every file before copying. A malformed extractor never reaches `src/`.

### Batch run directory size

Each run stores raw HTML for every URL. Run directories are not auto-pruned. Clean up old runs periodically:

```bash
# Delete runs older than 30 days
find data/batch -maxdepth 1 -type d -mtime +30 -not -name batch -not -name latest.txt -exec rm -rf {} \;
```

Keep the most recent few runs — they're the reference state for `batch refine` when a deployed extractor drifts.

### Restart after deploy is mandatory

`batch deploy` copies files into `src/scrapers/` but the running bot has already loaded the old registry. New extractors will not fire until the process restarts. Restart the supervisor's task after every deploy (systemd restart, Task Scheduler End+Run, pm2 restart).

---

## Backups

The bot's entire state is in `data/`. Four files/directories matter:

| File | Contains | Can be regenerated? |
|---|---|---|
| `data/cache.json` | pending/posted/skipped/expired events, settings | **No** — losing it means re-scraping everything and re-posting it |
| `data/posted-channel-markers/` | authoritative "was this posted" truth | **No** — losing it means re-posting previously-posted items |
| `data/audit-log.jsonl` | forensic record | No, but it's append-only and less critical |
| `data/og-image-cache.json` | derived per-domain og:image / favicon URLs | Yes, on next scrape (30-day TTL, cache rebuilds automatically) |
| `assets/placeholders/` | committed generated placeholder PNGs | Yes, `pulchowk-events placeholders` |

Back up the first three on a schedule. The last two are convenient but regenerable.

Simplest reliable approach: a daily cron on the same host.

```bash
# /etc/cron.daily/pulchowk-events-backup
#!/bin/bash
set -e
BACKUP_DIR=/var/backups/pulchowk-events
mkdir -p "$BACKUP_DIR"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
cd /path/to/repo
tar -czf "$BACKUP_DIR/data-$STAMP.tar.gz" \
    data/cache.json \
    data/posted-channel-markers \
    data/og-image-cache.json \
    assets/placeholders

# Keep 30 days
find "$BACKUP_DIR" -name 'data-*.tar.gz' -mtime +30 -delete
```

Restore procedure: stop the bot, extract the tarball over the repository root, and start the bot. Startup reconciliation will fix any inconsistency between the restored cache and any newly-created markers.

`/backup` in Discord downloads `cache.json` on demand — useful before a migration or a big cleanup operation, but not a scheduled-backup replacement.

---

## Migration from a legacy deployment

If the bot previously ran with `cache.json`, `posted-channel-markers/`, and `audit-log.jsonl` at the repo root (pre-`data/` layout), the migration command copies them into `data/` without touching the source.

```bash
# Stop the bot first
pulchowk-events maintenance migrate --from /path/to/old/repo --dry-run
```

The dry-run prints every file it will copy, every cache array it will migrate, and the marker count. It does **not** modify anything.

If the counts match what you expect:

```bash
pulchowk-events maintenance migrate --from /path/to/old/repo --confirm
```

The script:

- Copies (never moves) `cache.json`, `audit-log.jsonl`, and every marker file
- Aborts if `data/cache.json` already exists and is non-trivial (>100 bytes) — prevents accidentally overwriting a live installation's cache
- Backs up any existing `data/cache.json` before writing
- Exits cleanly with a summary

**After migration, the old repo is unaffected.** Its `cache.json` and markers still live at the original paths. Only the new bot reads `data/`. This is deliberate — if the new bot has a problem, you can shut it down and restart the old one with no data loss.

Boot the new bot, check the log for:

```
✅ Bot logged in as ...
✅ Slash commands registered to guild ...
🌐 Website sync starting (mode: LIVE)
```

Then run `/status` in Discord. Expected: `pending`, `posted`, `skipped` counts matching the source cache. `lastCheck` should be a recent timestamp (from the source cache). First scrape will update it.

Verify no re-posting happened: the first full scrape after migration should produce no new items (all dedup keys already in `postedEventKeys`) and no `post_event_outcome` successes for items that were previously posted.

---

## Setup wizard

For a fresh deployment from zero. If you already have a working `.env`, skip this.

```bash
# Via the CLI (preferred)
pulchowk-events setup --demo   # mock data, writes data/demo-setup.env
pulchowk-events setup          # real

```

The wizard is interactive, requires a TTY, and never writes `.env` without showing you a diff and asking for confirmation.

**Steps:**

1. **Open prerequisite docs.** Prompts to open Discord Developer Portal, Supabase Dashboard, and Node.js downloads. Optional.
2. **Discord token.** Prompts for a bot token. Validates 3-segment structure.
3. **Guild selection.** Lists every guild the bot is a member of. Prompts to pick one. Verifies the bot has `ManageChannels` / `ManageRoles` in that guild.
4. **Category channels.** For each of the 9 categories, prompts either "pick an existing channel" (lists them) or "create one" (asks for a name, creates via `guild.channels.create()`). 18 channels total — main and test per category.
5. **Logs / audit / alerts channels.** Same pick-or-create flow for the three operational channels.
6. **Ping roles.** For each of 9 categories, prompts pick-or-create for its ping role. 7 hardcoded, 2 written to `.env` (`JOBS_PING_ROLE_ID`, `SCHOLARSHIPS_PING_ROLE_ID`).
7. **Supabase — bot archival.** Prompts for URL + service_role key. Tests connection. If any table is missing, offers to copy the `CREATE TABLE` SQL and open the Supabase SQL editor.
8. **Supabase — website.** Same flow, different project.
9. **Dashboard.** Generates a random `DASHBOARD_API_KEY`, sets `DASHBOARD_ALLOWED_ORIGINS` to `http://localhost:6234`.
10. **Browser profile (optional).** Prompts for Brave/Chrome executable path and user data directory. Windows only; safely skippable on Linux.
11. **Write `.env`.** Shows diff (added keys, updated keys, unchanged). Confirms before writing. Backs up existing `.env` to `.env.bak.<timestamp>`.
12. **Boot test (real mode only).** Launches `node src/index.js` in a 15-second child process, checks for "Bot logged in as". Does not disturb the currently-running bot.

**Demo mode differs in three ways:**

- Uses mock Discord and Supabase adapters (no real API calls)
- Writes to `data/demo-setup.env` instead of `.env`
- Skips the boot test

Use demo mode to train the flow, or to inspect the wizard before running it on a real deployment.

**Undo:** delete `.env` (or restore from `.env.bak.<timestamp>`), then delete any channels/roles the wizard created. The wizard doesn't tag anything, so identify its output by name — `⚽┃sports`, `💼┃jobs-internships`, etc. — matching the defaults in `CATEGORY_SPEC`.

**After setup completes:** every committed source under `src/scrapers/` is available to the bot — nothing more to install. The registry discovers them on first boot. To onboard more, see [Batch pipeline operations](#batch-pipeline-operations) or [`batch.md`](batch.md).

---

## Troubleshooting

Symptom-indexed. Each entry: what you see → diagnostic command → resolution.

### "Bot won't start"

```bash
node src/index.js 2>&1 | head -30
```

Look for:
- `Cannot find module ...` → `npm install` not run, or the missing module is a broken require path
- `DISCORD_TOKEN is not set` → `.env` missing or wrong path
- `HOME_GUILD_ID is not set` → commands will refuse globally until set
- `Error: Cannot find module './discord/onReady'` → half-deleted install, re-clone
- `login failed: An invalid token was provided` → stale token, reset via Developer Portal

### "Bot logs in but slash commands don't appear"

- Check `HOME_GUILD_ID` in `.env` matches the guild you're testing in
- Run `/status` — if it works, commands registered
- Commands can take up to 60 seconds to propagate after a fresh registration
- If still missing after 2 min: check console for `❌ Failed to register slash commands` — usually a permissions issue (bot needs `applications.commands` scope)

### "Slash commands appear in a guild OTHER than HOME_GUILD_ID"

That's a bug, not intended behavior. Every command — base, extension, `/supabase`, `/website-sync` — should be guild-scoped to `HOME_GUILD_ID` and nowhere else. If they show up in a foreign guild, the admin gate still blocks them from *working* there, but they shouldn't even be visible.

Check the boot log for these four lines:

```
✅ Slash commands registered to guild <ID> only (N command(s)).
✅ [ext] Registered N extension command(s) to guild <ID> only.
✅ [supabase] Registered N command(s) to guild <ID> only.
✅ [websiteSync] Registered N command(s) to guild <ID> only.
```

Every one must end with `to guild <ID> only`. If any of them says `Registered N command(s).` without that suffix, that module fell back to `Routes.applicationCommands` (global). That's a code regression — the registration path in that file uses `Routes.applicationGuildCommands` and the fix is to restore it. File an issue with the log line.

### "0 items scraped"

```bash
pulchowk-events diagnose <name>
pulchowk-events fix <name>
```

`diagnose` reports which selector broke and what currently matches instead. `fix` applies the fix automatically when the diagnosis is unambiguous, then re-verifies. If neither resolves it, `pulchowk-events verify <name>` gives the formal verdict — full playbook in [`scrapers.md#when-a-source-drifts`](scrapers.md#when-a-source-drifts).

The most common cause is selector drift — the site changed its DOM and the extractor's `pickOne`/`pickAll` chain didn't catch it. The repair path depends on the source's maintenance origin — see [`scrapers.md#when-a-source-drifts`](scrapers.md#when-a-source-drifts) for how to determine the origin and which path to use.

### "Post failed: no_image"

Live posts require a valid image URL. Scholarships are exempt. Jobs are usually covered automatically by image enrichment (og:image derivation), but a site with neither og:image nor a favicon needs a placeholder PNG.

Check if the placeholder exists:

```bash
ls assets/placeholders/<source>.png
```

If not:

```bash
pulchowk-events placeholders --only <source>
```

Then retry the post. If the placeholder exists but `hasValidImage` still rejects it, the bot can't fetch its own Express route — check that `WEB_PORT` is set and the Express server is running (it starts at boot after the Discord login).

Manual fallback: open `/pending`, find the item, click **Customize**, paste any valid image URL. Or click **Post to Test** to skip the live gate.

### "Post failed: data_quality_warning"

The item has unresolved field-level issues ("date" containing an emoji, "price" containing a category name, etc). The warning text names the field.

- Open `/pending`, find the item, click **Customize**, fix the flagged field
- Or click **Post to Test** to bypass the live gate (test posts don't check warnings)
- Or force-post with the `/pending` confirm step (the "Yes, post it anyway" button)

### "Autopost keeps saying 'nothing eligible'"

The idle log throttles to once per 5 minutes. Check the audit log for the actual reasons:

```bash
tail -100 data/audit-log.jsonl | jq -r 'select(.category=="autopost_filter_skip") | "\(.data.title)\t\(.data.filter)"' | tail -20
```

If the last entry is >5 minutes old, autopost may not be active. Check `/autopost status`.

### "Live posts stopped after 10 PM"

Correct behavior. Live autopost is capped to 6 AM–10 PM Nepal time because live posts ping roles. Test autopost has no such window.

To override, edit `AUTOPOST_LIVE_WINDOW_*_HOUR` in `src/config/constants.js` and restart.

### "cache.json was corrupted"

The bot quarantines corrupt caches automatically:

```bash
ls data/cache.json.bak.*
```

Pick the most recent backup, restore it:

```bash
cp data/cache.json.bak.<timestamp> data/cache.json
npm start
```

The `cache_corruption_fallback` audit entry names the quarantine path. If the corrupt file has valid content but one bad byte, `jq . data/cache.json.bak.<ts>` may still parse it — in that case you can fix the byte and restore.

### "Bot is in multiple guilds but only responds in one"

Correct behavior. `HOME_GUILD_ID` gates every command and every interaction. Adding the bot elsewhere grants no access. This is what stops someone adding the bot to a foreign server and running `/shutdown`.

If the bot IS responding in a foreign guild, that's a real bug — check `unauthorized_guild` audit entries.

### "Website sync says 'Prune ABORTED'"

The website sync runs three independent tables (events, jobs, scholarships). A prune abort preserves the existing site rows and now reports the orphan/existing counts plus the configured automatic cap:

- `empty_eligible_set` — 0 eligible items but existing rows in the target table. Almost always a scrape failure upstream. Check the last scrape's per-source verdicts.
- `delete_threshold_exceeded` — >50% of bot-origin rows would be pruned. A scrape probably returned a wrong-shaped set. Verify with `/website-sync health`.
- `prune_limit_exceeded` — the orphan count is above `max(WEBSITE_SYNC_PRUNE_MIN_ABS, floor(existing × WEBSITE_SYNC_PRUNE_MAX_FRACTION))`. Defaults are 10 rows and 10%; for example, 50/269 orphans exceeds the 26-row automatic cap.

These guards refuse deletion; they do not prove the rows are stale. Run `/website-sync health`, inspect the current eligible set and scrape verdicts, then fix the cause and sync again. If the rows are confirmed stale, `/website-sync prune` is the explicit force option and bypasses the threshold guard. Do not raise the automatic threshold just to silence an alert. Per-table aborts are independent — a bad event scrape cannot block jobs or scholarship sync/pruning.

### "Club posts are missing from the website"

Set `WEBSITE_CLUBS_SYNC_ENABLED=true` and confirm `WEBSITE_CLUBS_CONFIRM_HOST` exactly matches the host in `WEBSITE_SUPABASE_URL`. The normal hourly website sync then reconciles enabled clubs and saved recent posts from `data/instagram/clubs.json` and `data/instagram/posts.json`; `/website-sync now` runs it immediately. This recovers transient failures from the non-blocking Discord post hook on the next sync.

Club reconciliation uses batched idempotent upserts and never prunes `club_posts`: the local post cache is intentionally bounded, so missing old cache entries are not evidence that website history is stale. `/website-sync health` reports missing tracked clubs and saved posts, not historical orphans. Club images are not re-downloaded on each reconciliation; use the existing image-enabled backfill path when image recovery is needed.

### "Website sync runs but nothing reaches the site"

Eligible item gates:

- `hasValidImage` — no image → excluded (jobs usually pass via og:image derivation, but a source without a placeholder PNG gets filtered)
- data-quality warnings — flagged → excluded
- blacklisted — matches `/blacklist` rules → excluded
- user-collision — a user-submitted event on the same date shares at least one substantive word (≥4 chars, word-boundary, not a stopword like "nepal"/"the"/"event") with the bot event → excluded. Titles that share only stopwords or only short common words like "AI" do NOT collide.

Run `/website-sync health` to see the counts. If `expected` is much higher than `existing`, gates are filtering aggressively. Check `/pending` for flagged items.

### "A source-failure alert arrived"

The alert means: this source has returned non-`ok` verdicts N scrapes in a row (default 3), where N ≥ `DEFAULT_SOURCE_ALERT_THRESHOLD`.

What to do:

```bash
# One command: diagnose and auto-fix if unambiguous
pulchowk-events fix <source-name>

# If it couldn't auto-fix, get the diagnosis for manual repair
pulchowk-events diagnose <source-name>
```

The verdict matches the alert's `Why:` line. Follow the corresponding fix in [`scrapers.md#when-a-source-drifts`](scrapers.md#when-a-source-drifts) — the repair path depends on the source's maintenance origin.

Alerts have a 60-minute cooldown per source — an ongoing outage won't re-ping more than once per hour. The audit log records every failure, but the Discord alert is throttled to avoid noise during an extended outage.

If the alert arrives but `pulchowk-events verify <source-name>` returns `verdict: ok` — the source may have recovered. Check the actual scrape log:

```bash
grep '<source-name>' data/audit-log.jsonl | tail -5 | jq .
```

### "The bot is looping, posting the same item repeatedly"

This should be impossible. The marker file is the guarantee. If it happens:

1. Stop the bot immediately
2. Check the markers for the looping item's title:

```bash
grep -l "title snippet" data/posted-channel-markers/*.json
```

3. If no markers exist for that (title, channel) pair, the post is failing at the reserve step — check `reserve_posted_marker` audit entries.
4. If markers exist but posts still go out, the marker-path computation is producing different hashes on each call — that's a real code bug (dedup key not stable across calls), file it with the audit trail.

### "The pending queue keeps growing but nothing gets posted"

Two causes:

1. **Gates are rejecting.** Check `post_event_outcome` audit entries for `reason` distribution:

```bash
tail -1000 data/audit-log.jsonl | jq -r 'select(.category=="post_event_outcome" and .data.ok==false) | .data.reason' | sort | uniq -c | sort -rn
```

If most failures are the same reason (`no_image`, `data_quality_warning`), that's the actual problem — items are being scraped badly, not failing to post. Every reason now has a `{ label, explanation, fix }` entry in `src/core/messages.js`; check the console output for the full human-readable text of the most common one.

2. **Autopost isn't running.** Check `/autopost status`. All tracks off = nothing will post automatically; `/pending` manual posting still works.

### "/undo says 'Couldn't locate the live message'"

Expected refusal, not a bug. `handleUndo` refuses when it can't find the live message in either:
- `bot._ext.recentPosts` — the in-memory registry of the last 20 live posts (lost on restart)
- a scan of the last 25 messages per live channel (missed if the message has since drifted out of the window)

Reverting the cache here would strand the item: it would move back to `pending`, but its marker at the original channel would still be confirmed, so the next post attempt would see `already_posted` and refuse. The bot refuses the undo cleanly instead of silently creating a zombie.

Three options, in order of preference:

- **`/edit-live query:"<title>"`** — edit the existing live message in place (same title-match rules, but no cache mutation on failure)
- **`/cleanup item_type:<type>`** — force-remove from cache (drops the marker too, allowing a clean re-post)
- **Manually delete the Discord message in the channel**, then retry `/undo` — this clears the scanned-channel state so the undo can proceed normally

### "A fix was committed but the running bot doesn't reflect it"

The running process has the old code in memory. `require()` loads modules once at boot; editing files on disk has no effect until restart.

Confirm the running process is actually on the new commit:

- **On WSL/dev**: `ps -ef | grep "node src/index.js"` gives the PID. `ls -l /proc/<pid>/cwd` confirms the checkout. `stat -c '%y' /proc/<pid>` gives boot time — compare with `git log -1 --format='%ci'` for the fix's commit time. If boot is before the commit, the running process is pre-fix.

- **On Windows** (Task Scheduler): `Get-Process node | Select-Object Id, StartTime, Path`. Same comparison — `StartTime` vs the fix's commit time. If start is before, restart the task.

Restart the process (systemd `systemctl restart`, Task Scheduler "End" then "Run", pm2 `restart`). Then re-verify the behavior.

### "Placeholder image URL returns 404"

The bot serves placeholder PNGs from its own Express server at `http://127.0.0.1:<WEB_PORT>/placeholders/<name>.png`. If that URL 404s:

1. **Check the PNG exists on disk:**

```bash
ls assets/placeholders/<name>.png
```

2. **Check the file is a valid PNG:**

```bash
file assets/placeholders/<name>.png
# should say: PNG image data, 1024 x 1024
```

3. **Check the Express server is running.** If the bot is running (Task Scheduler / systemd shows active), the server should be up. Test with `curl -sI http://127.0.0.1:6234/placeholders/<name>.png | head -3` — expect `HTTP/1.1 200 OK`.

4. **If the PNG doesn't exist**, regenerate it: `pulchowk-events placeholders --only <name>`.

5. **If the Express server isn't running**, restart the bot. The `/placeholders/:name` route only exists after `server.js` registers — a stale process from before the route was added won't serve it.

If the bot is running with a `WEB_PORT` you didn't expect, `curl` on the wrong port returns "Cannot GET". Check `.env` for the actual port.

### "Batch run says 'run dir already exists'"

Expected behavior. `batch init` refuses to overwrite an existing run directory — it would corrupt the run's state (dumps, generated extractors, results). Two options:

```bash
# Pick a different run-id
pulchowk-events batch run urls.txt --run <new-id>

# Or delete the old run if it's truly abandoned
rm -rf data/batch/<old-id>
pulchowk-events batch run urls.txt --run <old-id>
```

Before deleting, check if the old run has `generated/*.js` files worth keeping — those are verified extractors. If they're already committed to `src/scrapers/`, the run is disposable.

### "Batch paste is stuck on 'waiting for clipboard'"

In manual mode, the poller is waiting for a reply that passes three checks: JS syntax (`node --check`), identity (`does the code reference the current site?`), and verdict parsing. If you're stuck:

- **Check the warning line.** If it says "does not reference `<name>`" — the clipboard has a previous site's reply. Copy the correct one.
- **Check that the clipboard is not still holding the prompt.** The poller waits for a change; if you never pasted the reply, it stays silent forever.
- **Check the timeout.** Default 300s per prompt. If you took longer, it skipped the site. Re-run `batch paste --only <name>`.
- **Ctrl+C aborts cleanly.** No state is lost; re-run resumes at the same site.

If extension mode is enabled, check that `EXTENSION_TOKEN` matches the extension bridge configuration and that exactly one open provider tab matches the selected provider. Use `batch paste --manual` to switch to clipboard mode while troubleshooting.

### "Batch verify exit code 1 but report shows 0 hard failures"

`batch verify` exits 1 whenever at least one site failed verify. `batch report` returns 0 only when every site is PASS, REJECT-URL, or REJECT-BLOCKED. The two exits disagreeing means verify found failures that report classifies as `LLM-NOT-CAREERS` or `LLM-REDIRECT` — those are "not extractor failures, they're next-step-pending", but batch verify doesn't know that yet.

Check the report's bucket counts. If all failures are in `LLM-NOT-CAREERS` or `LLM-REDIRECT`, run `batch follow` or update `urls.txt`; verify's exit code doesn't reflect the semantic state.

### "Batch deploy refuses to overwrite"

`batch deploy` won't overwrite existing extractors in `src/scrapers/` unless `--force`. This is deliberate — a source already committed means a human put it there, and silently rewriting would clobber that decision.

Two cases:

- **Redeploying after `batch refine`** — use `--force` (the human just decided to regenerate)
- **Trying to deploy a source that was hand-maintained** — stop. The batch shouldn't be overwriting hand-maintained sources. Either the run-id is wrong or `urls.txt` includes a source it shouldn't.

If you're not sure which case, `git log --oneline --follow src/scrapers/extractors/jobs/<name>.js` shows the commit history. A single commit from a batch means "safe to `--force`"; multiple commits or a hand-edit means "leave it".

---

## Alerts

Source-failure alerts are a separate subsystem from the audit log.

**What fires them:** a source has returned non-`ok` verdicts for `DEFAULT_SOURCE_ALERT_THRESHOLD` consecutive scrapes (default 3). Non-`ok` means: `blocked`, `dom_drift_listing`, `dom_drift_detail`, `empty`, `parse_failed`, `extractor_not_implemented`. Note that `empty` is included — a source that goes from posting 15 items to 0 consistently is a failure, not "the site has no events."

**What un-fires them:** a single `ok` verdict resets the streak to 0. No waiting, no aging-out.

**What they say:** source name, type, streak count, threshold, one-line reason, and the last verdict status. If `ALERTS_PING_ROLE_ID` is set, they also ping that role.

**Cooldown:** 60 minutes per source. Once an alert has fired, that source won't alert again for 60 minutes even if the streak keeps growing. Every failure is still logged to `audit-log.jsonl` regardless — the cooldown only throttles the Discord ping.

**Configuration:**

- `ALERTS_CHANNEL_ID` — destination channel. Unset = alerts only go to `audit-log.jsonl`, no Discord ping.
- `ALERTS_PING_ROLE_ID` — role to ping. Unset = alert posts without a ping. Accepts raw snowflake or `<@&...>` wrapper.
- `DEFAULT_SOURCE_ALERT_THRESHOLD` in `constants.js` — streak count. Default 3.
- `DEFAULT_SOURCE_ALERT_COOLDOWN_MINUTES` in `constants.js` — cooldown. Default 60.

**When one arrives:** treat it as a paging-level signal. Run `pulchowk-events fix <source>` — it diagnoses and, if the diagnosis is unambiguous, applies the fix and re-verifies. If it can't fix, `pulchowk-events diagnose <source>` gives the selector-level detail for manual repair. The repair path depends on the source's maintenance origin — see [`scrapers.md#when-a-source-drifts`](scrapers.md#when-a-source-drifts) for how to determine the origin and which path to use.

If the verdict is `blocked`, that's often transient (Cloudflare had a bad moment) — wait an hour and re-check. If it's `dom_drift_*`, the source needs a fix — schedule it. If it's `empty`, investigate whether the site changed or is genuinely between events.

**What they are NOT:** alerts for individual post failures, data-quality warnings, or transient Discord API errors. Those go to `audit-log.jsonl` and (for some) the logs channel. Alerts are specifically for source-level problems that need human attention.

---

## Log rotation

Three log surfaces, each with its own rotation behavior. Plus batch run directories, which are not logs but have a similar footprint concern.

### `data/audit-log.jsonl`

Rotates automatically at 5000 lines or 5 MB, whichever comes first. On rotation, keeps the most recent 5000 entries and drops the rest. No archive is created — the design philosophy is "the audit log is a rolling window of recent activity, not a permanent record."

For permanent retention: `/backup` downloads `cache.json`, not the audit log. If you need historical audit data, periodically copy `data/audit-log.jsonl` to an archive location before it rotates.

### Discord logs channel

Rotates naturally — Discord's own message history is the rotation. No code-level management; the channel just accumulates. If it grows too noisy, archive it periodically (Discord supports archiving to a new channel).

The logs channel is separate from the audit channel. Logs = human-facing curated feed, styled via `src/core/ui.js` (banners, per-source rows, summaries). Audit = exhaustive record mirror (which also truncates each entry to 1500 chars in the Discord embed — the local file has the full entry).

### `data/cache.json`

Not a log, but rotation-adjacent: capped at 1000 entries per array (`pendingEvents`, `postedEvents`, `skippedEvents`, `expiredEvents`, `needsAttentionExpiredEvents`). When an array exceeds the cap, the oldest entries are silently dropped. This is why `republish-all` can only re-upload the most recent 1000 posted items, not the entire history.

### `data/batch/<run-id>/`

Not a log either, but worth flagging because it accumulates. Each batch run stores raw HTML for every URL. Run directories are never auto-pruned. Clean up old runs periodically:

```bash
# Delete runs older than 30 days
find data/batch -maxdepth 1 -type d -mtime +30 -not -name batch -not -name latest.txt -exec rm -rf {} \;
```

Before deleting, check if `generated/*.js` in the run has extractors that aren't already committed to `src/scrapers/`. A run whose passers are all deployed is disposable; a run whose passers haven't been deployed is the only copy of those extractors.

### Console output / supervisor logs

The bot writes to stdout and stderr liberally — scrape progress (now styled with `src/core/ui.js`), per-source completion lines, post outcomes with human-readable reason labels, error traces. Under systemd this goes to `journalctl`; under Task Scheduler it goes to whatever file you redirected to; under pm2 it goes to `pm2 logs`.

None of this is persisted by the bot itself. Rotation is entirely the supervisor's responsibility:

- systemd: `journalctl --vacuum-time=30d` on a monthly cron
- Task Scheduler / file redirect: `logrotate` equivalent, or truncate the file periodically
- pm2: `pm2 install pm2-logrotate` provides automatic rotation

The bot doesn't care — it just writes; the supervisor handles retention.

### `data/og-image-cache.json`

Not a log, but rotation-adjacent. Contains one entry per hostname (og:image URL, favicon URL, fetch timestamp). Cache TTL is 30 days per entry; stale entries are re-fetched on the next scrape. File size is bounded by the number of unique hostnames across all sources. No manual rotation needed.

### `assets/placeholders/`

Not a log. One PNG per source, generated by `pulchowk-events placeholders`. Total size scales with the source count (~20-30 KB per source). Regenerate with `--force` if a source's display name changes; otherwise static.

### Marker files

`data/posted-channel-markers/*.json` — one file per (item, channel) pair, capped at `MARKER_RETENTION_MS` (180 days by default). A daily cron sweeps markers older than the retention window:

```bash
# Every day at 3 AM (piggybacked on the consistency check)
```

Markers within the retention window are authoritative — do not delete them manually. Deleting a marker means the bot will consider that (item, channel) pair as "never posted" and will re-post on the next scrape.

If markers need to be cleared for a specific reason (a test deployment, a recovery from a bad state), do it via `/undo` (which releases a single marker) or by stopping the bot and deleting marker files, then running the migration script with `--dry-run` first to understand what you're about to re-post.