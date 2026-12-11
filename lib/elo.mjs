// Elo for Europe's big five leagues, World Football Elo style: each result moves both clubs by
// K × goal-margin factor × (result − expected), the home side's expected score including a home advantage.
// Each league runs its own top two divisions with its own settings; the European cups are the only matches
// between clubs of different countries, so they are what sets one country's level against another's (as ClubElo
// does). The settings in params.json are tuned by scripts/backtest.mjs.
//
// Between seasons: every club is pulled a little towards its new division's average (regress), and a club
// arriving from outside the two divisions (up from the third tier, where we have no results) takes over the
// average rating of the clubs that left them, which is to say went down the other way, plus promo points: a club coming
// up is better than the clubs going down were by the end of their bad season (tested out of sample, 40 points in every
// league). That bonus aside, neither moves a league's average: only European results do.

export const DEFAULTS = { k: 20, hfa: 65, hfaEmpty: 30, kH: 0, margin: 'wfe', regress: 0.1, q: 0, rNew: 2, promo: 0, kEarly: 0, nEarly: 10, kHc: 0, w: 0, wH: 0, start: { top: 1600, second: 1450, below: 100 } };
// q, rNew: uncertainty per club, a simple form of the Kalman filter ClubElo now runs. Each club carries a variance r that
// grows by q a day between its league matches (so everyone is uncertain after the summer) and shrinks after each one
// (r -> r / (1 + r)); a club new to the league starts at rNew. A league match's K is k × the two clubs' average r, so
// clubs move fast when little is known and settle as matches come in. q = 0 turns it off (plain K).
// kEarly, nEarly: a season's first matches count for more, K × (1 + kEarly × e^(−n / nEarly)), n being how many league
// matches the two clubs have played this season on average: what changed over the summer shows up in them.
// kHc: each club's own home advantage over its league's, learnt from its home matches, += kHc × (result − expected).
// kH: home advantage learnt as it goes, hfa += kH × (home side's result − expected) after each match with a crowd. Home
// advantage has fallen since about 2015 and a fixed one can't follow it; tested out of sample, Bundesliga, Serie A and
// Ligue 1 gained from it.
// w: the market's view, learnt from. Where a match has bookmaker prices (m.odds) and the league an `implied` (odds -> the
// gap they mean, the inverse of the league's goal model), both clubs are moved w of the way from the gap before the match
// to the market's, once the match has been predicted and before its result counts: the prices were public before kick-off,
// so only later matches see what they said. The result then moves the clubs from there. w = 0, or no prices, is plain Elo.
// wH: home advantage learnt from the market the same way, hfa += wH × (the market's gap − the gap before the match).
// Tuned on 2000-01 to 2011-12 and scored on the closing prices since, it took the holdout's log loss from 0.9753 to 0.9670.
// European matches: their own K and home advantage (none in a final), and where a club from outside the big five
// starts, in points below the average of the five top divisions when it is first met. A European result also moves
// the whole of each club's league by kLeague: Spanish clubs beating English ones says something about Spain, not just
// about the clubs that played, and only the clubs at the top ever play in Europe. A shift of a whole league changes
// no gap inside it, so it leaves domestic predictions alone.
export const EUROPE = { k: 30, hfa: 70, margin: 'log', other: 150, kLeague: 0 };

// matches played without crowds, from the restarts of May and June 2020 to the end of 2020-21: home advantage nearly went
// (McCarrick et al. 2021 measured +0.29 goals a game falling to +0.15), so those matches get hfaEmpty
export const empty = (date) => date >= '2020-05-15' && date <= '2021-05-31';

export const expectedScore = (dr) => 1 / (1 + 10 ** (-dr / 400));

// how much more a win by n goals counts than a one-goal win
export function marginFactor(n, kind) {
  n = Math.abs(n);
  if (kind === 'none' || n <= 1) return 1;
  if (kind === 'log') return 1 + Math.log(n); // 2 -> 1.69, 3 -> 2.10
  return n === 2 ? 1.5 : (11 + n) / 8; // 'wfe', World Football Elo: 2 -> 1.5, 3 -> 1.75, 4 -> 1.875
}

// a season code's first year: '9394' -> 1993, '0001' -> 2000
const startYear = (code) => { const y = Number(code.slice(0, 2)); return y >= 90 ? 1900 + y : 2000 + y; };
const mean = (xs) => xs.reduce((t, x) => t + x, 0) / xs.length;
const settings = (p = {}) => ({ ...DEFAULTS, ...p, start: { ...DEFAULTS.start, ...p.start } });

