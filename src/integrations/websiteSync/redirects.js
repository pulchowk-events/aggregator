// Durable website redirect records for links included in live bot announcements.
// These records are separate from listing sync because listing reconciliation prunes expired rows.

const { auditLog } = require('../../core/auditLogger');
const env = require('../../config/env');
const engine = require('./engine');

const REDIRECTS_TABLE = 'bot_link_redirects';
const REDIRECT_UPSERT_TIMEOUT_MS = 5000;

function getRedirectCategory(item) {
    if (item && item.itemType === 'job') return 'jobs';
    if (item && item.itemType === 'scholarship') return 'scholarships';
    return 'events';
}

function getRedirectDestination(item) {
    if (!item) return null;
    const destination = item.registrationUrl || item.url;
    return typeof destination === 'string' ? destination.trim() : null;
}

function getRedirectDedupKey(bot, item, category) {
    if (category === 'jobs') return engine.getJobWebsiteDedupKey(item);
    if (category === 'scholarships') return engine.getScholarshipWebsiteDedupKey(item);
    if (!bot || typeof bot.getEventDedupKey !== 'function') return null;
    return bot.getEventDedupKey(item);
}

function isHttpUrl(value) {
    try {
        const url = new URL(value);
        return (url.protocol === 'http:' || url.protocol === 'https:')
            && Boolean(url.hostname)
            && !url.username
            && !url.password;
    } catch (_) {
        return false;
    }
}

function getPublicRedirectUrl(publicUrl, category, id) {
    try {
        const base = new URL(publicUrl);
        if ((base.protocol !== 'http:' && base.protocol !== 'https:') || !base.hostname || base.username || base.password) {
            return null;
        }
        return new URL(`/r/${category}/${id}`, base.origin).toString();
    } catch (_) {
        return null;
    }
}

function recordFallback(item, reason, error = null) {
    const title = (item && item.title) || '(untitled)';
    const message = `Using the direct link for "${title}"; website redirect unavailable (${reason})`;
    const details = {
        eventId: (item && item.id) || null,
        title: (item && item.title) || null,
        itemType: (item && item.itemType) || 'event',
        reason,
        error: error ? String(error.message || error) : null
    };
    console.warn(`⚠️ [websiteRedirect] ${message}${error ? `: ${details.error}` : ''}`);
    auditLog('website_redirect_fallback', message, details, 'warn');
    return null;
}

async function ensureRedirectUrl(bot, item, mode = 'main') {
    if (!env.WEBSITE_REDIRECTS_ENABLED) return null;
    if (mode !== 'main' && mode !== 'test') return null;
    if (mode === 'test' && !env.WEBSITE_TEST_REDIRECTS_ENABLED) return null;

    const category = getRedirectCategory(item);
    const targetUrl = getRedirectDestination(item);
    if (!targetUrl) return null;
    if (!isHttpUrl(targetUrl)) return recordFallback(item, 'unsupported_destination');

    let dedupKey;
    try {
        dedupKey = getRedirectDedupKey(bot, item, category);
    } catch (error) {
        return recordFallback(item, 'identity_generation_failed', error);
    }
    if (typeof dedupKey !== 'string' || !dedupKey.trim()) {
        return recordFallback(item, 'missing_identity');
    }

    const id = engine.deterministicUUID(`website-redirect:${category}:${dedupKey}`);
    const redirectUrl = getPublicRedirectUrl(env.WEBSITE_PUBLIC_URL, category, id);
    if (!redirectUrl) return recordFallback(item, 'invalid_website_public_url');
    if (!engine.isEnabled()) return recordFallback(item, 'website_sync_disabled');
    if (!engine.isConfigured()) return recordFallback(item, 'website_supabase_not_configured');
    if (engine.DRY_RUN) {
        const optedInDevTestWrite = mode === 'test'
            && env.DEV_MODE === true
            && env.WEBSITE_TEST_REDIRECTS_ENABLED
            && env.WEBSITE_SYNC_DRY_RUN !== true;
        if (!optedInDevTestWrite) return recordFallback(item, 'website_sync_dry_run');
    }

    const client = engine.getWebsiteSupabase();
    if (!client) return recordFallback(item, 'website_supabase_not_configured');

    const row = {
        id,
        category,
        bot_dedup_key: dedupKey,
        target_url: targetUrl,
        updated_at: new Date().toISOString()
    };

    try {
        const query = client.from(REDIRECTS_TABLE)
            .upsert(row, { onConflict: 'id' })
            .abortSignal(AbortSignal.timeout(REDIRECT_UPSERT_TIMEOUT_MS));
        const { error } = await query;
        if (error) throw error;
        return redirectUrl;
    } catch (error) {
        return recordFallback(item, 'redirect_upsert_failed', error);
    }
}

module.exports = {
    REDIRECTS_TABLE,
    getRedirectCategory,
    getRedirectDestination,
    getRedirectDedupKey,
    isHttpUrl,
    getPublicRedirectUrl,
    ensureRedirectUrl
};
