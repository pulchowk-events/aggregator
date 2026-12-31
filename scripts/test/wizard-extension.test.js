'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createExtensionSync, sendGuardedRequest } = require('../batch/lib/extension-sync');
const { requestWithExtension } = require('../wizard/interactive');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-extension-'));
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function providerRouter() {
    return class {
        static async fromServer(client) {
            assert.ok(client);
            return {
                names: () => ['deepseek'],
                decide: () => ({ provider: 'deepseek' }),
                checkTabs(provider, tabs) {
                    assert.equal(provider, 'deepseek');
                    assert.equal(tabs.length, 1);
                    return tabs[0];
                }
            };
        }
    };
}

test('extension wizard sends the prompt through guarded open and chat requests', async () => {
    const markerPath = path.join(tmpDir, 'success-pending.json');
    const sync = createExtensionSync({ markerPath });
    const calls = [];
    let shutdown = false;
    const transport = {
        client: {
            tabs: async () => ({
                tabs: [{ id: 1, provider: 'deepseek', url: 'https://chat.deepseek.com/' }]
            })
        },
        start: async () => calls.push('start'),
        open: async (request) => {
            calls.push(['open', request.chatName, request.provider, request.requestId]);
            return { mode: 'fresh' };
        },
        chat: async (request) => {
            calls.push(['chat', request.chatName, request.provider, request.prompt, request.requestId]);
            return { content: 'module.exports = { async extract() { return { items: [], meta: {} }; } };' };
        },
        shutdown: async () => { shutdown = true; }
    };

    const result = await requestWithExtension({
        updateSourceName: 'merojob',
        promptBody: 'fresh prompt'
    }, {
        transport,
        sync,
        extensionSync: { createExtensionSync, sendGuardedRequest },
        ProviderRouter: providerRouter()
    });

    assert.match(result.content, /module\.exports/);
    assert.equal(result.provider, 'deepseek');
    assert.equal(calls[0], 'start');
    assert.match(calls[1][1], /^pulchowk-update-merojob-/);
    assert.deepEqual(calls[1].slice(0, 1), ['open']);
    assert.deepEqual(calls[1].slice(2, 3), ['deepseek']);
    assert.equal(calls[2][1], calls[1][1]);
    assert.deepEqual(calls[2].slice(0, 1), ['chat']);
    assert.deepEqual(calls[2].slice(2, 4), ['deepseek', 'fresh prompt']);
    assert.ok(calls[1][3]);
    assert.ok(calls[2][4]);
    assert.equal(shutdown, true);
    assert.equal(fs.existsSync(markerPath), false);
});

test('extension wizard shuts down after connection failures', async () => {
    const markerPath = path.join(tmpDir, 'failure-pending.json');
    const sync = createExtensionSync({ markerPath });
    let shutdown = false;
    const transport = {
        start: async () => { throw new Error('extension disconnected'); },
        shutdown: async () => { shutdown = true; }
    };

    await assert.rejects(() => requestWithExtension({
        updateSourceName: 'merojob',
        promptBody: 'fresh prompt'
    }, {
        transport,
        sync,
        extensionSync: { createExtensionSync, sendGuardedRequest },
        ProviderRouter: providerRouter()
    }), /extension disconnected/);
    assert.equal(shutdown, true);
});
