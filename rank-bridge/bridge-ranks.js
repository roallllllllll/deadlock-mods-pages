// Ranks and players: the badges of player lists ("ranks", "allbadges"), the smurf mark's totals ("meta"), the party
// marks ("party", kept for the post-game screen: "pkeep" / "pmarks") and one player's profile ("profile", with the leaderboard place).
//
// Ranked seasons (rank points scale, which season is on) come from shared.js. Badges go out as a code: a job with sz=1
// (mod builds that know seasons) gets a badge whose player has no ranked match in the current season yet as badge + 1000
// ("last season's"); with sz=2 also + 10000 * the ranked win streak (current season only). Older builds get the plain
// badge.

var HOUR_MS = 3600 * 1000;
// what is kept about a player lasts this long
var PLAYER_KEEP_MS = 60 * DAY_MS;
var PARTY_KEEP_MS = 6 * HOUR_MS;

function currentSeason() { return DLRPage.seasonAt(Date.now() / 1000); }

// ===== one player's kept data =====
// Every player loaded once stays in the browser storage (a few hundred bytes each), so it shows at once next time, also
// after a game restart.

var STORE_PREFIX = "dlr_player_", BADGE_PREFIX = "dlr_badge_", HISTORY_PREFIX = "dlr_rh_", PARTY_PREFIX = "dlr_party2_";

// (also read by pvdata.js)
function stored(acc) { return Kept.young(STORE_PREFIX + acc, PLAYER_KEEP_MS); }

function store(acc, entry) {
	entry.at = Date.now();
	Kept.save(STORE_PREFIX + acc, entry);
}

// [badge (tier * 10 + subrank, 0 = no rank), time looked up, 1 when from an earlier season, ranked win streak, start of
// the match the streak ends with (0 unknown)]. Entries without the flag were kept before seasons were known.
function storedBadge(acc) { return Kept.young(BADGE_PREFIX + acc, PLAYER_KEEP_MS, 1); }

function storeBadge(acc, badge, old, streak, since) {
	Kept.save(BADGE_PREFIX + acc, [badge, Date.now(), old ? 1 : 0, streak || 0, since || 0]);
}

// A player's ranked history for the rank history chart (rank-history.html reads it from this same storage):
// { at, p: [[start time, badge after the match, rank points the match gave], ...] } oldest first. It is the biggest thing
// kept (about 20 bytes a match), so only the most recently seen HISTORY_MAX players keep one.
var HISTORY_MAX = 40;

function storedHistory(acc) { return Kept.young(HISTORY_PREFIX + acc, PLAYER_KEEP_MS); }

function storeHistory(acc, points) {
	var others = Kept.suffixes(HISTORY_PREFIX).filter(function (account) { return account !== String(acc); });
	var spare = others.length - HISTORY_MAX + 1;
	if (spare > 0) {
		var seen = {};
		others.forEach(function (account) {
			var entry = storedHistory(account);
			seen[account] = entry ? entry.at : 0;
		});
		others.sort(function (a, b) { return seen[a] - seen[b]; }).slice(0, spare)
			.forEach(function (account) { Kept.remove(HISTORY_PREFIX + account); });
	}
	Kept.save(HISTORY_PREFIX + acc, { at: Date.now(), p: points });
}

// now and then drop players, badges, histories and line-ups nobody looked at for a long time
function prune() {
	var kinds = [[STORE_PREFIX, stored], [BADGE_PREFIX, storedBadge], [HISTORY_PREFIX, storedHistory],
		[PARTY_PREFIX, function (lineup) { return Kept.young(PARTY_PREFIX + lineup, PARTY_KEEP_MS); }]];
	kinds.forEach(function (kind) {
		Kept.suffixes(kind[0]).filter(function (name) { return !kind[1](name); })
			.forEach(function (name) { Kept.remove(kind[0] + name); });
	});
}

function pruneSometimes() {
	if (Math.random() < 0.05) prune();
}

// ===== a /rank answer =====

var OLD_SEASON = 1000, STREAK = 10000;

// the ranked win streak after the latest ranked match: the streak it started with, + 1 for a win
function winStreak(answer) {
	var match = (answer && answer.last_match) || {};
	var before = match.player_rank_initial_win_streak;
	if (typeof before !== "number" || !(match.player_rank_desired_progress_change > 0)) return 0;
	return Math.min(99, before + 1);
}

// whether the badge is from before the current season
function oldSeason(answer) {
	if (!answer || !(answer.badge > 0) || !answer.last_match) return false;
	var start = answer.last_match.start_time;
	return Boolean(start) && start < currentSeason().start;
}

// (build 137) /rank takes the rank of a player's newest match, and fills a match's rank data a while after it: until
// then the answer is badge 0 with every rank field of last_match null, which read as unranked
function rankPending(answer) {
	var match = answer && answer.last_match;
	if (!match || answer.badge > 0) return false;
	return ["final_flat_progress", "initial_flat_progress", "desired_progress_change"]
		.every(function (field) { return match["player_rank_" + field] == null; });
}

// a pending answer with the last known badge in place
function assumed(answer, badge, old, streak, since) {
	return Object.assign({}, answer, { badge: badge, pending: 1, keptOld: old, keptStreak: streak, keptSince: since });
}

