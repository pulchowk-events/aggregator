const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { formatAlertDigest } = require('../../src/scrapers/alerts');

test('source alert digest groups failures and includes verdict-specific repair steps', () => {
    const body = formatAlertDigest([
        {
            source: 'aegishms',
            type: 'jobs',
            streak: 40,
            threshold: 3,
            verdict: { status: 'dom_drift_listing' },
            reason: 'Inspect the listing cards and update the selectors.'
        },
        {
            source: 'merojob',
            type: 'jobs',
            streak: 4,
            threshold: 3,
            verdict: { status: 'empty' },
            reason: 'Confirm active postings exist before changing extraction.'
        }
    ], '123456');

    assert.match(body, /digest — 2 sources/);
    assert.match(body, /aegishms.*40.*threshold 3/);
    assert.match(body, /dom_drift_listing/);
    assert.match(body, /Inspect the listing cards/);
    assert.match(body, /merojob/);
    assert.match(body, /Confirm active postings exist/);
    assert.equal((body.match(/<@&123456>/g) || []).length, 1);
});

test('scrape run sends fired source alerts once after all sources finish', async () => {
    const Module = require('node:module');
    const originalLoad = Module._load;
    const scraperPath = require.resolve('../../src/scrapers/scrapeAll');
    const sources = ['first', 'second'].map((name) => ({
        name,
        type: 'events',
        scrape: async () => ({ items: [], meta: {} })
    }));
    const digestCalls = [];
    const fakeAlerts = {
        recordOutcome: async (_bot, source) => ({
            fired: true,
            alert: { source, type: 'events', streak: 3, threshold: 3, verdict: { status: 'empty' }, reason: 'Check the source.' }
        }),
        deliverAlertDigest: async (_bot, alerts) => digestCalls.push(alerts)
    };
    const fakeUi = {
        banner() {},
        tag: () => 'ok',
        colors: { B: '', R: '', GRAY: '' },
        blank() {},
        divider() {},
        summary() {}
    };
    const fakeBrowser = { withPage: async () => {} };
    const fakeAudit = { auditLog() {} };
    const fakeRegistry = { getAllSources: () => sources, listSources: () => sources };
    const fakeDiagnostics = { classifyOutcome: () => ({ status: 'empty' }) };
    const fakeShape = {
        normalizeJobToEventShape: (item) => item,
        normalizeScholarshipToEventShape: (item) => item
    };

    delete require.cache[scraperPath];
    Module._load = function (request, parent, isMain) {
        if (parent && path.resolve(parent.filename) === scraperPath) {
            if (request === './registry') return fakeRegistry;
            if (request === './diagnostics') return fakeDiagnostics;
            if (request === './alerts') return fakeAlerts;
            if (request === './browser') return fakeBrowser;
            if (request === '../core/auditLogger') return fakeAudit;
            if (request === '../core/ui') return fakeUi;
            if (request === '../core/shape') return fakeShape;
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        const { scrapeAll } = require(scraperPath);
        await scrapeAll({ cache: { settings: {} } });
    } finally {
        Module._load = originalLoad;
        delete require.cache[scraperPath];
    }

    assert.equal(digestCalls.length, 1);
    assert.deepEqual(digestCalls[0].map((alert) => alert.source).sort(), ['first', 'second']);
});
