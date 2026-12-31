#!/usr/bin/env node
// scripts/verify-source.js
// Run ONE scraper source in isolation. No bot, no Discord, no cron.
// Useful for verifying a fix before committing, and for testing sources
// that need platform-specific config (e.g. a Windows browser profile).
//
// Usage:
//   node scripts/verify-source.js <source-name>
//   node scripts/verify-source.js <source-name> --candidate <extractor-file>
//   node scripts/verify-source.js <source-name> --type <type> --candidate <extractor-file>
//   node scripts/verify-source.js scholarshipsads
//   node scripts/verify-source.js katajaam
//
// Runs the extractor directly (bypassing the orchestrator's diagnostics
// wrapper), prints the result shape, and reports the item count + a sample.

const path = require('path');
const fs = require('fs');

const args = process.argv.slice(2);
const sourceName = args[0];
const candidateIndex = args.indexOf('--candidate');
const candidatePath = candidateIndex === -1 ? null : args[candidateIndex + 1];
const typeIndex = args.indexOf('--type');
const requestedType = typeIndex === -1 ? null : args[typeIndex + 1];
const TYPES = ['events', 'jobs', 'scholarships'];
if (!sourceName || sourceName.startsWith('--') ||
    (candidateIndex !== -1 && (!candidatePath || candidatePath.startsWith('--'))) ||
    (typeIndex !== -1 && (!requestedType || !TYPES.includes(requestedType)))) {
    console.error('Usage: node scripts/verify-source.js <source-name> [--type <events|jobs|scholarships>] [--candidate <extractor-file>]');
    console.error('Example: node scripts/verify-source.js scholarshipsads');
    process.exit(1);
}

const REPO = path.resolve(__dirname, '..');
const { withPage, closeBrowser } = require(path.join(REPO, 'src', 'scrapers', 'browser'));
const { ScrapeProgressTracker } = require(path.join(REPO, 'src', 'scrapers', 'progress'));
const { loadExtractor } = require(path.join(REPO, 'src', 'scrapers', 'extractors'));
const { classifyOutcome } = require(path.join(REPO, 'src', 'scrapers', 'diagnostics'));
const { normalizeByType } = require(path.join(REPO, 'src', 'scrapers', 'scrapeAll'));

// Find the source's type by scanning all type dirs
let sourceType = requestedType;
if (!sourceType) {
    for (const t of TYPES) {
        const dir = path.join(REPO, 'src', 'scrapers', 'sources', t);
        if (fs.existsSync(path.join(dir, `${sourceName}.js`))) { sourceType = t; break; }
    }
}
if (!sourceType) {
    console.error(`No source wrapper found for "${sourceName}" in sources/{events,jobs,scholarships}/`);
    process.exit(1);
}