// the badge of the newest ranked match in the player's match history, kept; the answer as it is without one
function fromHistory(answer) {
	return DLRPage.get("/v1/players/" + answer.account_id + "/match-history", "rank").then(function (matches) {
		var newest = (matches || []).filter(function (match) {
			return match.match_mode == 4 && match.ranked_display_badge > 0 && match.start_time;
		}).sort(function (a, b) { return b.start_time - a.start_time; })[0];
		if (!newest) return answer;
		var start = newest.start_time, old = start < currentSeason().start;
		storeBadge(answer.account_id, newest.ranked_display_badge, old, 0, start);
		return Object.assign(assumed(answer, newest.ranked_display_badge, old, 0, start), { last_match: { start_time: start } });
	}).catch(function () { return answer; });
}

// Answers with pending rank data keep the last known badge: the stored one, else the newest ranked match's in the match
// history. keptOnly (1.98 rebuild 4, also called by pvdata.js): no history asks; a player who would need one comes back
// marked ask: 1
function rankFix(list, keptOnly) {
	return Promise.all((list || []).map(function (answer) {
		if (!rankPending(answer)) return answer;
		var kept = storedBadge(answer.account_id);
		if (kept && kept[0] > 0) return assumed(answer, kept[0], kept[2] !== 0, kept[3] || 0, kept[4] || 0);
		return keptOnly ? Object.assign({}, answer, { ask: 1 }) : fromHistory(answer);
	}));
}

// ===== badge codes =====

// (2.00 task 7.2) deadlock-api's ranked streak ends with its latest ranked match (started at since); the ranked matches
// the game kept that are newer than that (deadlock-api lacks them, or not yet) go on top: a loss restarts the count
function gameStreak(acc, streak, since) {
	if (!(since > 0)) return streak;
	// [id, hero, start, length, mode (4 ranked), game mode (1 normal), win (2 Not Scored), souls]
	var newer = DLRPV.natives(acc).filter(function (row) {
		return row[2] > since + 180 && row[4] === 4 && row[5] === 1 && row[6] !== 2;
	}).sort(function (a, b) { return b[2] - a[2]; });
	var lost = newer.findIndex(function (row) { return !row[6]; });
	return Math.min(99, lost < 0 ? streak + newer.length : lost);
}

// the badge as a job gets it: an earlier season's badge + OLD_SEASON when the job's sz knows seasons, else with sz >= 2
// the streak on top
function badgeFor(job, badge, old, streak) {
	var knows = Number(job.P.get("sz")) || 0;
	var marked = knows > 0 && badge > 0;
	if (marked && old) return badge + OLD_SEASON;
	return marked && knows >= 2 && streak > 0 ? badge + STREAK * streak : badge;
}

// a kept entry as a job gets it
function keptCode(job, acc, entry) {
	return badgeFor(job, entry[0], entry[2] !== 0, gameStreak(acc, entry[3] || 0, entry[4]));
}

// ===== jobs: badges =====

// what an answer says about the player's badge
function reading(answer) {
	if (answer.pending) return { badge: answer.badge, old: answer.keptOld, streak: answer.keptStreak, since: answer.keptSince };
	return {
		badge: typeof answer.badge === "number" ? answer.badge : 0,
		old: oldSeason(answer),
		streak: winStreak(answer),
		since: answer.last_match && answer.last_match.start_time
	};
}

// looks the badges of accs up on deadlock-api, keeps them and sends those that differ from sent; ends the job
function freshRanks(job, accs, sent) {
	DLRPage.get("/v1/players/rank?account_ids=" + accs.join(","), "rank").then(function (list) {
		return rankFix(list);
	}).then(function (list) {
		var changed = {};
		list.forEach(function (answer) {
			var acc = answer.account_id, now = reading(answer);
			if (!answer.pending) storeBadge(acc, now.badge, now.old, now.streak, now.since);
			var code = badgeFor(job, now.badge, now.old, gameStreak(acc, now.streak, now.since));
			if (sent[acc] !== code) changed[acc] = code;
		});
		job.sendMap("r", changed, 1);
	}).catch(function (error) { job.fail(error); });
}

// rank badges of several players: those this browser keeps go out first, then the ones that changed
jobs.ranks = function (job) {
	var accs = job.accounts(), known = {};
	accs.forEach(function (acc) {
		var entry = storedBadge(acc);
		if (entry) known[acc] = keptCode(job, acc, entry);
	});
	var shown = Object.keys(known).length > 0;
	shown ? job.sendMap("r", known, 0) : job.send({ k: "hi" }, 0);
	freshRanks(job, accs, known);
	pruneSometimes();
};

