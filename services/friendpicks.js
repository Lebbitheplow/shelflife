/* Co-op / multiplayer picks for the user AND their Steam friends — games the user
   doesn't own. Two sources:
     owned — multiplayer games friends already play (the user is the one missing out)
     fresh — store games matching the tags the user shares with their closest friends
   Friends are weighted by how much their play history overlaps with the user's. */

const db = require('../db/database');
const scoring = require('./scoring');
const steam = require('./steam');
const store = require('./steamstore');

const FRIEND_CAP = 100;          // friends whose libraries we read
const PLAYED_MIN_MINUTES = 120;  // same "actually played" bar as Friends Are Playing
const MIN_SHARED_GAMES = 3;      // fewer than this says nothing about shared taste
const CIRCLE_SIZE = 10;          // closest-taste friends who define the group's taste
const FRIEND_POOL = 400;         // friends' games checked for multiplayer support
const OWNED_SHORTLIST = 30;      // full detail fetches per source
const FRESH_SHORTLIST = 40;
const COMMON_TAGS = 6;           // shared tags to browse the store with
const ROWS_PER_TAG = 50;
const MIN_REVIEWS = 50;
const SEARCH_DELAY_MS = 900;
const RECENT_BOOST = 1.5;        // a friend is playing it right now

// Player-mode tags describe how a game is played, not what the group likes
const MODE_TAGS = new Set([
  'Singleplayer', 'Multiplayer', 'Co-op', 'Online Co-Op', 'Local Co-Op', 'Local Multiplayer',
  'Massively Multiplayer', 'PvP', 'PvE', '4 Player Local', 'Split Screen', 'Free to Play', 'Early Access',
]);

// Too vague to browse the store by, or to explain a pick with
const VAGUE_TAGS = new Set([
  'Action', 'Adventure', 'Indie', 'Casual', 'Atmospheric', 'Great Soundtrack', 'Story Rich',
  'Third Person', 'First-Person', '2D', '3D', 'Moddable', 'Controller', 'Funny', 'Classic',
]);

const isGroupable = m => scoring.parseJSON(m.categories).some(c => /Multi-player|Co-op|PvP|MMO/i.test(c));

const hoursWeight = minutes => Math.log1p(minutes / 60);
const played = games => games.filter(g => (g.playtime_forever || 0) >= PLAYED_MIN_MINUTES);

// Cosine similarity of play histories. Games everyone in the group plays count for
// little; an obscure game two people both sank hours into counts for a lot.
// Returns friends sorted by affinity (0–1, relative to the closest friend).
function rankFriends(library, friendLibraries) {
  const mine = played(library);
  const others = friendLibraries.map(f => ({ ...f, played: played(f.games) })).filter(f => f.played.length);

  const owners = {};
  for (const games of [mine, ...others.map(f => f.played)]) {
    for (const g of games) owners[g.appid] = (owners[g.appid] || 0) + 1;
  }
  const weight = g => hoursWeight(g.playtime_forever) * Math.log(1 + (others.length + 1) / owners[g.appid]);
  const norm = games => Math.sqrt(games.reduce((sum, g) => sum + weight(g) ** 2, 0));

  const myWeights = new Map(mine.map(g => [g.appid, weight(g)]));
  const myNorm = norm(mine);

  const ranked = others.map(f => {
    let dot = 0;
    let shared = 0;
    for (const g of f.played) {
      if (!myWeights.has(g.appid)) continue;
      shared++;
      dot += myWeights.get(g.appid) * weight(g);
    }
    const similarity = shared >= MIN_SHARED_GAMES && myNorm ? dot / (myNorm * norm(f.played)) : 0;
    return { ...f, shared, similarity };
  }).sort((a, b) => b.similarity - a.similarity);

  const top = ranked[0]?.similarity || 0;
  for (const f of ranked) f.affinity = top ? f.similarity / top : 0;
  return ranked;
}

