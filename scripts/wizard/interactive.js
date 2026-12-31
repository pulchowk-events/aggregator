// scripts/wizard/interactive.js
// The wizard's interactive flow — create-next-app style:
// banner → numbered steps → arrow-key menu → spinner → done.
// Linear, not a menu you return to. Re-entry via `interactive.js <name> <type>`.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');
const tui = require('./tui');

const REPO = path.resolve(__dirname, '..', '..');
const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const isWSL = process.platform === 'linux' && fs.existsSync('/mnt/c/Windows');

function copyToClipboard(text) {
    try {
        if (isWin) return spawnSync('clip', [], { input: text }).status === 0;
        if (isWSL) return spawnSync('clip.exe', [], { input: text }).status === 0;
        if (isMac) return spawnSync('pbcopy', [], { input: text }).status === 0;
        if (spawnSync('xclip', ['-selection', 'clipboard'], { input: text }).status === 0) return true;
        return spawnSync('xsel', ['--clipboard', '--input'], { input: text }).status === 0;
    } catch (e) { return false; }
}

function readFromClipboard() {
    try {
        let p;
        if (isWin || isWSL) p = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard'], { encoding: 'utf8' });
        else if (isMac) p = spawnSync('pbpaste', [], { encoding: 'utf8' });
        else {
            p = spawnSync('xclip', ['-selection', 'clipboard', '-o'], { encoding: 'utf8' });
            if (p.status !== 0) p = spawnSync('xsel', ['--clipboard', '--output'], { encoding: 'utf8' });
        }
        return p.status === 0 ? (p.stdout || '') : null;
    } catch (e) { return null; }
}

function openUrl(url) {
    try {
        if (isWin) spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
        else if (isWSL) spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
        else if (isMac) spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
        else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
        return true;
    } catch (e) { return false; }
}

const LLM_PROVIDERS = [
    { value: 'deepseek', label: 'DeepSeek',       hint: 'recommended  ·  chat.deepseek.com', url: 'https://chat.deepseek.com/' },
    { value: 'chatgpt',  label: 'ChatGPT',        hint: 'chat.openai.com',                    url: 'https://chat.openai.com/' },
    { value: 'claude',   label: 'Claude',         hint: 'claude.ai',                          url: 'https://claude.ai/' },
    { value: 'skip',     label: 'Skip browser',   hint: 'I\'ll open it myself' }
];

function stripMarkdownFences(raw) {
    if (!raw) return raw;
    let s = raw.trim();
    s = s.replace(/^```(?:js|javascript|node|mjs|typescript|ts)?\s*\n?/, '');
    s = s.replace(/\n?```\s*$/, '');
    // CG-7.5: drop prose around unfenced code. No code-start marker => leave as is.
    const markerRe = /^\s*(?:\/\/|\/\*|'use strict'|"use strict"|module\.exports\b|const\s|let\s|var\s|function\s|async\s+function\s|class\s)/;
    const lines = s.split('\n');
    const firstIdx = lines.findIndex((l) => markerRe.test(l));
    if (firstIdx > 0) {
        const after = lines.slice(firstIdx);
        let lastIdx = -1;
        for (let i = after.length - 1; i >= 0; i--) {
            const t = after[i].trimEnd();
            if (t.endsWith(';') || t.endsWith('}')) { lastIdx = i; break; }
        }
        s = (lastIdx >= 0 ? after.slice(0, lastIdx + 1) : after).join('\n');
    }
    return s.trim() + '\n';
}