// every badge this browser keeps, most recently seen first, as "account:badge:age in minutes" lists: a screen of the
// game that just came up knows all of them at once. With since (a time), only the badges looked up from then on: a screen
// catching up with what other screens looked up meanwhile. Accounts in accs are looked up fresh.
jobs.allbadges = function (job) {
	var now = Date.now(), since = Number(job.P.get("since")) || 0, accs = job.accounts();
	// mod builds with settings (sz=2) get them along with the badges
	if (Number(job.P.get("sz")) >= 2) job.sendSplit(cfgMessage(storedCfg()), CFG_MAPS, 0);
	var badges = [];
	Kept.suffixes(BADGE_PREFIX).forEach(function (acc) {
		var entry = storedBadge(acc);
		if (!entry || entry[1] < since) return;
		var age = now - entry[1];
		// (without a season flag it goes out as hours old: looked up again soon)
		badges.push({ acc: acc, code: keptCode(job, acc, entry), age: entry.length > 2 ? age : Math.max(age, 4 * HOUR_MS) });
	});
	badges.sort(function (a, b) { return a.age - b.age; });
	var known = {};
	var texts = badges.map(function (badge) {
		known[badge.acc] = badge.code;
		return [badge.acc, badge.code, Math.floor(badge.age / 60000)].join(":");
	});
	var lists = pack(texts, MAX_MESSAGE + 1, function (text) { return text.length + 1; });
	lists.forEach(function (list, n) {
		job.send({ k: "b", d: list.join(",") }, !accs.length && n === lists.length - 1 ? 1 : 0);
	});
	if (accs.length) freshRanks(job, accs, known);
	else if (!lists.length) job.done();
};

// games / wins of several players at once (one request), for the smurf mark in a match: account -> [games, wins]
jobs.meta = function (job) {
	var accs = job.accounts();
	if (!accs.length) return job.done();
	job.send({ k: "hi" }, 0);
	function deliver(rows) {
		var out = accs.reduce(function (map, acc) {
			var own = (rows || []).filter(function (row) { return String(row.account_id) === acc; });
			map[acc] = heroTotals(own).slice(0, 2);
			return map;
		}, {});
		job.sendMap("m", out, 1);
	}
	var query = ["account_ids=" + accs.join(), "game_mode=normal"].join("&");
	DLRPage.get("/v1/players/hero-stats?" + query, "meta").then(deliver).catch(job.fail.bind(job));
};

// ===== party =====
// Players in one team of a match who are Steam friends (directly or through each other) most likely queued together
// (deadlock-api's own "same party" rule), and so did players who were in a party together before. Groups of two or more,
// as lists of accounts.

// sides: { account: side }; profiles: deadlock-api's Steam profiles; pairs: [a, b] known to party
function friendGroups(profiles, sides, pairs) {
	var links = {};
	Object.keys(sides).forEach(function (acc) { links[acc] = []; });
	function join(a, b) {
		if (a === b || !sides[a] || sides[a] !== sides[b]) return;
		links[a].push(b);
		links[b].push(a);
	}
	profiles.forEach(function (profile) {
		(profile.friends || []).forEach(function (friend) {
			join(String(profile.account_id), String(friend.account_id));
		});
	});
	(pairs || []).forEach(function (pair) { join(String(pair[0]), String(pair[1])); });
	var taken = {}, groups = [];
	Object.keys(links).forEach(function (first) {
		if (taken[first]) return;
		var group = [first];
		taken[first] = true;
		// (the group grows while it is walked)
		for (var n = 0; n < group.length; n++) {
			links[group[n]].forEach(function (next) {
				if (taken[next]) return;
				taken[next] = true;
				group.push(next);
			});
		}
		if (group.length > 1) groups.push(group.sort());
	});
	return groups.sort(function (a, b) { return a[0] < b[0] ? -1 : 1; });
}

// Build 119: who a player was in a party with (deadlock-api's same_party flag, as the Teammates tab), kept 6 h per
// player. Without party data (the flag is missing for some accounts): the plain same-team list and the Teammates tab's
// estimate (shared.js partyLike). Build 153: one party game together on record is enough.
var PH_PREFIX = "dlr_ph4_", PH_MIN = 1, PH_WORKERS = 3;

function partyMates(acc) {
	var cached = Kept.young(PH_PREFIX + acc, PARTY_KEEP_MS);
	if (cached && Array.isArray(cached.m)) return Promise.resolve(cached.m);

	function ask(query) { return DLRPage.get("/v1/players/" + acc + "/mate-stats?" + query, "ph"); }

	function keep(list, counts) {
		var mates = (list || []).filter(function (mate) { return mate && counts(mate); })
			.map(function (mate) { return String(mate.mate_id); });
		Kept.save(PH_PREFIX + acc, { at: Date.now(), m: mates });
		return mates;
	}

	// (1.98 rebuild 4: an account without party data skips the party ask for 3 days. Flag shared with pvdata.js
	// loadMates: no same_party row at all, 1 game, all time)
	var flag = DLRPage.read("dlr_pv_spe2_" + acc, 3 * DAY_MS), noData = Boolean(flag) && flag.d === 1;
	var party = noData ? Promise.resolve([]) : ask("same_party=true&min_matches_played=" + PH_MIN);
	return party.then(function (list) {
		if (list && list.length) return keep(list, function (mate) { return mate.matches_played >= PH_MIN; });
		if (!noData) DLRPage.write("dlr_pv_spe2_" + acc, { d: 1 });
		return ask("min_matches_played=" + DLRPage.MATE_MIN).then(function (all) {
			return keep(all, function (mate) { return DLRPage.partyLike(mate.matches_played, mate.matches); });
		});
	});
}

