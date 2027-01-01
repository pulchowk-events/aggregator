// Ensure a public website detail row exists before linking to it in Discord.

const { auditLog } = require('../../core/auditLogger');
const env = require('../../config/env');
const engine = require('./engine');

const PAGE_UPSERT_TIMEOUT_MS = 5000;

function getPageCategory(item) {
    if (item && item.itemType === 'job') return 'jobs';
    if (item && item.itemType === 'scholarship') return 'scholarships';
    return 'events';
}

function getWebsiteRow(bot, item, category) {
    if (category === 'jobs') {
        return engine.passesJobGates(bot, item) ? engine.jobToWebsiteRow(bot, item) : null;
    }
    if (category === 'scholarships') {
        return engine.passesScholarshipGates(bot, item) ? engine.scholarshipToWebsiteRow(bot, item) : null;
    }
    return engine.passesWebsiteGates(bot, item) ? engine.eventToWebsiteRow(bot, item) : null;
}

function getWebsiteTable(category) {
    if (category === 'jobs') return engine.JOBS_SYNC_ENABLED ? engine.WEBSITE_JOBS_TABLE : null;
    if (category === 'scholarships') return engine.SCHOLARSHIPS_SYNC_ENABLED ? engine.WEBSITE_SCHOLARSHIPS_TABLE : null;
    return engine.WEBSITE_TABLE;
}

function getPublicPageUrl(publicUrl, category, id) {
    try {
        const base = new URL(publicUrl);
        if ((base.protocol !== 'http:' && base.protocol !== 'https:')
            || !base.hostname || base.username || base.password) {
            return null;
        }
        return new URL(`/${category}/${id}`, base.origin).toString();
    } catch (_) {
        return null;
    }
}

function recordFallback(item, reason, error = null) {
    const title = (item && item.title) || '(untitled)';
    const message = `Using the direct source link for "${title}"; website detail page unavailable (${reason})`;
    auditLog('website_page_link_fallback', message, {
        eventId: (item && item.id) || null,
        title: (item && item.title) || null,
        itemType: (item && item.itemType) || 'event',
        reason,
        error: error ? String(error.message || error) : null
    }, 'warn');
    console.warn(`⚠️ [websitePageLink] ${message}${error ? `: ${error.message || error}` : ''}`);
    return null;
}

async function ensurePageUrl(bot, item, mode = 'main') {
    if (!env.WEBSITE_PAGE_LINKS_ENABLED) return null;
    if (mode !== 'main' && mode !== 'test') return null;
    if (mode === 'test' && !env.WEBSITE_TEST_PAGE_LINKS_ENABLED) return null;

    const category = getPageCategory(item);
    const table = getWebsiteTable(category);
    if (!table) return recordFallback(item, `website_${category}_sync_disabled`);
    if (!engine.isEnabled()) return recordFallback(item, 'website_sync_disabled');
    if (!engine.isConfigured()) return recordFallback(item, 'website_supabase_not_configured');

    let row;
    try {
        row = getWebsiteRow(bot, item, category);
    } catch (error) {
        return recordFallback(item, 'website_row_generation_failed', error);
    }
    if (!row || !row.id) return recordFallback(item, 'website_row_not_eligible');

    const pageUrl = getPublicPageUrl(env.WEBSITE_PUBLIC_URL, category, row.id);
    if (!pageUrl) return recordFallback(item, 'invalid_website_public_url');

    if (engine.DRY_RUN) {
        const optedInDevTestWrite = mode === 'test'
            && env.DEV_MODE === true
            && env.WEBSITE_TEST_PAGE_LINKS_ENABLED
            && env.WEBSITE_SYNC_DRY_RUN !== true;
        if (!optedInDevTestWrite) return recordFallback(item, 'website_sync_dry_run');
    }

    const client = engine.getWebsiteSupabase();
    if (!client) return recordFallback(item, 'website_supabase_not_configured');

    try {
        const { error } = await client.from(table)
            .upsert(row, { onConflict: 'id' })
            .abortSignal(AbortSignal.timeout(PAGE_UPSERT_TIMEOUT_MS));
        if (error) throw error;

        const tags = category === 'events' ? ['events', 'sidebar'] : [category];
        await engine.triggerRevalidation(tags);
        return pageUrl;
    } catch (error) {
        return recordFallback(item, 'website_page_upsert_failed', error);
    }
}

module.exports = {
    getPageCategory,
    getWebsiteRow,
    getWebsiteTable,
    getPublicPageUrl,
    ensurePageUrl
};
