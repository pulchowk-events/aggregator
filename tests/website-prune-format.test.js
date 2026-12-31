const assert = require('node:assert/strict');
const test = require('node:test');

const { formatFinalResult } = require('../src/integrations/websiteSync/commands');

test('website sync result explains prune counts and automatic cap', () => {
    const text = formatFinalResult({
        ok: false,
        dryRun: false,
        durationMs: 1200,
        errors: [],
        events: { syncedCount: 460, prunedCount: 0, failedCount: 0, skipped: {}, pruneAborted: false },
        jobs: {
            syncedCount: 98,
            prunedCount: 0,
            failedCount: 0,
            skipped: {},
            pruneAborted: true,
            pruneAbortReason: 'prune_limit_exceeded',
            pruneOrphanCount: 50,
            pruneExistingCount: 269,
            pruneLimit: 26
        },
        scholarships: { syncedCount: 251, prunedCount: 0, failedCount: 0, skipped: {}, pruneAborted: false }
    });

    assert.match(text, /prune ABORTED \(50\/269 orphans; cap 26; prune_limit_exceeded\)/);
});