// walks every league's matches and the European ones together, in date order.
//   leagues: { id: { list, params, divs, implied } }, divs being the league's divisions, top first, implied the odds -> gap
//   the market weight w learns from (optional)
//   europe:  { list, params } or null; its matches have div 'EU' and may be neutral
// each(m, { dr, home, away, league }) sees every match with the ratings before it, dr being the home side's edge
// in points, home advantage included. Returns the ratings at the end, each league's clubs by division this season
// and, with history, every club's rating after each of its matches; home, each club's own home advantage (kHc).
export function runAll(leagues, europe = null, { each, history = false } = {}) {
  const R = new Map(), hist = history ? new Map() : null;
  const state = {}, all = [];
  for (const [id, { list, params, divs }] of Object.entries(leagues)) {
    // a season's clubs are known from its own matches, so group them first
    const seasons = new Map();
    for (const m of list) { const s = seasons.get(m.season) ?? seasons.set(m.season, { games: [], clubs: new Map() }).get(m.season); s.games.push(m); s.clubs.set(m.home, m.div); s.clubs.set(m.away, m.div); }
    state[id] = { p: settings(params), divs, implied: leagues[id].implied, seasons, season: null, last: new Map(), hfa: settings(params).hfa };
    for (const m of list) all.push([m, id]);
  }
  const eu = europe ? { ...EUROPE, ...europe.params } : null;
  for (const m of europe?.list ?? []) all.push([m, 'EU']);
  // which pool a club's league shift moves: its league, or for a club from elsewhere ("Name (CCC)") every club met so far
  // from its country, so what one side's league gains the other side's loses
  const leagueOf = new Map(Object.entries(state).flatMap(([id, L]) => [...L.seasons.values()].flatMap((s) => [...s.clubs.keys()].map((c) => [c, id]))));
  const abroad = new Map(); // country code -> its clubs met so far
  // a rated league's club before its league's first season here counts with its country's clubs met so far
  const poolOf = (c) => { const id = leagueOf.get(c); return id ? (state[id].season === null ? `@${id}` : id) : `@${/\((\w+)\)$/.exec(c)?.[1] ?? c}`; };
  const members = (pool) => (pool.startsWith('@') ? abroad.get(pool) ?? [] : state[pool].last.keys());
  const shift = (pool, d) => { for (const c of members(pool)) R.set(c, R.get(c) + d); };
  all.sort((a, b) => a[0].date.localeCompare(b[0].date)); // stable: each league's own order kept within a day

  // one match: both ratings move by k; seen(dr, rh, ra) gets the ratings before it (and may move them, w)
  const play = (m, k, hfa, margin, seen) => {
    seen?.(R.get(m.home) + hfa - R.get(m.away), R.get(m.home), R.get(m.away));
    const rh = R.get(m.home), ra = R.get(m.away), dr = rh + hfa - ra;
    const w = m.hg > m.ag ? 1 : m.hg === m.ag ? 0.5 : 0;
    const delta = k * marginFactor(m.hg - m.ag, margin) * (w - expectedScore(dr));
    R.set(m.home, rh + delta); R.set(m.away, ra - delta);
    return { rh, ra, dr, delta };
  };
  let moved = 0, won = 0; // the match being played, in points for the home side: its market step (w) and what its result moved. History keeps
  // them apart; what is left of a club's change between two matches is its league shifting on European results (kLeague)
  const vr = new Map(), seenOn = new Map(); // a club's variance, and the day of its last league match
  const day = (d) => Date.parse(d) / 86400000;
  const variance = (L, c, d) => { const v = (vr.get(c) ?? L.p.rNew) + (seenOn.has(c) ? L.p.q * (day(d) - seenOn.get(c)) : 0); return Math.min(v, 2 * L.p.rNew); };
  const played = new Map(), hc = new Map(); // a club's league matches this season; its own home advantage over the league's
  const domestic = (L, m, seen) => {
    let k = L.p.k;
    if (L.p.kEarly) k *= 1 + L.p.kEarly * Math.exp(-((played.get(m.home) ?? 0) + (played.get(m.away) ?? 0)) / 2 / L.p.nEarly);
    for (const c of [m.home, m.away]) played.set(c, (played.get(c) ?? 0) + 1);
    const h = hc.get(m.home) ?? 0, hfa = empty(m.date) ? L.p.hfaEmpty : L.hfa + h;
    if (L.p.q) {
      const vh = variance(L, m.home, m.date), va = variance(L, m.away, m.date);
      k *= (vh + va) / 2;
      vr.set(m.home, vh / (1 + vh)); vr.set(m.away, va / (1 + va)); seenOn.set(m.home, day(m.date)); seenOn.set(m.away, day(m.date));
    }
    let told = seen;
    if (L.p.w && m.odds && L.implied) told = (dr, rh, ra) => {
      seen?.(dr, rh, ra);
      const gap = L.implied(m.odds) - dr, d = L.p.w * gap / 2;
      R.set(m.home, rh + d); R.set(m.away, ra - d); moved = d;
      if (L.p.wH && !empty(m.date)) L.hfa += L.p.wH * gap;
    };
    const r = play(m, k, hfa, L.p.margin, told); won = r.delta;
    const err = (m.hg > m.ag ? 1 : m.hg === m.ag ? 0.5 : 0) - expectedScore(r.dr);
    if (L.p.kH && !empty(m.date)) L.hfa += L.p.kH * err;
    if (L.p.kHc && !empty(m.date)) hc.set(m.home, h + L.p.kHc * err);
    return r;
  };
  const newSeason = (L, s) => {
    const { clubs: now, games } = L.seasons.get(s);
    if (L.season === null) {
      // no history before the league's first season here: start from flat ratings, play the season through once to
      // spread them, and start again from where that leaves them. A league whose files start late (2012) already has
      // European ratings for some of its clubs: they keep them, and the rest start `start.below` points under their average.
      const known = [...now.keys()].filter((c) => R.has(c)).map((c) => R.get(c));
      const base = known.length ? mean(known) - L.p.start.below : null;
      for (const [club, div] of now) if (!R.has(club)) R.set(club, base ?? (div === L.divs[0] ? L.p.start.top : L.p.start.second));
      for (const m of games) domestic(L, { ...m, odds: null }); // (results only: the prices would tell this season's matches their own)
      for (const c of now.keys()) played.delete(c);
    } else {
      // the clubs that left the pool last season: their ratings are what the arrivals get. (Before a country's
      // second division is in the files, those are the clubs relegated from the top.)
      const gone = [...L.last].filter(([c]) => !now.has(c)).map(([c]) => R.get(c));
      const arrival = (gone.length ? mean(gone) : L.p.start.second) + L.p.promo;
      for (const c of now.keys()) played.delete(c);
      for (const [club] of now) if (!L.last.has(club)) { R.set(club, arrival); vr.delete(club); seenOn.delete(club); }
      for (const div of new Set(now.values())) {
        const clubs = [...now].filter(([, d]) => d === div).map(([c]) => c), avg = mean(clubs.map((c) => R.get(c)));
        for (const c of clubs) R.set(c, R.get(c) + L.p.regress * (avg - R.get(c)));
      }
    }
    L.season = s; L.last = now;
  };
  // the average of the five top divisions as they stand: where a club from elsewhere starts from
  const topAverage = () => mean(Object.values(state).flatMap((L) => [...L.last].filter(([, d]) => d === L.divs[0]).map(([c]) => R.get(c))));
  // each club's rating after the match
  const record = (m) => {
    if (!hist) return;
    const mk = Math.round(moved), rs = Math.round(won); moved = won = 0; // last two: how far the bookmakers' prices moved the club before kick-off (0 without prices), and its result
    (hist.get(m.home) ?? hist.set(m.home, []).get(m.home)).push([m.date, Math.round(R.get(m.home)), m.away, m.hg, m.ag, m.neutral ? 'n' : 'h', m.div, mk, rs]);
    (hist.get(m.away) ?? hist.set(m.away, []).get(m.away)).push([m.date, Math.round(R.get(m.away)), m.home, m.ag, m.hg, m.neutral ? 'n' : 'a', m.div, -mk || 0, -rs || 0]);
  };

  for (const [m, id] of all) {
    if (id === 'EU') {
      // a club's European match can come before its league's first match of the season: start the season first
      for (const c of [m.home, m.away]) { const L = state[leagueOf.get(c)]; if (L && L.season !== m.season && L.seasons.has(m.season) && (L.season === null || startYear(L.season) < startYear(m.season))) newSeason(L, m.season); }
      for (const c of [m.home, m.away]) {
        if (!R.has(c)) R.set(c, topAverage() - eu.other);
        const pool = poolOf(c);
        if (pool.startsWith('@')) (abroad.get(pool) ?? abroad.set(pool, new Set()).get(pool)).add(c);
      }
      const hfa = m.neutral || empty(m.date) ? 0 : eu.hfa;
      const { dr } = play(m, eu.k, hfa, eu.margin, (dr, rh, ra) => each?.(m, { dr, home: rh, away: ra, league: 'EU' }));
      const lh = poolOf(m.home), la = poolOf(m.away);
      if (eu.kLeague && lh !== la) {
        const d = eu.kLeague * marginFactor(m.hg - m.ag, eu.margin) * ((m.hg > m.ag ? 1 : m.hg === m.ag ? 0.5 : 0) - expectedScore(dr));
        shift(lh, d); shift(la, -d);
      }
      moved = won = 0; record(m);
      continue;
    }
    const L = state[id];
    if (m.season !== L.season) newSeason(L, m.season);
    domestic(L, m, (dr, rh, ra) => each?.(m, { dr, home: rh, away: ra, league: id }));
    record(m);
  }
  return { ratings: R, history: hist, home: hc, divisions: Object.fromEntries(Object.entries(state).map(([id, L]) => [id, L.last])), hfa: Object.fromEntries(Object.entries(state).map(([id, L]) => [id, L.hfa])) };
}

// one league on its own: what tuning a league's settings runs
export function run(list, params = {}, { each, history = false, divs = ['E0', 'E1'], implied } = {}) {
  const r = runAll({ one: { list, params, divs, implied } }, null, { each, history });
  return { ratings: r.ratings, history: r.history, divisions: r.divisions.one, hfa: r.hfa.one, params: settings(params) };
}
