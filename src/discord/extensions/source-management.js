// Admin-only source maintenance handoff. Candidate code is executed only by
// the existing live verifier and is promoted only after a passing result.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const {
    AttachmentBuilder,
    ChannelType,
    MessageFlags,
    SlashCommandBuilder
} = require('discord.js');
const {
    findExistingSource,
    captureListing,
    captureDetail,
    prepareUpdateCandidate,
    promoteCandidate,
    cleanupCandidateFiles
} = require('../../../scripts/wizard/update');
const { guessUrl } = require('../../../scripts/wizard/sourceUrl');
const { detectSiteType } = require('../../../scripts/wizard/detect');
const { buildPrompt } = require('../../../scripts/wizard/prompt');
const { extractorStub, sourceWrapper } = require('../../../scripts/wizard/templates');
const { closeBrowser } = require('../../../scripts/wizard/browser');
const { auditLog } = require('../../core/auditLogger');
const {
    stripMarkdownFences,
    looksLikeExtractorCode,
    runVerify,
    requestWithExtension
} = require('../../../scripts/wizard/interactive');

const MAX_CANDIDATE_BYTES = 256 * 1024;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const REPO = path.resolve(__dirname, '..', '..', '..');
const processingThreads = new Set();
const initializingSources = new Set();

function getSessions(bot) {
    bot.cache.settings.sourceUpdateSessions = bot.cache.settings.sourceUpdateSessions || {};
    return bot.cache.settings.sourceUpdateSessions;
}

