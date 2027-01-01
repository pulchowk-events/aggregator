'use strict';
// Offline coverage for website detail-row upserts and announcement links.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const SRC_PREFIX = path.join(ROOT, 'src') + path.sep;
const P = (...parts) => path.join(ROOT, 'src', ...parts);

function stub(request, exportsObj) {
    const filename = require.resolve(request);
    const mock = new Module(filename);
    mock.filename = filename;
    mock.loaded = true;
    mock.exports = exportsObj;
    require.cache[filename] = mock;
    return filename;
}

function setup(options = {}) {
    Object.keys(require.cache).forEach((filename) => {
        if (filename.startsWith(SRC_PREFIX)) delete require.cache[filename];
    });

    const calls = [];
    const audit = [];
    const timeline = options.timeline || [];
    const client = {
        from(table) {
            return {
                upsert(row, opts) {
                    calls.push({ table, row, opts });
                    timeline.push('upsert-start');
                    if (options.onUpsertStart) options.onUpsertStart();
                    return {
                        abortSignal(signal) {
                            assert.ok(signal instanceof AbortSignal);
                            const result = { error: options.upsertError || null };
                            if (options.upsertGate) {
                                return options.upsertGate.then(() => {
                                    timeline.push('upsert-complete');
                                    return result;
                                });
                            }
                            timeline.push('upsert-complete');
                            return Promise.resolve(result);
                        }
                    };
                }
            };
        }
    };
    const supabasePath = stub('@supabase/supabase-js', { createClient: () => client });
    const auditPath = stub(P('core', 'auditLogger'), {
        auditLog: (...args) => audit.push(args)
    });
    const markersPath = stub(P('core', 'markers'), {
        reserve: () => true,
        heartbeat: () => true,
        confirm: () => true,
        release: () => true
    });
    const reconcilePath = stub(P('posting', 'reconcile'), {
        hasBeenPostedToChannel: async () => false,
        lastPostedToChannelAt: () => null
    });

    const env = require(P('config', 'env'));
    Object.assign(env, {
        WEBSITE_SUPABASE_URL: options.supabaseConfigured === false ? '' : 'https://website-project.example',
        WEBSITE_SUPABASE_SERVICE_ROLE_KEY: options.supabaseConfigured === false ? '' : 'test-service-key',
        WEBSITE_PAGE_LINKS_ENABLED: options.enabled !== false,
        WEBSITE_TEST_PAGE_LINKS_ENABLED: options.testEnabled === true,
        WEBSITE_PUBLIC_URL: options.publicUrl === undefined ? 'https://pulchowk-events.example' : options.publicUrl,
        WEBSITE_SYNC_ENABLED: options.syncEnabled !== false,
        WEBSITE_SYNC_DRY_RUN: options.dryRun === true,
        WEBSITE_JOBS_SYNC_ENABLED: options.jobsSyncEnabled !== false,
        WEBSITE_SCHOLARSHIPS_SYNC_ENABLED: options.scholarshipsSyncEnabled !== false,
        WEBSITE_REVALIDATE_URL: '',
        WEBSITE_REVALIDATE_SECRET: '',
        DEV_MODE: options.devMode === true
    });

    const engine = require(P('integrations', 'websiteSync', 'engine'));
    const pageLinks = require(P('integrations', 'websiteSync', 'pageLinks'));
    const originalConsole = { warn: console.warn, log: console.log, error: console.error };
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    console.log = () => {};
    console.error = () => {};

    return {
        env, engine, pageLinks, calls, audit, warnings, timeline,
        restore() {
            console.warn = originalConsole.warn;
            console.log = originalConsole.log;
            console.error = originalConsole.error;
            Object.keys(require.cache).forEach((filename) => {
                if (filename.startsWith(SRC_PREFIX)) delete require.cache[filename];
            });
            for (const filename of [supabasePath, auditPath, markersPath, reconcilePath]) {
                delete require.cache[filename];
            }
        }
    };
}

function makeBot(h) {
    const bot = {
        getEventDedupKey: (item) => `event:${item.id}`,
        determineCategory: (item) => item.category || 'software',
        parseEventDate: () => new Date('2030-01-02T12:00:00.000Z'),
        hasValidImage: () => true,
        hasDataQualityWarnings: () => false,
        isEventPast: () => false,
        cache: { settings: { blacklist: { keywords: [], organizers: [] }, pausedCategories: {} } }
    };
    bot.websiteSync = {
        ensurePageUrl: (item, mode) => h.pageLinks.ensurePageUrl(bot, item, mode)
    };
    return bot;
}

function makePostingBot(h, timeline, sent) {
    const bot = makeBot(h);
    bot.CATEGORIES = { scholarships: { main: 'main-scholarships', test: 'test-scholarships' } };
    bot.determineCategory = () => 'scholarships';
    bot.postingLocks = new Set();
    bot.client = {
        channels: {
            fetch: async () => ({
                send: async (message) => {
                    timeline.push('discord-post');
                    sent.push(message);
                }
            })
        }
    };
    bot.sendLogMessage = async () => {};
    return bot;
}

const cases = [
    {
        category: 'events',
        item: { id: 'event-1', title: 'Event', url: 'https://source.example/event', image: 'https://img.example/event.png' },
        table: 'events'
    },
    {
        category: 'jobs',
        item: { id: 'job-1', itemType: 'job', title: 'Engineer', company: 'Acme', url: 'https://jobs.example/listing', image: 'https://img.example/job.png' },
        table: 'jobs'
    },
    {
        category: 'scholarships',
        item: { id: 'scholarship-1', itemType: 'scholarship', title: 'Award', url: 'https://source.example/scholarship' },
        table: 'scholarships'
    }
];