// the party history of a line-up, a few players asked at a time. Resolves { e: [a, b] pairs on the same side, n: players
// answered, f: players failed, d: players with any party mates on record }
function partyHistory(sides) {
	var waiting = Object.keys(sides), found = { e: [], n: 0, f: 0, d: 0 };

	function take(acc, mates) {
		found.n += 1;
		if (mates.length) found.d += 1;
		mates.forEach(function (mate) {
			if (mate !== acc && sides[mate] === sides[acc]) found.e.push([acc, mate]);
		});
	}

	function work() {
		var acc = waiting.shift();
		if (acc === undefined) return Promise.resolve();
		return partyMates(acc).then(function (mates) { take(acc, mates); }, function () { found.f += 1; }).then(work);
	}

	var workers = Array.from({ length: PH_WORKERS }, work);
	return Promise.all(workers).then(function () { return found; });
}

// { account: "f" | "e" }, a player of both lists counting as a friend
function sidesOf(friends, enemies) {
	var sides = {};
	[["e", enemies], ["f", friends]].forEach(function (team) {
		team[1].forEach(function (acc) { sides[acc] = team[0]; });
	});
	return sides;
}

function lineupKey(teams) {
	return PARTY_PREFIX + teams.map(function (team) { return team.slice().sort().join("."); }).join("_");
}

// Steam's profiles of the line-up, sent as stage 1 the moment they are there
function steamStage(job, sides) {
	var path = "/v1/players/steam?account_ids=" + Object.keys(sides).sort().join();
	return DLRPage.get(path).then(function (answer) {
		var profiles = answer || [];
		job.send({ k: "party", d: friendGroups(profiles, sides), st: 1 }, 0);
		return { profiles: profiles };
	}).catch(function (error) { return { lost: String(error) }; });
}

// Party marks of a match (f / e: the two teams' accounts). The same line-up is answered from storage for a few hours.
// Build 119: two stages: Steam friends first (st 1), then with the pairs from the party history (st 2), which takes longer
jobs.party = function (job) {
	var teams = ["f", "e"].map(function (name) { return job.accounts(name); });
	var sides = sidesOf(teams[0], teams[1]);
	function marks(groups, more) { job.send(Object.assign({ k: "party", d: groups }, more), more && more.st === 1 ? 0 : 1); }
	if (!Object.keys(sides).length) return marks([]);
	var key = lineupKey(teams), cached = Kept.young(key, PARTY_KEEP_MS);
	if (cached) return marks(cached.g);
	job.send({ k: "hi" }, 0);
	steamStage(job, sides).then(function (steam) {
		return partyHistory(sides).then(function (history) {
			if (!steam.profiles && !history.n) return job.fail(steam.lost || "no answer");
			var groups = friendGroups(steam.profiles || [], sides, history.e);
			// (kept only when both stages answered: a failed one is asked again next time)
			if (steam.profiles && !history.f) Kept.save(key, { at: Date.now(), g: groups });
			marks(groups, { st: 2, ph: history.e.length, pn: history.n, pf: history.f, pd: history.d });
		});
	});
};

// The marks the mod showed in a match's player list, for its post-game screen (another screen of the game, which only
// shares this storage): { at, l: [{ a: line-up, m: { account: [color number, party size] } }] }, newest first.
var MARKS_KEY = "dlr_pmarks", MARKS_KEPT = 10;

function keptMarks() {
	var kept = Kept.young(MARKS_KEY, PARTY_KEEP_MS);
	return (kept && kept.l) || [];
}

jobs.pkeep = function (job) {
	var line = job.accounts("a").sort(), marks = {};
	String(job.P.get("m") || "").split(",").forEach(function (mark) {
		var part = mark.split(".");
		if (part.length === 3) marks[part[0]] = [Number(part[1]), Number(part[2])];
	});
	var others = keptMarks().filter(function (match) { return match.a.join() !== line.join(); });
	Kept.save(MARKS_KEY, { at: Date.now(), l: [{ a: line, m: marks }].concat(others).slice(0, MARKS_KEPT) });
	job.done();
};

// The accounts asked about (one team) are a match's when all but one at most are in its line-up (at least 4)
jobs.pmarks = function (job) {
	var accs = job.accounts(), need = Math.max(4, accs.length - 1), out = {};
	var match = keptMarks().filter(function (kept) {
		return accs.filter(function (acc) { return kept.a.indexOf(acc) >= 0; }).length >= need;
	})[0];
	accs.forEach(function (acc) {
		if (match && match.m[acc]) out[acc] = match.m[acc];
	});
	job.send({ k: "pm", d: out }, 1);
};

// ===== leaderboard =====
// Valve's leaderboards are per region and per season; an entry has a name and the accounts it may be
// (possible_account_ids), matched by name, so a listed account can be someone else's: a place is taken only when the
// player's rank points of that season are within LB_FIT of the mean of the entries next to it (the nearest above and
// below that can only be one account). Up to place LB_TOP the points may be any amount above them, and LB_TOP_FIT below.
// The player's region is the one they played most in lately (/region, kept a week). The place is looked for in the
// current season's board, else in the one before. The answer per player is kept an hour: [place, region, season number],
// or null (never after a failed request).

