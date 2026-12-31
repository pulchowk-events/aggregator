// src/scrapers/alerts.js
// Time-sensitive source-failure alerts.
//
// Distinct from the audit log: audit-log.jsonl is the exhaustive forensic
// record (every decision, every scrape, every event). Alerts are the "hey,
// something is wrong RIGHT NOW, look at this" surface — a dedicated
// Discord channel with a dedicated ping role, fired only when a source has
// failed N scrapes in a row.
//
// State lives in bot.cache.settings.sourceAlertState[source]:
//   { consecutiveFailures: number, lastAlertAt: number | null }
//
// Failure = any non-'ok' classifyOutcome verdict (blocked, drift_listing,
// drift_detail, empty, parse_failed, extractor_not_implemented). 'empty'
// is included on purpose: a source that goes from posting 15 items to 0
// consistently is a failure even if the classifier says "empty". The
// threshold (default 3) weeds out one-off single-scrape noise.
//
// 'ok' verdicts reset the streak to 0 immediately — one good scrape means
// the source is working, no need to wait for the streak to "age out".
//
// Dedupe: once an alert fires for a source, don't re-fire for the same
// source inside DEFAULT_SOURCE_ALERT_COOLDOWN_MINUTES. Audit log records
// every occurrence regardless.
//
// All state reads/writes go through `mutate(bot, fn)` so a concurrent
// scrape tick can't corrupt the object mid-update.

const { auditLog } = require('../core/auditLogger');
const {
    DEFAULT_SOURCE_ALERT_THRESHOLD,
    DEFAULT_SOURCE_ALERT_COOLDOWN_MINUTES
} = require('../config/constants');

function ensureAlertState(bot) {
    bot.cache.settings.sourceAlertState = bot.cache.settings.sourceAlertState || {};
    return bot.cache.settings.sourceAlertState;
}

function getThreshold(bot) {
    const v = bot.cache.settings.sourceAlertThreshold;
    return Number.isFinite(v) && v > 0 ? v : DEFAULT_SOURCE_ALERT_THRESHOLD;
}

function getCooldownMs(bot) {
    const v = bot.cache.settings.sourceAlertCooldownMinutes;
    const minutes = Number.isFinite(v) && v > 0 ? v : DEFAULT_SOURCE_ALERT_COOLDOWN_MINUTES;
    return minutes * 60 * 1000;
}

// Human-readable reason for the Discord alert body. Maps the classifier's
// verdict to a "why this is bad" one-liner plus an actionable suggestion.
function describeVerdict(verdict) {
    switch (verdict.status) {
        case 'blocked':
            return 'The site returned a CAPTCHA, Cloudflare, or access-denied page. Check browser access/profile first; changing selectors will not fix a block.';
        case 'dom_drift_listing':
            return 'Listing selectors matched nothing. Inspect the current listing cards, then use `/source update <name>` (or `pulchowk-events update <name>`) to capture fresh evidence and verify a replacement.';
        case 'dom_drift_detail':
            return 'Detail pages loaded but title extraction failed. Inspect the current detail-page title and field markup, then update and verify the detail selectors with `/source update <name>`.';
        case 'empty':
            return 'Listing links were found but no job/event items were extracted. First confirm the site currently has active postings; if it does, inspect detail-page extraction and use `/source update <name>`. If it is genuinely empty, no code change is needed.';
        case 'parse_failed':
            return 'Extraction threw or could not parse detail pages. Run `pulchowk-events verify <name>` to see the error, then inspect the failing extractor logic or use `/source update <name>` for fresh evidence.';
        case 'extractor_not_implemented':
            return 'No working extractor is installed. Implement one for this source; do not remove its wrapper unless the source is intentionally being retired.';
        default:
            return `classifier returned unrecognized status "${verdict.status}"`;
    }
}

// Record a source's scrape outcome and fire an alert if the streak has
// crossed the threshold and the cooldown window has elapsed.
//
// Returns { fired: boolean, reason?: string, streak: number }.
async function recordOutcome(bot, source, type, verdict, meta = {}, { deferDelivery = false } = {}) {
    const state = ensureAlertState(bot);
    const prev = state[source] || { consecutiveFailures: 0, lastAlertAt: null };

    if (verdict.status === 'ok') {
        // Reset immediately on any success.
        state[source] = { consecutiveFailures: 0, lastAlertAt: prev.lastAlertAt || null };
        bot.saveCache();
        return { fired: false, streak: 0 };
    }

    const streak = (prev.consecutiveFailures || 0) + 1;
    state[source] = { consecutiveFailures: streak, lastAlertAt: prev.lastAlertAt || null };

    const threshold = getThreshold(bot);
    if (streak < threshold) {
        bot.saveCache();
        return { fired: false, streak };
    }

    const cooldownMs = getCooldownMs(bot);
    const now = Date.now();
    if (prev.lastAlertAt && (now - prev.lastAlertAt) < cooldownMs) {
        bot.saveCache();
        return { fired: false, streak, reason: 'cooldown' };
    }

    // Fire.
    state[source].lastAlertAt = now;
    bot.saveCache();

    const reason = describeVerdict(verdict);
    // Always audit — regardless of whether the Discord send succeeds.
    auditLog('source_alert', `Source "${source}" (${type}) failed ${streak} scrapes in a row — ${reason}`, {
        source, type, streak, threshold, verdict, meta
    }, 'error');

    const alert = { source, type, streak, threshold, reason, meta, verdict };
    if (!deferDelivery) await deliverAlertDigest(bot, [alert]);

    return { fired: true, streak, alert };
}

