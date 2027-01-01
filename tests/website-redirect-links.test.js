'use strict';
// Offline tests for durable website redirect writes and announcement link rendering.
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
    const client = {
        from(table) {
            return {
                upsert(row, opts) {
                    calls.push({ table, row, opts });
                    return {
                        abortSignal(signal) {
                            assert.ok(signal instanceof AbortSignal);
                            if (options.upsertReject) return Promise.reject(options.upsertReject);
                            return Promise.resolve({ error: options.upsertError || null });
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

    const env = require(P('config', 'env'));
    Object.assign(env, {
        WEBSITE_SUPABASE_URL: options.supabaseConfigured === false ? '' : 'https://website-project.example',
        WEBSITE_SUPABASE_SERVICE_ROLE_KEY: options.supabaseConfigured === false ? '' : 'test-service-key',
        WEBSITE_REDIRECTS_ENABLED: options.enabled !== false,
        WEBSITE_TEST_REDIRECTS_ENABLED: options.testRedirectsEnabled === true,
        WEBSITE_PUBLIC_URL: options.publicUrl === undefined ? 'https://pulchowk-events.example' : options.publicUrl,
        WEBSITE_SYNC_ENABLED: options.syncEnabled !== false,
        WEBSITE_SYNC_DRY_RUN: options.dryRun === true,
        DEV_MODE: options.devMode === true
    });

    const engine = require(P('integrations', 'websiteSync', 'engine'));
    const redirects = require(P('integrations', 'websiteSync', 'redirects'));
    const originalWarn = console.warn;
    const originalLog = console.log;
    const originalError = console.error;
    const warnings = [];
    const errors = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    console.log = () => {};
    console.error = (...args) => errors.push(args.join(' '));

    return {
        env, engine, redirects, calls, audit, warnings, errors,
        restore() {
            console.warn = originalWarn;
            console.log = originalLog;
            console.error = originalError;
            Object.keys(require.cache).forEach((filename) => {
                if (filename.startsWith(SRC_PREFIX)) delete require.cache[filename];
            });
            delete require.cache[supabasePath];
            delete require.cache[auditPath];
        }
    };
}

function bot() {
    return { getEventDedupKey: (event) => `event:${event.id}` };
}

function connectedBot(h) {
    return {
        ...bot(),
        websiteSync: {
            ensureRedirectUrl: (item, mode) => h.redirects.ensureRedirectUrl(bot(), item, mode)
        }
    };
}

test('redirect writes are stable, category-specific, and use announcement destination priority', async () => {
    const h = setup();
    try {
        const cases = [
            {
                category: 'events',
                item: { id: 'e-1', url: 'https://source.example/event', registrationUrl: 'https://apply.example/event' },
                target: 'https://apply.example/event'
            },
            {
                category: 'jobs',
                item: { itemType: 'job', url: 'https://jobs.example/listing', registrationUrl: 'https://apply.example/job', title: 'Engineer', company: 'Acme' },
                target: 'https://apply.example/job'
            },
            {
                category: 'scholarships',
                item: { itemType: 'scholarship', url: 'https://source.example/scholarship', registrationUrl: 'https://apply.example/scholarship', title: 'Award' },
                target: 'https://apply.example/scholarship'
            }
        ];

        for (const entry of cases) {
            const first = await h.redirects.ensureRedirectUrl(bot(), entry.item);
            const updatedItem = {
                ...entry.item,
                registrationUrl: `https://apply.example/${entry.category}-updated`
            };
            const second = await h.redirects.ensureRedirectUrl(bot(), updatedItem);
            assert.equal(first, second);
            assert.match(first, new RegExp(`/r/${entry.category}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`));
        }

        assert.equal(h.calls.length, 6);
        for (let i = 0; i < cases.length; i++) {
            const firstWrite = h.calls[i * 2];
            const secondWrite = h.calls[i * 2 + 1];
            assert.equal(firstWrite.table, 'bot_link_redirects');
            assert.equal(firstWrite.row.category, cases[i].category);
            assert.equal(firstWrite.row.target_url, cases[i].target);
            assert.equal(firstWrite.row.id, secondWrite.row.id);
            assert.equal(
                firstWrite.row.id,
                h.engine.deterministicUUID(`website-redirect:${cases[i].category}:${firstWrite.row.bot_dedup_key}`)
            );
            assert.deepEqual(firstWrite.opts, { onConflict: 'id' });
        }
        for (let i = 0; i < cases.length; i++) {
            assert.equal(h.calls[i * 2 + 1].row.target_url, `https://apply.example/${cases[i].category}-updated`);
        }
    } finally {
        h.restore();
    }
});

test('disabled redirects, invalid destinations, and invalid website origins do not write', async () => {
    const disabled = setup({ enabled: false });
    try {
        assert.equal(await disabled.redirects.ensureRedirectUrl(bot(), { id: 'e-1', url: 'https://source.example' }), null);
        assert.equal(disabled.calls.length, 0);
    } finally {
        disabled.restore();
    }

    const invalidTarget = setup();
    try {
        assert.equal(await invalidTarget.redirects.ensureRedirectUrl(bot(), { id: 'e-2', url: 'javascript:alert(1)' }), null);
        assert.equal(invalidTarget.calls.length, 0);
        assert.equal(invalidTarget.audit[0][0], 'website_redirect_fallback');
    } finally {
        invalidTarget.restore();
    }

    const invalidOrigin = setup({ publicUrl: 'javascript:alert(1)' });
    try {
        assert.equal(await invalidOrigin.redirects.ensureRedirectUrl(bot(), { id: 'e-3', url: 'https://source.example' }), null);
        assert.equal(invalidOrigin.calls.length, 0);
    } finally {
        invalidOrigin.restore();
    }

    for (const options of [
        { syncEnabled: false },
        { dryRun: true },
        { supabaseConfigured: false }
    ]) {
        const unavailable = setup(options);
        try {
            assert.equal(await unavailable.redirects.ensureRedirectUrl(bot(), { id: 'e-5', url: 'https://source.example' }), null);
            assert.equal(unavailable.calls.length, 0);
            assert.equal(unavailable.audit[0][0], 'website_redirect_fallback');
        } finally {
            unavailable.restore();
        }
    }
});

test('URL validation accepts web URLs and redirects are built from the website origin', () => {
    const h = setup();
    try {
        assert.equal(h.redirects.isHttpUrl('https://apply.example/form'), true);
        assert.equal(h.redirects.isHttpUrl('http://apply.example:8080/form'), true);
        assert.equal(h.redirects.isHttpUrl('ftp://apply.example/form'), false);
        assert.equal(h.redirects.isHttpUrl('https://user:pass@apply.example/form'), false);
        assert.equal(
            h.redirects.getPublicRedirectUrl('https://pulchowk-events.example/site/path?x=1', 'jobs', 'id'),
            'https://pulchowk-events.example/r/jobs/id'
        );
        assert.equal(h.redirects.getPublicRedirectUrl('https://user:pass@site.example', 'jobs', 'id'), null);
        assert.equal(h.redirects.getRedirectCategory({ itemType: 'scholarship' }), 'scholarships');
        assert.equal(h.redirects.getRedirectCategory({ itemType: 'job' }), 'jobs');
        assert.equal(h.redirects.getRedirectCategory({}), 'events');
        assert.equal(h.redirects.getRedirectDestination({ registrationUrl: '', url: 'https://source.example' }), 'https://source.example');
    } finally {
        h.restore();
    }
});

test('unsafe, malformed, empty, and non-string destinations are never registered', async () => {
    const h = setup();
    try {
        for (const destination of [
            'javascript:alert(1)',
            'data:text/html,hello',
            'file:///C:/private',
            'mailto:apply@example.com',
            '//apply.example/form',
            'https://',
            'https://user:password@example.com/apply',
            '',
            '   ',
            { href: 'https://apply.example' }
        ]) {
            assert.equal(
                await h.redirects.ensureRedirectUrl(bot(), { id: 'unsafe', url: destination }),
                null,
                `destination ${String(destination)} should fall back`
            );
        }
        assert.equal(h.calls.length, 0);
        assert.equal(h.audit.length, 7);
    } finally {
        h.restore();
    }
});

test('missing destinations and identities fall back without a database write', async () => {
    const h = setup();
    try {
        assert.equal(await h.redirects.ensureRedirectUrl(bot(), { id: 'missing-link' }), null);
        assert.equal(await h.redirects.ensureRedirectUrl({}, { id: 'missing-identity', url: 'https://source.example' }), null);
        assert.equal(await h.redirects.ensureRedirectUrl({ getEventDedupKey: () => '  ' }, { id: 'empty-identity', url: 'https://source.example' }), null);
        assert.equal(h.calls.length, 0);
        assert.deepEqual(h.audit.map((entry) => entry[2].reason), ['missing_identity', 'missing_identity']);
    } finally {
        h.restore();
    }
});

test('malformed item identity fields fall back without throwing or writing', async () => {
    const h = setup();
    try {
        const throwingBot = { getEventDedupKey: () => { throw new Error('identity failure'); } };
        assert.equal(
            await h.redirects.ensureRedirectUrl(throwingBot, { id: 'bad-event', url: 'https://source.example' }),
            null
        );
        assert.equal(
            await h.redirects.ensureRedirectUrl(bot(), {
                itemType: 'scholarship',
                title: 'Bad URL type',
                url: { malformed: true },
                registrationUrl: 'https://apply.example/scholarship'
            }),
            null
        );
        assert.equal(h.calls.length, 0);
        assert.deepEqual(
            h.audit.map((entry) => entry[2].reason),
            ['identity_generation_failed', 'identity_generation_failed']
        );
    } finally {
        h.restore();
    }
});

test('Supabase response errors and rejected requests are observable fallbacks', async () => {
    for (const options of [
        { upsertError: new Error('relation does not exist') },
        { upsertReject: new Error('request timed out') }
    ]) {
        const h = setup(options);
        try {
            assert.equal(await h.redirects.ensureRedirectUrl(bot(), { id: 'e-4', url: 'https://source.example' }), null);
            assert.equal(h.calls.length, 1);
            assert.match(h.warnings.join('\n'), /relation does not exist|request timed out/);
            assert.equal(h.audit[0][0], 'website_redirect_fallback');
            assert.equal(h.audit[0][2].reason, 'redirect_upsert_failed');
        } finally {
            h.restore();
        }
    }
});

test('live announcements use confirmed website URLs, test posts and failures retain direct links', async () => {
    const h = setup();
    try {
        const { buildPostMessage } = require(P('posting', 'post'));
        const postingBot = connectedBot(h);
        const event = {
            id: 'e-live',
            title: 'Event',
            date: 'Tomorrow',
            url: 'https://source.example/event',
            registrationUrl: 'https://apply.example/event'
        };

        const liveContent = await buildPostMessage(postingBot, event, null, 'main');
        assert.match(liveContent, /\*\*Register Here:\*\* \[Click here\]\(<https:\/\/pulchowk-events\.example\/r\/events\/[0-9a-f-]{36}>\)/);
        assert.doesNotMatch(liveContent, /source\.example|apply\.example/);
        assert.equal(event.registrationUrl, 'https://apply.example/event', 'rendering must not mutate cached items');
        assert.equal(h.calls.length, 1);

        const job = {
            itemType: 'job', title: 'Engineer', company: 'Acme', url: 'https://jobs.example/listing',
            registrationUrl: 'https://apply.example/job'
        };
        const jobContent = await buildPostMessage(postingBot, job, null, 'main');
        assert.match(jobContent, /\*\*Apply Here:\*\* \[Click here\]\(<https:\/\/pulchowk-events\.example\/r\/jobs\/[0-9a-f-]{36}>\)/);
        assert.doesNotMatch(jobContent, /jobs\.example|apply\.example/);

        const scholarship = {
            itemType: 'scholarship', title: 'Award', url: 'https://source.example/scholarship',
            registrationUrl: 'https://apply.example/scholarship'
        };
        const scholarshipContent = await buildPostMessage(postingBot, scholarship, null, 'main');
        assert.match(scholarshipContent, /\*\*More Info \/ Apply:\*\* \[Click here\]\(<https:\/\/pulchowk-events\.example\/r\/scholarships\/[0-9a-f-]{36}>\)/);
        assert.doesNotMatch(scholarshipContent, /source\.example|apply\.example/);
        assert.equal(h.calls.length, 3);

        const testContent = await buildPostMessage(postingBot, event, null, 'test');
        assert.match(testContent, /\*\*Register Here:\*\* \[Click here\]\(<https:\/\/apply\.example\/event>\)/);
        assert.equal(h.calls.length, 3, 'test posts must not write redirect records');

        const mailtoScholarship = {
            itemType: 'scholarship',
            title: 'Email application',
            url: 'https://source.example/scholarship',
            registrationUrl: 'mailto:apply@example.com'
        };
        const mailtoContent = await buildPostMessage(postingBot, mailtoScholarship, null, 'main');
        assert.match(mailtoContent, /\*\*More Info \/ Apply:\*\* \[Click here\]\(<mailto:apply@example\.com>\)/);
        assert.equal(h.calls.length, 3, 'non-HTTP destinations are not registered');
    } finally {
        h.restore();
    }

    const failed = setup({ upsertReject: new Error('request timed out') });
    try {
        const { buildPostMessage } = require(P('posting', 'post'));
        const event = { id: 'e-fallback', title: 'Event', date: 'Tomorrow', url: 'https://source.example/event' };
        const content = await buildPostMessage(connectedBot(failed), event, null, 'main');
        assert.match(content, /\*\*Register Here:\*\* \[Click here\]\(<https:\/\/source\.example\/event>\)/);
        assert.doesNotMatch(content, /pulchowk-events\.example/);
    } finally {
        failed.restore();
    }
});

test('opted-in test announcements use the same redirect mapping and route for every category', async () => {
    const h = setup({ testRedirectsEnabled: true, devMode: true });
    try {
        const { buildPostMessage } = require(P('posting', 'post'));
        const postingBot = connectedBot(h);
        const cases = [
            {
                category: 'events',
                item: { id: 'test-event', title: 'Event', date: 'Tomorrow', url: 'https://source.example/event', registrationUrl: 'https://apply.example/event' },
                target: 'https://apply.example/event'
            },
            {
                category: 'jobs',
                item: { itemType: 'job', title: 'Engineer', company: 'Acme', url: 'https://jobs.example/listing', registrationUrl: 'https://apply.example/job' },
                target: 'https://apply.example/job'
            },
            {
                category: 'scholarships',
                item: { itemType: 'scholarship', title: 'Award', url: 'https://source.example/scholarship', registrationUrl: 'https://apply.example/scholarship' },
                target: 'https://apply.example/scholarship'
            }
        ];

        assert.equal(h.engine.DRY_RUN, true, 'DEV_MODE keeps general website sync in dry-run');
        for (const entry of cases) {
            const content = await buildPostMessage(postingBot, entry.item, null, 'test');
            assert.match(content, new RegExp(`/r/${entry.category}/[0-9a-f-]{36}`));
            assert.doesNotMatch(content, /source\.example|apply\.example|jobs\.example/);
        }

        assert.equal(h.calls.length, cases.length);
        for (let i = 0; i < cases.length; i++) {
            assert.equal(h.calls[i].table, 'bot_link_redirects');
            assert.equal(h.calls[i].row.category, cases[i].category);
            assert.equal(h.calls[i].row.target_url, cases[i].target);
            assert.deepEqual(h.calls[i].opts, { onConflict: 'id' });
        }
    } finally {
        h.restore();
    }
});

test('test redirect opt-in cannot bypass live DEV_MODE or explicit website dry-run', async () => {
    const h = setup({ testRedirectsEnabled: true, devMode: true });
    try {
        const { buildPostMessage } = require(P('posting', 'post'));
        const event = { id: 'dev-live', title: 'Event', date: 'Tomorrow', url: 'https://source.example/event' };
        const content = await buildPostMessage(connectedBot(h), event, null, 'main');
        assert.match(content, /source\.example/);
        assert.equal(h.calls.length, 0);
    } finally {
        h.restore();
    }

    const globallyDisabled = setup({ enabled: false, testRedirectsEnabled: true, devMode: true });
    try {
        const { buildPostMessage } = require(P('posting', 'post'));
        const event = { id: 'dev-test-global-off', title: 'Event', date: 'Tomorrow', url: 'https://source.example/event' };
        const content = await buildPostMessage(connectedBot(globallyDisabled), event, null, 'test');
        assert.match(content, /source\.example/);
        assert.equal(globallyDisabled.calls.length, 0);
    } finally {
        globallyDisabled.restore();
    }

    const dryRun = setup({ testRedirectsEnabled: true, devMode: true, dryRun: true });
    try {
        const { buildPostMessage } = require(P('posting', 'post'));
        const event = { id: 'dev-test-dry-run', title: 'Event', date: 'Tomorrow', url: 'https://source.example/event' };
        const content = await buildPostMessage(connectedBot(dryRun), event, null, 'test');
        assert.match(content, /source\.example/);
        assert.equal(dryRun.calls.length, 0);
    } finally {
        dryRun.restore();
    }
});

test('website integration attaches the redirect writer to the bot instance', async () => {
    const h = setup();
    try {
        const websiteSync = require(P('integrations', 'websiteSync'));
        const botInstance = {
            ...bot(),
            client: { once: () => {} },
            _processScrapedEventsLocked: async () => ({}),
            removeFromPending: () => {},
            markEventPosted: () => {}
        };

        websiteSync.attach(botInstance);
        assert.equal(typeof botInstance.websiteSync.ensureRedirectUrl, 'function');
        const url = await botInstance.websiteSync.ensureRedirectUrl({
            id: 'attached',
            url: 'https://source.example/event'
        });
        assert.match(url, /\/r\/events\/[0-9a-f-]{36}$/);
        assert.equal(h.calls.length, 1);
    } finally {
        h.restore();
    }
});

test('a thrown redirect integration error is audited and leaves the post link unchanged', async () => {
    const h = setup();
    try {
        const { buildPostMessage } = require(P('posting', 'post'));
        const event = { id: 'e-fallback', title: 'Event', date: 'Tomorrow', url: 'https://source.example/event' };
        const content = await buildPostMessage({
            websiteSync: { ensureRedirectUrl: async () => { throw new Error('integration failure'); } }
        }, event, null, 'main');
        assert.match(content, /\*\*Register Here:\*\* \[Click here\]\(<https:\/\/source\.example\/event>\)/);
        assert.equal(h.audit[0][0], 'website_redirect_fallback');
        assert.equal(h.audit[0][2].reason, 'redirect_integration_failed');
        assert.match(h.errors.join('\n'), /integration failure/);
    } finally {
        h.restore();
    }
});

test('rollout-disabled or unattached website sync keeps the production post URL direct', async () => {
    const disabled = setup({ enabled: false });
    try {
        const { buildPostMessage } = require(P('posting', 'post'));
        const event = { id: 'e-disabled', title: 'Event', date: 'Tomorrow', url: 'https://source.example/event' };
        const content = await buildPostMessage(connectedBot(disabled), event, null, 'main');
        assert.match(content, /\*\*Register Here:\*\* \[Click here\]\(<https:\/\/source\.example\/event>\)/);
        assert.equal(disabled.calls.length, 0);
    } finally {
        disabled.restore();
    }

    const unattached = setup({ supabaseConfigured: false });
    try {
        const { buildPostMessage } = require(P('posting', 'post'));
        const event = { id: 'e-unattached', title: 'Event', date: 'Tomorrow', url: 'https://source.example/event' };
        const content = await buildPostMessage({}, event, null, 'main');
        assert.match(content, /\*\*Register Here:\*\* \[Click here\]\(<https:\/\/source\.example\/event>\)/);
        assert.equal(unattached.calls.length, 0);
    } finally {
        unattached.restore();
    }
});
