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
    prepareUpdateCandidate,
    promoteCandidate,
    cleanupCandidateFiles
} = require('../../../scripts/wizard/update');
const { guessUrl } = require('../../../scripts/wizard/sourceUrl');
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

function candidateFromSession(session) {
    if (!/^[a-z0-9_-]{1,80}$/.test(session.source || '')) {
        throw new Error('The saved update session has an invalid source name.');
    }
    if (!/^[0-9]+-[a-f0-9]{8}$/.test(session.candidateId || '')) {
        throw new Error('The saved update session has an invalid candidate identifier.');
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

        const result = await runVerify(session.source, candidate.extractorPath);
        if (!result.ok) {
            const details = verifierDetails(result.output);
            await reply([
                `❌ Verification did not pass (verdict: \`${result.verdict || 'unknown'}\`, items: ${result.itemCount}). The existing extractor is untouched.`,
                details ? `\`\`\`\n${details}\n\`\`\`` : '',
                'Revise the candidate and send it again in this thread.'
            ].filter(Boolean).join('\n'));
            return;
        }

        const currentSource = findExistingSource(session.source);
        if (extractorHash(currentSource.extractorPath) !== session.originalHash) {
            await reply('❌ The installed extractor changed while this update was being prepared. I did not overwrite it; start a fresh `/source update` so the candidate is based on the current version.');
            return;
        }
        const backupPath = promoteCandidate(candidate.extractorPath, currentSource.extractorPath, true);
        delete getSessions(bot)[thread.id];
        bot.saveCache();
        try {
            cleanupCandidateFiles(candidate);
        } catch (error) {
            console.error(`❌ [source-update] Could not clean temporary files for "${session.source}":`, error);
        }
        await reply(`✅ **${session.source}** passed live verification with ${result.itemCount} item(s) and was updated. Previous extractor backup: \`${path.relative(REPO, backupPath)}\`. Restart the bot to load the updated extractor.`);
        await archiveThread(thread);
    } catch (error) {
        console.error(`❌ [source-update] Candidate processing failed for "${session.source}":`, error);
        await reply(`❌ Update failed: ${error.message}. The installed extractor was not intentionally changed; inspect the bot log before retrying.`);
    } finally {
        processingThreads.delete(thread.id);
    }
}