var LB_PREFIX = "dlr_lb2_", REGION_PREFIX = "dlr_region2_";
var LB_FIT = 750, LB_TOP = 10, LB_TOP_FIT = 1500;   // points are far apart at the top
var boards = {};   // region|leaderboard id -> { until, entries } while the page stays loaded

// server names (also as "dpkt-<city>", European ones named by city or country) -> leaderboard region
var REGIONS = {
	Europe: /^(eu|europe|south_africa|london|frankfurt|stockholm|helsinki|vienna|falkenstein|poland|spain)/,
	NAmerica: /^us/,
	SAmerica: /^(chile|peru|argentina|south_america|brazil)/,
	Oceania: /^(australia|oceania)/,
	Asia: /^(singapore|japan|hong_kong|mp_hong_kong|seoul|asia|india|china|dubai|fujairah)/
};

function boardRegion(server) {
	var name = String(server || "").replace(/^dpkt-/, "");
	return Object.keys(REGIONS).find(function (region) { return REGIONS[region].test(name); }) || "";
}

// the value kept under key, else what load() gives, kept then
function remembered(key, ttl, load) {
	var kept = Kept.young(key, ttl);
	if (kept) return Promise.resolve(kept.v);
	return load().then(function (value) {
		Kept.save(key, { at: Date.now(), v: value });
		return value;
	});
}

function keepBoard(name, answer) {
	var entries = (answer && answer.entries) || [];
	boards[name] = { until: Date.now() + HOUR_MS, entries: entries };
	return entries;
}

function leaderboard(region, id) {
	var name = [region, id].join("|"), held = boards[name];
	if (held && held.until > Date.now()) return Promise.resolve(held.entries);
	var path = ["/v1/leaderboard/", region, id ? "?leaderboard_id=" + id : ""].join("");
	return DLRPage.get(path, "lb").then(keepBoard.bind(null, name));
}

function accountsOf(entry) { return entry.possible_account_ids || []; }

// every entry that may be the account: { rank, near: the accounts of the nearest entries above and below that can only
// be one account, not the player's }
function spotsOf(entries, num) {
	var ladder = entries.slice().sort(function (a, b) { return a.rank - b.rank; });
	function other(entry) {
		var ids = accountsOf(entry);
		return ids.length === 1 && ids[0] !== num;
	}
	return ladder.map(function (entry, at) {
		if (accountsOf(entry).indexOf(num) < 0) return null;
		var near = [ladder.slice(0, at).reverse(), ladder.slice(at + 1)].map(function (side) { return side.find(other); })
			.filter(Boolean).map(function (neighbor) { return accountsOf(neighbor)[0]; });
		return near.length ? { rank: entry.rank, near: near } : null;
	}).filter(Boolean);
}

// /players/rank rows -> { account: rank points }, only where the newest ranked match is one of the season's
function seasonPoints(rows, season) {
	var points = {};
	rows.forEach(function (row) {
		var match = row && row.last_match;
		if (!match || !(match.start_time >= season.start) || (season.end && match.start_time >= season.end)) return;
		var value = match.player_rank_final_flat_progress;
		if (typeof value === "number") points[row.account_id] = value;
	});
	return points;
}

// the spot whose neighbors' points are closest to the player's: its place, or 0 when none is close enough
function fittingPlace(spots, points, num) {
	var mine = points[num];
	if (mine === undefined) return 0;
	var fits = [];
	spots.forEach(function (spot) {
		var near = spot.near.map(function (id) { return points[id]; }).filter(function (p) { return p !== undefined; });
		if (!near.length) return;
		// (two neighbors at most, so the median is their mean)
		var gap = mine - near.reduce(function (total, p) { return total + p; }, 0) / near.length;
		var top = spot.rank <= LB_TOP;
		var off = top ? Math.max(0, -gap) : Math.abs(gap);
		if (off <= (top ? LB_TOP_FIT : LB_FIT)) fits.push({ rank: spot.rank, off: off, gap: Math.abs(gap) });
	});
	fits.sort(function (a, b) { return a.off - b.off || a.gap - b.gap; });
	return fits.length ? fits[0].rank : 0;
}

// the player's place on that season's board, 0 without a fitting one; rejects when a request fails
function placeOn(region, season, num) {
	return leaderboard(region, season.lb || 0).then(function (entries) {
		var spots = spotsOf(entries, num);
		if (!spots.length) return 0;
		// the player and every neighbor in one request
		var ids = spots.reduce(function (all, spot) { return all.concat(spot.near); }, [num]);
		var once = Array.from(new Set(ids));
		return DLRPage.get("/v1/players/rank?account_ids=" + once.join(","), "rank").then(function (rows) {
			if (!Array.isArray(rows)) return Promise.reject("rank answer");
			return fittingPlace(spots, seasonPoints(rows, season), num);
		});
	});
}

// [place, region, season number] from the current season's board, else the one before; null when on neither
function findPlace(region, num) {
	if (!region) return null;
	var list = DLRPage.seasons(), now = currentSeason(), before = list[list.indexOf(now) - 1];
	var tries = before && before.lb ? [now, before] : [now];
	return tries.reduce(function (chain, season) {
		return chain.then(function (found) {
			return found || placeOn(region, season, num).then(function (place) {
				return place ? [place, region, season.n] : null;
			});
		});
	}, Promise.resolve(null));
}