test('all categories link to the same deterministic detail-row ID used by website sync', async () => {
    const h = setup();
    const bot = makeBot(h);
    try {
        for (const entry of cases) {
            const row = h.pageLinks.getWebsiteRow(bot, entry.item, entry.category);
            const url = await h.pageLinks.ensurePageUrl(bot, entry.item, 'main');
            assert.equal(url, `https://pulchowk-events.example/${entry.category}/${row.id}`);
            assert.equal(h.calls.at(-1).table, entry.table);
            assert.equal(h.calls.at(-1).row.id, row.id);
            assert.deepEqual(h.calls.at(-1).opts, { onConflict: 'id' });
        }
    } finally {
        h.restore();
    }
});

test('a test-mode post awaits its detail-row upsert before sending the rendered page link', async () => {
    let releaseUpsert;
    let markUpsertStarted;
    const upsertGate = new Promise((resolve) => { releaseUpsert = resolve; });
    const upsertStarted = new Promise((resolve) => { markUpsertStarted = resolve; });
    const timeline = [];
    const sent = [];
    const h = setup({
        devMode: true,
        testEnabled: true,
        timeline,
        upsertGate,
        onUpsertStart: markUpsertStarted
    });

    try {
        const { postEventToCategory } = require(P('posting', 'post'));
        const bot = makePostingBot(h, timeline, sent);
        const item = {
            id: 'flow-scholarship',
            itemType: 'scholarship',
            title: 'Test scholarship',
            url: 'https://source.example/scholarship'
        };
        const posting = postEventToCategory(bot, item, 'test', 'scholarships');

        await upsertStarted;
        assert.deepEqual(timeline, ['upsert-start']);
        assert.equal(sent.length, 0, 'Discord send must wait for the website row upsert');

        releaseUpsert();
        const result = await posting;
        assert.equal(result.ok, true);
        assert.deepEqual(timeline, ['upsert-start', 'upsert-complete', 'discord-post']);
        assert.equal(h.calls[0].table, 'scholarships');
        assert.equal(h.calls[0].row.id, h.engine.deterministicUUID(h.engine.getScholarshipWebsiteDedupKey(item)));
        assert.match(sent[0], /https:\/\/pulchowk-events\.example\/scholarships\/[0-9a-f-]{36}/);
        assert.doesNotMatch(sent[0], /source\.example/);
    } finally {
        h.restore();
    }
});

test('test detail pages stay disabled unless both global and test opt-ins are enabled', async () => {
    for (const options of [
        { testEnabled: false },
        { enabled: false, testEnabled: true }
    ]) {
        const h = setup(options);
        try {
            const url = await h.pageLinks.ensurePageUrl(makeBot(h), cases[2].item, 'test');
            assert.equal(url, null);
            assert.equal(h.calls.length, 0);
        } finally {
            h.restore();
        }
    }
});

test('DEV_MODE permits only the explicitly opted-in single-row test write, not explicit dry-run', async () => {
    const allowed = setup({ devMode: true, testEnabled: true });
    try {
        const url = await allowed.pageLinks.ensurePageUrl(makeBot(allowed), cases[2].item, 'test');
        assert.match(url, /\/scholarships\/[0-9a-f-]{36}$/);
        assert.equal(allowed.calls.length, 1);
    } finally {
        allowed.restore();
    }

    const dryRun = setup({ devMode: true, testEnabled: true, dryRun: true });
    try {
        assert.equal(await dryRun.pageLinks.ensurePageUrl(makeBot(dryRun), cases[2].item, 'test'), null);
        assert.equal(dryRun.calls.length, 0);
    } finally {
        dryRun.restore();
    }
});

test('failed or ineligible page rows fall back without returning a website URL', async () => {
    const failed = setup({ upsertError: new Error('row rejected') });
    try {
        assert.equal(await failed.pageLinks.ensurePageUrl(makeBot(failed), cases[2].item, 'main'), null);
        assert.equal(failed.audit[0][2].reason, 'website_page_upsert_failed');
    } finally {
        failed.restore();
    }

    const ineligible = setup();
    try {
        const bot = makeBot(ineligible);
        bot.isEventPast = () => true;
        assert.equal(await ineligible.pageLinks.ensurePageUrl(bot, cases[2].item, 'main'), null);
        assert.equal(ineligible.calls.length, 0);
    } finally {
        ineligible.restore();
    }
});

test('detail URL validation and missing website configuration fail closed', async () => {
    const invalidUrl = setup({ publicUrl: 'javascript:alert(1)' });
    try {
        assert.equal(await invalidUrl.pageLinks.ensurePageUrl(makeBot(invalidUrl), cases[2].item, 'main'), null);
        assert.equal(invalidUrl.calls.length, 0);
    } finally {
        invalidUrl.restore();
    }

    const unconfigured = setup({ supabaseConfigured: false });
    try {
        assert.equal(await unconfigured.pageLinks.ensurePageUrl(makeBot(unconfigured), cases[2].item, 'main'), null);
        assert.equal(unconfigured.calls.length, 0);
    } finally {
        unconfigured.restore();
    }
});

test('a missing website integration is audited while preserving the original source URL', async () => {
    const h = setup();
    try {
        const { buildPostMessage } = require(P('posting', 'post'));
        const bot = makeBot(h);
        delete bot.websiteSync;
        const item = {
            id: 'no-website-integration',
            title: 'Source fallback',
            url: 'https://source.example/fallback'
        };
        const message = await buildPostMessage(bot, item, null, 'main');
        assert.match(message, /https:\/\/source\.example\/fallback/);
        assert.equal(h.audit[0][0], 'website_page_link_fallback');
        assert.equal(h.audit[0][2].reason, 'integration_unavailable');
    } finally {
        h.restore();
    }
});
