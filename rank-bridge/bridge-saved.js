// What the bridge keeps for the mod on this computer (the localStorage of the game's own browser; nothing of it is sent
// anywhere): scoreboards, K/D/A, matches the game can't load, the game's hero numbers and the mod's settings. And the
// jobs and parts that read or write them.

var pvParts = {};   // part of the "pv" job -> what it does (bridge-pv.js adds the rest)

var DAY_MS = 24 * 3600 * 1000;

// deletes all but the `count` newest entries of map; time(value): when it was stored
function keepNewest(map, count, time) {
	Object.keys(map).sort(function (a, b) { return time(map[b]) - time(map[a]); }).slice(count)
		.forEach(function (name) { delete map[name]; });
}

// the map stored as { m: ... } under key, empty when there is none
function keptMap(key, ttl) {
	var entry = DLRPage.read(key, ttl);
	return (entry && entry.m) || {};
}

// match id -> 1 for the history's matches that deadlock-api itself has
function apiMatches(hist) {
	var M = DLRPV.M, ids = {};
	(hist || []).filter(function (match) { return match[M.id] > 0 && !match[M.nat]; })
		.forEach(function (match) { ids[match[M.id]] = 1; });
	return ids;
}

// ===== matches the game can't load =====
// 1.80 (user 2026-12-09): "Failed to download the match metadata file" (the mod's dlr_postgame errLog, param nl):
// { "i<match id>": ms }, the newest NL_MAX, kept a year; pvdata.js setNl

var NL_KEY = "dlr_pv_nl1", NL_MAX = 500;

function nlKept() { return keptMap(NL_KEY, 365 * DAY_MS); }

function nlAdd(ids) {
	var map = nlKept(), added = false;
	(Array.isArray(ids) ? ids : []).map(String).forEach(function (id) {
		var name = "i" + id;
		if (map[name] || !/^\d{4,12}$/.test(id)) return;
		map[name] = Date.now();
		added = true;
	});
	if (added) {
		keepNewest(map, NL_MAX, Number);
		DLRPage.write(NL_KEY, { m: map });
	}
	DLRPV.setNl(map);
}

// ===== scoreboards =====
// Build 115: match id -> { p: { account: [k, d, a, hero, souls, hero damage, objective damage, healing, item names,
// team] }, dur, t, st }, the newest SB_MAX matches, kept a year

var SB_KEY = "dlr_pv_sb", SB_MAX = 300;

function sbKept() { return keptMap(SB_KEY, 365 * DAY_MS); }

// a newer save of a match over the kept one; the items [8] and the team [9] of an earlier save stay
function mergeBoard(before, board) {
	var old = before || { p: {} };
	var players = Object.assign({}, old.p);
	Object.keys(board.p).forEach(function (account) {
		var row = board.p[account], had = players[account];
		if (!Array.isArray(row)) return;
		var lost = had ? [8, 9].filter(function (field) { return !row[field] && had[field]; }) : [];
		if (lost.length) row = row.slice();
		lost.forEach(function (field) { row[field] = had[field]; });
		players[account] = row;
	});
	return {
		p: players,
		dur: Number(board.dur) || old.dur || 0,
		t: Number(board.t) || old.t || Date.now(),
		st: Number(board.st) || old.st || 0
	};
}

// (build 115) scoreboards the game saw (sb: match id -> board), merged into the kept ones; every player's K/D/A is also
// kept apart (build 151, for the Vanilla deaths). 2.00 task 6.11: an error when they could not be stored, so the mod
// sends them again
pvParts.sbput = function (ask) {
	var incoming = jsonParam(ask.job, "sb") || {};
	var ids = Object.keys(incoming).filter(function (id) { return isNumber(id) && incoming[id] && incoming[id].p; });
	var boards = sbKept(), kda = {};
	ids.forEach(function (id) {
		boards[id] = mergeBoard(boards[id], incoming[id]);
		var board = incoming[id];
		Object.keys(board.p).forEach(function (account) {
			var row = board.p[account];
			if (!Array.isArray(row)) return;
			if (!kda[account]) kda[account] = {};
			kda[account][id] = row.slice(0, 3).concat(board.st || 0, board.dur || 0);
		});
	});
	keepNewest(boards, SB_MAX, function (board) { return board.t || 0; });
	var lost = ids.length > 0 && DLRPage.write(SB_KEY, { m: boards }) === false;
	if (kdaAdd(kda) < 0) lost = true;
	if (lost) return ask.fail("not saved");
	ask.job.send({ k: "done", n: ids.length }, 1);
};

