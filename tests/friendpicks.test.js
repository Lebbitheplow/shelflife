const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

process.env.SHELFLIFE_DATA_DIR ||= fs.mkdtempSync(path.join(os.tmpdir(), 'shelflife-friends-'));

const friendPicks = require('../services/friendpicks');
const steam = require('../services/steam');
const store = require('../services/steamstore');

afterEach(() => mock.restoreAll());

const game = (appid, hours, twoWeeks = 0) => ({ appid, playtime_forever: hours * 60, playtime_2weeks: twoWeeks });
const LIBRARY = [game(1, 50), game(2, 40), game(3, 30), game(4, 20)];

test('rankFriends puts the friend with the most overlapping history first', () => {
  const ranked = friendPicks.rankFriends(LIBRARY, [
    { steamId: 'stranger', games: [game(90, 100), game(91, 100), game(1, 5)] },
    { steamId: 'twin', games: [game(1, 60), game(2, 30), game(3, 30)] },
    { steamId: 'idle', games: [game(1, 0)] },
  ]);
  assert.deepStrictEqual(ranked.map(f => f.steamId), ['twin', 'stranger']); // idle never played anything
  assert.strictEqual(ranked[0].affinity, 1);
  assert.strictEqual(ranked[0].shared, 3);
  assert.strictEqual(ranked[1].affinity, 0); // one shared game is not shared taste
});

test('rankFriendGames skips excluded games and favours closer friends', () => {
  const [close, distant] = [
    { steamId: 'a', affinity: 1, played: [game(10, 50), game(1, 50)] },
    { steamId: 'b', affinity: 0, played: [game(11, 50)] },
  ];
  const ranked = friendPicks.rankFriendGames([close, distant], new Set([1]));
  assert.deepStrictEqual(ranked.map(g => g.appid), [10, 11]);
  assert.strictEqual(ranked[0].topMinutes, 3000);
});

test('commonTags needs both sides to like a tag and ignores player-mode and vague tags', () => {
  const mine = { Survival: 0.8, Puzzle: 1, Multiplayer: 1, Atmospheric: 1 };
  const group = { Survival: 0.8, Racing: 1, Multiplayer: 1, Puzzle: 0.01, Atmospheric: 1 };
  assert.deepStrictEqual(friendPicks.commonTags(mine, group), ['Survival', 'Puzzle']);
});

test('playersReason names friends when it can', () => {
  assert.strictEqual(friendPicks.playersReason(['Ana'], 1), 'Ana plays this');
  assert.strictEqual(friendPicks.playersReason(['Ana', 'Ben'], 2), 'Ana and Ben play this');
  assert.strictEqual(friendPicks.playersReason(['Ana', 'Ben', 'Cy'], 5), 'Ana, Ben +3 play this');
  assert.strictEqual(friendPicks.playersReason(['Ana'], 3), 'Ana +2 play this');
  assert.strictEqual(friendPicks.playersReason([], 2), '2 friends play this');
});

test('blendScores lets group fit outrank a slightly better solo match', () => {
  const [solo, group] = friendPicks.blendScores([{ score: 50, fit: 0.1 }, { score: 45, fit: 0.6 }]);
  assert.ok(group > solo);
});

test('gatherFriendPicks splits games friends play from new ones, multiplayer only', async () => {
  const friendGames = [game(1, 60), game(2, 30), game(3, 30), game(10, 40), game(11, 40)];
  mock.method(steam, 'getFriendLibraries', async () => [{ steamId: 'f1', games: friendGames }]);
  mock.method(steam, 'getPublicNames', async () => ({ f1: 'Ana' }));
  mock.method(store, 'sleep', async () => {});
  mock.method(store, 'searchStore', async () => ({
    rows: [10, 20, 21, 1].map(appid => ({ appid, name: `G${appid}`, tags: [], reviewTotal: 500 })),
  }));
  const item = (appid, playableTogether) => [appid, { appid, name: `G${appid}`, tags: ['Survival'], playableTogether, reviewPct: 90, reviewTotal: 500 }];
  const catalogue = new Map([item(10, true), item(11, false), item(20, true), item(21, false)]);
  mock.method(store, 'getStoreItems', async ids => new Map(ids.filter(id => catalogue.has(id)).map(id => [id, catalogue.get(id)])));
  const db = require('../db/database');
  db.setGameMetadata(1, { name: 'Shared', tags: ['Survival'], categories: ['Online Co-op'] });

  const out = await friendPicks.gatherFriendPicks({
    steamId: 'me', library: LIBRARY, dismissed: new Set(),
    profile: { tags: { Survival: 1 }, tagIDF: {} },
    tagMap: { byName: { multiplayer: 3859, survival: 1662 }, byId: {} },
  });
  assert.deepStrictEqual(out.owned.map(g => g.appid), [10]);
  assert.strictEqual(out.owned[0].reason, 'Ana plays this');
  assert.deepStrictEqual(out.fresh.map(g => g.appid), [20]); // 10 is Ana's, 21 is single-player, 1 is owned
  assert.deepStrictEqual(out.circle, [{ name: 'Ana', shared: 3 }]);
});

test('group taste ignores what friends play alone', async () => {
  const db = require('../db/database');
  db.setGameMetadata(1, { name: 'Co-op Game', tags: ['Survival'], categories: ['Online Co-op'] });
  db.setGameMetadata(2, { name: 'Solo Game', tags: ['Visual Novel'], categories: ['Single-player'] });
  mock.method(steam, 'getFriendLibraries', async () => [{ steamId: 'f1', games: [game(1, 10), game(2, 500), game(3, 10)] }]);
  mock.method(steam, 'getPublicNames', async () => ({}));
  mock.method(store, 'sleep', async () => {});
  mock.method(store, 'searchStore', async () => ({ rows: [{ appid: 30, name: 'New', reviewTotal: 500 }] }));
  mock.method(store, 'getStoreItems', async ids => new Map(ids.map(appid => [appid, { appid, name: 'New', tags: ['Survival'], playableTogether: true, reviewPct: 90, reviewTotal: 500 }])));

  const out = await friendPicks.gatherFriendPicks({
    steamId: 'me', library: LIBRARY, dismissed: new Set(),
    profile: { tags: {}, tagIDF: {} }, tagMap: { byName: { multiplayer: 1, survival: 2, 'visual novel': 3 }, byId: {} },
  });
  assert.deepStrictEqual(out.tags, ['Survival']);
  assert.strictEqual(out.fresh[0].reason, 'Your group likes Survival');
});

test('gatherFriendPicks returns empty lists when no friend is readable', async () => {
  mock.method(steam, 'getFriendLibraries', async () => []);
  const out = await friendPicks.gatherFriendPicks({ steamId: 'me', library: LIBRARY, dismissed: new Set(), profile: { tags: {} }, tagMap: {} });
  assert.strictEqual(out.friendCount, 0);
  assert.deepStrictEqual([out.owned, out.fresh], [[], []]);
});
