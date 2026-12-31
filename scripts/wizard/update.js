#!/usr/bin/env node
'use strict';
// Refreshes an existing extractor through the guided LLM flow while keeping
// the committed source untouched until a temporary candidate verifies.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const SOURCE_TYPES = ['events', 'jobs', 'scholarships'];

const { withPage, closeBrowser } = require('./browser');
const { dumpListingPage, dumpDetailPage } = require('./dump');
const { detectSiteType, pickDetailUrl } = require('./detect');
const { buildPrompt } = require('./prompt');
const { extractorStub } = require('./templates');
const { runOrFallback } = require('./interactive');
const { guessUrl } = require('./sourceUrl');
const tui = require('./tui');

function parseArgs(argv) {
    const [name, ...args] = argv;
    if (!name || name.startsWith('-')) {
        throw new Error('Usage: pulchowk-events update <name> [--url <listing-url>] [--notes <text>] [--profile] [--resume-after-timeout]');
    }

    const options = { name, url: null, notes: null, useProfile: false, resumeAfterTimeout: false };
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--url' || arg === '--notes') {
            const value = args[++i];
            if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
            if (arg === '--url') options.url = value;
            else options.notes = value;
        } else if (arg === '--profile') {
            options.useProfile = true;
        } else if (arg === '--resume-after-timeout') {
            options.resumeAfterTimeout = true;
        } else {
            throw new Error(`Unknown option "${arg}"`);
        }
    }
    if (!/^[a-z0-9_-]+$/.test(name)) {
        throw new Error(`Invalid source name "${name}" — use lowercase letters, numbers, dashes, or underscores`);
    }
    return options;
}

function findExistingSource(name, repo = REPO) {
    const matches = [];
    for (const type of SOURCE_TYPES) {
        const wrapperPath = path.join(repo, 'src', 'scrapers', 'sources', type, `${name}.js`);
        const extractorPath = path.join(repo, 'src', 'scrapers', 'extractors', type, `${name}.js`);
        if (fs.existsSync(wrapperPath) || fs.existsSync(extractorPath)) {
            matches.push({ name, type, wrapperPath, extractorPath });
        }
    }
    if (matches.length === 0) throw new Error(`No existing source named "${name}" was found.`);
    if (matches.length > 1) throw new Error(`Source name "${name}" is ambiguous across multiple source types.`);

    const source = matches[0];
    if (!fs.existsSync(source.wrapperPath) || !fs.existsSync(source.extractorPath)) {
        throw new Error(`Source "${name}" is missing its wrapper or extractor; update requires both files.`);
    }
    return source;
}