// (redesign: the match drawer's Scoreboard) every player of one match (id): map "sbp", then "done" with n, dur, t, st.
// The other players' item names stay here (nothing shows them): 12 players then fit one title. With fewer than 2 kept,
// or without the player's own row (2.00 task 6.7: it is dropped once deadlock-api has the match), deadlock-api's
// metadata gives the missing ones (hero as its id), the kept rows staying; "done" has api: 1 then (the game doesn't
// keep those).
pvParts.sbm = function (ask) {
	var id = ask.job.P.get("id") || "";
	var board = isNumber(id) ? sbKept()[id] : null;
	var rows = {};
	Object.keys((board && board.p) || {}).forEach(function (account) {
		var row = board.p[account];
		if (!Array.isArray(row)) return;
		if (account !== ask.acc && row[8]) {
			row = row.slice();
			row[8] = null;
		}
		rows[account] = row;
	});
	var kept = Object.keys(rows).length;

	function answer(api) {
		var n = Object.keys(rows).length;
		if (n) ask.job.sendMap("sbp", rows, 0);
		var about = board || {};
		ask.job.send({ k: "done", n: n, api: api, dur: about.dur || 0, t: about.t || 0, st: about.st || 0 }, 1);
	}

	if (!(Number(id) > 0) || !isNumber(id) || (kept > 1 && rows[ask.acc])) return answer(0);
	var query = "/v1/matches/metadata?match_ids=" + id + "&include_info=true&include_player_info=true&include_player_stats=true";
	DLRPage.get(query, "pv:/v1/matches/metadata").then(function (list) {
		var added = addPlayers(rows, ((list || [])[0] || {}).players || []);
		answer(added || kept < 2 ? 1 : 0);
	}).catch(function (error) {
		// (with rows of its own the drawer gets those, as before)
		if (kept > 1) return answer(0);
		if (/HTTP 404/.test(String(error))) return answer(1);
		ask.fail(error);
	});
};

// adds deadlock-api's players that rows lacks; returns how many
function addPlayers(rows, players) {
	var added = 0;
	players.forEach(function (player) {
		var account = String(player.account_id || ""), team = /^(?:Team)?([01])$/.exec(String(player.team));
		if (!/^[1-9]\d*$/.test(account) || !team || rows[account]) return;
		var last = (player.stats || []).reduce(function (latest, reading) {
			return (reading.time_stamp_s || 0) >= (latest.time_stamp_s || 0) ? reading : latest;
		}, {});
		rows[account] = [player.kills, player.deaths, player.assists, player.hero_id, player.net_worth, last.player_damage,
			last.boss_damage, last.player_healing].map(function (value) { return value || 0; })
			.concat(null, Number(team[1]) + 1);
		added += 1;
	});
	return added;
}

// (build 115) the account's row of a kept scoreboard goes once deadlock-api has the match with its items and its damage
// / healing (bot matches often have neither there, so those stay); the match goes when no player is left
function sbPrune(acc, hist) {
	var boards = sbKept(), known = apiMatches(hist);
	var mine = Object.keys(boards).filter(function (id) { return known[id] && boards[id].p && boards[id].p[acc]; });
	if (!mine.length) return 0;
	var builds = DLRPV.cachedBuilds(acc, mine), stats = DLRPV.matchStats(acc, mine);
	var whole = mine.filter(function (id) { return stats[id] && builds[id] && builds[id].length; });
	whole.forEach(function (id) {
		delete boards[id].p[acc];
		if (!Object.keys(boards[id].p).length) delete boards[id];
	});
	if (whole.length) DLRPage.write(SB_KEY, { m: boards });
	return whole.length;
}

