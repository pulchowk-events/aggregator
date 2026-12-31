'use strict';
const test = require('node:test');
const assert = require('node:assert');
const club = require('../src/discord/commands/club');
const browser = require('../src/scrapers/browser');
const schedule = require('../src/posting/socialSchedule');

test('club fetch uses the same withPage as scrapeAll', () => {
    assert.strictEqual(club.resolveWithPage(), browser.withPage);
});

test('club command definition includes the admin settings group', () => {
    const j = club.definition.toJSON();
    assert.strictEqual(j.name, 'club');
    assert.deepStrictEqual(j.options.map((o) => o.name), ['add', 'remove', 'list', 'fetch', 'refresh', 'settings']);
    assert.deepStrictEqual(j.options.find((o) => o.name === 'settings').options.map((o) => o.name),
        ['status', 'scheduler', 'channel', 'reset-channel']);
});

test('club settings persist scheduler cadence and start or stop the scheduler', async () => {
    const calls = [];
    const originalStart = schedule.start;
    const originalStop = schedule.stop;
    schedule.start = (bot) => { calls.push(['start', bot]); };
    schedule.stop = (bot) => { calls.push(['stop', bot]); };
    const bot = { cache: { settings: {} }, saves: 0, saveCache() { this.saves++; } };
    const makeInteraction = (enabled, hours) => {
        const result = {
            user: { id: 'admin' },
            options: {
                getSubcommandGroup: () => 'settings',
                getSubcommand: () => 'scheduler',
                getBoolean: () => enabled,
                getInteger: () => hours
            },
            reply: async (value) => { result.replyValue = value; return value; }
        };
        return result;
    };
    try {
        const on = makeInteraction(true, 48);
        await club.handle(bot, on, { env: { ADMIN_USER_IDS: 'admin' } });
        assert.deepStrictEqual(bot.cache.settings, { clubSchedulerEnabled: true, clubSchedulerIntervalHours: 48 });
        assert.equal(bot.saves, 1);
        assert.equal(calls[0][0], 'start');
        assert.match(on.replyValue.content, /48 hour/);

        const off = makeInteraction(false, null);
        await club.handle(bot, off, { env: { ADMIN_USER_IDS: 'admin' } });
        assert.equal(bot.cache.settings.clubSchedulerEnabled, false);
        assert.equal(calls[1][0], 'stop');
    } finally {
        schedule.start = originalStart;
        schedule.stop = originalStop;
    }
});

test('club settings channel override is persisted for live posting', async () => {
    const bot = { cache: { settings: {} }, saves: 0, saveCache() { this.saves++; } };
    const channel = { id: 'club-destination', isTextBased: () => true };
    const interaction = {
        user: { id: 'admin' },
        options: {
            getSubcommandGroup: () => 'settings',
            getSubcommand: () => 'channel',
            getChannel: () => channel
        },
        reply: async (value) => { interaction.replyValue = value; return value; }
    };
    await club.handle(bot, interaction, { env: { ADMIN_USER_IDS: 'admin' } });
    assert.equal(bot.cache.settings.clubChannelId, 'club-destination');
    assert.equal(bot.saves, 1);
    assert.match(interaction.replyValue.content, /#club-destination/);
});

test('manual club fetch can target one enabled account and rejects unknown accounts', async () => {
    let selected;
    const source = { scrape: async () => { selected = process.env.IG_ONLY_CLUB; return { items: [], meta: {} }; } };
    const store = { list: () => [{ username: 'locus_ioe', enabled: true }] };
    const previous = process.env.IG_ONLY_CLUB;
    try {
        const result = await club.runClubFetch({ client: {} }, {
            client: {}, store, only: '@LOCUS_IOE', source, withPage: async () => {}
        });
        assert.equal(selected, 'locus_ioe');
        assert.equal(result.res.posted, 0);

        const unknown = await club.runClubFetch({ client: {} }, {
            client: {}, store, only: 'unknown', source, withPage: async () => {}
        });
        assert.equal(unknown.unknownClub, 'unknown');
        assert.equal(selected, 'locus_ioe', 'unknown target does not launch a scrape');
    } finally {
        if (previous === undefined) delete process.env.IG_ONLY_CLUB;
        else process.env.IG_ONLY_CLUB = previous;
    }
});