async function handleCandidateMessage(bot, message) {
    if (message.author.bot) return;
    const sessions = getSessions(bot);
    const session = sessions[message.channel.id];
    if (!session) return;
    if (message.author.id !== session.userId) {
        await safeReply(message, 'Only the administrator who started this update can submit its candidate.');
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

async function handleSource(bot, interaction) {
    const sourceName = interaction.options.getString('name', true).trim().toLowerCase();
    const requestedUrl = interaction.options.getString('url');
    const notes = interaction.options.getString('notes');
    const transport = interaction.options.getString('transport') || 'manual';
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    let candidate;
    let thread;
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
        const source = findExistingSource(sourceName);
        const originalHash = extractorHash(source.extractorPath);
        const inferredUrl = guessUrl(fs.readFileSync(source.extractorPath, 'utf8'));
        const url = requestedUrl || inferredUrl;
        if (!url) {
            await interaction.editReply('❌ I could not infer a listing URL from this extractor. Run `/source update` again with its `url` option.');
            return;
        }
        const parsedUrl = new URL(url);
        if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
            throw new Error('The listing URL must be a public http(s) URL without embedded credentials.');
        }
        if (inferredUrl && new URL(inferredUrl).hostname.toLowerCase() !== parsedUrl.hostname.toLowerCase()) {
            throw new Error(`The listing URL must use the source's existing host (${new URL(inferredUrl).hostname}).`);
        }
        const hostname = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        if (net.isIP(hostname) || ['localhost', 'localhost.localdomain'].includes(hostname) || hostname.endsWith('.local')) {
            throw new Error('Local or private hostnames are not allowed for source update URLs.');
        }
        const prepared = await prepareUpdateCandidate({
            name: sourceName,
            source,
            url,
            notes,
            useProfile: false
        });
        candidate = prepared.candidate;
        if (extractorHash(source.extractorPath) !== originalHash) {
            cleanupCandidateFiles(candidate);
            await interaction.editReply('❌ The installed extractor changed while I captured the page. Start a fresh update.');
            return;
        }

        const sessions = getSessions(bot);
        for (const [threadId, session] of Object.entries(sessions)) {
            if (session.expiresAt <= Date.now()) removeSession(bot, threadId, session);
        }
        const active = Object.values(sessions).find((session) => session.source === sourceName && session.expiresAt > Date.now());
        if (active) {
            cleanupCandidateFiles(candidate);
            await interaction.editReply(`❌ An update session for **${sourceName}** is already active. Finish or wait for that private thread to expire first.`);
            return;
        }

        thread = await channel.threads.create({
            name: `source-update-${sourceName}`.slice(0, 100),
            autoArchiveDuration: 1440,
            type: ChannelType.PrivateThread,
            invitable: false,
            reason: `Source extractor update requested by ${interaction.user.id}`
        });
        await thread.members.add(interaction.user.id);

        const candidateId = path.basename(candidate.extractorPath).match(/\.update-(.+)\.js$/);
        if (!candidateId) throw new Error('Could not identify the temporary candidate file.');
        const session = {
            source: sourceName,
            type: source.type,
            userId: interaction.user.id,
            candidateId: candidateId[1],
            originalHash,
            expiresAt: Date.now() + SESSION_TTL_MS
        };
        sessions[thread.id] = session;
        bot.saveCache();

        const prompt = fs.readFileSync(candidate.promptPath);
        await thread.send({
            content: [
                `Update requested for **${sourceName}** (${source.type}).`,
                transport === 'extension'
                    ? 'DeepSeek Connect was selected. I will try to send the prompt through the existing extension transport now.'
                    : 'Download the attached prompt, send it to your LLM, then return the complete CommonJS extractor as one `.js` or `.txt` attachment (preferred), or paste it here if it fits.',
                'I will run the candidate against the live site. It is promoted only if verification returns items with an `ok` verdict; otherwise the installed source stays unchanged.',
                'Candidate code executes with the bot process permissions. Only submit code you trust. This thread expires after 24 hours.'
            ].join('\n'),
            files: [new AttachmentBuilder(prompt, { name: `${sourceName}-update-prompt.md` })],
            allowedMentions: { parse: [] }
        });
        await interaction.editReply(`✅ Opened a private update thread for **${sourceName}**: ${thread.toString()}`);
        if (transport === 'extension') {
            await thread.send({ content: 'Connecting to DeepSeek Connect. If this bot process cannot reach the extension, this thread will remain available for the manual prompt-and-file workflow.', allowedMentions: { parse: [] } });
            try {
                const response = await requestWithExtension({
                    name: sourceName,
                    updateSourceName: sourceName,
                    promptBody: prompt.toString('utf8')
                });
                if (getSessions(bot)[thread.id] !== session) return;
                const code = stripMarkdownFences(response.content);
                if (!looksLikeExtractorCode(code) || Buffer.byteLength(code, 'utf8') > MAX_CANDIDATE_BYTES) {
                    await thread.send({ content: '❌ DeepSeek Connect returned a response that was not a valid extractor or exceeded 256 KB. Download the attached prompt and continue manually in this thread.', allowedMentions: { parse: [] } });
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
                console.error(`❌ [source-update] DeepSeek Connect failed for "${sourceName}":`, error);
                await thread.send({ content: `❌ DeepSeek Connect failed: ${error.message}. The private thread is still open; use the attached prompt and submit a candidate file manually.`, allowedMentions: { parse: [] } });
            }
        }
    } catch (error) {
        if (thread) {
            delete getSessions(bot)[thread.id];
            bot.saveCache();
            await archiveThread(thread);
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

const definitions = [
    new SlashCommandBuilder()
        .setName('source')
        .setDescription('Safely update a scraper source')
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
    candidateTextFromMessage
};