// ===== K/D/A =====
// Build 151: of every player in every scoreboard the mod read (and the game's Ranked page list, sent with the heroes
// ask), kept apart from the scoreboards: those are pruned once deadlock-api has the match and capped at SB_MAX, but the
// Vanilla deaths need the game-only matches' real deaths for good.
// { account: { t: ms, d: { match id: [k, d, a, start, length] } } }, the newest KDA_PER matches a player; past KDA_ALL
// matches in all, the players changed the longest ago go

var KDA_KEY = "dlr_pv_kda", KDA_PER = 1500, KDA_ALL = 20000;

function kdaKept() { return keptMap(KDA_KEY, 3650 * DAY_MS); }

// (build 152: the match's start and length too, when known: game rows without a match id join by them)
function kdaRow(value, before) {
	var row = value.slice(0, 3).map(function (count) { return Math.max(0, Math.round(Number(count) || 0)); });
	if (Number(value[3]) > 15e8 && Number(value[4]) > 0) return row.concat(Math.round(Number(value[3])), Math.round(Number(value[4])));
	return before && before.length >= 5 ? row.concat(before[3], before[4]) : row;
}

// add: { account: { match id: [k, d, a, ...] } }. Returns how many entries changed, -1 when they could not be stored
function kdaAdd(add) {
	var all = kdaKept(), changed = 0;
	Object.keys(add || {}).filter(isNumber).forEach(function (acc) {
		var incoming = add[acc];
		if (!incoming) return;
		var entry = all[acc] || { t: 0, d: {} };
		var differs = Object.keys(incoming).filter(function (id) {
			var value = incoming[id];
			if (!isNumber(id) || !Array.isArray(value) || value.length < 3) return false;
			var row = kdaRow(value, entry.d[id]);
			if (JSON.stringify(entry.d[id]) === JSON.stringify(row)) return false;
			entry.d[id] = row;
			return true;
		}).length;
		if (!differs) return;
		changed += differs;
		entry.t = Date.now();
		all[acc] = entry;
		// (match ids grow with time)
		var ids = Object.keys(entry.d).sort(function (a, b) { return Number(a) - Number(b); });
		ids.slice(0, Math.max(0, ids.length - KDA_PER)).forEach(function (id) { delete entry.d[id]; });
	});
	if (!changed) return 0;
	var total = 0;
	Object.keys(all).sort(function (a, b) { return (all[b].t || 0) - (all[a].t || 0); }).forEach(function (acc) {
		var size = Object.keys(all[acc].d).length;
		if (total + size > KDA_ALL) delete all[acc];
		else total += size;
	});
	return DLRPage.write(KDA_KEY, { m: all }) === false ? -1 : changed;
}

// one player's known { match id: [k, d, a] }: the kept ones, then the kept scoreboards, then extra (the game's ask)
function kdaFor(acc, extra) {
	var entry = kdaKept()[acc], boards = sbKept();
	var out = Object.assign({}, entry && entry.d);
	Object.keys(boards).forEach(function (id) {
		var row = boards[id] && boards[id].p && boards[id].p[acc];
		if (Array.isArray(row) && row.length >= 3) out[id] = row.slice(0, 3).concat(boards[id].st || 0, boards[id].dur || 0);
	});
	Object.keys(extra || {}).forEach(function (id) {
		var given = extra[id];
		if (!Array.isArray(given) || given.length < 3) return;
		out[id] = out[id] && given.length < 5 ? given.slice(0, 3).concat(out[id].slice(3, 5)) : given;
	});
	return out;
}

// ===== teams of kept scoreboards =====
// (1.73, user 2026-12-09) scoreboards of game-only matches saved without the teams (before 1.60) get them from
// deadlock-api's single-match metadata (it falls back to Steam for matches its history lacks): every player's team
// ([9], 1 / 2), and players the scoreboard lacks with their K/D/A and hero. No game request (the game's match-details
// limit). TF_MAX a run; a match with no answer is asked again after a growing pause.
// 1.74: the route allows 3 requests an hour per IP: its 429 sets a cooldown of its own (family "tfm", until
// retry-after) and is not a miss (no pause of its own).

var TF_TRY_KEY = "dlr_pv_tf_try2", TF_MAX = 1;
var TF_BACKOFF = [3600e3, 6 * 3600e3, DAY_MS, 7 * DAY_MS];

