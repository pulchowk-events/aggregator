'use strict';
// /club add|remove|list|fetch|refresh|settings -- manage Instagram clubs and posting.
// Admin only (Discord permission + ADMIN_USER_IDS). All replies ephemeral.
const fs = require('fs');
const path = require('path');
const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const social = require('../../posting/socialPost');
const schedule = require('../../posting/socialSchedule');

const EPHEMERAL = MessageFlags.Ephemeral;
const OK = '\u2705', NO = '\u274C', LOCK = '\u26D4', WARN = '\u26A0\uFE0F';

const definition = new SlashCommandBuilder()
    .setName('club')
    .setDescription('Manage tracked Instagram clubs (admin only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand((sc) => sc.setName('add').setDescription('Track an Instagram club')
        .addStringOption((o) => o.setName('username').setDescription('Instagram username').setRequired(true))
        .addStringOption((o) => o.setName('label').setDescription('Display name (default: username)')))
    .addSubcommand((sc) => sc.setName('remove').setDescription('Stop tracking a club')
        .addStringOption((o) => o.setName('username').setDescription('Instagram username').setRequired(true)))
    .addSubcommand((sc) => sc.setName('list').setDescription('List tracked clubs'))
    .addSubcommand((sc) => sc.setName('fetch').setDescription('Scrape tracked clubs now and post new items')
        .addStringOption((o) => o.setName('username').setDescription('Fetch only this tracked club'))
        .addBooleanOption((o) => o.setName('sample').setDescription('Include a sample item in the reply (default: true)')))
    .addSubcommand((sc) => sc.setName('refresh').setDescription('Re-fetch a club\'s profile picture and display name')
        .addStringOption((o) => o.setName('username').setDescription('Instagram username').setRequired(true)))
    .addSubcommandGroup((group) => group.setName('settings').setDescription('Configure club fetching and posting')
        .addSubcommand((sc) => sc.setName('status').setDescription('Show club scheduler and posting settings'))
        .addSubcommand((sc) => sc.setName('scheduler').setDescription('Enable or disable scheduled club fetches')
            .addBooleanOption((o) => o.setName('enabled').setDescription('Run scheduled club fetches').setRequired(true))
            .addIntegerOption((o) => o.setName('interval_hours').setDescription('Minimum hours between fetches (24–720)').setMinValue(24).setMaxValue(720)))
        .addSubcommand((sc) => sc.setName('channel').setDescription('Set the destination for club posts')
            .addChannelOption((o) => o.setName('channel').setDescription('Text or announcement channel').setRequired(true)))
        .addSubcommand((sc) => sc.setName('reset-channel').setDescription('Use CLUBS_CHANNEL_ID from .env again')));

const adminIds = (env) => String(env.ADMIN_USER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
let busy = false;

function resolveSource() {
    const dir = path.join(__dirname, '..', '..', 'scrapers', 'sources', 'social');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && !/example|test/i.test(f));
    files.sort((a, b) => (/insta/i.test(b) ? 1 : 0) - (/insta/i.test(a) ? 1 : 0));
    for (const f of files) {
        const mod = require(path.join(dir, f));
        if (mod && typeof mod.scrape === 'function') return mod;
    }
    throw new Error('No scrape() source found in src/scrapers/sources/social/');
}

function resolveWithPage() {
    const w = require('../../scrapers/browser').withPage;
    if (typeof w !== 'function') throw new Error('src/scrapers/browser.js does not export withPage.');
    return w;
}

function configuredChannelId(bot) {
    return bot && bot.cache && bot.cache.settings && bot.cache.settings.clubChannelId || process.env.CLUBS_CHANNEL_ID;
}