function looksLikeExtractorCode(src) {
    return Boolean(src && src.length >= 80 && /module\.exports\s*=/.test(src) && /extract\s*[:(]/.test(src));
}

function previewLines(src, n = 4) {
    return src.split('\n').slice(0, n).map((l) => '    ' + l).join('\n');
}

function runVerify(name, candidatePath, type = null) {
    return new Promise((resolve) => {
        let output = '';
        let finished = false;
        const finish = (result) => {
            if (finished) return;
            finished = true;
            resolve(result);
        };
        const args = [path.join(REPO, 'scripts', 'verify-source.js'), name];
        if (type) args.push('--type', type);
        if (candidatePath) args.push('--candidate', candidatePath);
        const child = spawn('node', args, {
            cwd: REPO, stdio: ['inherit', 'pipe', 'pipe']
        });
        child.stdout.on('data', (d) => { output += d; process.stdout.write(d); });
        child.stderr.on('data', (d) => { output += d; process.stderr.write(d); });
        child.on('exit', (code) => {
            // A working extractor must BOTH exit cleanly AND return at least
            // one item with verdict "ok". verify-source.js exits 0 even for
            // dom_drift_listing / blocked / empty — those are "extractor ran
            // without throwing" signals, not "extractor works" signals.
            const itemsMatch = output.match(/^items: (\d+)/m);
            const verdictMatch = output.match(/^verdict: (\w+)/m);
            const itemCount = itemsMatch ? parseInt(itemsMatch[1], 10) : 0;
            const verdict = verdictMatch ? verdictMatch[1] : null;
            const ok = code === 0 && verdict === 'ok' && itemCount > 0;
            finish({ code, ok, itemCount, verdict, output });
        });
        child.on('error', (error) => {
            output += `\nVerifier could not start: ${error.message}`;
            finish({ code: 1, ok: false, itemCount: 0, verdict: null, output });
        });
    });
}

async function requestWithExtension(ctx, dependencies = {}) {
    if (!dependencies.transport && !process.env.EXTENSION_TOKEN) {
        throw new Error('DeepSeek Connect mode requires EXTENSION_TOKEN in .env and the browser extension to be loaded.');
    }
    if (!dependencies.transport && Number(process.versions.node.split('.')[0]) < 22) {
        throw new Error('DeepSeek Connect mode requires Node.js 22 or newer; clipboard mode is still available.');
    }

    const ExtensionTransport = dependencies.ExtensionTransport ||
        (!dependencies.transport && require('../batch/lib/transport-extension').ExtensionTransport);
    const extensionSync = dependencies.extensionSync ||
        require('../batch/lib/extension-sync');
    const sendWithRetry = dependencies.sendWithRetry ||
        require('../batch/paste-extension').sendWithRetry;
    const ProviderRouter = dependencies.ProviderRouter ||
        require('../batch/lib/provider-router').ProviderRouter;

    const transport = dependencies.transport || new ExtensionTransport();
    const sync = dependencies.sync || extensionSync.createExtensionSync();
    const sourceName = ctx.updateSourceName || ctx.name;
    const chatName = `pulchowk-update-${sourceName}-${Date.now()}`;

    try {
        const acknowledged = sync.assertReady(!!ctx.resumeAfterTimeout);
        if (acknowledged) {
            tui.warn(`Acknowledged the previous ${acknowledged.operation} request for "${acknowledged.name}".`);
        }

        await transport.start();
        const router = await ProviderRouter.fromServer(transport.client);
        const providers = router.names();
        if (providers.length === 0) throw new Error('DeepSeek Connect reported no available providers.');
        const provider = router.decide(sourceName, {}).provider;
        const tabResult = await transport.client.tabs();
        router.checkTabs(provider, tabResult && tabResult.tabs);

        await extensionSync.sendGuardedRequest(sync, {
            name: sourceName,
            provider,
            operation: 'open'
        }, (pending) => transport.open({
            chatName,
            provider,
            requestId: pending.requestId
        }));

        const response = await sendWithRetry(
            transport,
            sync,
            chatName,
            provider,
            ctx.promptBody,
            180000
        );
        if (!response || typeof response.content !== 'string') {
            throw new Error('DeepSeek Connect returned no text response.');
        }
        return { content: response.content, provider };
    } finally {
        await transport.shutdown();
    }
}

async function flowPasteAndVerify(ctx, totalSteps, stepOffset) {
    const { name, extractorPath } = ctx;
    const relExtractor = path.relative(REPO, extractorPath);

    let raw;
    let source;
    if (ctx.transportMode === 'extension') {
        tui.step(stepOffset + 1, totalSteps, 'Generate through DeepSeek Connect');
        const promptBody = fs.readFileSync(ctx.promptPath, 'utf8');
        const sp = tui.spinner('Connecting to DeepSeek Connect and waiting for the reply...');
        sp.start();
        try {
            const response = await requestWithExtension({
                ...ctx,
                promptBody
            });
            raw = response.content;
            source = `DeepSeek Connect (${response.provider})`;
            sp.stop(`Reply received via ${response.provider}`, true);
        } catch (error) {
            sp.stop(`Extension request failed: ${error.message}`, false);
            throw error;
        }
    } else {
        tui.step(stepOffset + 1, totalSteps, 'Get the code back from the LLM');
        tui.info('When the LLM finishes, copy its code block (Ctrl/Cmd + A inside the block, then Ctrl/Cmd + C).');
        tui.info('Then come back here.');
        console.log('');
        await tui.waitForEnter('Press Enter when the code is in your clipboard');

        raw = readFromClipboard();
        source = 'clipboard';

        if (!raw || raw.trim().length < 50) {
            tui.warn('Clipboard is empty. Paste the code below, then type EOF on its own line:');
            console.log('');
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            const lines = [];
            while (true) {
                const line = await new Promise((r) => rl.question('  ', r));
                if (line === 'EOF') break;
                lines.push(line);
            }
            rl.close();
            raw = lines.join('\n');
            source = 'manual paste';
        }
    }

    const code = stripMarkdownFences(raw);

    if (!looksLikeExtractorCode(code)) {
        console.log('');
        tui.fail('That doesn\'t look like a valid extractor.');
        tui.info(`Expected a \`module.exports = { ... extract(...) {...} ... }\` shape.`);
        tui.info(`Got ${code.length} chars from ${source}.`);
        console.log('');
        tui.info('First 200 chars:');
        console.log(tui.colors.D + code.slice(0, 200) + tui.colors.R);
        console.log('');
        const retry = await tui.confirm('Try again?', { defaultYes: true });
        if (retry) return flowPasteAndVerify(ctx, totalSteps, stepOffset);
        return { ok: false, reason: 'invalid_code' };
    }

    tui.step(stepOffset + 2, totalSteps, 'Write the code to the extractor');
    console.log('');
    tui.success(`Read ${code.length} chars from ${source} (${code.split('\n').length} lines)`);
    console.log('');
    tui.info('First few lines:');
    console.log(tui.colors.D + previewLines(code) + tui.colors.R);
    console.log('');

    const write = await tui.confirm(`Write to ${relExtractor}?`, { defaultYes: true });
    if (!write) { tui.info('Skipped. Files remain untouched.'); return { ok: false, reason: 'skipped_write' }; }

    let backedUp = false;
    if (fs.existsSync(extractorPath)) {
        try {
            fs.copyFileSync(extractorPath, extractorPath + '.bak');
            backedUp = true;
        } catch (error) {
            throw new Error(`Could not back up ${relExtractor}: ${error.message}`);
        }
    }
    fs.writeFileSync(extractorPath, code);
    tui.success(`Wrote ${relExtractor}`);
    if (backedUp) tui.info(`(Previous file backed up as ${relExtractor}.bak)`);

    tui.step(stepOffset + 3, totalSteps, 'Verify against the live site');
    console.log('');
    const sp = tui.spinner('Launching browser, scraping...');
    sp.start();
    const result = await runVerify(name, ctx.candidatePath);
    sp.stop(
        result.ok
            ? `Verification passed (${result.itemCount} items, verdict "${result.verdict}")`
            : `Verification failed — verdict: ${result.verdict || 'unknown'}, items: ${result.itemCount}`,
        result.ok
    );

    if (result.ok) {
        if (ctx.isUpdate) {
            tui.step(stepOffset + 4, totalSteps, 'Candidate verified; promotion is next');
            tui.success('The candidate passed verification. The existing extractor has not been replaced yet.');
            return { ok: true };
        }
        tui.step(stepOffset + 4, totalSteps, 'Done');
        console.log('');
        tui.success('Your extractor works against the live site.');
        console.log('');
        tui.info('Files ready to commit:');
        const C = tui.colors.CYAN, R = tui.colors.R;
        console.log(`    ${C}git add src/scrapers/sources/${ctx.type}/${name}.js \\${R}`);
        console.log(`    ${C}        src/scrapers/extractors/${ctx.type}/${name}.js \\${R}`);
        console.log(`    ${C}        src/scrapers/extractors/${ctx.type}/${name}.md${R}`);
        console.log(`    ${C}git commit -m 'feat(scrapers): ${name} ${ctx.type} source'${R}`);
        console.log('');
        return { ok: true };
    }

    console.log('');
    tui.warn('The extractor ran but produced a bad result (see the log above).');
    const choice = await tui.selectMenu([
        { value: 'retry_llm',  label: 'Retry with the LLM',                     hint: 'paste new code' },
        { value: 'regenerate', label: 'Regenerate the prompt with extra notes', hint: 'add hints for the LLM' },
        { value: 'exit',       label: 'Exit — I\'ll fix it manually' }
    ]);
    if (choice === 'retry_llm') return flowPasteAndVerify(ctx, totalSteps, stepOffset);
    if (choice === 'regenerate') {
        const notes = await tui.input('Extra notes for the LLM (e.g. "needs scroll to load")');
        console.log('');
        if (ctx.isUpdate) {
            tui.info(`Re-run: pulchowk-events update ${ctx.updateSourceName} --url "${ctx.url}" --notes "${notes}"`);
        } else {
            tui.info(`Re-run: node scripts/wizard/index.js ${ctx.url || '<url>'} ${name} ${ctx.type} --notes "${notes}"`);
        }
        return { ok: false, reason: 'regenerate' };
    }
    return { ok: false, reason: 'user_exit' };
}

async function runInteractive(ctx) {
    const relPrompt = path.relative(REPO, ctx.promptPath);
    tui.banner({
        name: ctx.updateSourceName || ctx.name,
        type: ctx.type,
        url: ctx.url || '(from cache)',
        title: ctx.isUpdate ? 'Pulchowk Events — Update Existing Source' : undefined
    });

    const updateTotalSteps = ctx.isUpdate ? 8 : 7;
    tui.step(1, updateTotalSteps, 'Files written');
    console.log('');
    if (ctx.isUpdate) {
        tui.info('  candidate is a temporary extractor file and is not registered as a source');
    } else {
        tui.success(path.relative(REPO, ctx.wrapperPath));
        tui.info('  source wrapper (5 lines, no editing needed)');
    }
    tui.success(path.relative(REPO, ctx.extractorPath));
    tui.info(ctx.isUpdate
        ? '  temporary candidate — the existing extractor stays unchanged until verification passes'
        : '  extractor STUB — needs the LLM\'s code');
    tui.success(relPrompt);
    tui.info(`  the prompt for the LLM (${(fs.statSync(ctx.promptPath).size / 1024).toFixed(1)} KB)`);

    let stepTotal = 7;
    let stepOffset = 3;
    let promptStep = 2;
    let providerStep = 3;
    if (ctx.isUpdate) {
        tui.step(2, 8, 'Choose how to generate the extractor');
        const transportMode = await tui.selectMenu([
            {
                value: 'clipboard',
                label: 'Clipboard / manual',
                hint: 'use any supported chat and paste the response here'
            },
            {
                value: 'extension',
                label: 'DeepSeek Connect extension',
                hint: process.env.EXTENSION_TOKEN
                    ? 'send the prompt and receive the response automatically'
                    : 'requires EXTENSION_TOKEN and the browser extension'
            }
        ], { header: 'Choose a response method', defaultValue: 0 });

        if (transportMode === 'extension') {
            tui.step(3, updateTotalSteps, 'Prepare DeepSeek Connect request');
            tui.info('The prompt will be sent through the local extension bridge; no clipboard copy is needed.');
            return flowPasteAndVerify({
                ...ctx,
                transportMode,
                resumeAfterTimeout: ctx.resumeAfterTimeout
            }, updateTotalSteps, 3);
        }
        stepTotal = 8;
        stepOffset = 4;
        promptStep = 3;
        providerStep = 4;
    }

    tui.step(promptStep, stepTotal, 'Copy the prompt to your clipboard');
    const promptBody = fs.readFileSync(ctx.promptPath, 'utf8');
    const sp1 = tui.spinner('Copying to clipboard...');
    sp1.start();
    await new Promise((r) => setTimeout(r, 200));
    const copied = copyToClipboard(promptBody);
    sp1.stop(copied ? `Copied ${(promptBody.length / 1024).toFixed(1)} KB to clipboard` : 'Clipboard copy failed', copied);
    if (!copied) { tui.warn('Copy manually from: ' + relPrompt); }

    tui.step(providerStep, stepTotal, 'Choose an LLM and open it');
    const provider = await tui.selectMenu(LLM_PROVIDERS, { header: 'Which one?', defaultValue: 0 });
    if (provider !== 'skip') {
        const info = LLM_PROVIDERS.find((p) => p.value === provider);
        const sp2 = tui.spinner(`Opening ${info.label}...`);
        sp2.start();
        await new Promise((r) => setTimeout(r, 300));
        openUrl(info.url);
        sp2.stop(`Opened ${info.label} in your browser`, true);
        tui.info('Paste the prompt in the chat input (Ctrl+V), send, wait for the response.');
    } else {
        tui.info('Skipping browser. Open your own LLM and paste from clipboard.');
    }

    return flowPasteAndVerify({ ...ctx, transportMode: 'clipboard' }, stepTotal, stepOffset);
}

async function runStandalone(name, type) {
    const wrapperPath = path.join(REPO, 'src', 'scrapers', 'sources', type, `${name}.js`);
    const extractorPath = path.join(REPO, 'src', 'scrapers', 'extractors', type, `${name}.js`);
    const promptPath = path.join(REPO, 'src', 'scrapers', 'extractors', type, `${name}.md`);
    if (!fs.existsSync(extractorPath) || !fs.existsSync(promptPath)) {
        console.error(`❌ Files for "${name}" (${type}) not found.`);
        console.error(`   Run: node scripts/wizard/index.js <url> ${name} ${type}`);
        process.exit(1);
    }
    tui.banner({ name, type, url: '(re-entry)' });
    tui.info('Re-entering at the paste-code step. Prompt file already exists:');
    tui.info('  ' + path.relative(REPO, promptPath));
    console.log('');
    const copy = await tui.confirm('Copy prompt to clipboard again?', { defaultYes: true });
    if (copy) {
        const body = fs.readFileSync(promptPath, 'utf8');
        if (copyToClipboard(body)) tui.success(`Copied ${(body.length / 1024).toFixed(1)} KB to clipboard`);
        else tui.warn('Clipboard copy failed — copy manually');
    }
    return flowPasteAndVerify({ name, type, wrapperPath, extractorPath, promptPath }, 4, 0);
}

function printManualRecipe(ctx) {
    const relPrompt = path.relative(REPO, ctx.promptPath);
    const relExtractor = path.relative(REPO, ctx.extractorPath);
    console.log('');
    console.log('  MANUAL RECIPE (non-interactive shell)');
    console.log('');
    console.log('  1. Open and copy: ' + relPrompt);
    console.log('  2. Paste into DeepSeek (https://chat.deepseek.com/)');
    console.log('  3. Copy the code block from the response');
    console.log('  4. Save over: ' + relExtractor);
    console.log('  5. Verify: node scripts/verify-source.js ' + ctx.name);
    console.log(`  6. Commit: git add src/scrapers/sources/${ctx.type}/${ctx.name}.js src/scrapers/extractors/${ctx.type}/${ctx.name}.js src/scrapers/extractors/${ctx.type}/${ctx.name}.md`);
    console.log(`            git commit -m 'feat(scrapers): ${ctx.name} ${ctx.type} source'`);
    console.log('');
}

async function runOrFallback(ctx) {
    if (process.stdin.isTTY && process.stdout.isTTY) return runInteractive(ctx);
    printManualRecipe(ctx);
    return { ok: false, reason: 'non_tty' };
}

module.exports = {
    runInteractive,
    runStandalone,
    runOrFallback,
    // Helpers re-exported for scripts/batch/paste.js. Same clipboard/browser/
    // code-validation primitives the interactive wizard uses, so the batch
    // paste loop behaves identically to the single-site wizard flow.
    copyToClipboard,
    readFromClipboard,
    openUrl,
    stripMarkdownFences,
    looksLikeExtractorCode,
    previewLines,
    runVerify,
    requestWithExtension,
    LLM_PROVIDERS
};

if (require.main === module) {
    const [name, type] = process.argv.slice(2);
    if (!name || !type) { console.error('Usage: node scripts/wizard/interactive.js <name> <type>'); process.exit(1); }
    runStandalone(name, type).catch((e) => { console.error('❌', e.message); process.exit(1); });
}