(async () => {
    console.log(`▶ Verifying source: ${sourceName} (type: ${sourceType})`);
    console.log(`  node: ${process.version}, platform: ${process.platform}`);
    console.log('');

    let extractor;
    let isStub = false;
    try {
        if (candidatePath) {
            const resolvedCandidatePath = path.resolve(candidatePath);
            if (!fs.existsSync(resolvedCandidatePath)) {
                throw new Error(`Candidate extractor does not exist: ${resolvedCandidatePath}`);
            }
            extractor = require(resolvedCandidatePath);
            if (!extractor || typeof extractor.extract !== 'function') {
                throw new Error('Candidate extractor must export an extract() function');
            }
        } else {
            ({ extractor, isStub } = loadExtractor(sourceType, sourceName));
        }
    } catch (error) {
        console.error(`❌ Could not load extractor for "${sourceName}": ${error.message}`);
        process.exit(1);
    }
    if (isStub) {
        console.error('❌ Only .example.js stub present — no real extractor installed.');
        process.exit(1);
    }

    const progress = new ScrapeProgressTracker();
    progress.start([sourceName]);
    const meta = {
        pagesVisited: 0, listingHits: 0, detailPagesVisited: 0,
        detailParseFailures: 0, looksBlocked: false
    };

    const t0 = Date.now();
    try {
        const result = extractor.browserless
            ? await extractor.extract(null, { progress, meta })
            : await withPage((page) => extractor.extract(page, { progress, meta }));
        const durationMs = Date.now() - t0;
        const verdict = classifyOutcome(result);

        console.log('');
        console.log('=== result ===');
        console.log('items:',        result.items.length);
        console.log('verdict:',      verdict.status);
        if (verdict.quality) {
            // Quality signal computed on RAW extractor output. This runs
            // extractor.extract directly -- it does NOT run the production
            // pipeline layers (geo filter, itemFilter, universalNormalize,
            // image enrichment, shape). So:
            //   - item count here != items that reach pendingEvents
            //     (geo drops foreign, itemFilter drops no-role markers,
            //      universalNormalize drops expired)
            //   - image coverage here will be 0/N unless the extractor
            //     scrapes images itself (enrichment doesn't run)
            //   - deadline coverage here may miss deadlines that
            //     universalNormalize would parse from applicationEndsRaw
            // Tagged [raw] so it's not confused with production quality.
            // For post-layer quality, run `pulchowk-events verify <name>`
            // through the full orchestrator (scrapeAll on one source).
            console.log('quality:',      `[raw] ${verdict.quality} (score ${verdict.score})`);
            if (verdict.coverage) {
                const cov = verdict.coverage;
                const fmt = (v) => {
                    const [a, b] = String(v).split('/').map(Number);
                    const pct = b > 0 ? a / b : 0;
                    const mark = pct >= 0.9 ? 'ok' : pct >= 0.5 ? 'warn' : 'fail';
                    return `${v}  ${mark}`;
                };
                console.log('  description ', fmt(cov.description));
                console.log('  location    ', fmt(cov.location));
                console.log('  image       ', fmt(cov.image));
                console.log('  deadline    ', fmt(cov.deadline));
                // Field-specific hint about the weakest field, if any.
                const gaps = [
                    { field: 'description', frac: numFrac(cov.description), hint: 'extractor missing role-body selector for some items' },
                    { field: 'location',    frac: numFrac(cov.location),    hint: 'location not extracted on every item -- check selector' },
                    { field: 'image',       frac: numFrac(cov.image),       hint: 'og:image / placeholder enrichment failed on some items' },
                    { field: 'deadline',    frac: numFrac(cov.deadline),    hint: 'no applicationEndsRaw / date / deadlineParsed on some items' }
                ].filter((g) => g.frac < 0.5).sort((a, b) => a.frac - b.frac);
                if (gaps.length > 0) {
                    console.log('  hint:', `${gaps[0].field} coverage weakest (${gaps[0].hint})`);
                }
            }
        }
        console.log('listingHits:',  meta.listingHits);
        console.log('detailPages:',  meta.detailPagesVisited);
        console.log('parseFailures:', meta.detailParseFailures);
        console.log('looksBlocked:', meta.looksBlocked);
        console.log('duration:',     Math.round(durationMs / 1000) + 's');

        // Small helper for coverage-fraction math used by quality display.
        function numFrac(s) {
            const [a, b] = String(s).split('/').map(Number);
            return b > 0 ? a / b : 0;
        }

        if (result.items.length > 0) {
            console.log('');
            console.log('--- first 3 items (normalized to event shape) ---');
            for (let i = 0; i < Math.min(3, result.items.length); i++) {
                const it = normalizeByType(result.items[i], sourceType);
                console.log(`[${i}] ${it.title}`);
                console.log('    date:',  it.date || '(null)');
                console.log('    itemType:', it.itemType || 'event');
                if (it.itemType === 'scholarship') {
                    console.log('    deadlineStatus:', it.deadlineStatus || '(null)');
                    console.log('    deadlineDisplay:', it.deadlineDisplay || '(null)');
                }
                console.log('    image:', it.image ? 'present' : 'null');
                console.log('    warnings:', (it.dataQualityWarnings || []).length);
            }
        }

        if (verdict.status === 'blocked') {
            console.log('');
            console.log('⚠️  BLOCKED — the site is serving a captcha / Cloudflare challenge.');
            console.log('    If you are on Windows and BROWSER_EXECUTABLE_PATH +');
            console.log('    BROWSER_USER_DATA_DIR point at a Brave/Chrome profile with');
            console.log('    a warm session for this site, close that browser first, then');
            console.log('    re-run this script.');
        }
    } catch (error) {
        console.error('❌ FAILED:', error.message);
        if (error.stack) console.error(error.stack);
        process.exit(1);
    } finally {
        await closeBrowser();
    }
})();