async function handleSettings(bot, interaction) {
    const sub = interaction.options.getSubcommand();
    const settings = bot.cache.settings || (bot.cache.settings = {});
    if (sub === 'status') {
        const channelId = configuredChannelId(bot);
        const interval = schedule.intervalMs(process.env, settings.clubSchedulerIntervalHours) / 3600000;
        const lines = [
            `Scheduled fetches: **${schedule.isEnabled(bot, process.env) ? 'ON' : 'OFF'}**`,
            `Minimum interval: **${interval} hour(s)**`,
            `Destination: ${channelId ? `<#${channelId}>` : '**not configured**'}`,
            `Auto-publish: **${settings.autopublishEnabled ? 'ON' : 'OFF'}** (use /autopublish to change)`
        ];
        return interaction.reply({ content: lines.join('\n'), flags: EPHEMERAL });
    }
    if (sub === 'scheduler') {
        const enabled = interaction.options.getBoolean('enabled', true);
        const hours = interaction.options.getInteger('interval_hours');
        if (hours !== null && hours !== undefined && (hours < 24 || hours > 720)) {
            return interaction.reply({ content: `${NO} Interval must be between 24 and 720 hours to protect the Instagram account.`, flags: EPHEMERAL });
        }
        settings.clubSchedulerEnabled = enabled;
        if (hours !== null && hours !== undefined) settings.clubSchedulerIntervalHours = hours;
        bot.saveCache();
        if (enabled) schedule.start(bot);
        else schedule.stop(bot);
        const effectiveHours = schedule.intervalMs(process.env, settings.clubSchedulerIntervalHours) / 3600000;
        return interaction.reply({
            content: `${enabled ? OK : LOCK} Scheduled club fetches ${enabled ? 'enabled' : 'disabled'}; minimum interval is **${effectiveHours} hour(s)**.`,
            flags: EPHEMERAL
        });
    }
    if (sub === 'channel') {
        const channel = interaction.options.getChannel('channel', true);
        if (!channel || typeof channel.isTextBased !== 'function' || !channel.isTextBased()) {
            return interaction.reply({ content: `${NO} Choose a text or announcement channel.`, flags: EPHEMERAL });
        }
        settings.clubChannelId = channel.id;
        bot.saveCache();
        return interaction.reply({ content: `${OK} Club posts will go to <#${channel.id}>.`, flags: EPHEMERAL });
    }
    if (sub === 'reset-channel') {
        delete settings.clubChannelId;
        bot.saveCache();
        const channelId = process.env.CLUBS_CHANNEL_ID;
        return interaction.reply({
            content: channelId ? `${OK} Club posts now use the configured default <#${channelId}>.` : `${OK} Override cleared; set CLUBS_CHANNEL_ID in .env to enable posting.`,
            flags: EPHEMERAL
        });
    }
}

// Tolerant no-op progress: works whether the source calls progress(...) or progress.something(...).
const noop = () => {};
const progress = new Proxy(noop, { get: (t, k) => (k === 'then' ? undefined : noop) });

// Shared by /club fetch and the scheduler. Owns the busy lock so they cannot overlap.
// opts.only restricts the run to one club (passed to the extractor via IG_ONLY_CLUB, under the lock).
async function runClubFetch(bot, opts = {}) {
    if (busy) return { busy: true };
    busy = true;
    const had = Object.prototype.hasOwnProperty.call(process.env, 'IG_ONLY_CLUB');
    const prev = process.env.IG_ONLY_CLUB;
    try {
        const store = opts.store || social.clubsStore;
        const tracked = store.list().filter((c) => c.enabled);
        if (!tracked.length) return { noClubs: true };
        const only = opts.only ? social.normUser(opts.only) : '';
        if (only && !tracked.some((c) => c.username === only)) return { unknownClub: only };
        if (only) process.env.IG_ONLY_CLUB = only; else delete process.env.IG_ONLY_CLUB;
        const source = opts.source || resolveSource();
        const withPage = opts.withPage || resolveWithPage();
        const out = await source.scrape({ withPage, progress, log: console.log });
        const items = (out && out.items) || [];
        const meta = (out && out.meta) || {};
        const client = opts.client || (bot && bot.client);
        if (!client) throw new Error('No Discord client available for posting.');
        const res = await social.postItems(client, items, { bot });
        return { items, meta, res };
    } finally {
        if (had) process.env.IG_ONLY_CLUB = prev; else delete process.env.IG_ONLY_CLUB;
        busy = false;
    }
}