function leaderboardPlace(acc) {
	return remembered(LB_PREFIX + acc, HOUR_MS, function () {
		return remembered(REGION_PREFIX + acc, 7 * DAY_MS, function () {
			return DLRPage.get("/v1/players/" + acc + "/region", "region").then(function (answer) {
				return boardRegion(answer && answer.region);
			});
		}).then(function (region) { return findPlace(region, Number(acc)); });
	});
}

// ===== profile: numbers =====

var METRICS_KEY = "dlr_metrics", AIM_FIELDS = ["accuracy", "crit_shot_rate"];

function keepMetrics(all) {
	var used = Object.fromEntries(AIM_FIELDS.map(function (field) { return [field, all[field]]; }));
	Kept.save(METRICS_KEY, { t: Date.now(), d: used });
	return used;
}

// community distribution of the per-match stats of the last 30 days; kept for a few hours
function metrics() {
	var held = Kept.young(METRICS_KEY, 6 * HOUR_MS, "t");
	if (held) return Promise.resolve(held.d);
	var path = "/v1/analytics/player-stats/metrics";
	return DLRPage.get(path, "analytics").then(keepMetrics).catch(function () { return null; });
}

var PERCENTILES = [1, 5, 10, 25, 50, 75, 90, 95, 99];

// percentile of value inside the thresholds percentile1..percentile99 (linear between them)
function percentile(value, dist) {
	if (!dist || typeof value !== "number") return null;
	var edges = PERCENTILES.map(function (mark) { return dist["percentile" + mark]; });
	// the first threshold above the value, or one that is missing
	var above = edges.findIndex(function (edge) { return typeof edge !== "number" || value < edge; });
	if (above < 0) return PERCENTILES[PERCENTILES.length - 1];
	if (typeof edges[above] !== "number") return null;
	if (!above) return PERCENTILES[0];
	var share = (value - edges[above - 1]) / (edges[above] - edges[above - 1]);
	return PERCENTILES[above - 1] + share * (PERCENTILES[above] - PERCENTILES[above - 1]);
}

function total(rows, of) {
	return rows.reduce(function (sum, row) { return sum + of(row); }, 0);
}

// weighted average of a per-hero aim rate (weights: matches played on the hero); heroes without measured aim are left
// out (shared.js aimMeasured)
function weighted(heroes, field) {
	var used = heroes.filter(function (hero) {
		return DLRPage.aimMeasured(hero) && typeof hero[field] === "number" && hero.matches_played;
	});
	var games = total(used, function (hero) { return hero.matches_played; });
	return games ? total(used, function (hero) { return hero.matches_played * hero[field]; }) / games : null;
}

function fixed(value, digits) {
	return typeof value === "number" ? Number(value.toFixed(digits)) : value;
}

// [rate, percentile]
function aim(heroes, field, dist) {
	var rate = weighted(heroes, field);
	return [fixed(rate, 4), fixed(percentile(rate, dist && dist[field]), 1)];
}

// [games, wins] of history rows
function record(rows) {
	var won = rows.filter(function (row) { return row[DLRPV.M.win]; });
	return [rows.length, won.length];
}

// ranked matches with a badge, one per match, oldest first: [start time, badge, rank points it gave]
function rankPoints(rows) {
	var M = DLRPV.M, seen = new Set();
	return rows.filter(function (row) {
		if (!(row[M.badge] > 0 && row[M.mode] === 4 && row[M.t]) || seen.has(row[M.id])) return false;
		return Boolean(seen.add(row[M.id]));
	}).map(function (row) {
		var gain = row[M.delta];
		return [row[M.t], row[M.badge], typeof gain === "number" ? gain : 0];
	}).sort(function (a, b) { return a[0] - b[0]; });
}

// [best badge, season number] of the newest season in points, or null
function peak(points) {
	var newest = points[points.length - 1];
	if (!newest) return null;
	var season = DLRPage.seasonAt(newest[0]);
	var best = points.reduce(function (high, point) {
		return point[1] > high && DLRPage.seasonAt(point[0]) === season ? point[1] : high;
	}, 0);
	return best ? [best, season.n] : null;
}

// match mode -> place in the streaks (Street Brawl is a game mode of its own; bots and lobbies count as none)
var STREAK_OF_MODE = { 4: 0, 1: 1 }, BOTS_AND_LOBBIES = [2, 3];

function streakType(row) {
	var M = DLRPV.M, game = row[M.gmode];
	if (BOTS_AND_LOBBIES.indexOf(row[M.mode]) >= 0) return -1;
	if (game === 4) return 2;
	var type = STREAK_OF_MODE[row[M.mode]];
	return game === 1 && type !== undefined ? type : -1;
}

