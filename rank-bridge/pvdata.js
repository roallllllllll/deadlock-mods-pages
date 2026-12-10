// Data of the mod's profile page, drawn by the game itself (dlr_pv.js): the bridge page's "pv" job (bridge.html) asks
// deadlock-api and answers in small pieces through its title. Everything here keeps what it loaded in this browser's
// storage, so a profile opened again answers at once.
var DLRPV = (function () {
	"use strict";
	var MIN = 60 * 1000, HOUR = 60 * MIN, DAYMS = 24 * HOUR;

	// deadlock-api: one 429 cooldown for the page's requests ("pv"), and one more try a moment later on a network / 5xx
	// failure
	// (fresh: past the browser's own cache of the answer, which deadlock-api lets it keep 5 minutes)
	// (1.76: each route has its own 429 hold, family "pv:<route>" (numbers and query left out): with one shared "pv" family a
	// 429 on one route (1.75 test: mate-stats, ~23 min) refused every other deadlock-api ask of the profile too. The
	// rejection names the route, so the game's log says which one)
	function apiFamily(path) {
		return "pv:" + String(path).split("?")[0].replace(/\/\d+(?=\/|$)/g, "/#");
	}
	function api(path, fresh) {
		var fam = apiFamily(path);
		return DLRPage.get(path, fam, fresh).catch(function (e) {
			return Promise.reject(String(e) + " (" + fam.slice(3) + ")");
		}).catch(function (e) {
			if (/429|cooldown|HTTP 4\d\d/.test(String(e))) return Promise.reject(e);
			return new Promise(function (r) { setTimeout(r, 1200); }).then(function () { return DLRPage.get(path, fam, fresh); });
		});
	}

	// ---------- match history ----------
	// compact, newest first: [match id, hero, start, duration s, match mode, game mode, win, k, d, a, souls, last hits,
	// denies, rank gain, badge, placement match, demotion protection used, left the match, from the game only, low
	// priority match (deadlock-api's low_pri_pool, or the game's word for it: the mode stays 1, unranked)]
	var M = { id: 0, hero: 1, t: 2, dur: 3, mode: 4, gmode: 5, win: 6, k: 7, d: 8, a: 9, nw: 10, lh: 11, dn: 12, delta: 13, badge: 14, cal: 15, prot: 16, left: 17, nat: 18, lp: 19, ns: 20 };
	// the game's matches: mode 10 is a low priority match (dlr_common.js nativeMatch)
	var NAT_LOWPRI = 10;
	// Kept histories live on disk, in this browser's IndexedDB (DB_KEEP players, the ones not seen the longest go
	// first: a few hundred kB each at most); a browser without it keeps them in localStorage as before (up to MH_KEEP
	// within MH_BUDGET characters, the same entries the old profile.html page kept). A kept one shows at once (then the fresh one
	// replaces it) for MH_MAX_MS; within MH_FRESH_MS it is not asked again.
	var MH_PREFIX = "dlr_pv_mh_", MH_KEEP = 16, MH_BUDGET = 2500000, MH_FRESH_MS = 45 * 1000, MH_MAX_MS = 90 * DAYMS;
	var DB_NAME = "dlr", DB_STORE = "mh", DB_KEEP = 400, MEM_KEEP = 4;

	function compact(list) {
		var seen = {}, out = [];
		(list || []).forEach(function (m) {
			if (!m || seen[m.match_id]) return;
			seen[m.match_id] = 1;
			out.push([m.match_id, m.hero_id, m.start_time || 0, m.match_duration_s || 0, m.match_mode || 0, m.game_mode || 0,
				m.player_team === m.match_result ? 1 : 0, m.player_kills || 0, m.player_deaths || 0, m.player_assists || 0,
				m.net_worth || 0, m.last_hits || 0, m.denies || 0, typeof m.ranked_delta === "number" ? m.ranked_delta : null,
				m.ranked_display_badge || 0, m.ranked_calibration_match || 0, m.ranked_used_demotion_protection ? 1 : 0,
				m.abandoned_time_s > 0 ? 1 : 0, 0, m.low_pri_pool ? 1 : 0]);
		});
		return out.sort(function (a, b) { return b[2] - a[2]; });
	}

	// the other players' kept histories, oldest first: [key, time kept, size] (the time is read off the start of the
	// text, {"at":..., so the big lists are not parsed)
	function otherHistories(acc) {
		var out = [];
		try {
			for (var i = 0; i < localStorage.length; i++) {
				var k = localStorage.key(i);
				if (k && k.indexOf(MH_PREFIX) === 0 && k !== MH_PREFIX + acc) {
					var text = localStorage.getItem(k) || "", at = /^\{"at":(\d+)/.exec(text);
					out.push([k, at ? Number(at[1]) : 0, text.length]);
				}
			}
		} catch (e) { }
		return out.sort(function (a, b) { return a[1] - b[1]; });
	}

	// ---------- disk (IndexedDB) ----------
	var IDB = null;
	try { IDB = typeof indexedDB !== "undefined" && indexedDB ? indexedDB : null; } catch (e) { IDB = null; }
	var dbWait = null;
	// the database, or null when this browser cannot open it (then localStorage it is)
	function db() {
		if (!IDB) return Promise.resolve(null);
		if (!dbWait) {
			dbWait = new Promise(function (ok) {
				var rq;
				try { rq = IDB.open(DB_NAME, 1); } catch (e) { return ok(null); }
				rq.onupgradeneeded = function () {
					try { rq.result.createObjectStore(DB_STORE).createIndex("at", "at"); } catch (e) { }
				};
				rq.onsuccess = function () { ok(rq.result); };
				rq.onerror = rq.onblocked = function () { ok(null); };
			});
			dbWait.then(function (d) { if (!d) IDB = null; });
		}
		return dbWait;
	}
	// a request's answer (null on any failure)
	function req(store, mode, fn) {
		return db().then(function (d) {
			if (!d) return null;
			return new Promise(function (ok) {
				try {
					var tx = d.transaction(DB_STORE, mode), r = fn(tx.objectStore(DB_STORE), tx);
					tx.oncomplete = function () { ok(r && "result" in r ? r.result : true); };
					tx.onerror = tx.onabort = function () { ok(null); };
				} catch (e) { ok(null); }
			});
		});
	}
	// past DB_KEEP players, the ones kept the longest ago go
	function diskTrim() {
		return req(DB_STORE, "readwrite", function (s) {
			var idx = s.index("at"), c = idx.count();
			c.onsuccess = function () {
				var extra = c.result - DB_KEEP;
				if (extra <= 0) return;
				var cur = idx.openKeyCursor();
				cur.onsuccess = function () {
					var k = cur.result;
					if (!k || extra-- <= 0) return;
					s.delete(k.primaryKey);
					k.continue();
				};
			};
		});
	}

	// the last few players asked for, also in memory (a profile asks for its history once per part it shows)
	var mem = [];
	function remember(acc, e) {
		mem = mem.filter(function (x) { return x[0] !== acc; });
		mem.unshift([acc, e]);
		if (mem.length > MEM_KEEP) mem.length = MEM_KEEP;
	}

	// what this browser keeps of a player's history: { at, d } or null (too old: null too). An entry from the
	// localStorage days moves to disk.
	function readKept(acc) {
		for (var i = 0; i < mem.length; i++) if (mem[i][0] === acc) return Promise.resolve(Date.now() - mem[i][1].at < MH_MAX_MS ? mem[i][1] : null);
		var old = DLRPage.read(MH_PREFIX + acc, MH_MAX_MS);
		if (!IDB) return Promise.resolve(old);
		return req(DB_STORE, "readonly", function (s) { return s.get(acc); }).then(function (e) {
			if (old && (!e || e.at < old.at)) {
				e = { at: old.at, d: old.d };
				diskPut(acc, e).then(function (ok) { if (ok) try { localStorage.removeItem(MH_PREFIX + acc); } catch (x) { } });
			} else if (old) {
				try { localStorage.removeItem(MH_PREFIX + acc); } catch (x) { }
			}
			if (!e || !e.d || Date.now() - e.at >= MH_MAX_MS) return null;
			remember(acc, e);
			return e;
		});
	}

	function diskPut(acc, e) {
		return req(DB_STORE, "readwrite", function (s) { s.put(e, acc); }).then(function (ok) {
			if (ok && Math.random() < 0.2) diskTrim();
			return ok;
		});
	}

	function keepHistory(acc, list) {
		var e = { at: Date.now(), d: list };
		if (IDB) {
			remember(acc, e);
			return diskPut(acc, e).then(function (ok) { if (!ok) keepLocal(acc, list); });
		}
		keepLocal(acc, list);
		return Promise.resolve();
	}

	function keepLocal(acc, list) {
		var text = JSON.stringify({ at: Date.now(), d: list });
		var others = otherHistories(acc), size = text.length;
		others.forEach(function (x) { size += x[2]; });
		for (var i = 0; i < others.length && (others.length - i >= MH_KEEP || size > MH_BUDGET); i++) {
			size -= others[i][2];
			try { localStorage.removeItem(others[i][0]); } catch (e) { }
		}
		try {
			localStorage.setItem(MH_PREFIX + acc, text);
		} catch (e) {
			otherHistories(acc).forEach(function (x) { try { localStorage.removeItem(x[0]); } catch (y) { } });
			try { localStorage.setItem(MH_PREFIX + acc, text); } catch (x) { }
		}
	}

	// one look-up per player at a time, shared by the jobs that want it
	var loading = {};
	function fetchHistory(acc) {
		if (!loading[acc]) {
			loading[acc] = api("/v1/players/" + acc + "/match-history", true).then(function (list) {
				var out = compact(list);
				keepHistory(acc, out);
				delete loading[acc];
				return out;
			}, function (e) {
				delete loading[acc];
				return Promise.reject(e);
			});
		}
		return loading[acc];
	}

	// { d: history, stale: true when a fresher one is being looked up } (wait: wait for that one; freshMs: how old a
	// kept one may be to count as fresh)
	function history(acc, wait, freshMs) {
		return readKept(acc).then(function (kept) {
			var fresh = kept && Date.now() - kept.at < (freshMs || MH_FRESH_MS);
			if (kept && (fresh || !wait)) {
				if (!fresh) fetchHistory(acc).catch(function () { });
				return { d: kept.d, stale: !fresh };
			}
			return fetchHistory(acc).then(function (d) { return { d: d, stale: false }; }, function (e) {
				return kept ? { d: kept.d, stale: false, failed: true } : Promise.reject(e);
			});
		});
	}

	// ---------- the game's own match history ----------
	// Matches the game itself showed (its profile's recent matches, its all-matches page: from Valve's servers), sent
	// by the mod (pv job, param nat): [match id (0: none), hero, start, length, mode, game mode, win (1 win, 0 loss, 2 not
	// scored: 1.81), souls]. Kept per
	// player in localStorage (NAT_MAX newest, NAT_ACCS players), they go into the history wherever deadlock-api lacks
	// them (a match it has not got yet, or never), so a player's own matches are all there whatever deadlock-api has:
	// with what the game tells (no kills / deaths / assists, no rank points), marked M.nat.
	var NAT_PREFIX = "dlr_pv_nat_", NAT_MAX = 3000, NAT_ACCS = 40;
	function natives(acc) {
		try {
			var e = JSON.parse(localStorage.getItem(NAT_PREFIX + acc) || "null");
			return e && Array.isArray(e.d) ? e.d : [];
		} catch (x) {
			return [];
		}
	}
	function natKey(n) {
		return n[0] ? "i" + n[0] : "t" + n[2] + "h" + n[1];
	}
	function keepNatives(acc, rows) {
		if (!/^\d+$/.test(String(acc)) || !Array.isArray(rows)) return 0;
		var now = Date.now() / 1000, by = {}, withId = {}, added = 0;
		natives(acc).forEach(function (n) {
			by[natKey(n)] = n;
			if (n[0]) withId[n[2] + "h" + n[1]] = 1;
		});
		rows.forEach(function (r) {
			if (!Array.isArray(r) || r.length < 8) return;
			var n = r.slice(0, 8).map(function (x) { return Math.max(0, Math.round(Number(x) || 0)); });
			if (!(n[2] > 1500000000 && n[2] < now + 86400) || !n[1]) return;
			n[6] = n[6] === 2 ? 2 : n[6] ? 1 : 0;
			var k = natKey(n);
			// (a match first seen without its id, then with it: one entry; the other way round: the one with its id)
			if (n[0] && by["t" + n[2] + "h" + n[1]]) delete by["t" + n[2] + "h" + n[1]];
			if (!n[0] && withId[n[2] + "h" + n[1]]) return;
			if (n[0]) withId[n[2] + "h" + n[1]] = 1;
			// (build 105: the profile's boxes give no id and a start rounded to the minute; the All matches page gives
			// both. The same match (hero, start within 2 min) is then kept once, with its id)
			if (n[0]) Object.keys(by).forEach(function (q) {
				var o = by[q];
				if (!o[0] && o[1] === n[1] && Math.abs(o[2] - n[2]) <= 120) delete by[q];
			});
			if (!n[0] && Object.keys(by).some(function (q) { var o = by[q]; return o[0] && o[1] === n[1] && Math.abs(o[2] - n[2]) <= 120; })) return;
			if (!by[k] || JSON.stringify(by[k]) !== JSON.stringify(n)) added++;
			by[k] = n;
		});
		if (!added) return 0;
		var list = Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) { return b[2] - a[2]; }).slice(0, NAT_MAX);
		var text = JSON.stringify({ at: Date.now(), d: list });
		try {
			localStorage.setItem(NAT_PREFIX + acc, text);
		} catch (x) {
			trimNatives(acc, 0);
			try { localStorage.setItem(NAT_PREFIX + acc, text); } catch (y) { return 0; }
		}
		trimNatives(acc, NAT_ACCS);
		return added;
	}
	function putNatives(acc, list) {
		try { localStorage.setItem(NAT_PREFIX + acc, JSON.stringify({ at: Date.now(), d: list })); } catch (x) { }
	}
	// build 119: a kept match without an id (from the profile's boxes) gets the id of the scoreboard the mod matched it
	// to: pairs [start, hero, id]; the same hero, start within 2 min. Returns how many got one
	function idNatives(acc, pairs) {
		if (!/^\d+$/.test(String(acc)) || !Array.isArray(pairs)) return 0;
		var list = natives(acc), n = 0;
		pairs.forEach(function (p) {
			if (!Array.isArray(p)) return;
			var st = Number(p[0]) || 0, hero = Number(p[1]) || 0, id = Math.round(Number(p[2]) || 0);
			if (!(st > 1500000000) || !hero || !(id > 0)) return;
			if (list.some(function (o) { return o[0] === id; })) return;
			for (var i = 0; i < list.length; i++)
				if (!list[i][0] && list[i][1] === hero && Math.abs(list[i][2] - st) <= 120) { list[i] = list[i].slice(); list[i][0] = id; n++; break; }
		});
		if (n) putNatives(acc, list);
		return n;
	}
	// build 119: kept matches deadlock-api now has (the same id in its history) are dropped: its row has more. The ones
	// the game called low priority stay (that word is not on deadlock-api's row). Returns how many went
	function pruneNatives(acc, hist) {
		if (!Array.isArray(hist) || !hist.length) return 0;
		var ids = {};
		hist.forEach(function (m) { if (m && m[M.id] > 0) ids[m[M.id]] = 1; });
		var list = natives(acc), keep = list.filter(function (n) { return !(n[0] && ids[n[0]] && n[4] !== NAT_LOWPRI); });
		if (keep.length === list.length) return 0;
		putNatives(acc, keep);
		return list.length - keep.length;
	}
	// build 119: every player's kept matches gone (the settings' "Clear local saved matches"). Returns how many lists
	function clearNatives() {
		var ks = [];
		try {
			for (var i = 0; i < localStorage.length; i++) {
				var k = localStorage.key(i);
				if (k && k.indexOf(NAT_PREFIX) === 0) ks.push(k);
			}
		} catch (x) { return 0; }
		ks.forEach(function (k) { try { localStorage.removeItem(k); } catch (y) { } });
		return ks.length;
	}
	// other players' kept ones beyond keep, the ones kept the longest ago first
	function trimNatives(acc, keep) {
		var all = [];
		try {
			for (var i = 0; i < localStorage.length; i++) {
				var k = localStorage.key(i);
				if (k && k.indexOf(NAT_PREFIX) === 0 && k !== NAT_PREFIX + acc) {
					var m = /^\{"at":(\d+)/.exec(localStorage.getItem(k) || "");
					all.push([k, m ? Number(m[1]) : 0]);
				}
			}
		} catch (x) { return; }
		all.sort(function (a, b) { return b[1] - a[1]; });
		all.slice(Math.max(0, keep - 1)).forEach(function (x) { try { localStorage.removeItem(x[0]); } catch (y) { } });
	}
	// the history with the game's matches deadlock-api lacks (the same match: the same id, or the same hero started
	// within two minutes)
	// (PROBE 1.80 third rebuild: matches both the game's list (with its id) and deadlock-api have, where the hero differs:
	// { n: compared, o: oldest compared start, mis: [[match id, deadlock-api's hero, the game's hero, mode code, start]] }
	// per account, from the last withNatives; heroMis(acc) reads it)
	var HERO_MIS = {};
	function nsApi(all, list, ns, hm) {
		var bk = {}, byI = {}, hit = {};
		list.forEach(function (m) {
			byI[m[M.id]] = m;
			if (m[M.t] > 0) (bk[Math.floor(m[M.t] / 120)] || (bk[Math.floor(m[M.t] / 120)] = [])).push(m);
		});
		all.forEach(function (n) {
			if (n[6] !== 2 || !(n[2] > 0)) return;
			var am = (n[0] && byI[n[0]]) || null, b0 = Math.floor(n[2] / 120);
			for (var j = b0 - 1; j <= b0 + 1 && !am; j++)
				(bk[j] || []).forEach(function (m) {
					!am && !m[M.nat] && Math.abs(m[M.t] - n[2]) <= 120 && n[3] > 0 && m[M.dur] > 0 && Math.abs(m[M.dur] - n[3]) <= 3 && (am = m);
				});
			if (!am || am[M.nat]) return;
			hit[am[M.id]] = 1;
			// (PROBE 1.83: Not Scored in the game's list, a normal match on deadlock-api: per hero)
			hm.ns[am[M.hero]] = (hm.ns[am[M.hero]] || 0) + 1;
		});
		if (!Object.keys(hit).length) return list;
		return ns ? list.map(function (m) {
			if (!hit[m[M.id]]) return m;
			var c = m.slice(); c[M.ns] = 1; c[M.win] = 0; return c;
		}) : list.filter(function (m) { return !hit[m[M.id]]; });
	}
	// (PROBE 1.85, user 2026-12-10: one hero has ~4 more unranked rows than the game's list, a few are 1-2 games under the
	// game's Played. hm.sp = [oldest, newest list row start, list rows, rows with no start, rows with no hero];
	// hm.nh = the game's list rows per hero by "mode/game mode" (+ "n" Not Scored); hm.un = deadlock-api rows inside the
	// list's span with no list row (same id, start within 2 min any hero, or an hour off with the same length):
	// [match id, hero, mode code, start, length, win, k, d, a, Not Scored])
	function listProbe(all, list, hm) {
		var t0 = 0, t1 = 0, nb = {}, nid = {}, ns0 = 0, nh0 = 0, nh = {};
		all.forEach(function (n) {
			n[0] && (nid[n[0]] = 1);
			if (!(n[2] > 0)) ns0++;
			else {
				(!t0 || n[2] < t0) && (t0 = n[2]); n[2] > t1 && (t1 = n[2]);
				(nb[Math.floor(n[2] / 120)] || (nb[Math.floor(n[2] / 120)] = [])).push(n);
			}
			if (!n[1]) nh0++;
			var o = nh[n[1] || 0] || (nh[n[1] || 0] = {}), k = n[4] + "/" + n[5] + (n[6] === 2 ? "n" : "");
			o[k] = (o[k] || 0) + 1;
		});
		hm.sp = [t0, t1, all.length, ns0, nh0]; hm.nh = nh; hm.un = [];
		// (PROBE 1.86, user 2026-12-10: the game's Played counts some Not Scored matches of every mode but not all (1.85
		// probe): every non-bot Not Scored list row, with the deadlock-api row of the same match (id, or start within 2 min
		// and length within 3 s): hm.nsl [hero, mode, game mode, start, length, list id, api id, api left, k, d, a]
		var lb = {}, lid = {};
		list.forEach(function (m) {
			if (m[M.nat]) return;
			lid[m[M.id]] = m;
			m[M.t] > 0 && (lb[Math.floor(m[M.t] / 120)] || (lb[Math.floor(m[M.t] / 120)] = [])).push(m);
		});
		hm.nsl = [];
		all.forEach(function (n) {
			if (n[6] !== 2 || n[4] === 3 || hm.nsl.length >= 150) return;
			var am = (n[0] && lid[n[0]]) || null;
			for (var j = Math.floor(n[2] / 120) - 1; j <= Math.floor(n[2] / 120) + 1 && !am && n[2] > 0; j++)
				(lb[j] || []).forEach(function (m) {
					!am && Math.abs(m[M.t] - n[2]) <= 120 && n[3] > 0 && m[M.dur] > 0 && Math.abs(m[M.dur] - n[3]) <= 3 && (am = m);
				});
			hm.nsl.push([n[1], n[4], n[5], n[2], n[3], n[0] || 0, am ? am[M.id] : 0, am ? am[M.left] || 0 : 0,
				am ? am[M.k] : null, am ? am[M.d] : null, am ? am[M.a] : null]);
		});
		if (!t0) return;
		function near(t, dur, dst) {
			for (var j = Math.floor(t / 120) - 1; j <= Math.floor(t / 120) + 1; j++)
				if ((nb[j] || []).some(function (n) { return Math.abs(n[2] - t) <= 120 && (!dst || (dur > 0 && n[3] > 0 && Math.abs(n[3] - dur) <= 3)); })) return true;
			return false;
		}
		list.forEach(function (m) {
			if (m[M.nat] || !(m[M.t] >= t0 - 600 && m[M.t] <= t1 + 600) || nid[m[M.id]]) return;
			if (near(m[M.t], m[M.dur], 0) || near(m[M.t] - 3600, m[M.dur], 1) || near(m[M.t] + 3600, m[M.dur], 1)) return;
			hm.un.length < 80 && hm.un.push([m[M.id], m[M.hero], modeCode(m), m[M.t], m[M.dur], m[M.win], m[M.k], m[M.d], m[M.a], m[M.ns] ? 1 : 0]);
		});
	}
	function heroMis(acc) { return HERO_MIS[acc] || null; }
	// (1.81, user 2026-12-10: the game's Not Scored matches (win 2) come in only with ns set: as M.ns 1 rows, win 0. They
	// count nowhere but the Matches list (grey rows) and the Stats tab's mode card games, never in win %; every other
	// caller leaves ns out, so nothing else counts them)
	// (1.84, user 2026-12-10: a deadlock-api row the game's list calls Not Scored (same id, or start within 2 min and length
	// within 3 s) is Not Scored too: with ns a copy with M.ns 1 / win 0, without ns left out)
	function withNatives(acc, list, ns) {
		var all = natives(acc), nat = all.filter(function (n) { return ns || n[6] !== 2; }), hm = HERO_MIS[acc] = { n: 0, o: 0, mis: [], ns: {} };
		if (!all.length) return list;
		list = nsApi(all, list, ns, hm);
		listProbe(all, list, hm);
		if (!nat.length) return list;
		// (start times by hero: the history's and the ones added, so one match the game showed twice is added once)
		// (build 123: or one hour off with the same length within 3 s: matches from before a daylight saving change. The
		// game's date for them reads an hour off from deadlock-api's, and both rows showed, so Ranked + Unranked counted
		// more matches than the profile)
		var ids = {}, starts = {}, add = [], byId = {};
		function near(hero, t, dur) {
			var s = starts[hero] || [];
			for (var i = 0; i < s.length; i++) {
				var dt = Math.abs(s[i][0] - t);
				if (dt <= 120) return true;
				if (Math.abs(dt - 3600) <= 120 && dur > 0 && s[i][1] > 0 && Math.abs(s[i][1] - dur) <= 3) return true;
			}
			return false;
		}
		list.forEach(function (m) {
			ids[m[M.id]] = 1;
			byId[m[M.id]] = m;
			(starts[m[M.hero]] || (starts[m[M.hero]] = [])).push([m[M.t], m[M.dur]]);
		});
		// (probe: the game's list rows have no match id (only opened matches get one), so match by start within 2 min and
		// length within 3 s, any hero)
		var bk = {}, byI = {};
		list.forEach(function (m) {
			byI[m[M.id]] = m;
			if (m[M.t] > 0) (bk[Math.floor(m[M.t] / 120)] || (bk[Math.floor(m[M.t] / 120)] = [])).push(m);
		});
		nat.forEach(function (n) {
			if (!(n[2] > 0)) return;
			var am = (n[0] && byI[n[0]]) || null, b0 = Math.floor(n[2] / 120);
			for (var j = b0 - 1; j <= b0 + 1 && !am; j++)
				(bk[j] || []).forEach(function (m) {
					!am && Math.abs(m[M.t] - n[2]) <= 120 && n[3] > 0 && m[M.dur] > 0 && Math.abs(m[M.dur] - n[3]) <= 3 && (am = m);
				});
			if (!am) return;
			hm.n++; (!hm.o || am[M.t] < hm.o) && (hm.o = am[M.t]);
			n[1] && am[M.hero] !== n[1] && hm.mis.length < 80 && hm.mis.push([am[M.id], am[M.hero], n[1], modeCode(am), am[M.t]]);
		});
		nat.forEach(function (n) {
			var lp = n[4] === NAT_LOWPRI ? 1 : 0;
			// (deadlock-api has it: the game's word that it was a low priority match is kept on its row)
			if (n[0] && ids[n[0]]) {
				if (lp && byId[n[0]]) byId[n[0]][M.lp] = 1;
				return;
			}
			if (near(n[1], n[2], n[3])) return;
			if (n[0]) ids[n[0]] = 1;
			(starts[n[1]] || (starts[n[1]] = [])).push([n[2], n[3]]);
			// (souls: builds <= 103 kept the boxes' thousands as they were (36 for 36k); build 106)
			var nw = n[7] > 0 && n[7] < 1000 ? n[7] * 1000 : n[7] || 0;
			add.push([n[0] || -n[2], n[1], n[2], n[3], lp ? 1 : n[4], n[5], n[6] === 2 ? 0 : n[6], null, null, null, nw, 0, 0, null, 0, 0, 0, 0, 1, lp, n[6] === 2 ? 1 : 0]);
		});
		if (!add.length) return list;
		return list.concat(add).sort(function (a, b) { return b[M.t] - a[M.t]; });
	}

	// normal games: unranked / ranked / placement (the game's own count)
	function counted(m) {
		return m[M.gmode] === 1 && (m[M.mode] === 1 || m[M.mode] === 4 || m[M.mode] === 8);
	}

	// (1.87, user 2026-12-10) the games the game's per-hero Played counts, as far as known (1.82-1.85 probes): scored
	// ranked / unranked / placement / Street Brawl, not low priority, not bots; Not Scored only Street Brawl (the game
	// counts some Not Scored ranked / unranked too, which ones is open). Rows from withNatives with ns
	function played(m) {
		var c = modeCode(m);
		if (m[M.ns]) return c === 9;
		return c === 9 || (c !== 10 && counted(m));
	}

	// what a row says its mode is: 4 ranked, 1 unranked, 2 lobby, 3 bots, 7 hero labs, 8 placement, 9 street brawl,
	// 10 low priority (an unranked match in the low priority queue), 0 other
	function modeCode(m) {
		// (1.82, user 2026-12-10: Street Brawl (Bots) / (Lobby) are bots / lobby, not Street Brawl: up to 1.81 game mode 4
		// was checked first, so a hero's Street Brawl card held its Street Brawl bot games)
		if (m[M.mode] === 3 || m[M.mode] === 2) return m[M.mode];
		if (m[M.gmode] === 4) return 9;
		if (m[M.lp] && m[M.mode] === 1) return 10;
		return [1, 2, 3, 4, 7, 8].indexOf(m[M.mode]) >= 0 ? m[M.mode] : 0;
	}

	// a day (yyyymmdd) as start / end times (unix s), in this browser's time: the game's own (the same computer)
	function dayRange(day) {
		var d = /^(\d{4})(\d{2})(\d{2})$/.exec(String(day || ""));
		if (!d) return null;
		return [new Date(+d[1], +d[2] - 1, +d[3]).getTime() / 1000, new Date(+d[1], +d[2] - 1, +d[3] + 1).getTime() / 1000];
	}
	function dayOf(t) {
		var x = new Date(t * 1000);
		return x.getFullYear() * 10000 + (x.getMonth() + 1) * 100 + x.getDate();
	}
	// [[yyyymmdd, matches, wins], ...] of a list, for the calendar
	function dayCounts(list) {
		var by = {};
		list.forEach(function (m) {
			if (!m[M.t] || m[M.ns]) return;
			var k = dayOf(m[M.t]), e = by[k] || (by[k] = [Number(k), 0, 0]);
			e[1]++;
			if (m[M.win]) e[2]++;
		});
		return Object.keys(by).map(function (k) { return by[k]; });
	}

	function matches(list, f) {
		var day = f.day ? dayRange(f.day) : null;
		return list.filter(function (m) {
			if (day && (m[M.t] < day[0] || m[M.t] >= day[1])) return false;
			if (f.hero && m[M.hero] !== f.hero) return false;
			// (1.70 rebuild, user 2026-12-09: loaded matches stay. van 1 "Vanilla only (All modes)": every Vanilla row (the
			// game's own, deadlock-api lacks them; M.nat 1 not read, 2 read); van 2 "Vanilla only (Ranked + Unranked)": the
			// ones Teammates counts (counted). Up to 1.70 van 1 kept only M.nat 1 and van 2 only sbGames' left (f.only))
			if (f.van && !m[M.nat]) return false;
			if (f.van === 2 && (!counted(m) || m[M.ns])) return false;
			// (1.87, user 2026-12-10: "Vanilla only (All modes)" lists the Not Scored rows Played counts, Street Brawl only (the
			// line's not loaded count, vanCounts, counts the same); other Not Scored rows stay in the plain list)
			if (f.van === 1 && m[M.ns] && modeCode(m) !== 9) return false;
			if (f.mode === "ranked" && m[M.mode] !== 4) return false;
			if (f.mode === "unranked" && !(m[M.mode] === 1 && m[M.gmode] === 1)) return false;
			if (f.mode === "other" && (m[M.mode] === 4 || (m[M.mode] === 1 && m[M.gmode] === 1))) return false;
			if (f.res === "w" && !m[M.win]) return false;
			if (f.res === "l" && (m[M.win] || m[M.ns])) return false;
			if (f.season && DLRPage.seasonAt(m[M.t]).n !== f.season) return false;
			return true;
		});
	}

	// the filtered matches in a column's order (f.sort: time, k, d, a, souls, hdmg, odmg, heal; f.dir: 1 highest first,
	// -1 lowest first; none: newest first as before). Matches without the number (the game's own ones have no kills /
	// deaths / assists; damage / healing only once their details were looked up) go last either way.
	var SORT_COL = { time: M.dur, k: M.k, d: M.d, a: M.a, souls: M.nw }, SORT_STAT = { hdmg: 0, odmg: 1, heal: 2 };
	function sortMatches(acc, sel, f) {
		var key = f && f.sort, dir = f && Number(f.dir) === -1 ? -1 : 1;
		if (key === "date") return dir === -1 ? sel.slice().reverse() : sel;
		if (!(key in SORT_COL) && !(key in SORT_STAT)) return sel;
		var st = key in SORT_STAT ? matchStats(acc, sel.map(function (m) { return m[M.id]; })) : null;
		function val(m) {
			if (st) { var x = st[m[M.id]]; return x ? x[SORT_STAT[key]] : null; }
			if (m[M.nat] && (key === "k" || key === "d" || key === "a")) return null;
			return m[SORT_COL[key]];
		}
		return sel.map(function (m, i) { return [m, val(m), i]; }).sort(function (x, y) {
			if (x[1] === null || y[1] === null) return (x[1] === null) - (y[1] === null) || x[2] - y[2];
			return dir * (y[1] - x[1]) || x[2] - y[2];
		}).map(function (x) { return x[0]; });
	}
	// damage / healing sorts: the details of (up to SORT_FETCH of) the matches that lack them are looked up, 20 at a time,
	// so the next look has them (kept a week like the rest)
	var SORT_FETCH = 60;
	function fillStats(acc, sel) {
		var st = matchStats(acc, sel.map(function (m) { return m[M.id]; }));
		var miss = sel.filter(function (m) { return m[M.id] > 0 && !st[m[M.id]]; }).slice(0, SORT_FETCH).map(function (m) { return m[M.id]; });
		var p = Promise.resolve();
		for (var i = 0; i < miss.length; i += 20) (function (ids) { p = p.then(function () { return builds(acc, ids).catch(function () { }); }); })(miss.slice(i, i + 20));
		return p;
	}

	// ranked win streak up to and including each ranked match: match id -> streak
	function streaks(list) {
		var out = {}, n = 0;
		list.slice().reverse().forEach(function (m) {
			if (m[M.mode] !== 4 || m[M.nat]) return;
			n = m[M.win] && m[M.delta] > 0 ? n + 1 : 0;
			out[m[M.id]] = n;
		});
		// (build 145: a game-only row among a season's placements (placements(), build 148: the one rule) is a
		// placement of 0 points. Keyed "p" + start: game-only rows may have no id)
		var P = placements(list);
		list.forEach(function (m) {
			if (m[M.mode] === 4 && m[M.nat] && m[M.delta] === null && P[placeKey(m)]) out["p" + m[M.t]] = 1;
		});
		return out;
	}

	// build 148: the placement rule, used by the rows (streaks) and the rank line / season numbers (rankedFix): in a
	// season where deadlock-api flags placement matches (ranked_calibration_match; a player's first ranked season),
	// the season's first 8 ranked matches (the game's placement rows, mode 8, too) are the placements. list should
	// hold the game's own rows too (withNatives): deadlock-api lacks some. -> { placeKey: 1 }
	function placeKey(m) { return m[M.id] > 0 ? m[M.id] : "t" + m[M.t]; }
	function placements(list) {
		var place = {}, by = {};
		list.forEach(function (m) {
			if ((m[M.mode] !== 4 && m[M.mode] !== 8) || !m[M.t]) return;
			var sn = DLRPage.seasonAt(m[M.t]).n;
			(by[sn] = by[sn] || []).push(m);
		});
		Object.keys(by).forEach(function (sn) {
			var ms = by[sn];
			if (!ms.some(function (m) { return m[M.cal]; })) return;
			ms.slice().sort(function (x, y) { return x[M.t] - y[M.t]; }).slice(0, 8).forEach(function (m) { place[placeKey(m)] = 1; });
		});
		return place;
	}

	// a row as the game draws it: [match id, hero, start, duration, mode code, win, k, d, a, souls, rank gain (null:
	// none), note (0, 1 placement, 2 demotion protection, n >= 3: ranked win streak of n), left the match, from the
	// game only (1: no kills / deaths / assists known), not scored (1.81: 1, the game's Not Scored, drawn grey)]
	function row(m, st) {
		var note = 0, dl = m[M.mode] === 4 ? m[M.delta] : null;
		if (dl === null && m[M.mode] === 4 && st && st["p" + m[M.t]]) { dl = 0; note = 1; }
		else if (m[M.mode] === 4 && m[M.delta] !== null) {
			if (m[M.cal]) note = 1;
			// (build 145: also a loss of 0 points with a shield used: at 0 in the subrank the shield takes the whole loss)
			else if ((m[M.delta] < 0 || (m[M.delta] === 0 && !m[M.win])) && m[M.prot]) note = 2;
			else if (m[M.delta] > 0 && st[m[M.id]] >= 3) note = st[m[M.id]];
		}
		return [m[M.id], m[M.hero], m[M.t], m[M.dur], modeCode(m), m[M.win], m[M.k], m[M.d], m[M.a], m[M.nw],
			dl, note, m[M.left], m[M.nat] ? 1 : 0, m[M.ns] ? 1 : 0];
	}

	function smurf(list, g) {
		var mh = list.filter(counted), w = 0;
		mh.forEach(function (m) { w += m[M.win]; });
		var games = mh.length, tier = g && g[0] ? Math.floor(g[0] / 10) : 0, rate = games ? w / games : 0;
		if (!(games >= 40)) return false;
		return (games >= 60 && games < 200 && tier >= 7) || (games >= 60 && games < 400 && tier >= 9) || (games < 600 && rate >= 0.62);
	}

	// the header and the tabs' summaries, from the whole history:
	// n, w, k, d, a: normal games; l10: [wins, games, rank points] of the last 10; sm: smurf mark; hs: [hero, games] by
	// games; ss: ranked seasons [season, games, wins, best badge, last badge] newest first; f: [games, wins, souls,
	// duration] of the filtered matches
	function summary(list, g, f) {
		var mh = list.filter(counted), s = { n: 0, w: 0, k: 0, d: 0, a: 0 };
		mh.forEach(function (m) { s.n++; s.w += m[M.win]; s.k += m[M.k]; s.d += m[M.d]; s.a += m[M.a]; });
		// (1.66, user 2026-12-09: the header's Matches / Wins are ranked + unranked games (counted(), low priority in
		// unranked), as n / w above (game-only rows in them). ap = [games, wins] of deadlock-api's rows alone (the header
		// with API picked), nn = the game-only rows in n (the header's source tag). 1.65 counted every mode (na / wa))
		s.ap = [0, 0]; s.nn = 0;
		mh.forEach(function (m) {
			if (m[M.nat]) s.nn++; else { s.ap[0]++; s.ap[1] += m[M.win] ? 1 : 0; }
		});
		// (last 10: the 10 newest matches of every mode, bots, Street Brawl and the game's own matches included: the
		// list as it shows with All modes. Up to build 108 normal games only, which reached further back than the list)
		var last = list.slice().sort(function (a, b) { return b[M.t] - a[M.t]; }).slice(0, 10), lw = 0, pts = 0;
		last.forEach(function (m) { lw += m[M.win]; if (m[M.mode] === 4 && m[M.delta]) pts += m[M.delta]; });
		s.l10 = [lw, last.length, pts];
		s.sm = smurf(list, g) ? 1 : 0;
		var used = {};
		list.forEach(function (m) { used[m[M.hero]] = (used[m[M.hero]] || 0) + 1; });
		s.hs = Object.keys(used).map(function (h) { return [Number(h), used[h]]; }).sort(function (a, b) { return b[1] - a[1]; });
		var by = {}, F = rankedFix(null, list);
		list.forEach(function (m) {
			if (m[M.mode] !== 4) return;
			var n = DLRPage.seasonAt(m[M.t]).n, e = by[n] || (by[n] = [n, 0, 0, 0, 0, 0]);
			// (build 148: games / wins are the rated matches: placements left out, as on the season chart)
			if (!isPlace(F, m)) { e[1]++; e[2] += m[M.win]; }
			if (m[M.badge] > e[3]) e[3] = m[M.badge];
			if (m[M.badge] > 0 && m[M.t] > e[5]) { e[5] = m[M.t]; e[4] = m[M.badge]; }
		});
		s.ss = Object.keys(by).map(function (k) { return by[k].slice(0, 5); }).sort(function (a, b) { return b[0] - a[0]; });
		// (build 123: t[7]: the matches in the souls total. Street Brawl rows show no souls, so they are left out of it)
		var sel = matches(list, f), t = [0, 0, 0, 0, 0, 0, 0, 0];
		sel.forEach(function (m) {
			t[0]++; t[1] += m[M.win]; t[3] += m[M.dur]; t[4] += m[M.k]; t[5] += m[M.d]; t[6] += m[M.a];
			if (modeCode(m) !== 9 && m[M.nw] > 0) { t[2] += m[M.nw]; t[7]++; }
		});
		s.f = t;
		// (1.66, user 2026-12-09: the modes dropdown's counts: [ranked, unranked, other] with the hero / result / day filters
		// (and the season for ranked: picking another mode clears it), whichever mode or Vanilla choice is picked)
		var fx = f || {};
		s.mc = ["ranked", "unranked", "other"].map(function (md) {
			return matches(list, { hero: fx.hero, res: fx.res, day: fx.day, season: md === "ranked" ? fx.season : 0, mode: md }).length;
		});
		// (build 146: the current season's start (unix s): the mod's rank calculation and chart rows stop there; 1.45's
		// season 1 placements let them run into season 1)
		s.t0 = DLRPage.seasonAt(Math.floor(Date.now() / 1000)).start;
		return s;
	}

	// Games and win % by mode and the best games, for the stats tab: { md: [[mode code, games, wins]] for ranked (4),
	// unranked (1; low priority ones in no card: 1.86), Street Brawl (9) and bots (3, 1.66), then k, d, a, games with K/D/A known; bg: the BEST_N best games by KDA (kills + assists over deaths,
	// then kills + assists), normal games with kills / deaths / assists known: [match id, hero, k, d, a, win, start,
	// mode code] }. f.hero: one hero's games only.
	var BEST_N = 5;
	function best(list, f) {
		var hero = f && f.hero, all = 0, md = { 4: [4, 0, 0, 0, 0, 0, 0, 0], 1: [1, 0, 0, 0, 0, 0, 0, 0], 9: [9, 0, 0, 0, 0, 0, 0, 0], 3: [3, 0, 0, 0, 0, 0, 0, 0] }, pool = [], ph = {}, pn = {};
		list.forEach(function (m) {
			if (hero && m[M.hero] !== hero) return;
			var c = modeCode(m);
			// (1.86, user 2026-12-10: low priority matches (10) are in no mode card: the game's Played leaves them out, like
			// bots (1.85 probe: one hero's 4 low priority games were its whole gap); up to 1.85 they counted as unranked)
			// (1.81: a Not Scored match (M.ns, withNatives ns) only adds to its mode card's games ([7]): not in its games /
			// wins ([1], [2], so not in win %), K/D/A or the best games)
			if (m[M.ns]) {
				// (1.84, user 2026-12-10: every Not Scored Street Brawl counts in its card's games (the game's Played counts
				// them, 1.82 probe); Not Scored ranked / unranked / bots don't (1.83 had a date cutoff: didn't fit))
				if (c === 9) md[c][7]++;
				// (PROBE 1.82: every hero's Not Scored games by mode code)
				if (!hero) { var pn0 = pn[m[M.hero]] || (pn[m[M.hero]] = {}); pn0[c] = (pn0[c] || 0) + 1; }
				return;
			}
			all++;
			// (PROBE 1.80: every hero's rows [all, in a mode card, other modes (code: count)], to compare with the game's own
			// per-hero count (user 2026-12-09: one hero's mode cards fell well short of Played))
			// (PROBE 1.80 rebuild: [3] deadlock-api rows, [4] game-only rows, [5] same hero + start within 3 min in both
			// (dupes, filled below), [6] oldest start, [7] left early (M.left), [8] rows per mode code, [9] wins,
			// [10] / [11] kills / assists of the rows with K/D/A known, [12] how many, [13] start list per source for
			// the dupe check)
			if (!hero) {
				var p0 = ph[m[M.hero]] || (ph[m[M.hero]] = [0, 0, {}, 0, 0, 0, 0, 0, {}, 0, 0, 0, 0, [[], []]]);
				p0[0]++; md[c] ? p0[1]++ : (p0[2][c] = (p0[2][c] || 0) + 1);
				m[M.nat] ? p0[4]++ : p0[3]++;
				m[M.t] > 0 && (!p0[6] || m[M.t] < p0[6]) && (p0[6] = m[M.t]);
				m[M.left] && p0[7]++;
				p0[8][c] = (p0[8][c] || 0) + 1;
				p0[9] += m[M.win] ? 1 : 0;
				if (m[M.nat] !== 1) { p0[10] += m[M.k] || 0; p0[11] += m[M.a] || 0; p0[12]++; }
				p0[13][m[M.nat] ? 1 : 0].push(m[M.t] || 0);
			}
			// (1.68: [3..5] kills / deaths / assists of the games with them known, [6] how many: the game-only rows nobody
			// read (M.nat 1) have none, the card estimates them as the mode's average)
			if (md[c]) {
				var e = md[c];
				e[1]++; e[2] += m[M.win];
				if (m[M.nat] !== 1) { e[3] += m[M.k] || 0; e[4] += m[M.d] || 0; e[5] += m[M.a] || 0; e[6]++; }
			}
			// (a game match with the K/D/A the mod saw in its scoreboard (withKda: M.nat 2) counts too)
			if (counted(m) && m[M.nat] !== 1 && m[M.id] > 0 && (m[M.k] || 0) + (m[M.a] || 0) > 0) pool.push(m);
		});
		Object.keys(ph).forEach(function (h) {
			var q = ph[h], a0 = q[13][0], n0 = q[13][1];
			q[5] = n0.filter(function (t) { return t > 0 && a0.some(function (u) { return Math.abs(u - t) <= 180; }); }).length;
			q.length = 13;
		});
		function kda(m) { return ((m[M.k] || 0) + (m[M.a] || 0)) / Math.max(1, m[M.d] || 0); }
		pool.sort(function (a, b) { return kda(b) - kda(a) || (b[M.k] + b[M.a]) - (a[M.k] + a[M.a]) || b[M.t] - a[M.t]; });
		function rows(sel) { return sel.slice(0, BEST_N).map(function (m) { return [m[M.id], m[M.hero], m[M.k], m[M.d], m[M.a], m[M.win], m[M.t], modeCode(m)]; }); }
		// (bgr / bgu: the best ranked / unranked ones)
		return {
			// (1.68: n = every mode's games: the Stats tab's Played with API picked)
			n: all,
			ph: hero ? null : ph,
			pn: hero ? null : pn,
			md: [md[4], md[1], md[9], md[3]],
			bg: rows(pool),
			bgr: rows(pool.filter(function (m) { return m[M.mode] === 4; })),
			bgu: rows(pool.filter(function (m) { return m[M.mode] !== 4; }))
		};
	}

	// the history with the K/D/A the game showed (kda: { match id: [k, d, a] }, from the mod) laid on the game's own
	// matches deadlock-api lacks (those become M.nat 2: game matches with K/D/A known)
	// (build 152: a game row without a match id (read from the profile's dated boxes) takes the K/D/A of a scoreboard
	// whose start ([3], unix s) is within 3 min and length ([4], s) within 3 s, the closest one, each used once; ids
	// the history already has are left out)
	function withKda(list, kda) {
		if (!kda) return list;
		var ids = {}, cand = [];
		list.forEach(function (m) { if (m[M.id] > 0) ids[m[M.id]] = 1; });
		Object.keys(kda).forEach(function (id) {
			var z = kda[id];
			if (!ids[id] && Array.isArray(z) && z.length >= 5 && z[3] > 15e8 && z[4] > 0) cand.push(z);
		});
		function byTime(m) {
			if (!(m[M.t] > 15e8) || !(m[M.dur] > 0)) return null;
			var best = -1, bs = 1e9;
			cand.forEach(function (z, i) {
				if (!z || Math.abs(z[3] - m[M.t]) > 180 || Math.abs(z[4] - m[M.dur]) > 3) return;
				var sc = Math.abs(z[3] - m[M.t]) / 60 + Math.abs(z[4] - m[M.dur]);
				if (sc < bs) { bs = sc; best = i; }
			});
			if (best < 0) return null;
			var z = cand[best];
			cand[best] = null;
			return z;
		}
		return list.map(function (m) {
			var z = m[M.nat] === 1 ? (m[M.id] > 0 ? kda[m[M.id]] : byTime(m)) : null;
			if (!z || z.length < 3) return m;
			var c = m.slice();
			c[M.k] = Number(z[0]) || 0; c[M.d] = Number(z[1]) || 0; c[M.a] = Number(z[2]) || 0; c[M.nat] = 2;
			return c;
		});
	}

	// ---------- habits and records (stats tab) ----------
	// Habits of the normal games (counted): win % by the hour the match started (this browser's clock: the computer the
	// game runs on), by weekday, by the match's place in its session (matches less than SESSION_GAP apart, end to start),
	// after a win / a loss / 2+ losses in a row in the same session, and by match length. Sessions are cut from all the
	// normal games; f.hero then keeps one hero's games. { tod: [[games, wins]] 6-12, 12-18, 18-24, 0-6 h; wd: Mon..Sun;
	// sp: 1st, 2nd, 3rd, 4th+ game of a session; af: after a win, after a loss, after 2+ losses; ln: under 25, 25-35,
	// 35-45, 45+ min; ns: sessions, n: games }
	var SESSION_GAP = 3600;
	function habits(list, f) {
		var hero = f && f.hero, out = { tod: z(4), wd: z(7), sp: z(4), af: z(3), ln: z(4), ns: 0, n: 0 }, end = 0, pos = 0, run = 0;
		function z(n) { var a = []; for (var i = 0; i < n; i++) a.push([0, 0]); return a; }
		function add(a, i, w) { a[i][0]++; a[i][1] += w; }
		var sessions = {};
		list.filter(counted).slice().reverse().forEach(function (m) {
			var t = m[M.t], w = m[M.win] ? 1 : 0;
			if (!t) return;
			// (run: +n wins / -n losses in a row so far in this session)
			if (!end || t - end > SESSION_GAP) { pos = 0; run = 0; out.ns++; }
			pos++;
			end = t + (m[M.dur] || 0);
			if (!hero || m[M.hero] === hero) {
				var d = new Date(t * 1000), h = d.getHours(), mins = (m[M.dur] || 0) / 60;
				out.n++;
				sessions[out.ns] = 1;
				add(out.tod, h >= 6 && h < 12 ? 0 : h >= 12 && h < 18 ? 1 : h >= 18 ? 2 : 3, w);
				add(out.wd, (d.getDay() + 6) % 7, w);
				add(out.sp, Math.min(pos, 4) - 1, w);
				if (run > 0) add(out.af, 0, w);
				else if (run === -1) add(out.af, 1, w);
				else if (run <= -2) add(out.af, 2, w);
				if (mins > 0) add(out.ln, mins < 25 ? 0 : mins < 35 ? 1 : mins < 45 ? 2 : 3, w);
			}
			run = w ? (run > 0 ? run + 1 : 1) : (run < 0 ? run - 1 : -1);
		});
		// (with one hero: the sessions that had a game on him)
		if (hero) out.ns = Object.keys(sessions).length;
		return out;
	}

	// Personal records of the normal games (counted; f.hero: one hero's): [key, value, match id (<= 0: a game match
	// without its id), hero, start, win]. Kills / assists / deaths / last hits only from matches with them known (not the
	// game's own ones, unless the mod saw their scoreboard: M.nat 2); souls, length and streaks from every match. Keys:
	// k most kills, a most assists, nw most souls, spm most souls a minute (15+
	// min), lh most last hits, dur longest match, fw fastest win (12+ min, nobody left), rp most rank points in one
	// match, ws / ls longest win / loss streak (value: games; match id, hero, start: its last game; win: start of its
	// first game).
	function records(list, f) {
		var hero = f && f.hero, best = {}, sel = list.filter(function (m) { return counted(m) && (!hero || m[M.hero] === hero); });
		function put(key, v, m, better) {
			if (typeof v !== "number" || !isFinite(v)) return;
			var b = best[key];
			if (!b || better(v, b[1], m, b[6])) best[key] = [key, v, m[M.id], m[M.hero], m[M.t], m[M.win] ? 1 : 0, m];
		}
		function more(v, o) { return v > o; }
		sel.forEach(function (m) {
			var kda = m[M.nat] !== 1, mins = (m[M.dur] || 0) / 60;
			if (kda) {
				put("k", m[M.k], m, more);
				put("a", m[M.a], m, more);
				if (!m[M.nat]) put("lh", m[M.lh], m, more);
			}
			put("nw", m[M.nw], m, more);
			if (mins >= 15 && m[M.nw]) put("spm", Math.round(m[M.nw] / mins), m, more);
			put("dur", m[M.dur], m, more);
			if (m[M.win] && mins >= 12 && !m[M.left]) put("fw", m[M.dur], m, function (v, o) { return v < o; });
			if (m[M.mode] === 4 && !m[M.nat] && typeof m[M.delta] === "number" && m[M.delta] > 0) put("rp", m[M.delta], m, more);
		});
		// streaks, oldest first
		var cur = null, ws = null, ls = null;
		sel.slice().reverse().forEach(function (m) {
			var w = m[M.win] ? 1 : 0;
			if (!cur || cur.w !== w) cur = { w: w, n: 0, first: m[M.t] };
			cur.n++;
			cur.last = m;
			var top = w ? ws : ls;
			if (!top || cur.n > top.n) { var c = { w: w, n: cur.n, first: cur.first, last: m }; if (w) ws = c; else ls = c; }
		});
		var out = Object.keys(best).map(function (k) { return best[k].slice(0, 6); });
		[["ws", ws], ["ls", ls]].forEach(function (s) {
			if (s[1] && s[1].n >= 2) out.push([s[0], s[1].n, s[1].last[M.id], s[1].last[M.hero], s[1].last[M.t], s[1].first]);
		});
		return out;
	}

	// Records the match history can't give (healing and objective damage come with a match's details only): one
	// deadlock-api SQL query over all of the player's normal games with details (DuckDB syntax; ~20 s; the SQL endpoint
	// allows 2 requests a minute per IP, so its own cooldown family "sql", and kept RCX_KEEP). [[key, value, match id,
	// hero, start, win]] for heal (most healing) and obj (most objective damage); [] when there is none.
	var RCX_KEEP = 24 * HOUR;
	function recordsSql(acc, hero) {
		acc = String(acc);
		hero = Math.max(0, Math.floor(Number(hero) || 0));
		if (!/^\d+$/.test(acc)) return Promise.reject("account");
		return cached("dlr_pv_rcx_" + acc + "_" + hero, RCX_KEEP, function () {
			var q = "SELECT arg_max(match_id, h) AS hm, max(h) AS hv, arg_max(hero_id, h) AS hh, arg_max(epoch(start_time), h) AS ht, " +
				"arg_max(won, h) AS hw, arg_max(match_id, o) AS om, max(o) AS ov, arg_max(hero_id, o) AS oh, " +
				"arg_max(epoch(start_time), o) AS ot, arg_max(won, o) AS ow FROM (SELECT match_id, hero_id, start_time, won, " +
				"\"stats.player_healing\"[-1] AS h, \"stats.boss_damage\"[-1] AS o FROM match_player WHERE account_id = " + acc +
				" AND game_mode = 'Normal' AND match_mode IN ('Unranked', 'Ranked', 'NewPlayerPlacement')" + (hero ? " AND hero_id = " + hero : "") + ")";
			return DLRPage.get("/v1/sql?query=" + encodeURIComponent(q), "sql").then(function (d) {
				var r = (d || [])[0] || {}, out = [];
				if (r.hv > 0) out.push(["heal", Math.round(r.hv), r.hm || 0, r.hh || 0, Math.round(r.ht || 0), r.hw ? 1 : 0]);
				if (r.ov > 0) out.push(["obj", Math.round(r.ov), r.om || 0, r.oh || 0, Math.round(r.ot || 0), r.ow ? 1 : 0]);
				return out;
			});
		});
	}

	// rank points won / lost per hero in ranked matches (season: "all", "cur" or a season number): { hero: [points,
	// ranked games with points known] }
	function rankPoints(list, season) {
		var r = seasonRange(season), out = {};
		list.forEach(function (m) {
			if (m[M.mode] !== 4 || m[M.nat] || typeof m[M.delta] !== "number") return;
			if (r && (m[M.t] < r[0] || (r[1] && m[M.t] >= r[1]))) return;
			var e = out[m[M.hero]] || (out[m[M.hero]] = [0, 0]);
			e[0] += m[M.delta]; e[1]++;
		});
		return out;
	}

	// ---------- final builds ----------
	// match id -> the last 24 item ids, bought order, sold ones left out; kept a week. The list has the hero's ability
	// unlocks / upgrades in it too (one id per ability), which the mod leaves out (not shop items): a normal match ends
	// with 12 shop items at most, Street Brawl with more (15 or so). The builds that cut at 12 (abilities in) were
	// kept under "dlr_pv_builds"
	var BUILDS_KEY = "dlr_pv_builds2", BUILD_MAX = 24;
	// A match's [hero damage, objective damage, healing] come out of the same metadata answer as its items: the last
	// stats snapshot of the player (kept a week as "account:match" -> [..]). They are asked for once per page, and not
	// at all for a few hours when deadlock-api gave none of them in a whole answer.
	var BSTATS_KEY = "dlr_pv_bstats", BSTATS_TRY_KEY = "dlr_pv_bstats_try";
	// A match whose numbers deadlock-api did not give is asked for again after a growing pause (10 min, 1 h, 6 h, 1 day)
	// instead of switching the numbers off for everybody for 6 hours: a fresh match often has no stats snapshots yet, and
	// that must not hide the numbers of the older ones.
	var STAT_BACKOFF = [10 * MIN, HOUR, 6 * HOUR, DAYMS];
	function statDue(tr, key) {
		var e = tr[key];
		return !e || Date.now() - e[0] >= STAT_BACKOFF[Math.min(Math.max(e[1], 1), STAT_BACKOFF.length) - 1];
	}
	function finalStats(pl) {
		var st = (pl.stats || []).filter(function (x) { return x && typeof x.player_damage === "number"; });
		if (!st.length) return null;
		var l = st.reduce(function (a, b) { return (b.time_stamp_s || 0) >= (a.time_stamp_s || 0) ? b : a; });
		return [Math.round(l.player_damage || 0), Math.round(l.boss_damage || 0), Math.round(l.player_healing || 0)];
	}
	function matchStats(acc, ids) {
		var sk = (DLRPage.read(BSTATS_KEY, 7 * DAYMS) || {}).m || {}, out = {};
		ids.forEach(function (id) { var s = sk[acc + ":" + id]; if (s) out[id] = s; });
		return out;
	}
	// the builds kept for these matches (what goes to the game when the request for the rest fails)
	function cachedBuilds(acc, ids) {
		var kept = (DLRPage.read(BUILDS_KEY, 7 * DAYMS) || {}).m || {}, out = {};
		ids.forEach(function (id) { var b = kept[acc + ":" + id]; if (b && b.length) out[id] = b; });
		return out;
	}
	function builds(acc, ids) {
		var kept = (DLRPage.read(BUILDS_KEY, 7 * DAYMS) || {}).m || {}, out = {}, want = [];
		var sk = (DLRPage.read(BSTATS_KEY, 7 * DAYMS) || {}).m || {}, tr = (DLRPage.read(BSTATS_TRY_KEY, 7 * DAYMS) || {}).m || {};
		ids.forEach(function (id) {
			var key = acc + ":" + id, b = kept[key];
			// (an empty list is "deadlock-api had no items yet", not an answer: it is asked for again)
			if (b && b.length) out[id] = b;
			if (!(b && b.length) || (!sk[key] && statDue(tr, key))) want.push(id);
		});
		if (!want.length) return Promise.resolve(out);
		want = want.slice(0, 20);
		var base = "/v1/matches/metadata?match_ids=" + want.join(",") + "&include_player_items=true&include_player_info=true&include_info=false" +
			"&account_ids=" + acc + "&only_filtered_players=true";
		// deadlock-api first: with the player stats asked for; when it refuses that (400: a query it does not know), the plain
		// request, so the items never wait on the numbers. A 429 / cooldown is NOT swallowed: it goes back to the game as an
		// error (with the seconds left), which retries after the cooldown instead of marking the matches empty.
		return api(base + "&include_player_stats=true").catch(function (e) {
			return /429|cooldown/.test(String(e)) ? Promise.reject(e) : api(base);
		}).then(function (list) {
			var got = 0, seen = {};
			(list || []).forEach(function (m) {
				var pl = (m.players || []).filter(function (p) { return String(p.account_id) === String(acc); })[0];
				if (!pl) return;
				seen[m.match_id] = 1;
				var own = (pl.items || []).filter(function (it) { return it.item_id && !it.sold_time_s && it.game_time_s > 0; })
					.sort(function (a, b) { return a.game_time_s - b.game_time_s; });
				var done = {}, b = [];
				own.forEach(function (it) { if (!done[it.item_id]) { done[it.item_id] = 1; b.push(it.item_id); } });
				b = b.slice(-BUILD_MAX);
				if (b.length) { out[m.match_id] = kept[acc + ":" + m.match_id] = b; }
				var s = finalStats(pl);
				if (s) { sk[acc + ":" + m.match_id] = s; got++; }
			});
			// (every asked match that still has no numbers: asked again later, after a growing pause)
			want.forEach(function (id) {
				var key = acc + ":" + id;
				if (sk[key]) { delete tr[key]; return; }
				tr[key] = [Date.now(), Math.min(((tr[key] || [0, 0])[1] || 0) + 1, STAT_BACKOFF.length)];
			});
			var keys = Object.keys(kept);
			if (keys.length > 600) keys.slice(0, keys.length - 600).forEach(function (k) { delete kept[k]; });
			DLRPage.write(BUILDS_KEY, { m: kept });
			var sks = Object.keys(sk);
			if (sks.length > 600) sks.slice(0, sks.length - 600).forEach(function (k) { delete sk[k]; });
			if (got) DLRPage.write(BSTATS_KEY, { m: sk });
			var trs = Object.keys(tr);
			if (trs.length > 600) trs.slice(0, trs.length - 600).forEach(function (k) { delete tr[k]; });
			DLRPage.write(BSTATS_TRY_KEY, { m: tr });
			return out;
		}, function (e) {
			// transient trouble (cooldown, network): what is kept goes out, and the game hears that the rest failed
			if (Object.keys(out).length >= ids.length) return out;
			return Promise.reject(e);
		});
	}

	// ---------- most built items ----------
	// The items a player buys the most, with his win % with them (hero: one hero's games; 0 all): [[item id, games,
	// wins]], most games first, ITEM_TOP of them, items in fewer than ITEM_MIN games left out. deadlock-api's item
	// stats for the player first; when it fails, the final builds of his last ITEM_RECENT normal games (asked 20 at a
	// time like the match list's, kept a week).
	var ITEM_TOP = 12, ITEM_MIN = 3, ITEM_RECENT = 60;
	function topItems(rows) {
		return rows.filter(function (x) { return x[1] >= ITEM_MIN; }).sort(function (a, b) { return b[1] - a[1] || b[2] - a[2]; }).slice(0, ITEM_TOP);
	}
	function itemStats(acc, hero) {
		return cached("dlr_pv_is_" + acc + "_" + (hero || 0), 30 * MIN, function () {
			return api("/v1/analytics/item-stats?account_id=" + acc + "&game_mode=normal" + (hero ? "&hero_id=" + hero : "")).then(function (list) {
				var rows = (list || []).filter(function (x) { return x && x.item_id && x.matches > 0; }).map(function (x) {
					return [x.item_id, x.matches, x.wins || 0];
				});
				if (!rows.length) return Promise.reject("no item stats");
				return topItems(rows);
			}).catch(function (e) {
				if (/429|cooldown/.test(String(e))) return Promise.reject(e);
				return itemsFromBuilds(acc, hero);
			});
		});
	}
	function itemsFromBuilds(acc, hero) {
		return history(acc, false).then(function (h) {
			var sel = h.d.filter(function (m) { return counted(m) && !m[M.nat] && m[M.id] > 0 && (!hero || m[M.hero] === hero); }).slice(0, ITEM_RECENT);
			var ids = sel.map(function (m) { return m[M.id]; }), p = Promise.resolve(), got = {};
			for (var i = 0; i < ids.length; i += 20) (function (part) {
				p = p.then(function () { return builds(acc, part).then(function (b) { for (var k in b) got[k] = b[k]; }, function () { }); });
			})(ids.slice(i, i + 20));
			return p.then(function () {
				var by = {};
				sel.forEach(function (m) {
					(got[m[M.id]] || []).forEach(function (it) {
						var e = by[it] || (by[it] = [it, 0, 0]);
						e[1]++; e[2] += m[M.win];
					});
				});
				return topItems(Object.keys(by).map(function (k) { return by[k]; }));
			});
		});
	}

	// ---------- item cards ----------
	// What the shop tells of an item, for the mod's own card of it (dlr_pv.js itemCard): deadlock-api's asset list of
	// upgrades in the game's language (2 MB: kept compact in localStorage for ITEMS_MS), per item
	// [name, tier, cost, slot, sections]; a section: [innate | passive | active, its text, [[label, value], ...], cooldown]
	var ITEMS_PREFIX = "dlr_pv_items_", ITEMS_MS = 2 * DAYMS, itemsMem = {};
	function itemText(t) {
		return String(t || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
			.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\{[^}]*\}/g, "").replace(/[ \t]+/g, " ").replace(/\n\s*/g, "\n").trim();
	}
	function itemValue(p) {
		var v = String(p.value === undefined || p.value === null ? "" : p.value).trim();
		if (!v || v === String(p.disable_value) || !isFinite(Number(v)) || Number(v) === 0) return "";
		var n = Number(v), t = String(Math.round(n * 100) / 100);
		var sign = /\{s:sign\}/.test(p.prefix || "") && n > 0 ? "+" : "";
		return sign + t + String(p.postfix || "").replace(/\{[^}]*\}/g, "");
	}
	function compactItem(x) {
		var props = x.properties || {}, secs = [];
		function stats(names) {
			var out = [];
			(names || []).forEach(function (k) {
				var p = props[k];
				if (!p || !p.label || /cooldown/.test(p.css_class || "")) return;
				var v = itemValue(p);
				if (v) out.push([itemText(p.label), v]);
			});
			return out;
		}
		(x.tooltip_sections || []).forEach(function (sec) {
			var type = sec.section_type || "innate", text = [], st = [];
			(sec.section_attributes || []).forEach(function (a) {
				if (a.loc_string) text.push(itemText(a.loc_string));
				st = st.concat(stats(a.properties), stats(a.elevated_properties), stats(a.important_properties));
			});
			var seen = {};
			st = st.filter(function (q) { var k = q[0] + q[1]; if (seen[k]) return false; seen[k] = 1; return true; });
			var cd = type === "active" && props.AbilityCooldown ? itemValue(props.AbilityCooldown) : "";
			if (text.length || st.length) secs.push([type, text.join("\n"), st, cd]);
		});
		// (no sections: the description alone)
		if (!secs.length) {
			var d = x.description && (x.description.desc || x.description.passive || x.description.active);
			if (d) secs.push(["innate", itemText(d), [], ""]);
		}
		return [itemText(x.name), x.item_tier || 0, x.cost || 0, x.item_slot_type || "", secs];
	}
	function itemTable(lang) {
		if (itemsMem[lang]) return Promise.resolve(itemsMem[lang]);
		var kept = DLRPage.read(ITEMS_PREFIX + lang, ITEMS_MS);
		if (kept && kept.d) return Promise.resolve(itemsMem[lang] = kept.d);
		return api("/v1/assets/items/by-type/upgrade?language=" + lang).then(function (list) {
			var d = {};
			(list || []).forEach(function (x) {
				if (x && x.id && x.item_slot_type && x.item_tier) d[x.id] = compactItem(x);
			});
			itemsMem[lang] = d;
			DLRPage.write(ITEMS_PREFIX + lang, { d: d });
			return d;
		});
	}
	// the cards of these items ({ id: card }); another language than English that fails: the English ones
	function itemCards(lang, ids) {
		lang = /^[a-z]{2,20}$/.test(lang || "") ? lang : "english";
		function pick(d) {
			var out = {};
			ids.forEach(function (id) { if (d[id]) out[id] = d[id]; });
			return out;
		}
		return itemTable(lang).then(pick, function (e) {
			return lang === "english" ? Promise.reject(e) : itemTable("english").then(pick);
		});
	}

	// ---------- per-hero stats ----------

	function seasonRange(which) {
		if (!which || which === "all") return null;
		var list = DLRPage.seasons(), s = which === "cur" ? DLRPage.seasonAt(Date.now() / 1000) : list.filter(function (x) { return String(x.n) === String(which); })[0];
		return s ? [s.start, s.end || 0] : null;
	}
	function rangeQuery(r) {
		return r ? "&min_unix_timestamp=" + r[0] + (r[1] ? "&max_unix_timestamp=" + r[1] : "") : "";
	}

	function cached(key, ttl, load) {
		var c = DLRPage.read(key, ttl);
		if (c) return Promise.resolve(c.d);
		return load().then(function (d) {
			DLRPage.write(key, { d: d });
			return d;
		}, function (e) {
			var old = DLRPage.read(key);
			return old ? old.d : Promise.reject(e);
		});
	}

	// rows: [hero, games, wins, k, d, a, souls a game, hero damage a game, seconds played, last played, accuracy,
	// headshot rate, total hero damage, total objective damage, total souls, last hits, denies]
	function heroStats(acc, season, mode) {
		var q = rangeQuery(seasonRange(season)) + (mode ? "&match_mode=" + mode : "");
		return cached("dlr_pv_hs_" + acc + "_" + season + "_" + mode, 10 * MIN, function () {
			return api("/v1/players/hero-stats?account_ids=" + acc + "&game_mode=normal" + q).then(function (list) {
				return (list || []).filter(function (x) { return x.matches_played > 0; }).map(function (x) {
					var mins = (x.time_played || 0) / 60, per = mins / x.matches_played;
					return [x.hero_id, x.matches_played, x.wins || 0, x.kills || 0, x.deaths || 0, x.assists || 0,
						Math.round((x.networth_per_min || 0) * per), Math.round((x.damage_per_min || 0) * per), x.time_played || 0, x.last_played || 0,
						typeof x.accuracy === "number" ? Math.round(x.accuracy * 1e4) / 1e4 : null,
						typeof x.crit_shot_rate === "number" ? Math.round(x.crit_shot_rate * 1e4) / 1e4 : null,
						x.total_player_damage || 0, x.total_boss_damage || 0, Math.round((x.networth_per_min || 0) * mins),
						Math.round((x.last_hits_per_min || 0) * mins), Math.round((x.denies_per_match || 0) * x.matches_played)];
				}).sort(function (a, b) { return b[1] - a[1]; });
			});
		});
	}

	// ---------- you vs your rank (showcase tab) ----------
	// The player's per-match averages next to the average player in matches of his rank (the whole tier: matches whose
	// average badge is tier*10+1 .. tier*10+6; tier 0: every normal match), both over the last VR_DAYS days (the player's
	// side all time when he has fewer than VR_MIN matches in them). deadlock-api's analytics, which only count matches
	// with full details, so the player's match count here is lower than elsewhere. The rank side is the same for every
	// player of that tier and is kept VR_KEEP (those queries read a lot of deadlock-api's data: its rate limit).
	// vsRank -> { b: tier, all: 1 when the player's side is all time, y / r: [matches, length s, kills, deaths, assists,
	// souls, last hits, denies, hero damage, damage taken, damage mitigated, healing, self healing, accuracy, crit rate,
	// buffs a minute, souls from lane creeps, jungle, kills and assists, objectives, other] (y: null when deadlock-api
	// has no such match of his) }; vsRankHeroes -> [[hero, your games, wins, k, d, a, souls, hero damage, their games,
	// wins, k, d, a, souls, hero damage]] (k .. hero damage a game; your VR_HEROES most played heroes in that time) as rows,
	// and rank: { hero: [their games, wins, k, d, a, souls, hero damage] } for every hero
	var VR_DAYS = 60, VR_MIN = 10, VR_KEEP = 12 * HOUR, VR_HEROES = 6;
	function vrSince() {
		return Math.floor(Date.now() / DAYMS) * 86400 - VR_DAYS * 86400;
	}
	function vrBadges(tier) {
		return tier > 0 ? "&min_average_badge=" + (tier * 10 + 1) + "&max_average_badge=" + (tier * 10 + 6) : "";
	}
	function vrRow(list) {
		var g = (list || [])[0];
		if (!g || !g.total_matches) return null;
		function v(k) { return typeof g[k] === "number" && isFinite(g[k]) ? g[k] : 0; }
		function r3(x) { return Math.round(x * 1000) / 1000; }
		return [g.total_matches, v("avg_duration_s"), v("avg_kills"), v("avg_deaths"), v("avg_assists"), v("avg_net_worth"), v("avg_last_hits"),
			v("avg_denies"), v("avg_player_damage"), v("avg_player_damage_taken"), v("avg_damage_mitigated"), v("avg_player_healing"),
			v("avg_self_healing"), v("avg_accuracy"), v("avg_crit_rate"), v("avg_permanent_buffs_per_min"),
			v("avg_gold_lane_creep") + v("avg_gold_lane_creep_orbs"),
			v("avg_gold_neutral_creep") + v("avg_gold_neutral_creep_orbs"),
			v("avg_gold_player") + v("avg_gold_player_orbs") + v("avg_gold_assists"),
			v("avg_gold_boss") + v("avg_gold_boss_orb") + v("avg_gold_team_bonus"),
			v("avg_gold_treasure") + v("avg_gold_breakable") + v("avg_gold_ability_assassinate") + v("avg_gold_item_goose_egg") +
				v("avg_gold_item_trophy_collector") + v("avg_gold_item_cultist_sacrifice")].map(r3);
	}
	// the player's side: the last VR_DAYS days, or all time with too few matches in them ([row, all])
	function vrMine(acc) {
		var since = vrSince();
		return cached("dlr_pv_vry_" + acc, 30 * MIN, function () {
			return api("/v1/analytics/game-stats?game_mode=normal&account_ids=" + acc + "&min_unix_timestamp=" + since).then(function (d) {
				var y = vrRow(d);
				if (y && y[0] >= VR_MIN) return [y, 0];
				return api("/v1/analytics/game-stats?game_mode=normal&account_ids=" + acc).then(function (d2) { return [vrRow(d2), 1]; });
			});
		});
	}
	// (build 134, un: "vs all players": the other side is every unranked match (match_mode=unranked, no badge filter);
	// the player's side stays as for vs rank)
	function vrMode(tier, un) {
		return un ? "&match_mode=unranked" : vrBadges(tier);
	}
	function vsRank(acc, tier, un) {
		tier = un ? 0 : Math.max(0, Math.min(11, Math.floor(Number(tier) || 0)));
		var since = vrSince();
		var rank = cached("dlr_pv_vrr_" + (un ? "u" : tier), VR_KEEP, function () {
			return api("/v1/analytics/game-stats?game_mode=normal&min_unix_timestamp=" + since + vrMode(tier, un)).then(vrRow);
		});
		return Promise.all([vrMine(acc), rank]).then(function (x) {
			return { b: tier, u: un ? 1 : 0, all: x[0][1], y: x[0][0], r: x[1] };
		});
	}
	function vsRankHeroes(acc, tier, all, un) {
		tier = un ? 0 : Math.max(0, Math.min(11, Math.floor(Number(tier) || 0)));
		var since = vrSince();
		var mine = cached("dlr_pv_vrhy_" + acc + "_" + (all ? 1 : 0), 30 * MIN, function () {
			return api("/v1/players/hero-stats?account_ids=" + acc + "&game_mode=normal" + (all ? "" : "&min_unix_timestamp=" + since));
		});
		var rank = cached("dlr_pv_vrhr_" + (un ? "u" : tier), VR_KEEP, function () {
			return api("/v1/analytics/hero-stats?game_mode=normal&min_unix_timestamp=" + since + vrMode(tier, un)).then(function (list) {
				var out = {};
				(list || []).forEach(function (h) {
					var n = h.matches || 0;
					if (n) out[h.hero_id] = [n, h.wins || 0, (h.total_kills || 0) / n, (h.total_deaths || 0) / n, (h.total_assists || 0) / n,
						(h.total_net_worth || 0) / n, (h.total_player_damage || 0) / n];
				});
				return out;
			});
		});
		function r1(x) { return Math.round(x * 10) / 10; }
		return Promise.all([mine, rank]).then(function (x) {
			// (rank: every hero's [games, wins, k, d, a, souls, hero damage] (a game) for the Vanilla view, whose heroes are
			// the game's most played ones)
			var rk = {};
			Object.keys(x[1] || {}).forEach(function (h) { var o = x[1][h]; rk[h] = [o[0], o[1], r1(o[2]), r1(o[3]), r1(o[4]), Math.round(o[5]), Math.round(o[6])]; });
			return { rank: rk, rows: (x[0] || []).filter(function (h) { return h.matches_played > 0; }).sort(function (a, b) { return b.matches_played - a.matches_played; })
				.slice(0, VR_HEROES).map(function (h) {
					var n = h.matches_played, per = (h.time_played || 0) / 60 / n, o = x[1][h.hero_id] || [0, 0, 0, 0, 0, 0, 0];
					return [h.hero_id, n, h.wins || 0, r1((h.kills || 0) / n), r1((h.deaths || 0) / n), r1((h.assists || 0) / n),
						Math.round((h.networth_per_min || 0) * per), Math.round((h.damage_per_min || 0) * per),
						o[0], o[1], r1(o[2]), r1(o[3]), r1(o[4]), Math.round(o[5]), Math.round(o[6])];
				}) };
		});
	}

	// all-time totals (or one hero's) for the stats tab: { t: [games, wins, k, d, a, objective dmg, hero dmg, souls,
	// last hits, denies, seconds played], acc: [value, percentile], hs: [value, percentile], h: [[hero, games]] }
	// (1.65, user 2026-12-09: hero-stats lags the match history (fewer games), so with the history's (deadlock-api's rows
	// only, list) normal games more than hero-stats', games / wins / K/D/A / souls / last hits / denies / seconds come
	// from those games; damage stays hero-stats' (the history has none): hn = [its games, its seconds], so per match / per
	// minute damage divide by hero-stats' own games and time)
	function stats(acc, hero, list) {
		return heroStats(acc, "all", "").then(function (rows) {
			var sel = hero ? rows.filter(function (x) { return x[0] === hero; }) : rows, t = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
			var shoot = [0, 0, 0];
			sel.forEach(function (x) {
				t[0] += x[1]; t[1] += x[2]; t[2] += x[3]; t[3] += x[4]; t[4] += x[5]; t[5] += x[13]; t[6] += x[12]; t[7] += x[14]; t[8] += x[15]; t[9] += x[16]; t[10] += x[8];
				if (typeof x[10] === "number" && typeof x[11] === "number") { shoot[0] += x[1]; shoot[1] += x[10] * x[1]; shoot[2] += x[11] * x[1]; }
			});
			var mh = (list || []).filter(function (m) { return !m[M.nat] && counted(m) && (!hero || m[M.hero] === hero); }), hn = null;
			if (mh.length > t[0]) {
				hn = [t[0], t[10]];
				[0, 1, 2, 3, 4, 7, 8, 9, 10].forEach(function (i) { t[i] = 0; });
				mh.forEach(function (m) {
					t[0]++; t[1] += m[M.win] ? 1 : 0; t[2] += m[M.k] || 0; t[3] += m[M.d] || 0; t[4] += m[M.a] || 0;
					t[7] += m[M.nw] || 0; t[8] += m[M.lh] || 0; t[9] += m[M.dn] || 0; t[10] += m[M.dur] || 0;
				});
			}
			var kept = !hero && typeof stored === "function" ? stored(acc) : null, p = kept && kept.p;
			var out = { t: t, h: rows.map(function (x) { return [x[0], x[1]]; }) };
			if (hn) out.hn = hn;
			out.acc = p && p.acc ? p.acc : shoot[0] ? [Math.round(shoot[1] / shoot[0] * 1e4) / 1e4, null] : null;
			out.hs = p && p.hs ? p.hs : shoot[0] ? [Math.round(shoot[2] / shoot[0] * 1e4) / 1e4, null] : null;
			return out;
		});
	}

	// The death model for the Vanilla Stats KDA (the game shows no deaths): per hero, from deadlock-api's history,
	// deaths and games and seconds split by win / loss, then the game's own matches deadlock-api lacks (M.nat). Those with
	// the K/D/A the mod read from their scoreboard (withKda: M.nat 2; build 151) count with their real deaths; the rest
	// (M.nat 1) get theirs estimated from that hero's deaths a minute in wins (or in losses), shrunk towards the
	// player's all-hero rate by DM_PRIOR games (the real game-only ones help that rate). { h: { hero: [win deaths, win
	// games, loss deaths, loss games, win secs, loss secs, nat games, nat wins, nat est. deaths ×10, kills + assists of
	// the deadlock-api games, known nat win games, known nat win deaths, known nat loss games, known nat loss deaths] },
	// a: [the same, all heroes], c: [hero-stats games (-1 without hs), history normal games, history bot games] }
	// (1.87: the games the game's per-hero Played counts, played(): ranked / unranked / placement / Street Brawl and Not
	// Scored Street Brawl (list from withNatives with ns), no bots, no low priority; up to 1.86 counted() only). The game side takes its base from here whenever the history has the hero's games (dlr_pv.js
	// estBase, build 151): hero-stats has no mode filter beyond game_mode=normal (bots *unverified*).
	var DM_PRIOR = 10;
	function deathModel(list, hs) {
		var by = {}, all = z14(), nat = [], bots = 0, norm = 0, tr = {}, ta = [0, 0, 0, 0, 0, 0], trS = {}, taS = [0, 0, 0, 0, 0, 0];
		function z14() { return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; }
		function row(h) { return by[h] || (by[h] = z14()); }
		// (1.87, user 2026-12-10: fewer deaths in Street Brawl: its games learn their own rates (trS / taS) and add to
		// [14]-[17] (Street Brawl games with real deaths: win deaths, win games, loss deaths, loss games), which dlr_pv
		// estDeaths takes out of the normal rates)
		function isSb(m) { return modeCode(m) === 9; }
		function sbAdd(m) {
			if (!isSb(m)) return;
			var o = m[M.win] ? 14 : 16;
			[row(m[M.hero]), all].forEach(function (x) { x[o] += m[M.d]; x[o + 1]++; });
		}
		// (deaths and seconds of every real normal game, deadlock-api's and the known game-only ones: the rates' base)
		function learn(m) {
			var T = isSb(m) ? trS : tr, o = m[M.win] ? 0 : 2, t = T[m[M.hero]] || (T[m[M.hero]] = [0, 0, 0, 0, 0, 0]);
			[t, isSb(m) ? taS : ta].forEach(function (x) { x[o] += m[M.d]; x[o + 1]++; x[4 + o / 2] += m[M.dur] || 0; });
			sbAdd(m);
		}
		(list || []).forEach(function (m) {
			if (!m[M.nat] && m[M.gmode] === 1 && m[M.mode] === 3) bots++;
			// (1.87, user 2026-12-10: the games Played counts (played: Street Brawl and Not Scored Street Brawl too, no low
			// priority); up to 1.86 counted only, so every Street Brawl game was an estimate with no row to load)
			if (!played(m)) return;
			if (m[M.nat] === 2 && typeof m[M.d] === "number") {
				var r2 = row(m[M.hero]), o2 = m[M.win] ? 10 : 12;
				[r2, all].forEach(function (x) { x[o2]++; x[o2 + 1] += m[M.d]; });
				return learn(m);
			}
			if (m[M.nat]) return nat.push(m);
			if (typeof m[M.d] !== "number") return;
			norm++;
			var o = m[M.win] ? 0 : 2, r = row(m[M.hero]);
			r[o] += m[M.d]; r[o + 1]++; r[4 + o / 2] += m[M.dur] || 0;
			all[o] += m[M.d]; all[o + 1]++; all[4 + o / 2] += m[M.dur] || 0;
			var ka = (m[M.k] || 0) + (m[M.a] || 0);
			r[9] += ka; all[9] += ka;
			learn(m);
		});
		// deaths a second in wins (o 0) or losses (o 2): the hero's, shrunk towards the all-hero rate
		// (1.87: sb: from Street Brawl games (the hero's, shrunk towards the player's Street Brawl rate); none known: the normal rate)
		function rate(h, o, sb) {
			var T = tr, A = ta;
			if (sb && taS[o + 1] > 0) { T = trS; A = taS; }
			var r = T[h] || [0, 0, 0, 0, 0, 0], as = A[4 + o / 2], ar = as > 0 ? A[o] / as : 0, ag = A[o + 1] ? as / A[o + 1] : 0;
			return (r[o] + DM_PRIOR * ag * ar) / Math.max(1, r[4 + o / 2] + DM_PRIOR * ag);
		}
		nat.forEach(function (m) {
			var sb = isSb(m) && taS[(m[M.win] ? 0 : 2) + 1] > 0, T = sb ? trS : tr, A = sb ? taS : ta;
			var r = row(m[M.hero]), t = T[m[M.hero]] || [0, 0, 0, 0, 0, 0], o = m[M.win] ? 0 : 2;
			var dur = m[M.dur] || (t[o + 1] ? t[4 + o / 2] / t[o + 1] : A[o + 1] ? A[4 + o / 2] / A[o + 1] : 0);
			var e = rate(m[M.hero], o, sb) * dur;
			r[6]++; r[7] += m[M.win] ? 1 : 0; r[8] += e;
			all[6]++; all[7] += m[M.win] ? 1 : 0; all[8] += e;
		});
		function fin(r) { return r.slice(0, 8).concat([Math.round(r[8] * 10)], r.slice(9)); }
		var h = {}, hsg = 0;
		Object.keys(by).forEach(function (k) { h[k] = fin(by[k]); });
		(hs || []).forEach(function (x) { hsg += (x && x[1]) || 0; });
		return { h: h, a: fin(all), c: [hs ? hsg : -1, norm, bots] };
	}

	// ---------- teammates / opponents ----------

	// Steam names (and friends) of players: asked STEAM_CHUNK at a time (each answer carries every one's friends: one
	// for 60 players is ~0.5 MB, which a slow or cut line may never get whole), names kept (NAMES_KEY, NAMES_MAX, the
	// newest) so a failed answer still has the ones known before
	var STEAM_CHUNK = 15, NAMES_KEY = "dlr_pv_names", NAMES_MAX = 3000;
	function steamProfiles(accs) {
		if (!accs.length) return Promise.resolve({});
		var known = (DLRPage.read(NAMES_KEY, 365 * DAYMS) || {}).m || {}, parts = [];
		for (var i = 0; i < accs.length; i += STEAM_CHUNK) parts.push(accs.slice(i, i + STEAM_CHUNK));
		return Promise.all(parts.map(function (ids) {
			return api("/v1/players/steam?account_ids=" + ids.join(",")).then(function (list) { return list || []; }, function () { return []; });
		})).then(function (lists) {
			var by = {}, got = 0;
			lists.forEach(function (list) {
				list.forEach(function (p) {
					by[p.account_id] = { n: p.personaname || "", f: (p.friends || []).map(function (x) { return x.account_id; }) };
					if (p.personaname) { known[p.account_id] = [p.personaname, Date.now()]; got++; }
				});
			});
			accs.forEach(function (a) { if (!by[a] && known[a]) by[a] = { n: known[a][0], f: [], old: 1 }; });
			if (got) {
				var keys = Object.keys(known);
				if (keys.length > NAMES_MAX) keys.sort(function (a, b) { return known[a][1] - known[b][1]; }).slice(0, keys.length - NAMES_MAX).forEach(function (k) { delete known[k]; });
				DLRPage.write(NAMES_KEY, { m: known });
			}
			return by;
		});
	}

	// { r: [[account, name, games, wins, last played together, friend, badge (tier * 10 + subrank, 0 none, -1 unknown),
	// badge from an earlier season, my kills, deaths, assists in those games, those games found in my history, my most
	// played hero in them, the last 5 of them newest first ("W" / "L"), my win % in them minus my usual win % (points,
	// null when unknown; side "with": my party games, as Duo Score; side "vs": all my games), Duo Score (side "with",
	// DUO_MIN games or more; else null), how many of those games have kills / deaths / assists (not the game's own rows)]], s: [party games, party wins, solo games, solo wins, party k, d, a, solo k, d, a, party / solo games with
	// k, d, a] (side "with") , b: [name, games, wins]
	// best duo }
	// build 160 (user 2026-12-09): game-only matches (deadlock-api lacks them) whose scoreboard the mod read with the
	// players' teams (sb: the bridge's kept scoreboards, p[acc][9] = team 1 / 2) count on the Teammates tab: for each
	// listed mate on the profile's team (games, wins, K/D/A, duo score) and in "In a party" when one was there, else
	// "Solo". The match's result and mode come from the game's own row (withNatives), joined by id or else by start
	// (3 min) and length (3 s). Returns [[match row with the read K/D/A (M.nat 2, id = the match id), [mate ids],
	// [enemy ids]]]; out.left = the game's own counted rows with no such scoreboard (Vanilla's "not counted yet")
	// (1.80, user 2026-12-09) game-only matches the game can't load (its "Failed to download the match metadata file"):
	// { "i<match id>": 1 }, set by the bridge from what the mod saw (dlr_postgame errLog). Not "not loaded" any more
	// (the Vanilla lines), their rows say so ([13] 3); they still count everywhere, with estimates
	var NL = {};
	function setNl(o) { NL = o || {}; }
	function isNl(m) { return m[M.id] > 0 && !!NL["i" + m[M.id]]; }
	function sbGames(acc, mh, sb) {
		var out = [], apiIds = {}, byId = {}, noId = [], used = {};
		out.left = [];
		if (!sb) return out;
		mh.forEach(function (m) { if (m[M.id] > 0 && !m[M.nat]) apiIds[m[M.id]] = 1; });
		withNatives(acc, mh).forEach(function (m) {
			if (m[M.nat] !== 1) return;
			if (m[M.id] > 0) byId[m[M.id]] = m; else noId.push(m);
		});
		Object.keys(sb).forEach(function (id) {
			var e = sb[id], me = e && e.p && e.p[acc];
			if (!/^\d+$/.test(id) || apiIds[id] || !Array.isArray(me) || !me[9]) return;
			var m = byId[id];
			if (!m && e.st > 15e8 && e.dur > 0) {
				var bi = -1, bs = 1e9;
				noId.forEach(function (n, i) {
					if (!n || Math.abs(n[M.t] - e.st) > 180 || Math.abs(n[M.dur] - e.dur) > 3) return;
					var sc = Math.abs(n[M.t] - e.st) / 60 + Math.abs(n[M.dur] - e.dur);
					if (sc < bs) { bs = sc; bi = i; }
				});
				if (bi >= 0) { m = noId[bi]; noId[bi] = null; }
			}
			if (!m) return;
			used[m[M.id] > 0 ? "i" + m[M.id] : "t" + m[M.t]] = 1;
			var c = m.slice();
			c[M.id] = Number(id); c[M.k] = Number(me[0]) || 0; c[M.d] = Number(me[1]) || 0; c[M.a] = Number(me[2]) || 0; c[M.nat] = 2;
			var mt = [], en = [];
			Object.keys(e.p).forEach(function (a) {
				var p = e.p[a];
				if (a === String(acc) || !Array.isArray(p) || !p[9]) return;
				(p[9] === me[9] ? mt : en).push(Number(a));
			});
			out.push([c, mt, en]);
		});
		Object.keys(byId).forEach(function (id) { used["i" + id] || out.left.push(byId[id]); });
		noId.forEach(function (n) { n && !used["t" + n[M.t]] && out.left.push(n); });
		// (out.all: every game-only row, bots / Street Brawl / lobbies too, for the line's "not ranked or unranked")
		out.all = out.left.slice();
		out.cant = out.left.filter(function (m) { return counted(m) && isNl(m); });
		out.left = out.left.filter(function (m) { return counted(m) && !isNl(m); });
		return out;
	}

	// (1.64, user 2026-12-09: the Matches tab's Vanilla line) [loaded, not loaded] game-only matches under the tab's
	// other filters (f: hero, mode, res, season, day). van 2 "To load for Teammates": as Teammates counts them (counted
	// modes; loaded = scoreboard kept with teams, sbGames). van 1 "Vanilla only": every game-only row; loaded = its K/D/A
	// is known (withKda, M.nat 2), not loaded = the rows the list shows (M.nat 1)
	function vanCounts(acc, mh, sb, kda, f) {
		var fx = { hero: f.hero, mode: f.mode, res: f.res, season: f.season, day: f.day };
		if (f.van === 2) {
			var sg = sbGames(acc, mh, sb), cn = sg.cant ? matches(sg.cant, fx).length : 0, r2 = [matches(sg.map(function (x) { return x[0]; }).filter(counted), fx).length, matches(sg.left, fx).length];
			// ([2]: can't be loaded, 1.80; only when any)
			return cn ? r2.concat([cn]) : r2;
		}
		// (1.87, user 2026-12-10: Not Scored Street Brawl rows count too (Played counts them, so their deaths are in the
		// estimate and loading them makes it real); other Not Scored rows don't (which ones Played counts is open))
		var dv = matches(withKda(withNatives(acc, mh, 1), kda), fx).filter(function (m) { return !m[M.ns] || modeCode(m) === 9; }),
			c1 = dv.filter(function (m) { return m[M.nat] === 1 && isNl(m); }).length,
			r1 = [dv.filter(function (m) { return m[M.nat] === 2; }).length, dv.filter(function (m) { return m[M.nat] === 1 && !isNl(m); }).length];
		return c1 ? r1.concat([c1]) : r1;
	}
	// (1.72, user 2026-12-09) the rows "Vanilla only (Ranked + Unranked)" shows as not loaded (sbGames left: no kept
	// scoreboard with the teams, also ones whose K/D/A is known from an older scoreboard): { "i<id>" / "t<start>": 1 }
	function needTeams(acc, mh, sb) {
		var o = {};
		var sg = sbGames(acc, mh, sb);
		sg.left.forEach(function (m) { o[m[M.id] > 0 ? "i" + m[M.id] : "t" + m[M.t]] = 1; });
		// (1.80: can't be loaded: 3)
		(sg.cant || []).forEach(function (m) { o["i" + m[M.id]] = 3; });
		return o;
	}
	// 1.60 rebuild (user 2026-12-09): a game-only match's K/D/A estimated (the game's own rows have none): that hero's
	// kills, deaths, assists a second in wins (or in losses), shrunk towards the all-hero rate by DM_PRIOR games, times
	// its length (or the usual length). Rates from every counted game with real K/D/A in list. -> function(m) -> [k, d, a]
	function kdaRates(list) {
		var tr = {}, ta = z10();
		function z10() { return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; }
		(list || []).forEach(function (m) {
			if (!counted(m) || m[M.nat] === 1 || typeof m[M.d] !== "number" || !(m[M.dur] > 0)) return;
			var o = m[M.win] ? 0 : 5, h = tr[m[M.hero]] || (tr[m[M.hero]] = z10());
			[h, ta].forEach(function (x) { x[o] += m[M.k] || 0; x[o + 1] += m[M.d]; x[o + 2] += m[M.a] || 0; x[o + 3] += m[M.dur]; x[o + 4]++; });
		});
		return function (m) {
			var o = m[M.win] ? 0 : 5, r = tr[m[M.hero]] || z10(), ag = ta[o + 4] ? ta[o + 3] / ta[o + 4] : 0;
			var dur = m[M.dur] > 0 ? m[M.dur] : r[o + 4] ? r[o + 3] / r[o + 4] : ag;
			return [0, 1, 2].map(function (i) {
				var ar = ta[o + 3] > 0 ? ta[o + i] / ta[o + 3] : 0;
				return (r[o + i] + DM_PRIOR * ag * ar) / Math.max(1, r[o + 3] + DM_PRIOR * ag) * dur;
			});
		};
	}
	// PROBE (1.60 rebuild 7): Teammates' cards vs the header, by where each row comes from and its mode (modeCode)
	function mtParts(acc, apiRows, sbx, r0, cards) {
		var NM = { 4: "ranked", 1: "unranked", 8: "placement", 10: "lowpri", 3: "bots", 2: "lobby", 9: "brawl", 7: "labs", 0: "other" };
		function inR(m) { return !(r0 && (m[M.t] < r0[0] || (r0[1] && m[M.t] >= r0[1]))); }
		function by(list) {
			var o = {}, n = 0, c = 0;
			list.forEach(function (m) {
				if (!inR(m)) return;
				var k = NM[modeCode(m)] || "other";
				if (!modeCode(m)) k += "(" + m[M.mode] + "/" + m[M.gmode] + ")";
				o[k] = (o[k] || 0) + 1; n++; counted(m) && c++;
			});
			return n + " rows, " + c + " counted {" + Object.keys(o).map(function (k) { return k + " " + o[k]; }).join(", ") + "}";
		}
		var api = (apiRows || []).filter(function (m) { return !m[M.nat]; });
		var hdr = withNatives(acc, apiRows || []), gameOnly = hdr.filter(function (m) { return m[M.nat] === 1; });
		return "cards " + cards + ", header-style " + hdr.filter(function (m) { return counted(m) && inR(m); }).length +
			" | api: " + by(api) + " | game-only: " + by(gameOnly) + " | read with teams " + sbx.filter(function (z) { return counted(z[0]) && inR(z[0]); }).length +
			", not yet " + sbx.left.filter(inR).length + ", range " + (r0 ? r0[0] + "-" + (r0[1] || "now") : "all");
	}
	function mates(acc, side, season, sb) {
		// (build 160: the key carries how many kept scoreboards have this player's team, so a new one shows at once)
		var nsb = 0;
		Object.keys(sb || {}).forEach(function (id) { var p = sb[id] && sb[id].p && sb[id].p[acc]; if (Array.isArray(p) && p[9]) nsb++; });
		// (Teammates' API / Vanilla box: sb only with Vanilla; null = deadlock-api's matches alone)
		var key = "dlr_pv_mt16_" + acc + "_" + side + "_" + season + "_" + (sb ? "v" + nsb : "a");
		return cached(key, 15 * MIN, function () { return loadMates(acc, side, season, sb); }).then(function (d) {
			// (names missing: the next look asks again rather than keep account numbers for a quarter of an hour)
			if (d && d.miss) try { localStorage.setItem(key, JSON.stringify({ d: d, at: Date.now() - 14 * MIN })); } catch (x) { }
			return d;
		});
	}

	function loadMates(acc, side, season, sb) {
		var q = rangeQuery(seasonRange(season)) + "&min_matches_played=2";
		// deadlock-api's party flag is missing for some accounts' matches (same_party=true answers [] for them, while the
		// same query for a friend lists them): then the plain same-team list is used, and only the Steam friends of this
		// player, or the ones met at least FALLBACK_MIN times, are kept as the people he plays with (est)
		var est = 0, FALLBACK_MIN = 5;
		function rowsOf(list) {
			return (list || []).map(function (x) { return [side === "with" ? x.mate_id : x.enemy_id, x.matches_played, x.wins || 0, x.matches || []]; })
				.sort(function (a, b) { return b[1] - a[1]; });
		}
		// (1.75: deadlock-api's list is kept under a key of its own, without the kept-scoreboard count: a newly saved
		// scoreboard only redoes the merge below, and a failed ask (429 hold, network) falls back to the kept list.
		// Before, each new scoreboard made a new key, so a failure had nothing to fall back to: "Could not load")
		var load = cached("dlr_pv_mtl1_" + acc + "_" + side + "_" + season, 15 * MIN, function () {
			var req = side === "with" ? api("/v1/players/" + acc + "/mate-stats?same_party=true" + q) : api("/v1/players/" + acc + "/enemy-stats?" + q.slice(1));
			return req.then(function (list) {
				var rows = rowsOf(list);
				if (side !== "with" || rows.length) return { r: rows.slice(0, 60), est: 0 };
				return api("/v1/players/" + acc + "/mate-stats?" + q.slice(1)).then(function (all) {
					return { r: rowsOf(all).slice(0, 60), est: 1 };
				});
			});
		}).then(function (c) {
			est = c.est;
			// (copies: the merge below replaces rows, never edits the kept ones)
			return c.r.map(function (x) { return [x[0], x[1], x[2], (x[3] || []).slice()]; });
		});
		return Promise.all([load, history(acc, false).catch(function () { return { d: [] }; })]).then(function (r) {
			var list = r[0], mh = r[1].d, startOf = {}, byId = {};
			// (build 160: the game-only matches with a read scoreboard and teams join the history here)
			var sbx = sbGames(acc, mh, sb);
			if (sbx.length) mh = mh.concat(sbx.map(function (z) { return z[0]; })).sort(function (a, b) { return b[M.t] - a[M.t]; });
			mh.forEach(function (m) { startOf[m[M.id]] = m[M.t]; byId[m[M.id]] = m; });
			// (my overall win % over the same time range, for the "with / against them" difference)
			var r1 = seasonRange(season), all = [0, 0, 0, 0, 0];
			// (Vanilla: [game-only matches counted, game-only matches without a scoreboard with teams] in the range)
			var inR1 = function (m) { return !(r1 && (m[M.t] < r1[0] || (r1[1] && m[M.t] >= r1[1]))); };
			// [2]: game-only matches not counted at all (bots, Street Brawl, lobbies...), [3]: the game's rows kept here
			var vn = sb ? [sbx.filter(function (z) { return counted(z[0]) && inR1(z[0]); }).length, sbx.left.filter(inR1).length,
				(sbx.all || []).filter(function (m) { return !counted(m) && inR1(m); }).length, natives(acc).length] : null;
			mh.forEach(function (m) {
				if (!counted(m) || (r1 && (m[M.t] < r1[0] || (r1[1] && m[M.t] >= r1[1])))) return;
				all[0]++; all[1] += m[M.win];
				if (m[M.nat] !== 1) { all[2] += m[M.k] || 0; all[3] += m[M.d] || 0; all[4] += m[M.a] || 0; }
			});
			var ranks = list.length ? api("/v1/players/rank?account_ids=" + list.map(function (x) { return x[0]; }).join(",")).then(function (rl) {
				// (build 137: an answer without the newest match's rank data keeps the last known badge, bridge.html rankFix)
				return typeof rankFix === "function" ? rankFix(rl) : rl;
			}).then(function (rl) {
				var out = {}, start = DLRPage.seasonAt(Date.now() / 1000).start;
				(rl || []).forEach(function (x) {
					var b = typeof x.badge === "number" ? x.badge : 0, t = x.last_match && x.last_match.start_time;
					out[x.account_id] = [b, x.pending ? (x.keptOld ? 1 : 0) : b > 0 && t && start && t < start ? 1 : 0];
				});
				return out;
			}, function () { return {}; }) : Promise.resolve({});
			return Promise.all([steamProfiles([Number(acc)].concat(list.map(function (x) { return x[0]; }))), ranks]).then(function (rr) {
				var by = rr[0], rk = rr[1];
				// (friends either way round: a private Steam friends list answers none, so a mate whose own list has
				// this player counts too)
				var friends = {}, me = Number(acc);
				((by[acc] || {}).f || []).forEach(function (id) { friends[id] = 1; });
				list.forEach(function (x) { if (((by[x[0]] || {}).f || []).indexOf(me) >= 0) friends[x[0]] = 1; });
				if (est) list = list.filter(function (x) { return friends[x[0]] || x[1] >= FALLBACK_MIN; });
				// (build 160: each listed mate's games also get the game-only ones where they were on this player's team)
				if (sbx.length) list = list.map(function (x) {
					var add = sbx.filter(function (z) {
						var m = z[0];
						return z[side === "with" ? 1 : 2].indexOf(Number(x[0])) >= 0 && counted(m) && !(r1 && (m[M.t] < r1[0] || (r1[1] && m[M.t] >= r1[1])));
					});
					if (!add.length) return x;
					var w = 0;
					add.forEach(function (z) { w += z[0][M.win] ? 1 : 0; });
					return [x[0], x[1] + add.length, x[2] + w, x[3].concat(add.map(function (z) { return z[0][M.id]; }))];
				});
				// (build 149: ranked points together: the rank line's points (deadlock-api's, kept, or the season's rules),
				// placements left out)
				var RF = null;
				try { RF = side === "with" ? rankedFix(acc, mh) : null; } catch (z) { RF = null; }
				var rows = list.map(function (x) {
					var t = 0;
					x[3].forEach(function (id) { if (startOf[id] > t) t = startOf[id]; });
					var mine = x[3].map(function (id) { return byId[id]; }).filter(Boolean).sort(function (a, b) { return b[M.t] - a[M.t]; });
					var k = 0, d = 0, a = 0, kn = 0, heroes = {}, top = 0;
					mine.forEach(function (m) {
						if (m[M.nat] !== 1) { k += m[M.k] || 0; d += m[M.d] || 0; a += m[M.a] || 0; kn++; }
						heroes[m[M.hero]] = (heroes[m[M.hero]] || 0) + 1;
						if (!top || heroes[m[M.hero]] > heroes[top]) top = m[M.hero];
					});
					var last5 = mine.slice(0, 5).map(function (m) { return m[M.win] ? "W" : "L"; }).join("");
					var diff = all[0] && x[1] ? Math.round(100 * (x[2] / x[1] - all[1] / all[0])) : null, b = rk[x[0]];
					// [17]: [ranked points together, ranked games with points] (side "with"; null otherwise)
					var rp = null;
					RF && mine.forEach(function (m) {
						if (m[M.mode] !== 4 || isPlace(RF, m)) return;
						var dl = deltaOf(RF, m);
						if (typeof dl !== "number") return;
						rp = rp || [0, 0]; rp[0] += dl; rp[1]++;
					});
					return [x[0], ((by[x[0]] || {}).n || String(x[0])).slice(0, 32), x[1], x[2], t, friends[x[0]] ? 1 : 0,
						b ? b[0] : -1, b ? b[1] : 0, k, d, a, mine.length, top, last5, diff, null, kn, rp];
				});
				var out = { r: rows, e: est, vn: vn, miss: list.some(function (x) { return !(by[x[0]] && by[x[0]].n); }) ? 1 : 0 };
				if (side === "with") {
					var r0 = seasonRange(season), party = {};
					list.forEach(function (x) { x[3].forEach(function (id) { party[id] = 1; }); });
					var s = [0, 0, 0, 0], pk = [0, 0, 0, 0], sk = [0, 0, 0, 0], ld = [0, 0];
					mh.forEach(function (m) {
						if (!counted(m) || (r0 && (m[M.t] < r0[0] || (r0[1] && m[M.t] >= r0[1])))) return;
						// (PROBE 1.62: loaded game-only matches (M.nat 2) by card: ld = [In a party, Solo])
						if (m[M.nat] === 2) ld[party[m[M.id]] ? 0 : 1]++;
						if (party[m[M.id]]) {
							s[0]++; s[1] += m[M.win];
							if (m[M.nat] !== 1) { pk[0] += m[M.k] || 0; pk[1] += m[M.d] || 0; pk[2] += m[M.a] || 0; pk[3]++; }
						} else {
							s[2]++; s[3] += m[M.win];
							if (m[M.nat] !== 1) { sk[0] += m[M.k] || 0; sk[1] += m[M.d] || 0; sk[2] += m[M.a] || 0; sk[3]++; }
						}
					});
					// (1.60 rebuild, user 2026-12-09: Vanilla: the game-only matches without a scoreboard with teams ("not
					// yet") count as solo, games and wins too, with estimated K/D/A (kdaRates); opening one moves it to its
					// real card. s[12..15]: [those games, their estimated kills, deaths, assists])
					var en = [0, 0, 0, 0];
					if (sb) {
						var er = kdaRates(mh);
						sbx.left.forEach(function (m) {
							if (r0 && (m[M.t] < r0[0] || (r0[1] && m[M.t] >= r0[1]))) return;
							var e = er(m);
							s[2]++; s[3] += m[M.win];
							sk[0] += e[0]; sk[1] += e[1]; sk[2] += e[2]; sk[3]++;
							en[0]++; en[1] += e[0]; en[2] += e[1]; en[3] += e[2];
						});
					}
					function r1d(v) { return Math.round(v * 10) / 10; }
					// (then my kills, deaths, assists in the party games and in the solo games: s[4..6], s[7..9]; then how many
					// of each have them: s[10], s[11])
					s.push(pk[0], pk[1], pk[2], r1d(sk[0]), r1d(sk[1]), r1d(sk[2]), pk[3], sk[3], en[0], r1d(en[1]), r1d(en[2]), r1d(en[3]));
					// PROBE (1.60 rebuild 7, user 2026-12-09): why Solo + In a party is below the header's matches,
					// and which modes deadlock-api's own rows have. vn[4]: a text the game logs
					if (vn) try { vn[4] = mtParts(acc, r[1].d, sbx, r0, s[0] + s[2]) + " | loaded in cards: " + ld[0] + " party, " + ld[1] + " solo" + ldWho();
					// (PROBE 1.62: who each loaded match went to: listed mates on my team, by name, with how many)
					function ldWho() {
						var ids = {}, c = {};
						list.forEach(function (x) { ids[x[0]] = 1; });
						sbx.forEach(function (z) {
							if (!counted(z[0]) || (r0 && (z[0][M.t] < r0[0] || (r0[1] && z[0][M.t] >= r0[1])))) return;
							z[1].forEach(function (id) { if (ids[id]) { var n = ((by[id] || {}).n || String(id)).slice(0, 32); c[n] = (c[n] || 0) + 1; } });
						});
						var ks = Object.keys(c);
						return ks.length ? " (to " + ks.map(function (n) { return n + " x" + c[n]; }).join(", ") + ")" : " (to no listed mate)";
					} } catch (x) { vn[4] = "parts failed: " + x; }
					out.s = s;
					// Duo Score (build 149, user's brief: "who do I play best with"), in win-% points: +6 = about 6% more wins
					// with them than expected. Win part + play part, both scaled down for few games; recent games count more.
					// - win part: weighted win % together minus my usual win % in my OTHER party games (a party at all changes
					//   the win rate), that leaned toward all my party games when there are few others (DUO_BASE games) ->
					//   × n / (n + P); P (10-60) from how much my duos' results spread beyond luck (empirical Bayes), else 30
					// - play part: each game's K+A / min, deaths / min, souls / min against my usual numbers on that hero FOR
					//   THAT RESULT (winners farm more; without this it counts the wins again), averaged in log ratios ->
					//   × n / (n + 10) -> × how much my play moves my results (slope of win on play over my games, 0.2-0.8)
					// - x[15] score, x[18] = [win part, play part, games, weighted games] for the hover; dimmed under 10
					var DUO_MIN = 5, DUO_BASE = 20, DUO_HALF = 180, DUO_KPAD = 10, nowS = Date.now() / 1000;
					function wOf(m) { return 1; } // (every game counts the same: user 2026-12-08, recency weighting taken out)
					function inR(m) { return counted(m) && !(r0 && (m[M.t] < r0[0] || (r0[1] && m[M.t] >= r0[1]))); }
					var games = mh.filter(inR);
					// my usual play per hero and result: rates per minute over my games with stats
					function rates(ms) {
						var t = [0, 0, 0, 0];
						ms.forEach(function (m) { t[0] += (m[M.k] || 0) + (m[M.a] || 0); t[1] += m[M.d] || 0; t[2] += m[M.nw] || 0; t[3] += m[M.dur] / 60; });
						return t[3] > 0 ? [t[0] / t[3], t[1] / t[3], t[2] / t[3], ms.length] : null;
					}
					var st = games.filter(function (m) { return !m[M.nat] && m[M.dur] > 60; });
					var gAll = rates(st), gRes = [rates(st.filter(function (m) { return !m[M.win]; })), rates(st.filter(function (m) { return m[M.win]; }))];
					var byHero = {};
					st.forEach(function (m) { (byHero[m[M.hero]] = byHero[m[M.hero]] || []).push(m); });
					Object.keys(byHero).forEach(function (h) { byHero[h] = rates(byHero[h]); });
					// play of one game: 0 = my usual for that hero and result; +0.1 = about 10% better
					function playOf(m) {
						if (m[M.nat] === 1 || !(m[M.dur] > 60) || !gAll) return null;
						var hr = byHero[m[M.hero]], gr = gRes[m[M.win] ? 1 : 0] || gAll;
						var base = hr && hr[3] >= 3 ? hr : gAll;
						// (the hero's usual, moved by how my numbers change in a win or a loss overall)
						var ex = [0, 1, 2].map(function (i) { return base[i] * (gAll[i] > 0 ? gr[i] / gAll[i] : 1); });
						var mn = m[M.dur] / 60, ka = ((m[M.k] || 0) + (m[M.a] || 0)) / mn, de = (m[M.d] || 0) / mn, so = (m[M.nw] || 0) / mn;
						return (Math.log((ka + 0.1) / (ex[0] + 0.1)) - Math.log((de + 0.05) / (ex[1] + 0.05)) + Math.log((so + 50) / (ex[2] + 50))) / 3;
					}
					// how much my play moves my results: slope of win on raw play (not result-adjusted) over my games
					var slope = 0.5;
					(function () {
						var xs = [];
						st.forEach(function (m) {
							var hr = byHero[m[M.hero]], base = hr && hr[3] >= 3 ? hr : gAll, mn = m[M.dur] / 60;
							var v = (Math.log((((m[M.k] || 0) + (m[M.a] || 0)) / mn + 0.1) / (base[0] + 0.1)) - Math.log(((m[M.d] || 0) / mn + 0.05) / (base[1] + 0.05)) + Math.log(((m[M.nw] || 0) / mn + 50) / (base[2] + 50))) / 3;
							xs.push([v, m[M.win] ? 1 : 0]);
						});
						if (xs.length < 30) return;
						var mx = 0, my = 0, c = 0, v = 0;
						xs.forEach(function (z) { mx += z[0]; my += z[1]; }); mx /= xs.length; my /= xs.length;
						xs.forEach(function (z) { c += (z[0] - mx) * (z[1] - my); v += (z[0] - mx) * (z[0] - mx); });
						if (v > 0) slope = Math.max(0.2, Math.min(0.8, c / v));
					})();
					// my party games (weighted), and each mate's games with me
					var inParty = {};
					list.forEach(function (x) { x[3].forEach(function (id) { inParty[id] = 1; }); });
					var P0 = [0, 0], A0 = [0, 0];
					games.forEach(function (m) { var w = wOf(m); A0[0] += w; A0[1] += w * m[M.win]; if (inParty[m[M.id]]) { P0[0] += w; P0[1] += w * m[M.win]; } });
					var mate = {};
					list.forEach(function (x) {
						var o = mate[x[0]] = { n: 0, w: 0, c: 0, pn: 0, ps: 0 };
						x[3].forEach(function (id) {
							var m = byId[id];
							if (!m || !inR(m)) return;
							var w = wOf(m), pl = playOf(m);
							o.c++; o.n += w; o.w += w * m[M.win];
							if (pl !== null) { o.pn += w; o.ps += w * pl; }
						});
					});
					// my usual win % without this mate: other party games, leaned toward all my party games (else all games)
					function baseOf(acc) {
						var o = mate[acc] || { n: 0, w: 0 }, pAll = P0[0] > 0 ? P0[1] / P0[0] : A0[0] > 0 ? A0[1] / A0[0] : 0.5;
						return (P0[1] - o.w + DUO_BASE * pAll) / Math.max(1e-9, P0[0] - o.n + DUO_BASE);
					}
					// (Win ± against the same baseline, plain: not scaled down)
					rows.forEach(function (x) { var o = mate[x[0]]; x[14] = o && o.n > 0 ? Math.round(100 * (o.w / o.n - baseOf(x[0]))) : null; });
					// padding P from the spread of my duos' results beyond luck
					var DUO_PRIOR = 30;
					(function () {
						var ds = [];
						rows.forEach(function (x) {
							var o = mate[x[0]];
							if (!o || o.c < DUO_MIN || !(o.n > 0)) return;
							var b0 = baseOf(x[0]), d0 = o.w / o.n - b0;
							ds.push([d0 * d0, b0 * (1 - b0), b0 * (1 - b0) / o.n]);
						});
						if (ds.length < 3) return;
						var tau = 0, luck = 0;
						ds.forEach(function (z) { tau += z[0] - z[2]; luck += z[1]; });
						tau /= ds.length; luck /= ds.length;
						DUO_PRIOR = tau > 0 ? Math.max(10, Math.min(60, Math.round(luck / tau))) : 60;
					})();
					out.dp = DUO_PRIOR;
					out.ds = Math.round(slope * 100) / 100;
					var scored = rows.filter(function (x) { return mate[x[0]] && mate[x[0]].c >= DUO_MIN; }).map(function (x) {
						var o = mate[x[0]], base = baseOf(x[0]);
						var wp = o.n > 0 ? 100 * (o.w / o.n - base) * o.n / (o.n + DUO_PRIOR) : 0;
						var pp = o.pn > 0 ? 100 * slope * (o.ps / o.pn) * o.pn / (o.pn + DUO_KPAD) : 0;
						x[18] = [Math.round(wp * 10) / 10, Math.round(pp * 10) / 10, o.c, Math.round(o.n * 10) / 10];
						return [x, Math.round((wp + pp) * 10) / 10];
					}).sort(function (a, b) { return b[1] - a[1] || b[0][2] - a[0][2]; });
					// (each row's score at [15]: null under DUO_MIN games)
					rows.forEach(function (x) { x[15] = null; });
					scored.forEach(function (x) { x[0][15] = x[1]; });
					var best = scored[0];
					// [name, games, wins, account, duo score]
					out.b = best ? [best[0][1], best[0][2], best[0][3], best[0][0], best[1]] : null;
				}
				return out;
			});
		});
	}

	// { mate account: their most played hero in the games with (side "with") / against ("vs") acc }, for up to
	// MATE_HERO_MAX of mates: each needs that player's match history (asked two at a time, kept MATE_HERO_KEEP)
	var MATE_HERO_MAX = 20, MATE_HERO_KEEP = 6 * HOUR;
	function mateHeroes(acc, side, season, mates) {
		mates = mates.filter(function (x) { return /^\d+$/.test(x); }).slice(0, MATE_HERO_MAX);
		var r0 = seasonRange(season);
		return history(acc, false).then(function (h) {
			var mine = {};
			h.d.forEach(function (m) { if (!r0 || (m[M.t] >= r0[0] && (!r0[1] || m[M.t] < r0[1]))) mine[m[M.id]] = m[M.win]; });
			var out = {}, queue = mates.slice();
			function one(mate) {
				var key = "dlr_pv_mhero_" + acc + "_" + mate + "_" + side + "_" + season, c = DLRPage.read(key, MATE_HERO_KEEP);
				if (c) { out[mate] = c.d; return Promise.resolve(); }
				return api("/v1/players/" + mate + "/match-history").then(function (list) {
					var n = {}, top = 0;
					(list || []).forEach(function (m) {
						if (!m || !(m.match_id in mine)) return;
						var win = m.player_team === m.match_result ? 1 : 0;
						if ((side === "vs") !== (win !== mine[m.match_id])) return;
						n[m.hero_id] = (n[m.hero_id] || 0) + 1;
						if (!top || n[m.hero_id] > n[top]) top = m.hero_id;
					});
					out[mate] = top;
					DLRPage.write(key, { d: top });
				}, function () { });
			}
			function worker() {
				var mate = queue.shift();
				return mate ? one(mate).then(worker) : Promise.resolve();
			}
			return Promise.all([worker(), worker()]).then(function () { return out; });
		});
	}

	// ---------- rank history ----------
	// one season's rank, match by match, for the profile's native chart: { s: season shown, ss: seasons with ranked
	// matches, p: [level after each match, oldest first] (level = (tier-1)*6 + subrank-1 + share of the subrank; at
	// most RH_MAX of them, evenly picked, the last always kept), b: [first badge, last badge] }
	var RH_MAX = 120;
	// build 147: the ranked matches that count for a player's rank line and season numbers. A season with deadlock-api
	// placement flags: its first 8 ranked matches are placements (no rank yet): left out. Your own account (the
	// settings' me): a match deadlock-api has no points for takes the points the mod kept (settings pg: the game's
	// Ranked page list / post-game screen), so it's on the line and counted; its badge may be 0 (the chart works it
	// out from the line). -> { place: {id or "t"+start: 1}, pts: {id: points} }
	function rankedFix(acc, d) {
		var pts = {}, by = {}, calc = {};
		// (build 148: with the game's own rows too: deadlock-api lacks some placements, so its first 8 ranked matches of
		// season 1 held rated ones; 1.47 left no season 1 point and the chart fell back to season 2)
		if (acc && typeof withNatives === "function") d = withNatives(acc, d);
		var place = placements(d);
		d.forEach(function (m) {
			if ((m[M.mode] !== 4 && m[M.mode] !== 8) || !m[M.t]) return;
			var sn = DLRPage.seasonAt(m[M.t]).n;
			(by[sn] = by[sn] || []).push(m);
		});
		// (build 148: a finished season's rated match deadlock-api has no points for (any profile) takes the season's
		// rules: a loss -base (0 with a shield used), a win +base plus the streak bonus (+70 at the 3rd win in a row,
		// then 90 / 110 / 130). Season 1 (deadlock-api's ranked_delta on season 1 rows): base 300, same bonus as season 2
		// (350). The current season is left to the mod's own calculation (rkState). Kept points still win (below))
		var curS = DLRPage.seasonAt(Math.floor(Date.now() / 1000)).n;
		Object.keys(by).forEach(function (sn) {
			var base = DLRPage.RANK_BASE[sn], run = 0;
			if (!base || Number(sn) === curS) return;
			by[sn].slice().sort(function (x, y) { return x[M.t] - y[M.t]; }).forEach(function (m) {
				if (m[M.mode] !== 4 || place[placeKey(m)]) return;
				run = m[M.win] ? run + 1 : 0;
				// (game-only rows too: their id is the game's or minus their start, as withNatives gives them)
				if (typeof m[M.delta] === "number" || !m[M.id]) return;
				pts[m[M.id]] = m[M.win] ? DLRPage.winPts(sn, run) : m[M.prot] ? 0 : -base;
				calc[m[M.id]] = 1;
			});
		});
		try {
			var c = (JSON.parse(localStorage.getItem("dlr_cfg") || "null") || {}).c || {};
			if (String(c.me || "") === String(acc) && c.pg) Object.keys(c.pg).forEach(function (id) { if (c.pg[id] && c.pg[id][2] !== 1) { pts[id] = c.pg[id][0]; delete calc[id]; } });
		} catch (x) { }
		// (build 149: calc = ids whose points are the rules' (shown with "~"))
		return { place: place, pts: pts, calc: calc };
	}
	function isPlace(F, m) { return !!F.place[placeKey(m)]; }
	function deltaOf(F, m) { return typeof m[M.delta] === "number" ? m[M.delta] : typeof F.pts[m[M.id]] === "number" ? F.pts[m[M.id]] : null; }

	// build 148: the rank line's points, one per rated ranked match, oldest first: [start, badge (0: the curve works it
	// out), points, match id (0: game-only)]. Shared by rankHistory (bridge: hover rows, season numbers) and
	// rank-history.html (the chart page), which built them apart until 1.48. d: the match history with the game's own
	// rows (withNatives). Placements left out; a match with points but no badge is kept. -> { pts, F: rankedFix }
	function rankPoints(acc, d) {
		var pts = [], seen = {}, F = rankedFix(acc, d);
		d.forEach(function (m) {
			if (m[M.mode] !== 4 || !m[M.t] || seen[m[M.id]] || isPlace(F, m)) return;
			var dl = deltaOf(F, m);
			if (!(m[M.badge] > 0) && dl === null) return;
			seen[m[M.id]] = 1;
			pts.push([m[M.t], m[M.badge] > 0 ? m[M.badge] : 0, dl || 0, m[M.id] > 0 ? m[M.id] : 0]);
		});
		pts.sort(function (x, y) { return x[0] - y[0]; });
		return { pts: pts, F: F };
	}

	function rankHistory(acc, season) {
		return Promise.all([history(acc, false), DLRPage.loadSeasons()]).then(function (r) {
			// (build 148: with the game's own rows: a finished season's match only the game has (season 1's 10/18 loss)
			// takes the season's rules and is on the line, in the hover and counted)
			r[0] = { d: withNatives(acc, r[0].d) };
			var RP = rankPoints(acc, r[0].d), pts = RP.pts, F = RP.F;
			var kept = typeof stored === "function" ? stored(acc) : null, g = kept && kept.g;
			var all = DLRPage.curve(pts, g ? [g[0], g[1]] : null), ss = [];
			all.forEach(function (x) { if (ss.indexOf(x[3]) < 0) ss.push(x[3]); });
			// (build 148: a season asked for that has no point gets nothing, not the newest season's line and numbers)
			if (season && ss.indexOf(season) < 0) return { t0: 0, t1: 0, s: season, ss: ss, p: [], b: [0, 0], st: null, hm: [] };
			var cur = ss.indexOf(season) >= 0 ? season : ss[ss.length - 1] || 0;
			var mine = all.filter(function (x) { return x[3] === cur; }), step = Math.max(1, mine.length / RH_MAX), out = [];
			for (var i = 0; i < mine.length; i += step) out.push(mine[Math.floor(i)]);
			if (mine.length && out[out.length - 1] !== mine[mine.length - 1]) out.push(mine[mine.length - 1]);
			// the season's ranked numbers: [games, wins, kills, deaths, assists, rank points won in all, longest win streak,
			// rank points of the best match, longest loss streak, the streak now (+wins / -losses in a row)]
			var st = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], run = 0, lost = 0;
			// (build 147: placements left out: the season's games are the rated ones; kept points fill missing ones)
			r[0].d.filter(function (m) { return m[M.mode] === 4 && m[M.t] && DLRPage.seasonAt(m[M.t]).n === cur && !isPlace(F, m); })
				.sort(function (x, y) { return x[M.t] - y[M.t]; }).forEach(function (m) {
					// (build 148: a game-only row counts once it has points (a finished season's take the rules); the current
					// season's join through the mod's own count (seasonNums), as before)
					if (m[M.nat] && deltaOf(F, m) === null) return;
					st[0]++;
					if (m[M.win]) { st[1]++; run++; lost = 0; if (run > st[6]) st[6] = run; } else { lost++; run = 0; if (lost > st[8]) st[8] = lost; }
					st[9] = run ? run : -lost;
					st[2] += m[M.k] || 0; st[3] += m[M.d] || 0; st[4] += m[M.a] || 0;
					var dl = deltaOf(F, m) || 0;
					st[5] += dl;
					if (dl > st[7]) st[7] = dl;
				});
			// the chart's points (one per ranked match of the season, oldest first, as rank-history.html draws them) with
			// their matches: [match id, hero, win, rank points, k, d, a, badge after, placement, demotion protection used,
			// souls, start, 1 when the points are the season's rules (build 149: "~")]
			var byT = {};
			r[0].d.forEach(function (m) { if (m[M.mode] === 4 && m[M.t]) byT[m[M.t]] = m; });
			var hm = mine.map(function (x) {
				var m = byT[x[0]];
				return m ? [m[M.id] > 0 ? m[M.id] : 0, m[M.hero], m[M.win], deltaOf(F, m), m[M.k] || 0, m[M.d] || 0, m[M.a] || 0, x[2], m[M.cal] || 0, m[M.prot] || 0, m[M.nw] || 0, x[0], typeof m[M.delta] !== "number" && F.calc[m[M.id]] ? 1 : 0] :
					[0, 0, -1, null, 0, 0, 0, x[2], 0, 0, 0, x[0]];
			});
			var sl = DLRPage.seasons(), t0 = 0, t1 = 0;
			sl.forEach(function (x, k) { if (x.n === cur) { t0 = x.start; t1 = sl[k + 1] ? sl[k + 1].start : 0; } });
			// (build 146: t0 / t1 the shown season's start and the next one's: the mod adds only its own matches in between)
			return { t0: t0, t1: t1, s: cur, ss: ss, p: out.map(function (x) { return Math.round(x[1] * 100) / 100; }), b: out.length ? [out[0][2], out[out.length - 1][2]] : [0, 0], st: st, hm: hm };
		});
	}

	return { M: M, rankPoints: rankPoints, rankedFix: rankedFix, isPlace: isPlace, deltaOf: deltaOf, history: history, rankHistory: rankHistory, matches: matches, streaks: streaks, row: row, summary: summary, builds: builds, cachedBuilds: cachedBuilds, matchStats: matchStats, heroStats: heroStats,
		stats: stats, deathModel: deathModel, withKda: withKda, sbGames: sbGames, needTeams: needTeams, vanCounts: vanCounts, setNl: setNl, best: best, heroMis: heroMis, rankPoints: rankPoints, itemStats: itemStats, mates: mates, mateHeroes: mateHeroes, sortMatches: sortMatches, fillStats: fillStats, counted: counted, keepHistory: keepHistory, readKept: readKept,
		keepNatives: keepNatives, natives: natives, withNatives: withNatives, dayCounts: dayCounts, idNatives: idNatives, pruneNatives: pruneNatives, clearNatives: clearNatives,
		itemCards: itemCards, compactItem: compactItem, habits: habits, records: records, vsRank: vsRank, vsRankHeroes: vsRankHeroes, recordsSql: recordsSql };
})();