async function handle(bot, interaction, deps = {}) {
    const env = deps.env || process.env;
    const store = deps.store || social.clubsStore;
    const ids = adminIds(env);
    if (!ids.includes(interaction.user.id)) {
        const content = ids.length ? `${LOCK} /club is restricted to bot admins.` : `${LOCK} ADMIN_USER_IDS is not set, so /club is locked.`;
        return interaction.reply({ content, flags: EPHEMERAL });
    }
    const group = interaction.options.getSubcommandGroup && interaction.options.getSubcommandGroup(false);
    const sub = group === 'settings' ? null : interaction.options.getSubcommand();
    const say = (content) => interaction.reply({ content: String(content).slice(0, 1900), flags: EPHEMERAL });

    try {
        if (group === 'settings') return await handleSettings(bot, interaction);
        if (sub === 'add') {
            const r = store.add(interaction.options.getString('username', true), {
                label: interaction.options.getString('label') || undefined, by: interaction.user.id
            });
            const msg = { added: `${OK} Added ${r.username}. Run /club refresh ${r.username} to fetch its picture and name.`, reenabled: `${OK} Re-enabled ${r.username}.`, exists: `${WARN} ${r.username} is already tracked.` }[r.status];
            return say(msg);
        }
        if (sub === 'remove') {
            const u = social.normUser(interaction.options.getString('username', true));
            const removed = store.remove(u);
            let note = '';
            // website takedown (only when the clubs feed is on): rows + storage files + club row, never blocks the reply for long
            if (/^(1|true|yes|on)$/i.test(String(process.env.WEBSITE_CLUBS_SYNC_ENABLED || ''))) {
                try {
                    const runTakedown = deps.takedown || ((x) => require('../../integrations/websiteSync/clubsOps').takedownClub(x));
                    const td = Promise.resolve().then(() => runTakedown(u)).catch((e) => ({ ok: false, reason: e.message }));
                    const r = await Promise.race([td, new Promise((res) => setTimeout(() => res(null), 2000))]);
                    if (r === null) note = '\nWebsite takedown is running in the background.';
                    else if (r.ok) note = '\nWebsite takedown done.';
                    else if (r.skipped || r.reason) note = '\nWebsite takedown skipped (' + (r.skipped || r.reason) + ').';
                    else note = '\nWebsite takedown had errors, check the logs.';
                } catch (e) { note = '\nWebsite takedown failed to start.'; }
            }
            return say((removed ? `${OK} Removed ${u}.` : `${WARN} ${u} is not in the list.`) + note);
        }
        if (sub === 'list') {
            const list = store.list();
            if (!list.length) return say('No clubs tracked. Use /club add.');
            const snap = (deps.scheduleStore || schedule.createScheduleStore()).read();
            const now = Date.now();
            const rows = list.map((c) => {
                const nm = c.displayName || (c.label !== c.username ? c.label : '');
                return `- ${c.username}${nm ? ' (' + nm + ')' : ''}${c.enabled ? '' : ' [disabled]'} | ${schedule.describeStatus(snap.data[c.username], now)}`;
            });
            const head = snap.corrupt ? `${WARN} schedule.json is unreadable, scheduler paused.\n` : '';
            return say(head + `Tracked clubs (${list.length}):\n` + rows.join('\n'));
        }
        if (busy) return say('\u23F3 A club fetch/refresh is already running.');

        if (sub === 'refresh') {
            const u = social.normUser(interaction.options.getString('username', true));
            if (!store.list().some((c) => c.username === u)) return say(`${WARN} ${u} is not tracked. Use /club add first.`);
            busy = true;
            try {
                await interaction.deferReply({ flags: EPHEMERAL });
                const r = await social.refreshClub(interaction.client, u, { channelId: configuredChannelId(bot) });
                const lines = [`${r.errors.length ? WARN : OK} ${u}: name ${r.displayName ? '"' + r.displayName + '"' : 'not found'}, picture ${r.dpBytes ? Math.round(r.dpBytes / 1024) + ' KB saved' : 'not saved'}${r.webhook ? ', webhook ' + r.webhook : ''}.`];
                if (r.errors.length) lines.push(...r.errors.slice(0, 4).map((e) => `${NO} ${e}`));
                return interaction.editReply(lines.join('\n').slice(0, 1900));
            } finally { busy = false; }
        }

        // fetch
        const sample = interaction.options.getBoolean('sample');
        const only = interaction.options.getString('username');
        await interaction.deferReply({ flags: EPHEMERAL });
        const r = await runClubFetch(bot, { client: interaction.client, store, only, source: deps.source, withPage: deps.withPage });
        if (r.busy) return interaction.editReply('\u23F3 A club fetch/refresh is already running.');
        if (r.noClubs) return interaction.editReply('No enabled clubs. Use /club add.');
        if (r.unknownClub) return interaction.editReply(`${WARN} ${r.unknownClub} is not an enabled tracked club. Check /club list.`);
        const { items, meta, res } = r;
        let msg = items.length
            ? `${OK} ${items.length} new item(s): posted ${res.posted}, auto-published ${res.crossposted || 0}, publish skipped ${res.crosspostSkipped || 0}, publish failed ${res.crosspostFailed || 0}, duplicate ${res.skipped}, older than 72h ${res.stale}, failed ${res.failed}${res.noImage ? `, without image ${res.noImage}` : ''}.`
            : 'No new items.';
        if (meta.looksBlocked) msg += `\n${WARN} Instagram looked blocked or logged out. Try /insta-login verify.`;
        if (res.errors.length) msg += `\n${NO} ${res.errors[0]}`;
        if (sample !== false && items[0]) {
            const s = items[0];
            msg += `\nSample: ${s.title || s.caption || '(untitled)'} ${s.url || s.link ? '<' + (s.url || s.link) + '>' : ''}`;
        }
        return interaction.editReply(msg.slice(0, 1900));
    } catch (e) {
        const content = `${NO} ${String((e && e.message) || e)}`.slice(0, 1900);
        if (interaction.deferred || interaction.replied) return interaction.editReply(content);
        return interaction.reply({ content, flags: EPHEMERAL });
    }
}

module.exports = { name: 'club', definition, handle, resolveWithPage, runClubFetch };
