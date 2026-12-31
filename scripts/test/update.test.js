const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { guessUrl } = require('../wizard/sourceUrl');
const { findExistingSource, parseArgs, promoteCandidate } = require('../wizard/update');

test('update options accept an explicit listing URL, notes, and profile mode', () => {
    assert.deepEqual(parseArgs([
        'merojob',
        '--url', 'https://merojob.com/category/jobs',
        '--notes', 'Handle the new card layout',
        '--profile',
        '--resume-after-timeout'
    ]), {
        name: 'merojob',
        url: 'https://merojob.com/category/jobs',
        notes: 'Handle the new card layout',
        useProfile: true,
        resumeAfterTimeout: true
    });
});

test('source lookup resolves the existing wrapper and extractor type', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulchowk-update-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const wrapper = path.join(dir, 'src', 'scrapers', 'sources', 'jobs', 'example.js');
    const extractor = path.join(dir, 'src', 'scrapers', 'extractors', 'jobs', 'example.js');
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    fs.mkdirSync(path.dirname(extractor), { recursive: true });
    fs.writeFileSync(wrapper, '');
    fs.writeFileSync(extractor, '');

    assert.deepEqual(findExistingSource('example', dir), {
        name: 'example',
        type: 'jobs',
        wrapperPath: wrapper,
        extractorPath: extractor
    });
});

test('URL inference selects the first category listing from a URL array', () => {
    const source = [
        "const MEROJOB_BASE_URL = 'https://merojob.com';",
        'const MEROJOB_CATEGORY_URLS = [`${MEROJOB_BASE_URL}/category/it-telecommunication?limit=100`];'
    ].join('\n');

    assert.equal(
        guessUrl(source),
        'https://merojob.com/category/it-telecommunication?limit=100'
    );
});

test('URL inference retains support for explicit listing URL constants', () => {
    assert.equal(
        guessUrl("const LIST_URL = 'https://example.com/careers';"),
        'https://example.com/careers'
    );
    assert.equal(guessUrl('const NO_URL = true;'), null);
});

test('an unverified candidate cannot replace the existing extractor', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulchowk-update-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const existing = path.join(dir, 'source.js');
    const candidate = path.join(dir, 'candidate.js');
    fs.writeFileSync(existing, 'old extractor');
    fs.writeFileSync(candidate, 'unverified extractor');

    assert.equal(promoteCandidate(candidate, existing, false), null);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'old extractor');
    assert.equal(fs.readdirSync(dir).length, 2);
});

test('a verified candidate replaces the extractor and preserves a backup', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulchowk-update-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const existing = path.join(dir, 'source.js');
    const candidate = path.join(dir, 'candidate.js');
    fs.writeFileSync(existing, 'old extractor');
    fs.writeFileSync(candidate, 'verified extractor');

    const backup = promoteCandidate(candidate, existing, true, new Date('2026-12-31T00:00:00.000Z'));

    assert.equal(fs.readFileSync(existing, 'utf8'), 'verified extractor');
    assert.equal(fs.readFileSync(backup, 'utf8'), 'old extractor');
});