// Games friends play that the user doesn't own, ranked by who plays them (closer
// taste counts more) and how much. Not yet filtered to multiplayer.
function rankFriendGames(friends, excluded) {
  const byApp = new Map();
  for (const f of friends) {
    for (const g of f.played) {
      if (excluded.has(g.appid)) continue;
      const entry = byApp.get(g.appid) || { appid: g.appid, demand: 0, topMinutes: 0, players: [] };
      entry.demand += (0.25 + 0.75 * f.affinity)
        * Math.min(1, hoursWeight(g.playtime_forever) / hoursWeight(50 * 60))
        * (g.playtime_2weeks > 0 ? RECENT_BOOST : 1);
      entry.topMinutes = Math.max(entry.topMinutes, g.playtime_forever);
      entry.players.push(f); // friends arrive closest-taste first
      byApp.set(g.appid, entry);
    }
  }
  return [...byApp.values()].sort((a, b) => b.demand - a.demand);
}

// Affinity-weighted tag taste (0–1 per tag) of some players, from the games in tagsByApp
function buildGroupTaste(circle, tagsByApp) {
  const group = {};
  const totalAffinity = circle.reduce((sum, f) => sum + f.affinity, 0) || 1;
  for (const f of circle) {
    const tags = {};
    for (const g of f.played) {
      for (const tag of tagsByApp.get(g.appid) || []) tags[tag] = (tags[tag] || 0) + hoursWeight(g.playtime_forever);
    }
    const max = Math.max(...Object.values(tags), 1);
    for (const [tag, w] of Object.entries(tags)) group[tag] = (group[tag] || 0) + (w / max) * (f.affinity / totalAffinity);
  }
  return group;
}

