const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const {
    candidateTextFromMessage,
    downloadCandidate,
    definitions,
    installNewSource,
    archiveSourceFiles
} = require('../../src/discord/extensions/source-management');

test('Discord source add/update/remove command schemas are registered', () => {
    assert.equal(definitions.length, 1);
    assert.equal(definitions[0].name, 'source');
    const subcommands = definitions[0].toJSON().options;
    assert.deepEqual(subcommands.map((subcommand) => subcommand.name), ['update', 'add', 'remove']);
    for (const subcommandName of ['update', 'add']) {
        const options = subcommands.find((subcommand) => subcommand.name === subcommandName).options;
        const transport = options.find((option) => option.name === 'transport');
        assert.deepEqual(transport.choices.map((choice) => choice.value), ['manual', 'extension']);
    }
    const removeOptions = subcommands.find((subcommand) => subcommand.name === 'remove').options;
    assert.ok(removeOptions.some((option) => option.name === 'confirm' && option.required));
});

test('source update accepts a short pasted extractor response', async () => {
    const raw = 'module.exports = { extract: async () => ({ items: [], meta: {} }) };';
    const result = await candidateTextFromMessage({
        attachments: new Map(),
        content: raw
    });
    assert.equal(result, raw);
});

test('source update rejects non-Discord attachment hosts before downloading', async () => {
    await assert.rejects(downloadCandidate({
        name: 'extractor.js',
        size: 100,
        url: 'https://example.com/extractor.js'
    }), /hosted by Discord/);
});

test('source update rejects non-code attachment formats before downloading', async () => {
    await assert.rejects(downloadCandidate({
        name: 'prompt.pdf',
        size: 100,
        url: 'https://cdn.discordapp.com/attachments/1/2/prompt.pdf'
    }), /complete extractor/);
});

test('source add installs a verified extractor and wrapper without overwriting existing files', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulchowk-source-add-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const wrapperPath = path.join(dir, 'sources', 'jobs', 'example.js');
    const targetExtractorPath = path.join(dir, 'extractors', 'jobs', 'example.js');
    const extractorPath = path.join(dir, 'extractors', 'jobs', '.example.add-candidate.js');
    fs.mkdirSync(path.dirname(extractorPath), { recursive: true });
    fs.writeFileSync(extractorPath, 'verified extractor');

    installNewSource({ name: 'example', type: 'jobs', wrapperPath, targetExtractorPath, extractorPath });
    assert.equal(fs.readFileSync(targetExtractorPath, 'utf8'), 'verified extractor');
    assert.match(fs.readFileSync(wrapperPath, 'utf8'), /runSource\('example', 'jobs'/);

    fs.writeFileSync(extractorPath, 'replacement candidate');
    assert.throws(
        () => installNewSource({ name: 'example', type: 'jobs', wrapperPath, targetExtractorPath, extractorPath }),
        /appeared while the candidate was being verified/
    );
    assert.equal(fs.readFileSync(targetExtractorPath, 'utf8'), 'verified extractor');
});

test('source remove archives both files outside the registry .js glob', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulchowk-source-remove-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const wrapperPath = path.join(dir, 'sources', 'jobs', 'example.js');
    const extractorPath = path.join(dir, 'extractors', 'jobs', 'example.js');
    fs.mkdirSync(path.dirname(wrapperPath), { recursive: true });
    fs.mkdirSync(path.dirname(extractorPath), { recursive: true });
    fs.writeFileSync(wrapperPath, 'wrapper');
    fs.writeFileSync(extractorPath, 'extractor');

    const archived = archiveSourceFiles(
        { wrapperPath, extractorPath },
        new Date('2026-12-31T00:00:00.000Z')
    );

    assert.equal(fs.existsSync(wrapperPath), false);
    assert.equal(fs.existsSync(extractorPath), false);
    assert.equal(path.extname(archived.wrapperBackup), '.bak');
    assert.equal(path.extname(archived.extractorBackup), '.bak');
    assert.equal(fs.readFileSync(archived.wrapperBackup, 'utf8'), 'wrapper');
    assert.equal(fs.readFileSync(archived.extractorBackup, 'utf8'), 'extractor');
});

test('candidate verifier accepts an explicit type without a registered wrapper', () => {
    const verifier = path.resolve(__dirname, '..', 'verify-source.js');
    const candidate = path.join(os.tmpdir(), `missing-candidate-${process.pid}.js`);
    const result = spawnSync(process.execPath, [
        verifier, 'temporary-source', '--type', 'jobs', '--candidate', candidate
    ], { encoding: 'utf8' });

    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /Verifying source: temporary-source \(type: jobs\)/);
    assert.match(`${result.stdout}\n${result.stderr}`, /Candidate extractor does not exist/);
});