function validateUrl(value) {
    let parsed;
    try { parsed = new URL(value); } catch (e) {
        throw new Error(`Invalid listing URL: ${value}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Listing URL must use http or https.');
    }
    return parsed.href;
}

async function chooseUrl(options, extractorSource) {
    if (options.url) return validateUrl(options.url);

    const inferred = guessUrl(extractorSource) || '';
    if (!process.stdin.isTTY) {
        if (inferred) return validateUrl(inferred);
        throw new Error('Could not infer a listing URL; pass --url <listing-url>.');
    }

    const entered = await tui.input('Listing URL to inspect (confirm or replace the inferred URL)', {
        defaultValue: inferred
    });
    if (!entered) throw new Error('A listing URL is required; pass --url <listing-url> or enter one at the prompt.');
    return validateUrl(entered);
}

function promoteCandidate(candidatePath, targetPath, verified, now = new Date()) {
    if (!verified) return null;
    if (!fs.existsSync(targetPath)) throw new Error(`Existing extractor disappeared before update: ${targetPath}`);

    const timestamp = now.toISOString().replace(/[:.]/g, '-');
    let backupPath = `${targetPath}.bak.${timestamp}`;
    let suffix = 1;
    while (fs.existsSync(backupPath)) {
        backupPath = `${targetPath}.bak.${timestamp}.${suffix++}`;
    }

    const replacementPath = `${targetPath}.update-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.copyFileSync(targetPath, backupPath, fs.constants.COPYFILE_EXCL);
    try {
        fs.copyFileSync(candidatePath, replacementPath);
        fs.renameSync(replacementPath, targetPath);
    } catch (error) {
        if (fs.existsSync(replacementPath)) fs.unlinkSync(replacementPath);
        throw new Error(`Could not promote the verified extractor; original is preserved and backed up at ${backupPath}: ${error.message}`);
    }
    return backupPath;
}

async function captureListing(url, useProfile) {
    return withPage(async (page) => {
        await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
        await new Promise((resolve) => setTimeout(resolve, 2500));
        return dumpListingPage(page);
    }, { useProfile });
}

async function captureDetail(listing, url, useProfile) {
    const detailPattern = (listing.anchorGroups || [])
        .filter((group) => group.count >= 3)
        .filter((group) => !/^\/(category|tag|search|filter|about|contact)/i.test(group.pattern))
        .filter((group) => !/^#/.test(group.pattern))
        .filter((group) => !/^\/$/.test(group.pattern))
        .sort((a, b) => b.count - a.count)[0];
    const detailPick = pickDetailUrl(listing, url, detailPattern);
    if (!detailPick) return null;

    console.log(`  Loading sample detail page: ${detailPick.href}`);
    try {
        return await withPage(async (page) => {
            await page.goto(detailPick.href, { waitUntil: 'networkidle2', timeout: 60000 });
            await new Promise((resolve) => setTimeout(resolve, 2000));
            return dumpDetailPage(page);
        }, { useProfile });
    } catch (error) {
        console.warn(`  Detail-page capture failed; continuing with listing evidence: ${error.message}`);
        return null;
    }
}

function removeIfPresent(filePath) {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
}

function cleanupCandidateFiles(candidate) {
    removeIfPresent(candidate.extractorPath);
    removeIfPresent(`${candidate.extractorPath}.bak`);
    removeIfPresent(candidate.promptPath);
}

function writeCandidatePrompt({ sourceName, type, url, listing, detail, detected, notes }) {
    const updateContext = [
        `> **Update existing source:** replace the extractor for \`${sourceName}\` (${type}) using the live page evidence below.`,
        '> Keep the existing source name, wrapper, and `{ items, meta }` contract. Return one complete CommonJS extractor module.',
        notes ? `> **Additional instructions:** ${notes}` : ''
    ].filter(Boolean).join('\n');
    return `${updateContext}\n\n${buildPrompt({ name: sourceName, type, url, listing, detail, detected })}`;
}

function createCandidate(source) {
    const candidateId = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    return {
        name: source.name,
        type: source.type,
        extractorPath: path.join(
            path.dirname(source.extractorPath),
            `.${source.name}.update-${candidateId}.js`
        ),
        promptPath: path.join(
            path.dirname(source.extractorPath),
            `.${source.name}.update-${candidateId}.md`
        )
    };
}

async function prepareUpdateCandidate({ name, url, notes = null, useProfile = false, source = null }) {
    const existingSource = source || findExistingSource(name);
    if (!url) throw new Error('A listing URL is required to prepare an update prompt.');
    const listingUrl = validateUrl(url);
    const candidate = createCandidate(existingSource);

    try {
        console.log(`\nCapturing fresh page evidence for ${existingSource.name} (${existingSource.type})...`);
        const listing = await captureListing(listingUrl, useProfile);
        const detail = await captureDetail(listing, listingUrl, useProfile);
        const detected = detectSiteType(listing, detail);

        fs.writeFileSync(candidate.extractorPath, extractorStub(existingSource.name, existingSource.type, detected));
        fs.writeFileSync(candidate.promptPath, writeCandidatePrompt({
            sourceName: existingSource.name,
            type: existingSource.type,
            url: listingUrl,
            listing,
            detail,
            detected,
            notes
        }));
        return { source: existingSource, url: listingUrl, candidate };
    } catch (error) {
        cleanupCandidateFiles(candidate);
        throw error;
    } finally {
        await closeBrowser();
    }
}

async function runUpdate(options) {
    const source = findExistingSource(options.name);
    const extractorSource = fs.readFileSync(source.extractorPath, 'utf8');
    const url = await chooseUrl(options, extractorSource);
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        throw new Error('The guided update requires an interactive terminal for the clipboard handoff.');
    }

    const { candidate } = await prepareUpdateCandidate({
        name: source.name,
        source,
        url,
        notes: options.notes,
        useProfile: options.useProfile
    });
    process.once('exit', () => {
        try {
            cleanupCandidateFiles(candidate);
        } catch (error) {
            console.error(`Could not clean temporary update files: ${error.message}`);
        }
    });

    try {
        const result = await runOrFallback({
            ...candidate,
            url,
            isUpdate: true,
            updateSourceName: source.name,
            candidatePath: candidate.extractorPath,
            resumeAfterTimeout: options.resumeAfterTimeout
        });
        if (!result.ok) {
            console.log(`\n${source.name} was not updated; the existing extractor is unchanged.`);
            return 1;
        }

        const backupPath = promoteCandidate(candidate.extractorPath, source.extractorPath, true);
        tui.step(8, 8, 'Promote verified extractor');
        console.log(`\nUpdated ${source.name} (${source.type}) after live verification.`);
        console.log(`  Previous extractor backup: ${path.relative(REPO, backupPath)}`);
        console.log('  Restart the bot to load the updated extractor.');
        return 0;
    } finally {
        cleanupCandidateFiles(candidate);
    }
}

module.exports = {
    parseArgs,
    findExistingSource,
    promoteCandidate,
    captureListing,
    captureDetail,
    prepareUpdateCandidate,
    cleanupCandidateFiles,
    runUpdate
};

if (require.main === module) {
    let options;
    try {
        options = parseArgs(process.argv.slice(2));
    } catch (error) {
        console.error(`✗ update: ${error.message}`);
        process.exitCode = 1;
    }
    if (options) {
        runUpdate(options).then((status) => {
            process.exitCode = status;
        }).catch((error) => {
            console.error(`✗ update failed: ${error.message}`);
            if (error.stack) console.error(error.stack);
            process.exitCode = 1;
        });
    }
}