// (1.98 rebuild 31, user 2026-12-18: the win streak of the match type being played) wins in a row up to the newest match
// of each type: [ranked, unranked, Street Brawl, all of them together (shown outside a match)]. (rebuild 34: deadlock-api's history can miss matches, so the game's own
// rows kept for the player are joined in first; Not Scored rows stay out)
function streakRows(acc, all) {
	var M = DLRPV.M;
	var rows = DLRPV.withNatives(acc, all).slice().sort(function (a, b) { return b[M.t] - a[M.t]; });
	return [0, 1, 2, -1].map(function (type) {
		var own = rows.filter(function (row) {
			return type < 0 ? streakType(row) >= 0 : streakType(row) === type;
		});
		var lost = own.findIndex(function (row) { return !row[M.win]; });
		return Math.min(99, lost < 0 ? own.length : lost);
	});
}

// [games, wins, kills, deaths, assists] on each hero the player has played
function heroGames(heroes) {
	var out = {};
	heroes.filter(function (hero) { return hero.hero_id && hero.matches_played > 0; }).forEach(function (hero) {
		out[hero.hero_id] = [hero.matches_played].concat([hero.wins, hero.kills, hero.deaths, hero.assists]
			.map(function (value) { return value || 0; }));
	});
	return out;
}

// [games, wins, last hits] over hero-stats rows (which give last hits per minute played)
function heroTotals(heroes) {
	return [
		total(heroes, function (hero) { return hero.matches_played || 0; }),
		total(heroes, function (hero) { return hero.wins || 0; }),
		total(heroes, function (hero) { return Math.round((hero.time_played || 0) / 60 * (hero.last_hits_per_min || 0)); })
	];
}

// ===== profile: rank progress =====

// demotion shields left after a match (build 138), null when unknown: a win, which may rank up and give some.
// floor / size: where the subrank of the badge after the match starts in rank points (null without points).
// (build 140: a match that moved you down a subrank gives one, none above Phantom I)
function shieldsAfter(match, badge, floor, size) {
	var had = match.player_rank_initial_demotion_protection_games, before = match.player_rank_initial_flat_progress;
	var placed = floor !== null && typeof before === "number";
	if (typeof had !== "number" || (placed && before < floor)) return null;
	var left = Math.max(0, had - (match.player_rank_consumed_demotion_protection ? 1 : 0));
	var dropped = placed && before >= floor + size;
	return Math.min(3, left + (dropped && badge <= 91 ? 1 : 0));
}

// What the profile keeps as saved.g and sends as "g": [badge, rank points, points into the subrank, points the subrank
// takes (both in the season of the latest ranked match; null for Eternus), 1 if that match is from an earlier season,
// its season number, win streak (current season), that match's start (unix s), demotion shields left]
function rankProgress(answer) {
	var match = answer.last_match || {}, start = match.start_time, old = oldSeason(answer);
	var final = match.player_rank_final_flat_progress;
	var points = typeof final === "number" ? final : null;
	var sub = DLRPage.progress(answer.badge, points, start);
	var shields = shieldsAfter(match, answer.badge, sub ? points - sub.pts : null, sub ? sub.need : null);
	return [answer.badge, points, sub ? sub.pts : null, sub ? sub.need : null, old ? 1 : 0,
		start ? DLRPage.seasonAt(start).n : 0, old ? 0 : winStreak(answer), start || 0, shields];
}

// the same without the newest match's rank data: the last known badge, no points
function pendingProgress(answer) {
	var start = answer.last_match && answer.last_match.start_time;
	return [answer.badge, null, null, null, answer.keptOld ? 1 : 0, start ? DLRPage.seasonAt(start).n : 0,
		answer.keptOld ? 0 : answer.keptStreak];
}

// ===== profile: the job =====
// One player's accuracy / headshot rate, total games / wins / last hits, rank progress and the ranked history (kept for
// the rank history chart; the game is told how many matches it has). What this browser already knows goes out first.
// deadlock-api's per-hero stats answer quickly; the full match history is exact but can take half a minute, so its totals
// replace the quick ones once it arrives.

// saved entry field = message kind, in the order they are replayed
var REPLAY = ["t", "u", "r", "st", "p", "g", "pk", "hs", "f"];
var PROFILE_HISTORY_FRESH_MS = 15 * 60 * 1000;

function Profile(job) {
	this.job = job;
	this.acc = job.P.get("acc");
	this.saved = stored(this.acc) || { t: null, full: 0, p: null, g: null };
	this.sent = {};
	this.whole = false;   // the totals are from the full history, asked for in this job
}