function teamsDue(tried) {
	if (!tried) return true;
	var step = Math.min(Math.max(tried[1], 1), TF_BACKOFF.length);
	return Date.now() - tried[0] >= TF_BACKOFF[step - 1];
}

// puts one match's answer into its kept scoreboard; throws when it doesn't have the account's team
function addTeams(acc, id, meta) {
	var players = ((meta && (meta.match_info || meta)) || {}).players || [];
	var boards = sbKept(), board = boards[id], kda = {};
	var own = players.find(function (player) { return String(player.account_id) === String(acc); });
	if (!board || !board.p || !own || typeof own.team !== "number") throw new Error("no players");
	players.forEach(function (player) {
		var account = String(player.account_id || "");
		if (!isNumber(account) || account === "0" || typeof player.team !== "number") return;
		var row = Array.isArray(board.p[account]) ? board.p[account].slice() : [player.kills || 0, player.deaths || 0,
			player.assists || 0, player.hero_id || 0, player.net_worth || 0, 0, 0, 0, null];
		while (row.length < 9) row.push(null);
		row[9] = player.team + 1;
		board.p[account] = row;
		var kept = kdaKept()[account];
		if (kept && kept.d && kept.d[id]) return;
		kda[account] = {};
		kda[account][id] = [player.kills || 0, player.deaths || 0, player.assists || 0, board.st || 0, board.dur || 0];
	});
	DLRPage.write(SB_KEY, { m: boards });
	kdaAdd(kda);
}

// Resolves [filled, asked, 1 when the route's cooldown held the rest]
function teamFill(acc, hist) {
	var boards = sbKept(), known = apiMatches(hist), tries = keptMap(TF_TRY_KEY, 30 * DAY_MS);
	var queue = Object.keys(boards).filter(function (id) {
		var row = boards[id] && boards[id].p && boards[id].p[acc];
		return isNumber(id) && !known[id] && Array.isArray(row) && !row[9] && teamsDue(tries[id]);
	}).slice(0, TF_MAX);
	if (!queue.length) return Promise.resolve([0, 0]);
	var filled = 0, asked = 0, held = 0;

	function step() {
		var id = queue.shift();
		if (id === undefined) return Promise.resolve();
		asked += 1;
		return DLRPage.get("/v1/matches/" + id + "/metadata", "tfm").then(function (meta) {
			addTeams(acc, id, meta);
			delete tries[id];
			filled += 1;
		}).catch(function (error) {
			// (the route's limit: nothing asked, no pause; the rest wait for the cooldown)
			if (/429|cooldown/.test(String(error))) {
				queue.length = 0;
				asked -= 1;
				held = 1;
				return;
			}
			var before = tries[id] ? tries[id][1] || 0 : 0;
			tries[id] = [Date.now(), Math.min(before + 1, TF_BACKOFF.length)];
		}).then(step);
	}

	return step().then(function () {
		DLRPage.write(TF_TRY_KEY, { m: tries });
		return [filled, asked, held];
	});
}

// teamFill, waited for at most waitMs (null then): what isn't done by then lands for the next ask
function teamFillFor(acc, hist, waitMs) {
	var deadline = new Promise(function (resolve) { setTimeout(resolve, waitMs, null); });
	return Promise.race([teamFill(acc, hist).catch(function () { return [0, 0]; }), deadline]);
}

// ===== the game's own hero numbers =====
// (1.90) read on the profile (dlr_hs: { t, h: { hero: [games, wins, kills, assists, souls, hero damage, objective
// damage, healing] }, g / w: the game's Played / wins then, pt: last partial read, sm: the heroes add up to g / w,
// rc: the profile's recent matches then }), kept per account so Vanilla shows at once after a restart. put=<entry> keeps
// one; without it the kept one comes back ("hs" messages, then done with the rest)

var HS_PREFIX = "dlr_pv_hsv1_", HS_ACCOUNTS = 30;