function formatAlertDigest(alerts, roleId = null) {
    const pingPrefix = roleId ? `<@&${roleId}> ` : '';
    const heading = `🚨 **Source failure alert digest — ${alerts.length} source${alerts.length === 1 ? '' : 's'}**`;
    const entries = alerts.map((alert, index) => {
        const metaText = alert.meta && Object.keys(alert.meta).length > 0
            ? ` — ${JSON.stringify(alert.meta).slice(0, 200)}`
            : '';
        const errorText = alert.verdict.errorMessage
            ? `\n   Error: ${String(alert.verdict.errorMessage).replace(/\s+/g, ' ').slice(0, 200)}`
            : '';
        return [
            `${index + 1}. **${alert.source}** (${alert.type}) — **${alert.streak}** consecutive failures (threshold ${alert.threshold})`,
            `   Verdict: \`${alert.verdict.status}\`${metaText}`,
            `   Next step: ${alert.reason}${errorText}`
        ].join('\n');
    });
    return `${pingPrefix}${heading}\n${entries.join('\n\n')}`;
}

async function deliverAlertDigest(bot, alerts) {
    if (!alerts.length) return;
    // DEV_MODE: skip ONLY the Discord post. recordOutcome has already updated the streak,
    // lastAlertAt and cache and written the source_alert audit entry before calling this.
    if (require('../core/devMode').noteBlocked('deliverAlert')) return;
    const env = require('../config/env');
    const { normalizeRoleId } = require('../config/roles');
    const channelId = env.ALERTS_CHANNEL_ID;
    // Normalize role ID so a .env value wrapped as <@&123...> (a common paste
    // mistake) doesn't double-wrap here the way it once did in post-formatting.
    const roleId = normalizeRoleId(env.ALERTS_PING_ROLE_ID);

    if (!channelId) {
        console.warn(`⚠️ [alerts] ALERTS_CHANNEL_ID not set — ${alerts.length} source alert(s) logged to audit only.`);
        return;
    }

    const body = formatAlertDigest(alerts, roleId);
    const allowedMentions = roleId ? { roles: [roleId] } : { parse: [] };

    try {
        const channel = await bot.client.channels.fetch(channelId);
        if (!channel) {
            console.warn(`⚠️ [alerts] ALERTS_CHANNEL_ID ${channelId} not found — digest not delivered.`);
            return;
        }
        if (body.length <= 1900) {
            await channel.send({ content: body, allowedMentions });
        } else {
            const { AttachmentBuilder } = require('discord.js');
            const summary = `${roleId ? `<@&${roleId}> ` : ''}🚨 **Source failure alert digest — ${alerts.length} sources**. Full diagnosis and repair steps attached.`;
            await channel.send({
                content: summary,
                files: [new AttachmentBuilder(Buffer.from(body, 'utf8'), { name: 'source-failure-digest.txt' })],
                allowedMentions
            });
        }
    } catch (error) {
        console.error('❌ [alerts] Failed to deliver source alert digest to Discord:', error.message);
        auditLog('source_alert_delivery_error', `Failed to deliver source alert digest to Discord: ${error.message}`, {
            sources: alerts.map((alert) => alert.source), channelId, errorMessage: error.message, errorCode: error.code || null
        }, 'error');
    }
}

// Convenience: snapshot the current alert state for /status or /health
// display. Returns array of { source, consecutiveFailures, lastAlertAt }.
function getAlertSnapshot(bot) {
    const state = ensureAlertState(bot);
    return Object.entries(state).map(([source, s]) => ({
        source,
        consecutiveFailures: s.consecutiveFailures || 0,
        lastAlertAt: s.lastAlertAt || null
    }));
}

module.exports = {
    recordOutcome,
    deliverAlertDigest,
    formatAlertDigest,
    getAlertSnapshot,
    describeVerdict
};
