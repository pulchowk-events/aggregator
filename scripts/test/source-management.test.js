const assert = require('node:assert/strict');
const test = require('node:test');

const {
    candidateTextFromMessage,
    downloadCandidate,
    definitions
} = require('../../src/discord/extensions/source-management');

test('Discord source update command is registered as /source update', () => {
    assert.equal(definitions.length, 1);
    assert.equal(definitions[0].name, 'source');
    assert.equal(definitions[0].options[0].name, 'update');
    const options = definitions[0].toJSON().options[0].options;
    const transport = options.find((option) => option.name === 'transport');
    assert.deepEqual(transport.choices.map((choice) => choice.value), ['manual', 'extension']);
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