pvParts.hs = function (ask) {
	var put = jsonParam(ask.job, "put"), key = HS_PREFIX + ask.acc;
	if (put && put.h && typeof put.h === "object") return keepHeroNumbers(ask, key, put);
	var kept = DLRPage.read(key), entry = kept && kept.e;
	if (!entry || !entry.h) return ask.job.done();
	ask.job.sendMap("hs", entry.h, 0);
	ask.job.send({ k: "done", t: entry.t, pt: entry.pt || 0, g: entry.g || 0, w: entry.w || 0, sm: entry.sm || 0,
		rc: entry.rc || [] }, 1);
};

function keepHeroNumbers(ask, key, put) {
	var entry = {
		t: Number(put.t) || Date.now(), pt: Number(put.pt) || 0, h: put.h, g: Number(put.g) || 0, w: Number(put.w) || 0,
		sm: put.sm ? 1 : 0, rc: Array.isArray(put.rc) ? put.rc.slice(0, 12) : []
	};
	// (2.00 task 6.11)
	if (DLRPage.write(key, { e: entry }) === false) return ask.fail("not saved");
	var times = {};
	Kept.suffixes(HS_PREFIX).forEach(function (account) {
		var kept = DLRPage.read(HS_PREFIX + account);
		times[account] = kept ? kept.at : 0;
	});
	var accounts = Object.keys(times);
	if (accounts.length > HS_ACCOUNTS) {
		accounts.sort(function (a, b) { return times[a] - times[b]; }).slice(0, accounts.length - HS_ACCOUNTS)
			.forEach(function (account) { Kept.remove(HS_PREFIX + account); });
	}
	ask.job.send({ k: "done", n: 1 }, 1);
}

// ===== clearing =====

// build 120: when the saved scoreboards were last cleared (ms, 0 never). Each screen of the game gets it with the
// settings ("cfg" answers: clr), so every screen drops its own copies, not only the settings screen (they don't share
// the attributes the mod keeps on the UI root)
var SBCLR_KEY = "dlr_sbclr";

function storedClr() {
	try { return Number(localStorage.getItem(SBCLR_KEY)) || 0; } catch (denied) { return 0; }
}

// The settings' "Clear local saved matches" (build 119): this computer's kept scoreboards and K/D/A. Build 120: the
// game's own matches (the list of matches deadlock-api lacks) stay.
jobs.clearsaved = function (job) {
	var had = false;
	try { had = localStorage.getItem(SB_KEY) !== null; } catch (denied) { }
	Kept.remove(SB_KEY);
	Kept.remove(KDA_KEY);
	DLRPage.put(SBCLR_KEY, String(Date.now()));
	job.send({ k: "cleared", n: had ? 1 : 0, t: storedClr() }, 1);
};

// ===== settings =====

var CFG_KEY = "dlr_cfg";
// the maps that can make the settings outgrow a page title (2.00 task 6.2)
var CFG_MAPS = ["vp", "pg", "hr"];

function finite(value) { return typeof value === "number" && isFinite(value); }

// every value as a whole number, or null when one of them is no number of 0 or more
function counts(values) {
	var numbers = values.map(Number);
	return numbers.every(function (n) { return isFinite(n) && n >= 0; }) ? numbers.map(Math.round) : null;
}

function orNull(map) { return Object.keys(map).length ? map : null; }