Object.assign(Profile.prototype, {
	// a message that repeats what already went out is skipped
	give: function (kind, data, extra) {
		var message = Object.assign({ k: kind, d: data }, extra);
		var text = JSON.stringify(message);
		if (this.sent[kind] === text) return;
		this.sent[kind] = text;
		this.job.send(message, 0);
	},

	// keeps a value and sends it
	publish: function (field, data, extra) {
		this.saved[field] = data;
		store(this.acc, this.saved);
		this.give(field, data, extra);
	},

	// saved.g with a newer badge look-up's streak if there is one (else a reload brought an ended flame back for a
	// moment), and with the game's newer matches
	giveRank: function () {
		var g = this.saved.g.slice(), badge = storedBadge(this.acc), streak = g[6] || 0, since = g[7] || 0;
		if (badge && badge[4] > since) {
			streak = badge[3] || 0;
			since = badge[4];
		}
		if (!g[4] && g.length > 6) g[6] = gameStreak(this.acc, streak, since);
		this.give("g", g);
	},

	replay: function () {
		var profile = this, saved = this.saved;
		REPLAY.forEach(function (field) {
			if (!saved[field]) return;
			if (field === "g") return profile.giveRank();
			profile.give(field, saved[field], field === "t" ? { full: saved.full } : null);
		});
		var history = storedHistory(this.acc);
		if (history) this.give("h", history.p.length);
		if (!saved.t && !saved.p && !saved.g) this.job.send({ k: "hi" }, 0);
	},

	// badge and rank points after the latest ranked match
	loadRank: function () {
		var profile = this;
		return DLRPage.get("/v1/players/" + this.acc + "/rank").then(function (answer) {
			if (!answer || !rankPending(answer)) return answer;
			return rankFix([Object.assign({ account_id: Number(profile.acc) }, answer)])
				.then(function (list) { return list[0]; });
		}).then(function (answer) {
			if (answer && typeof answer.badge === "number") profile.takeRank(answer);
		}).catch(function () { });
	},

	takeRank: function (answer) {
		var saved = this.saved;
		if (answer.pending) {
			// (a kept reading of the same badge stays)
			if (saved.g && saved.g[0] === answer.badge) return;
			saved.g = pendingProgress(answer);
		} else {
			saved.g = rankProgress(answer);
			storeBadge(this.acc, answer.badge, saved.g[4], saved.g[6], answer.last_match && answer.last_match.start_time);
		}
		store(this.acc, saved);
		this.giveRank();
	},

	// games / wins on each hero (the hover card shows those of the hero played in a match; build 150: and kills /
	// deaths / assists, for its KDA on profiles never opened), and quick totals. Resolves the rows, [] without any
	loadHeroes: function () {
		var profile = this, saved = this.saved;
		return DLRPage.get("/v1/players/hero-stats?account_ids=" + this.acc + "&game_mode=normal").then(function (heroes) {
			var games = heroGames(heroes);
			if (!heroes.length) return heroes;
			profile.publish("hs", games);
			// (stored totals from the full history beat fresh quick ones)
			if (!profile.whole && !saved.full) profile.publish("t", heroTotals(heroes), { full: 0 });
			return heroes;
		}).catch(function () { return []; });
	},

	loadAim: function (heroes) {
		var profile = this;
		return Promise.all([heroes, metrics()]).then(function (answers) {
			var rows = answers[0], dist = answers[1];
			// (no hero-stats answer: what was saved stays; heroes but none measured: both are saved as unknown)
			if (!rows.length) return;
			profile.publish("p", { acc: aim(rows, "accuracy", dist), hs: aim(rows, "crit_shot_rate", dist) });
		});
	},

	// the history the mod's profile page keeps on disk too (one taken in the last 15 minutes counts as fresh, so a
	// player met again soon costs no look-up, and their profile opens at once)
	loadHistory: function () {
		var profile = this;
		return DLRPV.history(this.acc, true, PROFILE_HISTORY_FRESH_MS).then(function (history) {
			profile.takeHistory(history.d);
		}).catch(function () { });
	},

	takeHistory: function (rows) {
		var M = DLRPV.M, played = rows.filter(function (row) { return DLRPV.counted(row); });
		// the start of the first match deadlock-api knows of the player
		var starts = rows.map(function (row) { return row[M.t]; }).filter(function (t) { return t > 0; });
		if (starts.length) this.publish("f", starts.reduce(function (a, b) { return Math.min(a, b); }));
		this.whole = true;
		var totals = record(played);
		totals.push(played.reduce(function (sum, row) { return sum + (row[M.lh] || 0); }, 0));
		this.saved.full = 1;
		this.publish("t", totals, { full: 1 });
		// (unranked and ranked games and wins apart, for the smurf mark's checks)
		var profile = this;
		[["u", 1], ["r", 4]].forEach(function (pair) {
			profile.publish(pair[0], record(played.filter(function (row) { return row[M.mode] === pair[1]; })));
		});
		this.publish("st", streakRows(this.acc, rows));
		var points = rankPoints(rows);
		storeHistory(this.acc, points);
		this.give("h", points.length);
		var best = peak(points);
		if (best) this.publish("pk", best);
	},

	// the leaderboard place, for the profile page only (lb=1): one leaderboard is ~0.5 MB
	loadPlace: function () {
		var profile = this;
		if (this.job.P.get("lb") !== "1") return null;
		return leaderboardPlace(this.acc).then(function (place) { profile.give("lb", place); }).catch(function () { });
	},

	run: function () {
		var job = this.job;
		this.replay();
		var rank = this.loadRank();
		pruneSometimes();
		// (deadlock-api's season list, at most once a day; the built-in one covers the seasons known when this was made)
		DLRPage.loadSeasons();
		var heroes = this.loadHeroes();
		var parts = [this.loadAim(heroes), this.loadHistory(), rank, this.loadPlace()];
		Promise.all(parts).then(function () { job.done(); });
	}
});

jobs.profile = function (job) { new Profile(job).run(); };