// Tags both the user and the group care about — a tag only one side likes scores low
function commonTags(myTaste, groupTaste, tagIDF = {}, n = COMMON_TAGS) {
  return Object.entries(groupTaste)
    .filter(([tag]) => !MODE_TAGS.has(tag) && !VAGUE_TAGS.has(tag) && myTaste[tag])
    .map(([tag, w]) => ({ tag, weight: Math.sqrt(w * myTaste[tag]) * scoring.clampIdf(tagIDF[tag]) }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, n)
    .map(t => t.tag);
}

// How well a game's tags fit the group: IDF-weighted mean of the group's interest
function groupFit(tags, groupTaste, tagIDF = {}) {
  let fit = 0;
  let total = 0;
  for (const tag of tags) {
    if (MODE_TAGS.has(tag)) continue;
    const idf = scoring.clampIdf(tagIDF[tag]);
    fit += (groupTaste[tag] || 0) * idf;
    total += idf;
  }
  return total ? fit / total : 0;
}

// "Ana and Ben play this" / "Ana, Ben +3 play this" / "4 friends play this"
function playersReason(names, count) {
  if (!names.length) return count === 1 ? 'A friend plays this' : `${count} friends play this`;
  if (count === 1) return `${names[0]} plays this`;
  if (count === 2 && names.length === 2) return `${names[0]} and ${names[1]} play this`;
  const shown = names.slice(0, 2);
  return `${shown.join(', ')} +${count - shown.length} play this`;
}

// "Your group likes Survival and Crafting" — the game's strongest shared tags
function sharedTasteReason(tags, myTaste, groupTaste, tagIDF) {
  const onGame = Object.fromEntries(tags.filter(t => groupTaste[t]).map(t => [t, groupTaste[t]]));
  const top = commonTags(myTaste, onGame, tagIDF, 2);
  return top.length ? `Your group likes ${top.join(' and ')}` : null;
}

// Blend the user's own score with the group's fit (and friends' playtime when they
// already play it), each relative to the best candidate. Entries: { score, fit, demand? }
function blendScores(entries) {
  const max = key => Math.max(...entries.map(e => e[key] || 0), Number.EPSILON);
  const top = { score: max('score'), fit: max('fit'), demand: max('demand') };
  return entries.map(e => {
    const you = e.score / top.score;
    const group = e.fit / top.fit;
    return 100 * (e.demand != null
      ? 0.4 * you + 0.25 * group + 0.35 * (e.demand / top.demand)
      : 0.5 * you + 0.5 * group);
  });
}

async function searchFreshCandidates(tags, tagMap, skip) {
  const multiplayerTag = tagMap.byName.multiplayer;
  const found = new Map();
  for (const tag of tags) {
    const tagId = tagMap.byName[tag.toLowerCase()];
    if (!tagId || !multiplayerTag) continue;
    try {
      const { rows } = await store.searchStore({ tagIds: [tagId, multiplayerTag], count: ROWS_PER_TAG, tagById: tagMap.byId });
      for (const r of rows) {
        if (!skip.has(r.appid) && !r.adultOnly && r.name && (r.reviewTotal || 0) >= MIN_REVIEWS) found.set(r.appid, r);
      }
    } catch (err) {
      console.warn(`[friends] search failed (${tag}):`, err.message);
    }
    await store.sleep(SEARCH_DELAY_MS);
  }
  return [...found.keys()];
}

// Gather both candidate lists. Returned rows have the same shape as store search rows.
async function gatherFriendPicks({ steamId, library, dismissed, profile, tagMap }) {
  const libraries = await steam.getFriendLibraries(steamId, FRIEND_CAP);
  const friends = rankFriends(library, libraries);
  const result = { friendCount: friends.length, circle: [], tags: [], groupTaste: {}, owned: [], fresh: [] };
  if (!friends.length) return result;

  const names = await steam.getPublicNames(friends.map(f => f.steamId));
  for (const f of friends) f.name = names[f.steamId] || null;

  const circle = friends.filter(f => f.affinity > 0).slice(0, CIRCLE_SIZE);
  result.circle = circle.filter(f => f.name).map(f => ({ name: f.name, shared: f.shared }));

  const excluded = new Set([...library.map(g => g.appid), ...dismissed]);
  const wanted = rankFriendGames(friends, excluded);
  const pool = wanted.slice(0, FRIEND_POOL);
  const items = await store.getStoreItems(pool.map(g => g.appid), tagMap.byId);

  result.owned = pool
    .filter(g => items.get(g.appid)?.playableTogether)
    .slice(0, OWNED_SHORTLIST)
    .map(g => ({
      ...items.get(g.appid),
      demand: g.demand,
      friends: { count: g.players.length, topMinutes: g.topMinutes },
      reason: playersReason(g.players.map(p => p.name).filter(Boolean), g.players.length),
    }));

  // Taste in multiplayer games specifically — what someone plays alone says little
  // about what they'd enjoy with the group
  const me = { played: played(library), affinity: 1 };
  const apps = [...new Set([me, ...circle].flatMap(f => f.played.map(g => g.appid)))];
  const tagsByApp = new Map([...items].filter(([, i]) => i.playableTogether).map(([appid, i]) => [appid, i.tags]));
  for (const m of db.getGameMetadataBatch(apps)) if (isGroupable(m)) tagsByApp.set(m.appid, scoring.parseJSON(m.tags));
  const myTaste = buildGroupTaste([me], tagsByApp);
  result.groupTaste = buildGroupTaste(circle, tagsByApp);
  result.tags = commonTags(myTaste, result.groupTaste, profile.tagIDF);

  // Anything a friend already plays belongs in the first list, not this one
  const skip = new Set([...excluded, ...wanted.map(g => g.appid)]);
  const freshItems = await store.getStoreItems(await searchFreshCandidates(result.tags, tagMap, skip), tagMap.byId);
  const fitFor = weights => item => groupFit(item.tags, weights, profile.tagIDF);
  const you = fitFor(myTaste);
  const group = fitFor(result.groupTaste);
  result.fresh = [...freshItems.values()]
    .filter(i => i.playableTogether)
    .map(i => ({ ...i, pre: Math.sqrt(you(i) * group(i)) * scoring.wilsonLowerBound(Math.round(i.reviewTotal * i.reviewPct / 100), i.reviewTotal) }))
    .sort((a, b) => b.pre - a.pre)
    .slice(0, FRESH_SHORTLIST)
    .map(i => ({ ...i, reason: sharedTasteReason(i.tags, myTaste, result.groupTaste, profile.tagIDF) }));
  return result;
}

module.exports = {
  gatherFriendPicks, rankFriends, rankFriendGames, buildGroupTaste, commonTags, groupFit, playersReason, blendScores,
};