// the checked objects kept besides the switches. dlr_common.js has the same rules: change both together
var CFG_OBJECTS = {
	// build 136: the last Ranked page reading (dlr_guard.js / dlr_postgame.js, kept by dlr_pv.js rkKeep)
	rk: function (value) {
		if (typeof value.l !== "string" || !value.l || value.l.length > 40 || !(value.m > 0)) return null;
		var out = {};
		["c", "m", "w", "sh", "t", "b"].forEach(function (field) {
			if (finite(value[field])) out[field] = value[field];
		});
		["l", "s", "x"].forEach(function (field) {
			if (typeof value[field] === "string" && value[field].length <= 80) out[field] = value[field];
		});
		return out;
	},
	// account -> when the All matches list was last read to its end (dlr_history.js)
	hr: function (value) {
		var out = {};
		Object.keys(value).filter(function (acc) { return /^\d{1,12}$/.test(acc) && value[acc] > 0; }).slice(0, 20)
			.forEach(function (acc) { out[acc] = Math.floor(value[acc]); });
		return orNull(out);
	},
	// build 150: account -> [games, wins, kills, deaths (estimated), assists, unix s, { hero id: [games, wins, k, d, a] },
	// [games, wins] of the header]: the game's own profile numbers of every profile opened (dlr_pv keepVan), for the hover
	// card on any screen. The newest 30 accounts, 20 heroes each
	vp: function (value) {
		var out = {};
		Object.keys(value).filter(function (acc) { return /^\d{1,12}$/.test(acc) && Array.isArray(value[acc]); })
			.sort(function (a, b) { return (Number(value[b][5]) || 0) - (Number(value[a][5]) || 0); })
			.slice(0, 30)
			.forEach(function (acc) {
				var row = vanillaRow(value[acc]);
				if (row) out[acc] = row;
			});
		return orNull(out);
	},
	// build 138: match id -> [points, unix s, kind: 0 taken, 1 the post-game screen's (wanted), 2 protected]
	// (dlr_postgame.js), at most 60
	pg: function (value) {
		var out = {};
		Object.keys(value).filter(function (id) {
			var row = value[id];
			return /^\d{1,12}$/.test(id) && Array.isArray(row) && finite(row[0]) && Math.abs(row[0]) < 1e4;
		}).slice(0, 60).forEach(function (id) {
			var row = value[id];
			out[id] = [Math.round(row[0]), Math.floor(Number(row[1]) || 0), row[2] === 1 || row[2] === 2 ? row[2] : 0];
		});
		return orNull(out);
	}
};

function vanillaRow(entry) {
	var totals = counts([0, 1, 2, 3, 4, 5].map(function (n) { return entry[n]; }));
	if (!totals || !(totals[0] > 0) || totals[1] > totals[0]) return null;
	var given = entry[6] && typeof entry[6] === "object" ? entry[6] : {};
	var heroes = {};
	Object.keys(given).map(function (hero) {
		var stats = given[hero];
		var usable = /^\d{1,4}$/.test(hero) && Array.isArray(stats) && stats.length >= 5;
		return [hero, usable ? counts(stats.slice(0, 5)) : null];
	}).filter(function (pair) { return pair[1]; }).slice(0, 20).forEach(function (pair) { heroes[pair[0]] = pair[1]; });
	// (1.68: the header's ranked + unranked [games, wins], kept when sane)
	var header = Array.isArray(entry[7]) ? [0, 1].map(function (n) { return Math.round(Number(entry[7][n])); }) : null;
	var sane = header && header[0] > 0 && header[1] >= 0 && header[1] <= header[0];
	return totals.concat([heroes, sane ? header : null]);
}

function cfgObj(kind, value) {
	return value && typeof value === "object" && CFG_OBJECTS.hasOwnProperty(kind) ? CFG_OBJECTS[kind](value) : null;
}

function storedCfg() {
	var entry = Kept.json(CFG_KEY);
	return (entry && entry.c) || {};
}

function cfgMessage(settings) { return { k: "cfg", d: settings, clr: storedClr() }; }

// cfg sends the kept settings; setcfg (c: JSON) keeps new ones and sends back what was kept
jobs.cfg = function (job) {
	job.sendSplit(cfgMessage(storedCfg()), CFG_MAPS, 1);
};

jobs.setcfg = function (job) {
	var given = jsonParam(job, "c") || {};
	var kept = {};
	// (switches, and options: a short word)
	Object.keys(given).filter(function (name) { return /^[a-z]{1,16}$/.test(name); }).forEach(function (name) {
		var value = given[name];
		var word = typeof value === "string" && /^[a-z0-9]{1,12}$/.test(value);
		if (word || typeof value === "boolean") kept[name] = value;
	});
	Object.keys(CFG_OBJECTS).forEach(function (name) {
		var object = cfgObj(name, given[name]);
		if (object) kept[name] = object;
	});
	var message = cfgMessage(kept);
	// (ns: not saved, also after making room: the settings page says so; older mod builds don't read it)
	if (!Kept.save(CFG_KEY, { at: Date.now(), c: kept })) message.ns = 1;
	job.sendSplit(message, CFG_MAPS, 1);
};