function extractorHash(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function validateListingUrl(value, expectedHost = null) {
    let url;
    try { url = new URL(value); } catch (error) {
        throw new Error('Provide a valid listing URL.');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('The listing URL must be a public http(s) URL without embedded credentials.');
    }
    if (expectedHost && url.hostname.toLowerCase() !== expectedHost.toLowerCase()) {
        throw new Error(`The listing URL must use the source's existing host (${expectedHost}).`);
    }
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (net.isIP(hostname) || ['localhost', 'localhost.localdomain'].includes(hostname) || hostname.endsWith('.local')) {
        throw new Error('Local or private hostnames are not allowed for source maintenance URLs.');
    }
    return url.href;
}

async function prepareAddCandidate({ name, type, url, notes = null }) {
    if (!/^[a-z0-9_-]{1,80}$/.test(name || '')) throw new Error('Source names may contain lowercase letters, numbers, dashes, or underscores only.');
    if (!['events', 'jobs', 'scholarships'].includes(type)) throw new Error('Source type must be events, jobs, or scholarships.');
    const listingUrl = validateListingUrl(url);
    const wrapperPath = path.join(REPO, 'src', 'scrapers', 'sources', type, `${name}.js`);
    const targetExtractorPath = path.join(REPO, 'src', 'scrapers', 'extractors', type, `${name}.js`);
    if (fs.existsSync(wrapperPath) || fs.existsSync(targetExtractorPath)) {
        throw new Error(`Source "${name}" already exists or has an incomplete file pair.`);
    }

    const candidateId = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const candidate = {
        name,
        type,
        wrapperPath,
        targetExtractorPath,
        extractorPath: path.join(path.dirname(targetExtractorPath), `.${name}.add-${candidateId}.js`),
        promptPath: path.join(path.dirname(targetExtractorPath), `.${name}.add-${candidateId}.md`)
    };
    try {
        const listing = await captureListing(listingUrl, false);
        const detail = await captureDetail(listing, listingUrl, false);
        const detected = detectSiteType(listing, detail);
        const prompt = [
            `> **Add new source:** create the extractor for \`${name}\` (${type}) using the live page evidence below.`,
            '> Return one complete CommonJS module with an `extract()` function and the existing `{ items, meta }` contract.',
            notes ? `> **Additional instructions:** ${notes}` : '',
            '',
            buildPrompt({ name, type, url: listingUrl, listing, detail, detected })
        ].filter(Boolean).join('\n');
        fs.writeFileSync(candidate.extractorPath, extractorStub(name, type, detected), { flag: 'wx' });
        fs.writeFileSync(candidate.promptPath, prompt, { flag: 'wx' });
        return candidate;
    } catch (error) {
        cleanupCandidateFiles(candidate);
        throw error;
    } finally {
        await closeBrowser();
    }
}

function installNewSource(candidate) {
    if (fs.existsSync(candidate.wrapperPath) || fs.existsSync(candidate.targetExtractorPath)) {
        throw new Error(`Source "${candidate.name}" appeared while the candidate was being verified; nothing was overwritten.`);
    }
    fs.mkdirSync(path.dirname(candidate.targetExtractorPath), { recursive: true });
    fs.mkdirSync(path.dirname(candidate.wrapperPath), { recursive: true });
    fs.copyFileSync(candidate.extractorPath, candidate.targetExtractorPath, fs.constants.COPYFILE_EXCL);
    try {
        fs.writeFileSync(candidate.wrapperPath, sourceWrapper(candidate.name, candidate.type), { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
        try {
            fs.unlinkSync(candidate.targetExtractorPath);
        } catch (cleanupError) {
            console.error(`❌ [source-update] Could not roll back extractor for "${candidate.name}":`, cleanupError);
        }
        throw new Error(`Could not install source wrapper; the candidate extractor was rolled back: ${error.message}`);
    }
}

function archiveSourceFiles(source, now = new Date()) {
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    let suffix = 1;
    let wrapperBackup;
    let extractorBackup;
    do {
        const extra = suffix === 1 ? '' : `.${suffix}`;
        wrapperBackup = `${source.wrapperPath}.removed.${stamp}${extra}.bak`;
        extractorBackup = `${source.extractorPath}.removed.${stamp}${extra}.bak`;
        suffix++;
    } while (fs.existsSync(wrapperBackup) || fs.existsSync(extractorBackup));

    fs.renameSync(source.wrapperPath, wrapperBackup);
    try {
        fs.renameSync(source.extractorPath, extractorBackup);
    } catch (error) {
        try {
            fs.renameSync(wrapperBackup, source.wrapperPath);
        } catch (rollbackError) {
            throw new Error(`Extractor move failed (${error.message}) and wrapper rollback failed (${rollbackError.message}); wrapper backup remains at ${wrapperBackup}.`);
        }
        throw new Error(`Could not archive the extractor; wrapper was restored: ${error.message}`);
    }
    return { wrapperBackup, extractorBackup };
}

function candidateFromSession(session) {
    if (!/^[a-z0-9_-]{1,80}$/.test(session.source || '')) {
        throw new Error('The saved update session has an invalid source name.');
    }
    if (!/^[0-9]+-[a-f0-9]{8}$/.test(session.candidateId || '')) {
        throw new Error('The saved update session has an invalid candidate identifier.');
    }
    if (session.operation === 'add') {
        if (!['events', 'jobs', 'scholarships'].includes(session.type)) {
            throw new Error('The saved add session has an invalid source type.');
        }
        const extractorDir = path.join(REPO, 'src', 'scrapers', 'extractors', session.type);
        const wrapperPath = path.join(REPO, 'src', 'scrapers', 'sources', session.type, `${session.source}.js`);
        const extractorPath = path.join(extractorDir, `${session.source}.js`);
        return {
            name: session.source,
            type: session.type,
            wrapperPath,
            targetExtractorPath: extractorPath,
            extractorPath: path.join(extractorDir, `.${session.source}.add-${session.candidateId}.js`),
            promptPath: path.join(extractorDir, `.${session.source}.add-${session.candidateId}.md`)
        };
    }
    const source = findExistingSource(session.source);
    if (source.type !== session.type) throw new Error('The saved update session source type no longer matches.');
    const base = path.dirname(source.extractorPath);
    return {
        name: source.name,
        type: source.type,
        extractorPath: path.join(base, `.${source.name}.update-${session.candidateId}.js`),
        promptPath: path.join(base, `.${source.name}.update-${session.candidateId}.md`)
    };
}

function removeSession(bot, threadId, session) {
    const candidate = candidateFromSession(session);
    cleanupCandidateFiles(candidate);
    delete getSessions(bot)[threadId];
    bot.saveCache();
}

function safeReply(message, content) {
    return message.reply({ content, allowedMentions: { parse: [] } });
}

function verifierDetails(output) {
    const lines = String(output || '').split(/\r?\n/).filter((line) =>
        /^(?:items:|verdict:|listingHits:|detailPages:|parseFailures:|looksBlocked:|❌)/.test(line.trim())
    );
    return lines.join('\n').slice(-900);
}

async function downloadCandidate(attachment) {
    const filename = String(attachment.name || '').toLowerCase();
    if (!/\.(?:js|txt|md)$/.test(filename)) {
        throw new Error('Attach the complete extractor as a `.js`, `.txt`, or `.md` file.');
    }
    if (!Number.isFinite(attachment.size) || attachment.size < 1 || attachment.size > MAX_CANDIDATE_BYTES) {
        throw new Error(`Candidate files must be between 1 byte and ${MAX_CANDIDATE_BYTES / 1024} KB.`);
    }

    let url;
    try { url = new URL(attachment.url); } catch (error) {
        throw new Error('Discord provided an invalid attachment URL.');
    }
    if (url.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname)) {
        throw new Error('The attachment must be hosted by Discord.');
    }
    if (typeof fetch !== 'function') throw new Error('This Node.js version does not provide fetch for Discord attachments.');

    const response = await fetch(url.href, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`Could not download the attachment (HTTP ${response.status}).`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_CANDIDATE_BYTES) throw new Error('The downloaded candidate exceeds the 256 KB limit.');
    if (bytes.includes(0)) throw new Error('The candidate attachment must be plain text.');
    return bytes.toString('utf8');
}

async function candidateTextFromMessage(message) {
    const attachments = Array.from(message.attachments.values());
    if (attachments.length > 1) throw new Error('Send one complete extractor file at a time.');
    if (attachments.length === 1) return downloadCandidate(attachments[0]);
    if (!message.content || !message.content.trim()) return null;
    if (Buffer.byteLength(message.content, 'utf8') > MAX_CANDIDATE_BYTES) {
        throw new Error('The pasted candidate exceeds the 256 KB limit; attach it as a file instead.');
    }
    return message.content;
}

async function archiveThread(thread) {
    try {
        await thread.setArchived(true);
    } catch (error) {
        console.warn(`⚠️ [source-update] Could not archive thread ${thread.id}: ${error.message}`);
    }
}

async function verifyCandidate(bot, thread, session, code, reply) {
    if (getSessions(bot)[thread.id] !== session) {
        await reply('This update session is no longer active. Start a new `/source update` command.');
        return;
    }
    if (processingThreads.has(thread.id)) {
        await reply('A candidate is already being checked in this thread. Please wait for that result.');
        return;
    }

    processingThreads.add(thread.id);
    try {
        const candidate = candidateFromSession(session);
        fs.writeFileSync(candidate.extractorPath, code, { encoding: 'utf8', flag: 'w' });
        await reply('Candidate received. I am running it against the live source now. It runs with the bot process permissions; only submit code you trust.');

        const result = await runVerify(
            session.source,
            candidate.extractorPath,
            session.operation === 'add' ? session.type : null
        );
        if (!result.ok) {
            const details = verifierDetails(result.output);
            await reply([
                `❌ Verification did not pass (verdict: \`${result.verdict || 'unknown'}\`, items: ${result.itemCount}). The existing extractor is untouched.`,
                details ? `\`\`\`\n${details}\n\`\`\`` : '',
                'Revise the candidate and send it again in this thread.'
            ].filter(Boolean).join('\n'));
            return;
        }

        let backupPath = null;
        if (session.operation === 'add') {
            installNewSource(candidate);
        } else {
            const currentSource = findExistingSource(session.source);
            if (extractorHash(currentSource.extractorPath) !== session.originalHash) {
                await reply('❌ The installed extractor changed while this update was being prepared. I did not overwrite it; start a fresh `/source update` so the candidate is based on the current version.');
                return;
            }
            backupPath = promoteCandidate(candidate.extractorPath, currentSource.extractorPath, true);
        }
        delete getSessions(bot)[thread.id];
        bot.saveCache();
        try {
            cleanupCandidateFiles(candidate);
        } catch (error) {
            console.error(`❌ [source-update] Could not clean temporary files for "${session.source}":`, error);
        }
        const summary = session.operation === 'add'
            ? `✅ **${session.source}** passed live verification with ${result.itemCount} item(s) and was added.`
            : `✅ **${session.source}** passed live verification with ${result.itemCount} item(s) and was updated. Previous extractor backup: \`${path.relative(REPO, backupPath)}\`.`;
        await reply(`${summary} Restart the bot to load the change.`);
        await archiveThread(thread);
    } catch (error) {
        console.error(`❌ [source-update] Candidate processing failed for "${session.source}":`, error);
        await reply(`❌ Update failed: ${error.message}. The installed extractor was not intentionally changed; inspect the bot log before retrying.`);
    } finally {
        processingThreads.delete(thread.id);
    }
}

function assertNoActiveSession(bot, sourceName) {
    const sessions = getSessions(bot);
    for (const [threadId, session] of Object.entries(sessions)) {
        if (session.expiresAt <= Date.now()) removeSession(bot, threadId, session);
    }
    if (Object.values(sessions).some((session) => session.source === sourceName && session.expiresAt > Date.now())) {
        throw new Error(`An update session for "${sourceName}" is already active. Finish or wait for that private thread to expire first.`);
    }
}

async function runExtensionHandoff(bot, thread, session, prompt) {
    await thread.send({
        content: 'Connecting to DeepSeek Connect. If this bot process cannot reach the extension, this thread will remain available for the manual prompt-and-file workflow.',
        allowedMentions: { parse: [] }
    });
    try {
        const response = await requestWithExtension({
            name: session.source,
            updateSourceName: session.source,
            promptBody: prompt.toString('utf8')
        });
        if (getSessions(bot)[thread.id] !== session) return;
        const code = stripMarkdownFences(response.content);
        if (!looksLikeExtractorCode(code) || Buffer.byteLength(code, 'utf8') > MAX_CANDIDATE_BYTES) {
            await thread.send({
                content: '❌ DeepSeek Connect returned a response that was not a valid extractor or exceeded 256 KB. Download the attached prompt and continue manually in this thread.',
                allowedMentions: { parse: [] }
            });
            return;
        }
        await verifyCandidate(
            bot,
            thread,
            session,
            code,
            (content) => thread.send({ content, allowedMentions: { parse: [] } })
        );
    } catch (error) {
        console.error(`❌ [source-update] DeepSeek Connect failed for "${session.source}":`, error);
        await thread.send({
            content: `❌ DeepSeek Connect failed: ${error.message}. The private thread is still open; use the attached prompt and submit a candidate file manually.`,
            allowedMentions: { parse: [] }
        });
    }
}

async function startSourceThread(bot, interaction, options, state) {
    const { sourceName, type, candidate, operation, originalHash, transport } = options;
    const thread = await interaction.channel.threads.create({
        name: `source-${operation}-${sourceName}`.slice(0, 100),
        autoArchiveDuration: 1440,
        type: ChannelType.PrivateThread,
        invitable: false,
        reason: `Source ${operation} requested by ${interaction.user.id}`
    });
    state.thread = thread;
    await thread.members.add(interaction.user.id);

    const candidateId = path.basename(candidate.extractorPath).match(/\.(?:update|add)-(.+)\.js$/);
    if (!candidateId) throw new Error('Could not identify the temporary candidate file.');
    const session = {
        source: sourceName,
        type,
        userId: interaction.user.id,
        candidateId: candidateId[1],
        operation,
        originalHash,
        expiresAt: Date.now() + SESSION_TTL_MS
    };
    getSessions(bot)[thread.id] = session;
    state.session = session;
    bot.saveCache();

    const prompt = fs.readFileSync(candidate.promptPath);
    await thread.send({
        content: [
            `${operation === 'add' ? 'Add' : 'Update'} requested for **${sourceName}** (${type}).`,
            transport === 'extension'
                ? 'DeepSeek Connect was selected. I will try to send the prompt through the existing extension transport now.'
                : 'Download the attached prompt, send it to your LLM, then return the complete CommonJS extractor as one `.js` or `.txt` attachment (preferred), or paste it here if it fits.',
            'I will run the candidate against the live site. It is installed only if verification returns items with an `ok` verdict; otherwise existing source files stay unchanged.',
            'Candidate code executes with the bot process permissions. Only submit code you trust. This thread expires after 24 hours.'
        ].join('\n'),
        files: [new AttachmentBuilder(prompt, { name: `${sourceName}-${operation}-prompt.md` })],
        allowedMentions: { parse: [] }
    });
    await interaction.editReply(`✅ Opened a private source ${operation} thread for **${sourceName}**: ${thread.toString()}`);
    if (transport === 'extension') await runExtensionHandoff(bot, thread, session, prompt);
}

async function handleCandidateMessage(bot, message) {
    if (message.author.bot) return;
    const sessions = getSessions(bot);
    const session = sessions[message.channel.id];
    if (!session) return;
    if (message.author.id !== session.userId) {
        await safeReply(message, 'Only the administrator who started this source session can submit its candidate.');
        return;
    }
    if (processingThreads.has(message.channel.id)) {
        await safeReply(message, 'A candidate is already being checked in this thread. Please wait for that result.');
        return;
    }
    if (session.expiresAt <= Date.now()) {
        removeSession(bot, message.channel.id, session);
        await safeReply(message, 'This update session expired. Start a new `/source update` command.');
        await archiveThread(message.channel);
        return;
    }

    let raw;
    try {
        raw = await candidateTextFromMessage(message);
    } catch (error) {
        await safeReply(message, `❌ ${error.message}`);
        return;
    }
    if (!raw) {
        await safeReply(message, 'Attach the complete JavaScript extractor as a `.js` or `.txt` file, or paste a short complete module here. The original source is unchanged until verification passes.');
        return;
    }

    const code = stripMarkdownFences(raw);
    if (!looksLikeExtractorCode(code)) {
        await safeReply(message, '❌ This does not look like a complete CommonJS extractor. Send a module that exports an `extract()` function; the current source has not changed.');
        return;
    }

    await verifyCandidate(bot, message.channel, session, code, (content) => safeReply(message, content));
}

async function handleSourceUpdate(bot, interaction) {
    const sourceName = interaction.options.getString('name', true).trim().toLowerCase();
    const requestedUrl = interaction.options.getString('url');
    const notes = interaction.options.getString('notes');
    const transport = interaction.options.getString('transport') || 'manual';
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const state = { thread: null, session: null };
    let candidate;
    try {
        if (!/^[a-z0-9_-]{1,80}$/.test(sourceName)) {
            throw new Error('Source names may contain lowercase letters, numbers, dashes, or underscores only.');
        }
        if (initializingSources.has(sourceName)) {
            throw new Error(`An update session for "${sourceName}" is already being prepared.`);
        }
        initializingSources.add(sourceName);
        const channel = interaction.channel;
        if (!channel || !channel.threads || typeof channel.threads.create !== 'function') {
            throw new Error('Start `/source update` from a guild text channel where the bot can create private threads.');
        }
        assertNoActiveSession(bot, sourceName);
        const source = findExistingSource(sourceName);
        const originalHash = extractorHash(source.extractorPath);
        const inferredUrl = guessUrl(fs.readFileSync(source.extractorPath, 'utf8'));
        const url = requestedUrl || inferredUrl;
        if (!url) {
            await interaction.editReply('❌ I could not infer a listing URL from this extractor. Run `/source update` again with its `url` option.');
            return;
        }
        const urlHost = inferredUrl ? new URL(inferredUrl).hostname : null;
        const listingUrl = validateListingUrl(url, urlHost);
        const prepared = await prepareUpdateCandidate({
            name: sourceName,
            source,
            url: listingUrl,
            notes,
            useProfile: false
        });
        candidate = prepared.candidate;
        if (extractorHash(source.extractorPath) !== originalHash) {
            cleanupCandidateFiles(candidate);
            await interaction.editReply('❌ The installed extractor changed while I captured the page. Start a fresh update.');
            return;
        }

        await startSourceThread(bot, interaction, {
            type: source.type,
            sourceName,
            candidate,
            operation: 'update',
            originalHash,
            transport
        }, state);
    } catch (error) {
        if (state.thread) {
            if (state.session) delete getSessions(bot)[state.thread.id];
            bot.saveCache();
            await archiveThread(state.thread);
        }
        if (candidate) {
            try {
                cleanupCandidateFiles(candidate);
            } catch (cleanupError) {
                console.error(`❌ [source-update] Could not clean temporary files for "${sourceName}":`, cleanupError);
            }
        }
        console.error(`❌ [source-update] Could not start update for "${sourceName}":`, error);
        await interaction.editReply(`❌ Could not start the source update: ${error.message}`);
    } finally {
        initializingSources.delete(sourceName);
    }
}

async function handleSourceAdd(bot, interaction) {
    const sourceName = interaction.options.getString('name', true).trim().toLowerCase();
    const type = interaction.options.getString('type', true);
    const url = interaction.options.getString('url', true);
    const notes = interaction.options.getString('notes');
    const transport = interaction.options.getString('transport') || 'manual';
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const state = { thread: null, session: null };
    let candidate;
    try {
        if (!/^[a-z0-9_-]{1,80}$/.test(sourceName)) {
            throw new Error('Source names may contain lowercase letters, numbers, dashes, or underscores only.');
        }
        if (initializingSources.has(sourceName)) {
            throw new Error(`A source operation for "${sourceName}" is already being prepared.`);
        }
        initializingSources.add(sourceName);
        const channel = interaction.channel;
        if (!channel || !channel.threads || typeof channel.threads.create !== 'function') {
            throw new Error('Start `/source add` from a guild text channel where the bot can create private threads.');
        }
        assertNoActiveSession(bot, sourceName);
        candidate = await prepareAddCandidate({ name: sourceName, type, url, notes });
        await startSourceThread(bot, interaction, {
            sourceName,
            type,
            candidate,
            operation: 'add',
            originalHash: null,
            transport
        }, state);
    } catch (error) {
        if (state.thread) {
            if (state.session) delete getSessions(bot)[state.thread.id];
            bot.saveCache();
            await archiveThread(state.thread);
        }
        if (candidate) {
            try {
                cleanupCandidateFiles(candidate);
            } catch (cleanupError) {
                console.error(`❌ [source-update] Could not clean temporary files for "${sourceName}":`, cleanupError);
            }
        }
        console.error(`❌ [source-update] Could not start add for "${sourceName}":`, error);
        await interaction.editReply(`❌ Could not start adding the source: ${error.message}`);
    } finally {
        initializingSources.delete(sourceName);
    }
}

async function handleSourceRemove(bot, interaction) {
    const sourceName = interaction.options.getString('name', true).trim().toLowerCase();
    const confirmation = interaction.options.getString('confirm', true).trim().toLowerCase();
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
        if (!/^[a-z0-9_-]{1,80}$/.test(sourceName)) {
            throw new Error('Source names may contain lowercase letters, numbers, dashes, or underscores only.');
        }
        if (confirmation !== sourceName) {
            throw new Error(`Confirmation must exactly match the source name "${sourceName}". No files were moved.`);
        }
        if (initializingSources.has(sourceName)) {
            throw new Error(`A source operation for "${sourceName}" is already being prepared.`);
        }
        assertNoActiveSession(bot, sourceName);

        const source = findExistingSource(sourceName);
        const { wrapperBackup, extractorBackup } = archiveSourceFiles(source);

        auditLog('source_removed', `Source "${sourceName}" (${source.type}) was archived via Discord`, {
            source: sourceName,
            type: source.type,
            wrapperBackup,
            extractorBackup,
            userId: interaction.user.id
        }, 'warn');
        await interaction.editReply([
            `✅ **${sourceName}** source files were archived; the bot will stop loading it after restart.`,
            `Wrapper: \`${path.relative(REPO, wrapperBackup)}\``,
            `Extractor: \`${path.relative(REPO, extractorBackup)}\``,
            'Restart the bot to apply the change. Existing cached/website records were not deleted; review `/website-sync health` before any separate cleanup.'
        ].join('\n'));
    } catch (error) {
        console.error(`❌ [source-remove] Could not remove "${sourceName}":`, error);
        await interaction.editReply(`❌ Could not remove the source: ${error.message}`);
    }
}

async function handleSource(bot, interaction) {
    const subcommand = interaction.options.getSubcommand();
    if (subcommand === 'add') return handleSourceAdd(bot, interaction);
    if (subcommand === 'remove') return handleSourceRemove(bot, interaction);
    if (subcommand === 'update') return handleSourceUpdate(bot, interaction);
    return interaction.reply({ content: `❌ Unknown source action "${subcommand}".`, flags: MessageFlags.Ephemeral });
}

const definitions = [
    new SlashCommandBuilder()
        .setName('source')
        .setDescription('Add, update, or remove scraper sources')
        .addSubcommand((sub) => sub
            .setName('update')
            .setDescription('Open a private, verified extractor update session')
            .addStringOption((option) => option
                .setName('name')
                .setDescription('Existing source name, for example merojob')
                .setRequired(true)
                .setMaxLength(80))
            .addStringOption((option) => option
                .setName('url')
                .setDescription('Optional listing URL if it cannot be inferred')
                .setRequired(false)
                .setMaxLength(500))
            .addStringOption((option) => option
                .setName('notes')
                .setDescription('Optional guidance for the LLM prompt')
                .setRequired(false)
                .setMaxLength(500))
            .addStringOption((option) => option
                .setName('transport')
                .setDescription('How to get the candidate extractor')
                .setRequired(false)
                .addChoices(
                    { name: 'Manual prompt + upload', value: 'manual' },
                    { name: 'DeepSeek Connect', value: 'extension' }
                )))
        .addSubcommand((sub) => sub
            .setName('add')
            .setDescription('Create a source through a private, verified LLM handoff')
            .addStringOption((option) => option
                .setName('name')
                .setDescription('New source slug, for example company-careers')
                .setRequired(true)
                .setMaxLength(80))
            .addStringOption((option) => option
                .setName('type')
                .setDescription('Source category')
                .setRequired(true)
                .addChoices(
                    { name: 'Events', value: 'events' },
                    { name: 'Jobs', value: 'jobs' },
                    { name: 'Scholarships', value: 'scholarships' }
                ))
            .addStringOption((option) => option
                .setName('url')
                .setDescription('Listing or career page URL')
                .setRequired(true)
                .setMaxLength(500))
            .addStringOption((option) => option
                .setName('notes')
                .setDescription('Optional guidance for the LLM prompt')
                .setRequired(false)
                .setMaxLength(500))
            .addStringOption((option) => option
                .setName('transport')
                .setDescription('How to get the candidate extractor')
                .setRequired(false)
                .addChoices(
                    { name: 'Manual prompt + upload', value: 'manual' },
                    { name: 'DeepSeek Connect', value: 'extension' }
                )))
        .addSubcommand((sub) => sub
            .setName('remove')
            .setDescription('Archive an existing source; preserve cache and site records')
            .addStringOption((option) => option
                .setName('name')
                .setDescription('Existing source slug')
                .setRequired(true)
                .setMaxLength(80))
            .addStringOption((option) => option
                .setName('confirm')
                .setDescription('Type the exact source slug to confirm')
                .setRequired(true)
                .setMinLength(1)
                .setMaxLength(80)))
];

function attachSourceManagement(bot) {
    bot.client.on('messageCreate', (message) => {
        handleCandidateMessage(bot, message).catch((error) => {
            console.error('❌ [source-update] Message handler failed:', error);
        });
    });
}

module.exports = {
    definitions,
    handlers: { source: handleSource },
    attachSourceManagement,
    downloadCandidate,
    candidateTextFromMessage,
    installNewSource,
    archiveSourceFiles
};
