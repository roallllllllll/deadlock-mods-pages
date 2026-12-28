// Data of the mod's profile page, drawn by the game itself (dlr_pv.js): the bridge page's "pv" job (bridge.html) asks
// deadlock-api and answers in small pieces through its title. Everything here keeps what it loaded in this browser's
// storage, so a profile opened again answers at once.
var DLRPV = (function () {
	"use strict";
	var MIN = 60 * 1000, HOUR = 60 * MIN, DAYMS = 24 * HOUR;

	// deadlock-api requests: one more try a moment later on a network / 5xx failure (a 429 / cooldown / other 4xx goes
	// straight back). fresh: past the browser's own cache of the answer, which deadlock-api lets it keep 5 minutes.
	// (1.76: each route has its own 429 hold, family "pv:<route>" (numbers and query left out): with one shared "pv"
	// family a 429 on one route (1.75 test: mate-stats, ~23 min) refused every other deadlock-api ask of the profile too.
	// The rejection names the route, so the game's log says which one)
	function apiFamily(path) {
		return "pv:" + String(path).split("?")[0].replace(/\/\d+(?=\/|$)/g, "/#");
	}
	// (1.98 rebuild 4: a failure that took over API_SLOW_MS (no answer from either route, 12 s) is not
	// tried again: that second round made one ask cost up to ~42 s while the job held a lane of the game's client)
	var API_SLOW_MS = 5000;
	function api(path, fresh) {
		var fam = apiFamily(path), t0 = Date.now();
		return DLRPage.get(path, fam, fresh).catch(function (err) {
			return Promise.reject(String(err) + " (" + fam.slice(3) + ")");
		}).catch(function (err) {
			if (/429|cooldown|HTTP 4\d\d/.test(String(err)) || Date.now() - t0 > API_SLOW_MS) return Promise.reject(err);
			return new Promise(function (resolve) { setTimeout(resolve, 1200); }).then(function () {
				return DLRPage.get(path, fam, fresh);
			});
		});
	}

	// ---------- match history ----------
	// One match is a short array, a history is a list of them, newest first. M: where each value sits:
	// match id, hero, start (unix s), length (s), match mode, game mode, win, kills, deaths, assists, souls, last hits,
	// denies, rank points won or lost, badge, placement match, demotion protection used, left the match, only the game
	// has it, low priority (deadlock-api's low_pri_pool, or the game's word for it: the mode stays 1, unranked), and
	// ns (the game calls it Not Scored; only rows that went through withNatives carry it).
	// Below, m is such a row, and gameRow is a row as the game sent it (see natives below: match id, hero, start,
	// length, mode, game mode, win, souls).
	var M = {};
	"id hero t dur mode gmode win k d a nw lh dn delta badge cal prot left nat lp ns".split(" ").forEach(function (name, at) {
		M[name] = at;
	});
	// the game's match mode of a low priority match (dlr_common.js nativeMatch)
	var NAT_LOWPRI = 10;

	// deadlock-api's name for the columns that are copied as they are, 0 when the answer lacks one
	var COPIED = [["t", "start_time"], ["dur", "match_duration_s"], ["mode", "match_mode"], ["gmode", "game_mode"],
		["k", "player_kills"], ["d", "player_deaths"], ["a", "player_assists"], ["nw", "net_worth"], ["lh", "last_hits"],
		["dn", "denies"], ["badge", "ranked_display_badge"], ["cal", "ranked_calibration_match"]];
	function apiRow(match) {
		var cells = [match.match_id, match.hero_id];
		COPIED.forEach(function (column) { cells[M[column[0]]] = match[column[1]] || 0; });
		cells[M.win] = Number(match.player_team === match.match_result);
		cells[M.delta] = typeof match.ranked_delta === "number" ? match.ranked_delta : null;
		cells[M.prot] = Number(Boolean(match.ranked_used_demotion_protection));
		cells[M.left] = Number(match.abandoned_time_s > 0);
		cells[M.nat] = 0;
		cells[M.lp] = Number(Boolean(match.low_pri_pool));
		return cells;
	}
	function newestFirst(a, b) { return b[M.t] - a[M.t]; }
	// deadlock-api's answer as rows, one a match
	function compact(answer) {
		var rows = new Map();
		(answer || []).forEach(function (match) {
			if (match && !rows.has(match.match_id)) rows.set(match.match_id, apiRow(match));
		});
		return Array.from(rows.values()).sort(newestFirst);
	}

	// ---------- the browser's own storage ----------
	// every key that starts with prefix; null when the browser refuses to say
	function keysFrom(prefix) {
		try {
			return Array.from({ length: localStorage.length }, function (unused, n) {
				return localStorage.key(n) || "";
			}).filter(function (key) { return key.startsWith(prefix); });
		} catch (denied) {
			return null;
		}
	}
	function forget(key) {
		try { localStorage.removeItem(key); } catch (denied) { }
	}
	// The player lists under prefix, without acc's own: what each takes and when it was kept. The time is read off the
	// start of the text ({"at":...), so that long lists are not parsed. null when the storage can't be read.
	function othersUnder(prefix, acc) {
		var keys = keysFrom(prefix);
		if (!keys) return null;
		try {
			return keys.filter(function (key) { return key !== prefix + acc; }).map(function (key) {
				var text = localStorage.getItem(key) || "", stamp = /^\{"at":(\d+)/.exec(text);
				return { key: key, at: Number(stamp && stamp[1]), size: text.length };
			});
		} catch (denied) {
			return null;
		}
	}

	// ---------- kept histories ----------
	// They live in this browser's IndexedDB, for DB_KEEP players (a few hundred kB each at most; the ones kept the
	// longest ago go first). A browser without it keeps them in localStorage: up to MH_KEEP players within MH_BUDGET
	// characters, the same entries the old profile.html page kept. A kept list shows at once (and a fresh one replaces
	// it) for up to MH_MAX_MS; one younger than MH_FRESH_MS is not asked for again.
	var MH_PREFIX = "dlr_pv_mh_", MH_KEEP = 16, MH_BUDGET = 2500000, MH_FRESH_MS = 45 * 1000, MH_MAX_MS = 90 * DAYMS;
	var DB_NAME = "dlr", DB_STORE = "mh", DB_KEEP = 400, MEM_KEEP = 4;

	var Disk = (function () {
		var factory = null, opened = null;
		try { factory = (typeof indexedDB !== "undefined" && indexedDB) || null; } catch (denied) { }

		function connect(done) {
			try {
				var opening = factory.open(DB_NAME, 1);
				opening.onupgradeneeded = function () {
					try { opening.result.createObjectStore(DB_STORE).createIndex("at", "at"); } catch (already) { }
				};
				opening.onsuccess = function () { done(opening.result); };
				opening.onblocked = opening.onerror = function () { done(null); };
			} catch (refused) { done(null); }
		}
		// the database; null when this browser can't open it, and it counts as absent from then on
		function base() {
			if (!factory) return Promise.resolve(null);
			opened = opened || new Promise(connect).then(function (database) {
				if (!database) factory = null;
				return database;
			});
			return opened;
		}
		// Runs work(store) in one transaction. Resolves what the request it returns found (true when it returns none),
		// or null on any failure.
		function transact(mode, work) {
			return base().then(function (database) {
				return database && new Promise(function (done) {
					function failed() { done(null); }
					try {
						var transaction = database.transaction(DB_STORE, mode);
						var request = work(transaction.objectStore(DB_STORE));
						transaction.oncomplete = function () {
							done(request && "result" in request ? request.result : true);
						};
						transaction.onabort = transaction.onerror = failed;
					} catch (broken) { failed(); }
				});
			});
		}
		function answered(request, use) {
			request.onsuccess = function () { use(request.result); };
		}
		// past DB_KEEP players the oldest entries go
		function trim() {
			transact("readwrite", function (store) {
				var byAge = store.index("at");
				answered(byAge.count(), function (count) {
					var surplus = count - DB_KEEP;
					if (surplus > 0) answered(byAge.openKeyCursor(), function (cursor) {
						if (!cursor || !surplus--) return;
						store.delete(cursor.primaryKey);
						cursor.continue();
					});
				});
			});
		}
		return {
			usable: function () { return factory !== null; },
			get: function (acc) {
				return transact("readonly", function (store) { return store.get(acc); });
			},
			put: function (acc, entry) {
				return transact("readwrite", function (store) { store.put(entry, acc); }).then(function (stored) {
					if (stored && Math.random() < 0.2) trim();
					return stored;
				});
			}
		};
	})();

	// the players asked for last, also in memory: a profile wants its history once per part it shows
	var recent = new Map();
	function remember(acc, entry) {
		recent.delete(acc);
		recent.set(acc, entry);
		if (recent.size > MEM_KEEP) recent.delete(recent.keys().next().value);
	}
	function young(entry) { return Date.now() - entry.at < MH_MAX_MS; }

	// what this browser keeps of a player's history: { at, d }, or null when there is nothing young enough. An entry
	// left in localStorage (from before the disk, or when a disk write failed) moves to disk unless the disk's is newer.
	function readKept(acc) {
		var held = recent.get(acc);
		if (held) return Promise.resolve(young(held) ? held : null);
		var local = DLRPage.read(MH_PREFIX + acc, MH_MAX_MS);
		if (!Disk.usable()) return Promise.resolve(local);
		return Disk.get(acc).then(function (entry) {
			if (local && (!entry || entry.at < local.at)) {
				entry = { at: local.at, d: local.d };
				Disk.put(acc, entry).then(function (stored) {
					if (stored) forget(MH_PREFIX + acc);
				});
			} else if (local) forget(MH_PREFIX + acc);
			if (!entry || !entry.d || !young(entry)) return null;
			remember(acc, entry);
			return entry;
		});
	}

	// into localStorage, after removing other players' lists (oldest first) until both limits hold
	function keepLocal(acc, list) {
		var text = JSON.stringify({ at: Date.now(), d: list });
		var others = (othersUnder(MH_PREFIX, acc) || []).sort(function (a, b) { return a.at - b.at; });
		var total = others.reduce(function (sum, other) { return sum + other.size; }, text.length);
		while (others.length && (others.length >= MH_KEEP || total > MH_BUDGET)) {
			var oldest = others.shift();
			total -= oldest.size;
			forget(oldest.key);
		}
		DLRPage.put(MH_PREFIX + acc, text);
	}

	function keepHistory(acc, list) {
		if (!Disk.usable()) {
			keepLocal(acc, list);
			return Promise.resolve();
		}
		var entry = { at: Date.now(), d: list };
		remember(acc, entry);
		return Disk.put(acc, entry).then(function (stored) {
			if (!stored) keepLocal(acc, list);
		});
	}

	// one request per player at a time, shared by every job that wants it
	var loading = new Map();
	// (the same player as text or as a number)
	function fetchHistory(acc) {
		var who = String(acc);
		if (loading.has(who)) return loading.get(who);
		function settled() { loading.delete(who); }
		var request = api("/v1/players/" + acc + "/match-history", true).then(function (answer) {
			var rows = compact(answer);
			keepHistory(acc, rows);
			settled();
			return rows;
		}, function (err) {
			settled();
			return Promise.reject(err);
		});
		loading.set(who, request);
		return request;
	}

	// Resolves { d: rows, stale: true when fresher ones are being fetched behind, failed: true when they couldn't be }.
	// wait: wait for the fresh ones instead. freshMs: up to which age a kept list counts as fresh. On a saved-answer-first
	// pass (kfState) a kept list of any age answers at once and is noted there (1.98 rebuild 8).
	function history(acc, wait, freshMs) {
		var saved = kfState;
		function answer(rows, stale) { return { d: rows, stale: stale }; }
		return readKept(acc).then(function (kept) {
			if (!kept) return fetchHistory(acc).then(function (rows) { return answer(rows, false); });
			var fresh = Date.now() - kept.at < (freshMs || MH_FRESH_MS);
			if (!fresh && saved) {
				saved.stale++;
				saved.hist = 1;
			}
			if (fresh || saved || !wait) {
				if (!fresh) fetchHistory(acc).catch(function () { });
				return answer(kept.d, !fresh);
			}
			return fetchHistory(acc).then(function (rows) { return answer(rows, false); }, function () {
				return { d: kept.d, stale: false, failed: true };
			});
		});
	}

	// ---------- the game's own match history ----------
	// Matches the game itself showed (the recent ones on its profile, its all-matches page: from Valve's servers), sent
	// by the mod (pv job, param nat) as [match id (0: none), hero, start, length, mode, game mode, win (1 win, 0 loss,
	// 2 not scored: 1.81), souls]. Kept per player in localStorage (the NAT_MAX newest of NAT_ACCS players), they fill
	// in wherever deadlock-api lacks a match (not there yet, or never), so a player's own matches are all there
	// whatever deadlock-api has: with what the game tells (no kills / deaths / assists, no rank points), marked M.nat.
	var NAT_PREFIX = "dlr_pv_nat_", NAT_MAX = 3000, NAT_ACCS = 40;
	// two starts this close (s) on one hero are one match
	var SAME_START = 120;

	// the player's kept game rows, newest first
	function natives(acc) {
		var rows;
		try { rows = JSON.parse(localStorage.getItem(NAT_PREFIX + acc)).d; } catch (nothing) { }
		return Array.isArray(rows) ? rows : [];
	}
	// false when it didn't fit (a full storage makes room from downloadable answers only: no other player's matches go)
	function putNatives(acc, rows) {
		return DLRPage.put(NAT_PREFIX + acc, JSON.stringify({ at: Date.now(), d: rows }));
	}
	function isAccount(acc) { return /^\d+$/.test(String(acc)); }
	function sameMatch(gameRow, hero, start) {
		return gameRow[1] === hero && Math.abs(gameRow[2] - start) <= SAME_START;
	}
	// by id; one without an id by its hero and start
	function natKey(gameRow) {
		return gameRow[0] ? "i" + gameRow[0] : "t" + gameRow[2] + "h" + gameRow[1];
	}
	// a row the mod sent, as whole numbers from 0 up; null when it can't be a match
	function cleanGameRow(sent, latest) {
		if (!Array.isArray(sent) || sent.length < 8) return null;
		var cells = sent.slice(0, 8).map(function (cell) { return Math.max(0, Math.round(Number(cell) || 0)); });
		var hero = cells[1], start = cells[2];
		if (!hero || !(start > 1500000000 && start < latest)) return null;
		if (cells[6] !== 2) cells[6] = Math.min(cells[6], 1);
		return cells;
	}
	// Puts one game row into book (natKey -> row); true when the book gained or changed a row. The profile's boxes give
	// no id and a start rounded to the minute, the All matches page gives both (build 105): the same match is kept once,
	// with its id, whichever came first.
	function enter(book, gameRow) {
		var rivals = Object.keys(book).filter(function (key) {
			var other = book[key];
			return !other[0] !== !gameRow[0] && sameMatch(other, gameRow[1], gameRow[2]);
		});
		if (!gameRow[0]) {
			if (rivals.length) return false;
		} else rivals.forEach(function (key) { delete book[key]; });
		var key = natKey(gameRow), changed = JSON.stringify(book[key]) !== JSON.stringify(gameRow);
		book[key] = gameRow;
		return changed;
	}
	// -> how many rows were new or changed (0 too when they couldn't be stored)
	function keepNatives(acc, sent) {
		if (!isAccount(acc) || !Array.isArray(sent)) return 0;
		var book = {}, gained = 0, latest = Date.now() / 1000 + 86400;
		natives(acc).forEach(function (gameRow) { book[natKey(gameRow)] = gameRow; });
		sent.forEach(function (one) {
			var gameRow = cleanGameRow(one, latest);
			if (gameRow && enter(book, gameRow)) gained++;
		});
		if (!gained) return 0;
		var rows = Object.values(book).sort(function (a, b) { return b[2] - a[2]; });
		if (!putNatives(acc, rows.slice(0, NAT_MAX))) return 0;
		trimNatives(acc, NAT_ACCS);
		return gained;
	}
	// Build 119: a kept match without an id (from the profile's boxes) gets the id of the scoreboard the mod matched it
	// to. pairs: [start, hero, id]. Returns how many got one
	function idNatives(acc, pairs) {
		if (!isAccount(acc) || !Array.isArray(pairs)) return 0;
		var rows = natives(acc), given = 0;
		pairs.forEach(function (pair) {
			if (!Array.isArray(pair)) return;
			var start = Number(pair[0]) || 0, hero = Number(pair[1]) || 0, id = Math.round(Number(pair[2]) || 0);
			if (!(start > 1500000000 && hero && id > 0)) return;
			if (rows.some(function (gameRow) { return gameRow[0] === id; })) return;
			var at = rows.findIndex(function (gameRow) { return !gameRow[0] && sameMatch(gameRow, hero, start); });
			if (at < 0) return;
			rows[at] = [id].concat(rows[at].slice(1));
			given++;
		});
		if (given) putNatives(acc, rows);
		return given;
	}
	// Build 119: kept matches deadlock-api now has (the same id in its history) go, its row has more. Two kinds stay, as
	// deadlock-api's row doesn't say what the game said: low priority ones, and Not Scored ones (2.00 task 6.3: without
	// them such a match counted as a win or a loss). Returns how many went
	function pruneNatives(acc, hist) {
		if (!Array.isArray(hist) || !hist.length) return 0;
		var theirs = new Set();
		hist.forEach(function (m) {
			if (m && m[M.id] > 0) theirs.add(m[M.id]);
		});
		var rows = natives(acc);
		var staying = rows.filter(function (gameRow) {
			return !theirs.has(gameRow[0]) || gameRow[4] === NAT_LOWPRI || gameRow[6] === 2;
		});
		var gone = rows.length - staying.length;
		if (gone) putNatives(acc, staying);
		return gone;
	}
	// build 119: every player's kept matches go (the settings' "Clear local saved matches"). Returns how many lists
	function clearNatives() {
		var keys = keysFrom(NAT_PREFIX) || [];
		keys.forEach(forget);
		return keys.length;
	}
	// with acc's, at most keep players' lists stay: the ones kept the longest ago go
	function trimNatives(acc, keep) {
		var others = othersUnder(NAT_PREFIX, acc) || [];
		others.sort(function (a, b) { return b.at - a.at; })
			.slice(Math.max(0, keep - 1))
			.forEach(function (other) { forget(other.key); });
	}

	// ---------- the game's matches in a history ----------
	// The game's rows that say Not Scored (win 2), laid on deadlock-api's rows of the same matches: the same id, or a
	// start within 2 min and a length within 3 s. With ns those rows are marked (copies: M.ns 1, no win), without it
	// they are left out.
	function applyNotScored(gameRows, list, ns) {
		var byId = new Map();
		list.forEach(function (m) { byId.set(m[M.id], m); });
		var struck = new Set();
		gameRows.forEach(function (gameRow) {
			var start = gameRow[2], length = gameRow[3];
			if (gameRow[6] !== 2 || !(start > 0)) return;
			var row = (gameRow[0] && byId.get(gameRow[0])) || list.find(function (m) {
				return !m[M.nat] && m[M.t] > 0 && Math.abs(m[M.t] - start) <= SAME_START &&
					length > 0 && m[M.dur] > 0 && Math.abs(m[M.dur] - length) <= 3;
			});
			if (row && !row[M.nat]) struck.add(row[M.id]);
		});
		if (!struck.size) return list;
		if (!ns) return list.filter(function (m) { return !struck.has(m[M.id]); });
		return list.map(function (m) {
			if (!struck.has(m[M.id])) return m;
			var marked = m.slice();
			marked[M.ns] = 1;
			marked[M.win] = 0;
			return marked;
		});
	}

	// Which matches a list already holds, by hero and start, so that one the game showed twice is added once. Also one
	// an hour off with the same length within 3 s (build 123: for matches from before a daylight saving change the
	// game's date reads an hour off from deadlock-api's, and both rows showed, so Ranked + Unranked counted more
	// matches than the profile).
	function HeroStarts() {
		var seen = new Map();
		this.add = function (hero, start, length) {
			if (!seen.has(hero)) seen.set(hero, []);
			seen.get(hero).push({ start: start, length: length });
		};
		this.has = function (hero, start, length) {
			return (seen.get(hero) || []).some(function (other) {
				var apart = Math.abs(other.start - start);
				if (apart <= SAME_START) return true;
				return Math.abs(apart - 3600) <= SAME_START && length > 0 && other.length > 0 &&
					Math.abs(other.length - length) <= 3;
			});
		};
	}

	// a game row as a history row: what the game doesn't tell is null (kills, deaths, assists, rank points) or 0
	function gameOnlyRow(gameRow) {
		var lowPri = gameRow[4] === NAT_LOWPRI, notScored = gameRow[6] === 2, souls = gameRow[7] || 0;
		var cells = Object.keys(M).map(function () { return 0; });
		function set(name, value) { cells[M[name]] = value; }
		set("id", gameRow[0] || -gameRow[2]);
		set("hero", gameRow[1]);
		set("t", gameRow[2]);
		set("dur", gameRow[3]);
		set("mode", lowPri ? 1 : gameRow[4]);
		set("gmode", gameRow[5]);
		set("win", notScored ? 0 : gameRow[6]);
		["k", "d", "a", "delta"].forEach(function (unknown) { set(unknown, null); });
		// (builds up to 103 kept the boxes' thousands as they were, 36 for 36k; build 106)
		set("nw", souls > 0 && souls < 1000 ? souls * 1000 : souls);
		set("nat", 1);
		set("lp", Number(lowPri));
		set("ns", Number(notScored));
		return cells;
	}

	// The history with the game's matches that deadlock-api lacks. The Not Scored ones (1.81, user 2026-12-10) come in
	// only with ns, as M.ns 1 rows with win 0: they count nowhere but in the Matches list (gray rows) and in the Stats
	// tab's mode card games, never in win %; every other caller leaves ns out. 1.84: a deadlock-api row the game's list
	// calls Not Scored is Not Scored too.
	function withNatives(acc, list, ns) {
		var all = natives(acc);
		if (!all.length) return list;
		var merged = applyNotScored(all, list, ns);
		var wanted = ns ? all : all.filter(function (gameRow) { return gameRow[6] !== 2; });
		if (!wanted.length) return merged;
		var held = new Map(), starts = new HeroStarts(), added = [];
		merged.forEach(function (m) {
			held.set(m[M.id], m);
			starts.add(m[M.hero], m[M.t], m[M.dur]);
		});
		wanted.forEach(function (gameRow) {
			var id = gameRow[0], hero = gameRow[1], start = gameRow[2], length = gameRow[3];
			if (id && held.has(id)) {
				// (deadlock-api has it: the game's word that it was a low priority match is kept on its row; no row there for
				// one added just before)
				var row = held.get(id);
				if (row && gameRow[4] === NAT_LOWPRI) row[M.lp] = 1;
				return;
			}
			if (starts.has(hero, start, length)) return;
			if (id) held.set(id, null);
			starts.add(hero, start, length);
			added.push(gameOnlyRow(gameRow));
		});
		return added.length ? merged.concat(added).sort(newestFirst) : merged;
	}

	// ---------- which matches ----------
	// normal games: unranked / ranked / placement (the game's own count)
	function counted(m) {
		var mode = m[M.mode];
		return m[M.gmode] === 1 && (mode === 1 || mode === 4 || mode === 8);
	}

	// What a row says its mode is: 4 ranked, 1 unranked, 2 lobby, 3 bots, 7 hero labs, 8 placement, 9 street brawl,
	// 10 low priority (an unranked match in the low priority queue), 0 other.
	function modeCode(m) {
		var mode = m[M.mode];
		// (1.82, user 2026-12-10: Street Brawl (Bots) / (Lobby) are bots / lobby, not Street Brawl: up to 1.81 game mode 4
		// was checked first, so a hero's Street Brawl card held its Street Brawl bot games)
		if (mode === 2 || mode === 3) return mode;
		if (m[M.gmode] === 4) return 9;
		if (mode === 1) return m[M.lp] ? 10 : 1;
		return mode === 4 || mode === 7 || mode === 8 ? mode : 0;
	}

	// The games the game's per-hero Played counts (1.87, user 2026-12-10, from the 1.82-1.86 probes): ranked, unranked,
	// placement and Street Brawl, no low priority, no bots. 1.88: Not Scored ones count in every mode unless they ended at
	// about 2 min (NS_SHORT: those all last 121 s; fit Drifter, Billy, Kelvin, Mina, Apollo exactly), and matches the
	// player left early (deadlock-api) don't (one left-early match made a hero one over; one case, *unverified*).
	// For rows from withNatives with ns.
	var NS_SHORT = 125;
	function played(m) {
		if (m[M.left] || (m[M.ns] && !(m[M.dur] > NS_SHORT))) return false;
		var code = modeCode(m);
		return code === 9 || (code !== 10 && counted(m));
	}

	// A day is a number or text yyyymmdd, in this browser's time (the game's own: the same computer). dayRange: its
	// start and the next day's, unix s; null when it isn't a day.
	function dayRange(day) {
		var found = /^(\d{4})(\d\d)(\d\d)$/.exec(String(day || ""));
		if (!found) return null;
		var year = Number(found[1]), month = Number(found[2]) - 1, date = Number(found[3]);
		function midnight(shift) { return new Date(year, month, date + shift).getTime() / 1000; }
		return [midnight(0), midnight(1)];
	}
	function dayOf(time) {
		var when = new Date(1000 * time);
		return 100 * (100 * when.getFullYear() + when.getMonth() + 1) + when.getDate();
	}
	// [[yyyymmdd, matches, wins], ...] of a list, for the calendar
	function dayCounts(list) {
		var days = new Map();
		list.forEach(function (m) {
			if (m[M.ns] || !m[M.t]) return;
			var day = dayOf(m[M.t]), tally = days.get(day);
			if (!tally) days.set(day, tally = [day, 0, 0]);
			tally[1] += 1;
			tally[2] += m[M.win] ? 1 : 0;
		});
		return Array.from(days.values()).sort(function (a, b) { return a[0] - b[0]; });
	}

	function within(time, span) { return time >= span[0] && time < span[1]; }

	// The Mode filter of Matches and Teammates: "" all, "ranked", "unranked", "other" (neither of the two)
	function modeOk(m, mode) {
		var ranked = m[M.mode] === 4, unranked = m[M.mode] === 1 && m[M.gmode] === 1;
		if (mode === "ranked") return ranked;
		if (mode === "unranked") return unranked;
		return mode !== "other" || !(ranked || unranked);
	}

	// The two Vanilla choices (1.70, user 2026-12-09: loaded matches stay). 1 "Vanilla only (All modes)": every row only
	// the game has (M.nat 1 not read, 2 read), with the Not Scored ones only where Played counts them (1.87). 2 "Vanilla
	// only (Ranked + Unranked)": the ones Teammates counts.
	function vanillaOk(m, van) {
		if (!m[M.nat]) return false;
		if (van === 2) return counted(m) && !m[M.ns];
		return van !== 1 || !m[M.ns] || played(m);
	}

	// filter.res: "w" won, "l" lost, "m" the player was MVP or a key player (filter.awards: awards() of the matches)
	var RESULTS = {
		w: function (m) { return Boolean(m[M.win]); },
		l: function (m) { return !m[M.win] && !m[M.ns]; },
		m: function (m, awarded) { return Boolean((awarded || {})[m[M.id]]); }
	};

	// filter: { day, hero, van, ids ({ match id: 1 }), mode, res, awards, season }, each left out when not picked
	function matches(list, filter) {
		var span = filter.day ? dayRange(filter.day) : null;
		var result = Object.prototype.hasOwnProperty.call(RESULTS, filter.res) ? RESULTS[filter.res] : null;
		function keeps(m) {
			return (!span || within(m[M.t], span)) &&
				(!filter.hero || m[M.hero] === filter.hero) &&
				(!filter.van || vanillaOk(m, filter.van)) &&
				(!filter.ids || Boolean(filter.ids[m[M.id]])) &&
				modeOk(m, filter.mode) &&
				(!result || result(m, filter.awards)) &&
				(!filter.season || DLRPage.seasonAt(m[M.t]).n === filter.season);
		}
		return list.filter(keeps);
	}

	// the filtered matches in a column's order (filter.sort: time, k, d, a, souls, hdmg, odmg, heal; filter.dir: 1
	// highest first, -1 lowest first; none: newest first as before). Matches without the number (the game's own ones
	// have no kills / deaths / assists; damage / healing only once their details were looked up) go last either way.
	var SORT_COL = { time: M.dur, k: M.k, d: M.d, a: M.a, souls: M.nw }, SORT_STAT = { hdmg: 0, odmg: 1, heal: 2 };
	function sortMatches(acc, sel, filter) {
		var key = filter && filter.sort, dir = filter && Number(filter.dir) === -1 ? -1 : 1;
		if (key === "date") return dir === -1 ? sel.slice().reverse() : sel;
		if (!(key in SORT_COL) && !(key in SORT_STAT)) return sel;
		var stats = key in SORT_STAT ? matchStats(acc, sel.map(function (m) { return m[M.id]; })) : null;
		function val(m) {
			if (stats) { var stat = stats[m[M.id]]; return stat ? stat[SORT_STAT[key]] : null; }
			if (m[M.nat] && (key === "k" || key === "d" || key === "a")) return null;
			return m[SORT_COL[key]];
		}
		return sel.map(function (m, i) { return [m, val(m), i]; }).sort(function (x, y) {
			if (x[1] === null || y[1] === null) return (x[1] === null) - (y[1] === null) || x[2] - y[2];
			return dir * (y[1] - x[1]) || x[2] - y[2];
		}).map(function (entry) { return entry[0]; });
	}
	// damage / healing sorts: the details of (up to SORT_FETCH of) the matches that lack them are looked up, 20 at a time,
	// so the next look has them (kept a week like the rest)
	var SORT_FETCH = 60;
	function fillStats(acc, sel) {
		var stats = matchStats(acc, sel.map(function (m) { return m[M.id]; }));
		var miss = sel.filter(function (m) {
			return m[M.id] > 0 && !stats[m[M.id]];
		}).slice(0, SORT_FETCH).map(function (m) { return m[M.id]; });
		var chain = Promise.resolve();
		for (var i = 0; i < miss.length; i += 20) (function (ids) {
			chain = chain.then(function () { return builds(acc, ids).catch(function () { }); });
		})(miss.slice(i, i + 20));
		return chain;
	}

	// ---------- streaks, placements, one row as drawn ----------
	// Ranked rows and placement rows with a time, per season, oldest first: { season: rows }
	function rankedBySeason(list) {
		var seasons = {};
		list.filter(function (m) {
			return m[M.t] && (m[M.mode] === 4 || m[M.mode] === 8);
		}).sort(function (a, b) { return a[M.t] - b[M.t]; }).forEach(function (m) {
			var n = DLRPage.seasonAt(m[M.t]).n;
			(seasons[n] || (seasons[n] = [])).push(m);
		});
		return seasons;
	}

	// The placement rule (build 148), used by the rows (streaks) and the rank line / season numbers (rankedFix): in a
	// season where deadlock-api flags placement matches (ranked_calibration_match; a player's first ranked season), the
	// season's first 8 ranked matches (the game's placement rows, mode 8, too) are the placements. list should hold the
	// game's own rows too (withNatives): deadlock-api lacks some. -> { placeKey: 1 }
	function placeKey(m) { return m[M.id] > 0 ? m[M.id] : "t" + m[M.t]; }
	function placements(list) {
		var place = {};
		Object.values(rankedBySeason(list)).forEach(function (games) {
			var flagged = games.some(function (m) { return m[M.cal]; });
			games.slice(0, flagged ? 8 : 0).forEach(function (m) { place[placeKey(m)] = 1; });
		});
		return place;
	}

	// ranked win streak up to and including each ranked match: { match id: streak }
	function streaks(list) {
		var out = {}, run = 0;
		for (var i = list.length - 1; i >= 0; i--) {
			var m = list[i];
			if (m[M.nat] || m[M.mode] !== 4) continue;
			if (m[M.win] && m[M.delta] > 0) run += 1;
			else run = 0;
			out[m[M.id]] = run;
		}
		// A game-only row among a season's placements (build 145; placements(), build 148: the one rule) is a placement
		// of 0 points. Keyed "p" + start: game-only rows may have no id.
		var place = placements(list);
		list.forEach(function (m) {
			if (m[M.nat] && m[M.mode] === 4 && m[M.delta] === null && place[placeKey(m)]) out["p" + m[M.t]] = 1;
		});
		return out;
	}

	// The note beside a ranked row's points: 0 none, 1 placement, 2 demotion protection used, n >= 3 a ranked win
	// streak of n. (2 also on a loss of 0 points with a shield, build 145: at 0 in the subrank it takes the whole loss.)
	function rankNote(m, streakOf) {
		var points = m[M.delta];
		if (points === null) return 0;
		if (m[M.cal]) return 1;
		if (m[M.prot] && (points < 0 || (points === 0 && !m[M.win]))) return 2;
		return points > 0 && streakOf[m[M.id]] >= 3 ? streakOf[m[M.id]] : 0;
	}

	// A row as the game draws it: [match id, hero, start, duration, mode code, win, k, d, a, souls, rank gain (null:
	// none), note (rankNote), left the match, from the game only (1: no kills / deaths / assists known), not scored
	// (1.81: 1, the game's Not Scored, drawn gray)]
	function row(m, streakOf) {
		var points = null, note = 0;
		if (m[M.mode] === 4) {
			var gamePlacement = m[M.delta] === null && Boolean(streakOf && streakOf["p" + m[M.t]]);
			points = gamePlacement ? 0 : m[M.delta];
			note = gamePlacement ? 1 : rankNote(m, streakOf);
		}
		function cell(name) { return m[M[name]]; }
		return ["id", "hero", "t", "dur"].map(cell).concat([modeCode(m)], ["win", "k", "d", "a", "nw"].map(cell),
			[points, note, cell("left"), cell("nat") ? 1 : 0, cell("ns") ? 1 : 0]);
	}

	// ---------- the header and the tabs' summaries ----------
	// the columns named, added up over the rows
	function addUp(rows, names) {
		return rows.reduce(function (totals, m) {
			return totals.map(function (total, i) { return total + m[M[names[i]]]; });
		}, names.map(function () { return 0; }));
	}

	// the smurf mark: many games and a high rank, or few games won often
	function smurf(list, rank) {
		var normal = list.filter(counted), games = normal.length;
		if (games < 40) return false;
		var tier = Math.floor(((rank && rank[0]) || 0) / 10);
		if (games < 600 && addUp(normal, ["win"])[0] / games >= 0.62) return true;
		return games >= 60 && ((tier >= 7 && games < 200) || (tier >= 9 && games < 400));
	}

	// The last 10: [wins, games, rank points] of the 10 newest matches of every mode, bots, Street Brawl and the game's
	// own matches included: the list as it shows with All modes. (Up to build 108 normal games only, which reached
	// further back than the list.)
	function lastTen(list) {
		var newest = list.slice().sort(newestFirst).slice(0, 10);
		var points = newest.reduce(function (sum, m) {
			return sum + ((m[M.mode] === 4 && m[M.delta]) || 0);
		}, 0);
		return [addUp(newest, ["win"])[0], newest.length, points];
	}

	// [hero, games] of every mode, most games first
	function heroesPlayed(list) {
		var games = new Map();
		for (var m of list) games.set(m[M.hero], (games.get(m[M.hero]) || 0) + 1);
		return Array.from(games).sort(function (a, b) { return b[1] - a[1] || a[0] - b[0]; });
	}

	// Ranked seasons, newest first: [season, games, wins, best badge, last badge]. Games and wins are the rated matches:
	// placements left out, as on the season chart (build 148).
	function rankedSeasons(list) {
		var fix = rankedFix(null, list), seasons = {};
		list.forEach(function (m) {
			if (m[M.mode] !== 4) return;
			var n = DLRPage.seasonAt(m[M.t]).n;
			var season = seasons[n] || (seasons[n] = { games: 0, wins: 0, best: 0, last: 0, lastAt: 0 });
			if (!isPlace(fix, m)) {
				season.games += 1;
				season.wins += m[M.win];
			}
			var badge = m[M.badge];
			season.best = Math.max(season.best, badge || 0);
			if (badge > 0 && m[M.t] > season.lastAt) {
				season.last = badge;
				season.lastAt = m[M.t];
			}
		});
		return Object.keys(seasons).map(Number).sort(function (a, b) { return b - a; }).map(function (n) {
			var season = seasons[n];
			return [n, season.games, season.wins, season.best, season.last];
		});
	}

	// The filtered matches' [games, wins, souls, duration, kills, deaths, assists, games in the souls total]. Street
	// Brawl rows show no souls, so they are left out of that total (build 123).
	function filteredTotals(list) {
		var sums = addUp(list, ["win", "dur", "k", "d", "a"]);
		var withSouls = list.filter(function (m) { return m[M.nw] > 0 && modeCode(m) !== 9; });
		return [list.length, sums[0], addUp(withSouls, ["nw"])[0]].concat(sums.slice(1), [withSouls.length]);
	}

	// The Mode dropdown's counts [ranked, unranked, other] (1.66, user 2026-12-09): with the hero / result / day
	// filters (and the season for ranked: picking another mode clears it), whichever mode or Vanilla choice is picked
	function modeCounts(list, filter) {
		return ["ranked", "unranked", "other"].map(function (mode) {
			var picked = { mode: mode, season: mode === "ranked" ? filter.season : 0 };
			["hero", "res", "awards", "day"].forEach(function (name) { picked[name] = filter[name]; });
			return matches(list, picked).length;
		});
	}

	// The header and the tabs' summaries, from the whole history. n, w, k, d, a: normal games (counted: the header's
	// Matches / Wins, 1.66; game-only rows in them); ap: [games, wins] of deadlock-api's rows alone (the header with API
	// picked); nn: the game-only rows in n (the header's source tag); l10: lastTen; sm: smurf mark; hs: heroesPlayed; ss:
	// rankedSeasons; f: filteredTotals; mc: modeCounts; t0: the current season's start (unix s; build 146: the mod's
	// rank calculation and chart rows stop there)
	function summary(list, rank, filter) {
		var normal = list.filter(counted), fromApi = normal.filter(function (m) { return !m[M.nat]; });
		var all = addUp(normal, ["win", "k", "d", "a"]);
		var apiWins = fromApi.filter(function (m) { return m[M.win]; }).length;
		return {
			n: normal.length, w: all[0], k: all[1], d: all[2], a: all[3],
			ap: [fromApi.length, apiWins], nn: normal.length - fromApi.length,
			l10: lastTen(list), sm: smurf(list, rank) ? 1 : 0, hs: heroesPlayed(list), ss: rankedSeasons(list),
			f: filteredTotals(matches(list, filter)), mc: modeCounts(list, filter || {}),
			t0: DLRPage.seasonAt(Math.floor(Date.now() / 1000)).start
		};
	}

	// Games and win % by mode and the best games, for the stats tab: { md: [[mode code, games, wins]] for ranked (4),
	// unranked (1; low priority ones in no card: 1.86), Street Brawl (9) and bots (3, 1.66), then k, d, a, games with
	// K/D/A known; bg: the BEST_N best games by KDA (kills + assists over deaths, then kills + assists), normal games
	// with kills / deaths / assists known: [match id, hero, k, d, a, win, start, mode code] }. filter.hero: one hero's
	// games only.
	var BEST_N = 5;
	function best(list, filter) {
		var hero = filter && filter.hero, all = 0, modes = { 4: [4, 0, 0, 0, 0, 0, 0, 0], 1: [1, 0, 0, 0, 0, 0, 0, 0],
			9: [9, 0, 0, 0, 0, 0, 0, 0], 3: [3, 0, 0, 0, 0, 0, 0, 0] }, pool = [];
		list.forEach(function (m) {
			if (hero && m[M.hero] !== hero) return;
			var code = modeCode(m);
			// (1.86, user 2026-12-10: low priority matches (10) are in no mode card: the game's Played leaves them out, like
			// bots (1.85 probe: one hero's 4 low priority games were its whole gap); up to 1.85 they counted as unranked)
			// (1.81: a Not Scored match (M.ns, withNatives ns) only adds to its mode card's games ([7]): not in its games /
			// wins ([1], [2], so not in win %), K/D/A or the best games)
			if (m[M.ns]) {
				// (1.88, user 2026-12-10: the Not Scored ones Played counts (played(): over 2 min, any mode but bots) count in
				// their card's games; 1.84-1.87 Street Brawl only)
				if (modes[code] && played(m)) modes[code][7]++;
				return;
			}
			all++;
			// (1.68: [3..5] kills / deaths / assists of the games with them known, [6] how many: the game-only rows nobody
			// read (M.nat 1) have none, the card estimates them as the mode's average)
			// (1.88, user 2026-12-10: a match the player left early is in no card: Played doesn't count it)
			if (modes[code] && !m[M.left]) {
				var card = modes[code];
				card[1]++; card[2] += m[M.win];
				if (m[M.nat] !== 1) { card[3] += m[M.k] || 0; card[4] += m[M.d] || 0; card[5] += m[M.a] || 0; card[6]++; }
			}
			// (a game match with the K/D/A the mod saw in its scoreboard (withKda: M.nat 2) counts too)
			if (counted(m) && m[M.nat] !== 1 && m[M.id] > 0 && (m[M.k] || 0) + (m[M.a] || 0) > 0) pool.push(m);
		});
		function kda(m) { return ((m[M.k] || 0) + (m[M.a] || 0)) / Math.max(1, m[M.d] || 0); }
		pool.sort(function (a, b) { return kda(b) - kda(a) || (b[M.k] + b[M.a]) - (a[M.k] + a[M.a]) || b[M.t] - a[M.t]; });
		function rows(sel) {
			return sel.slice(0, BEST_N).map(function (m) {
				return [m[M.id], m[M.hero], m[M.k], m[M.d], m[M.a], m[M.win], m[M.t], modeCode(m)];
			});
		}
		// (bgr / bgu: the best ranked / unranked ones)
		return {
			// (1.68: n = every mode's games: the Stats tab's Played with API picked)
			n: all,
			md: [modes[4], modes[1], modes[9], modes[3]],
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
			var board = kda[id];
			if (!ids[id] && Array.isArray(board) && board.length >= 5 && board[3] > 15e8 && board[4] > 0) cand.push(board);
		});
		function byTime(m) {
			if (!(m[M.t] > 15e8) || !(m[M.dur] > 0)) return null;
			var best = -1, bestScore = 1e9;
			cand.forEach(function (board, i) {
				if (!board || Math.abs(board[3] - m[M.t]) > 180 || Math.abs(board[4] - m[M.dur]) > 3) return;
				var score = Math.abs(board[3] - m[M.t]) / 60 + Math.abs(board[4] - m[M.dur]);
				if (score < bestScore) { bestScore = score; best = i; }
			});
			if (best < 0) return null;
			var board = cand[best];
			cand[best] = null;
			return board;
		}
		return list.map(function (m) {
			var board = m[M.nat] === 1 ? (m[M.id] > 0 ? kda[m[M.id]] : byTime(m)) : null;
			if (!board || board.length < 3) return m;
			var copy = m.slice();
			copy[M.k] = Number(board[0]) || 0; copy[M.d] = Number(board[1]) || 0;
			copy[M.a] = Number(board[2]) || 0; copy[M.nat] = 2;
			return copy;
		});
	}

	// ---------- habits and records (stats tab) ----------
	// Habits of the normal games (counted): win % by the hour the match started (this browser's clock: the computer the
	// game runs on), by weekday, by the match's place in its session (matches less than SESSION_GAP apart, end to start),
	// after a win / a loss / 2+ losses in a row in the same session, and by match length. Sessions are cut from all the
	// normal games; filter.hero then keeps one hero's games. { tod: [[games, wins]] 6-12, 12-18, 18-24, 0-6 h; wd:
	// Mon..Sun; sp: 1st, 2nd, 3rd, 4th+ game of a session; af: after a win, after a loss, after 2+ losses; ln: under 25,
	// 25-35, 35-45, 45+ min; ns: sessions, n: games }
	var SESSION_GAP = 3600;
	function habits(list, filter) {
		var hero = filter && filter.hero, out = { tod: buckets(4), wd: buckets(7), sp: buckets(4), af: buckets(3),
			ln: buckets(4), ns: 0, n: 0 }, end = 0, pos = 0, run = 0;
		function buckets(count) { var list = []; for (var i = 0; i < count; i++) list.push([0, 0]); return list; }
		function add(list, index, win) { list[index][0]++; list[index][1] += win; }
		var sessions = {};
		list.filter(counted).slice().reverse().forEach(function (m) {
			var start = m[M.t], win = m[M.win] ? 1 : 0;
			if (!start) return;
			// (run: +n wins / -n losses in a row so far in this session)
			if (!end || start - end > SESSION_GAP) { pos = 0; run = 0; out.ns++; }
			pos++;
			end = start + (m[M.dur] || 0);
			if (!hero || m[M.hero] === hero) {
				var date = new Date(start * 1000), hour = date.getHours(), mins = (m[M.dur] || 0) / 60;
				out.n++;
				sessions[out.ns] = 1;
				add(out.tod, hour >= 6 && hour < 12 ? 0 : hour >= 12 && hour < 18 ? 1 : hour >= 18 ? 2 : 3, win);
				add(out.wd, (date.getDay() + 6) % 7, win);
				add(out.sp, Math.min(pos, 4) - 1, win);
				if (run > 0) add(out.af, 0, win);
				else if (run === -1) add(out.af, 1, win);
				else if (run <= -2) add(out.af, 2, win);
				if (mins > 0) add(out.ln, mins < 25 ? 0 : mins < 35 ? 1 : mins < 45 ? 2 : 3, win);
			}
			run = win ? (run > 0 ? run + 1 : 1) : (run < 0 ? run - 1 : -1);
		});
		// (with one hero: the sessions that had a game on him)
		if (hero) out.ns = Object.keys(sessions).length;
		return out;
	}

	// Personal records of the normal games (counted; filter.hero: one hero's): [key, value, match id (<= 0: a game match
	// without its id), hero, start, win]. Kills / assists / deaths / last hits only from matches with them known (not the
	// game's own ones, unless the mod saw their scoreboard: M.nat 2); souls, length and streaks from every match. Keys:
	// k most kills, a most assists, nw most souls, spm most souls a minute (15+
	// min), lh most last hits, dur longest match, fw fastest win (12+ min, nobody left),
	// ws / ls longest win / loss streak (value: games; match id, hero, start: its last game; win: start of its
	// first game).
	function records(list, filter) {
		var hero = filter && filter.hero, best = {}, sel = list.filter(function (m) {
			return counted(m) && (!hero || m[M.hero] === hero);
		});
		function put(key, value, m, better) {
			if (typeof value !== "number" || !isFinite(value)) return;
			var prev = best[key];
			if (!prev || better(value, prev[1], m, prev[6])) best[key] = [key, value, m[M.id], m[M.hero],
				m[M.t], m[M.win] ? 1 : 0, m];
		}
		function more(value, old) { return value > old; }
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
			if (m[M.win] && mins >= 12 && !m[M.left]) put("fw", m[M.dur], m, function (value, old) { return value < old; });
		});
		// streaks, oldest first
		var cur = null, winStreak = null, lossStreak = null;
		sel.slice().reverse().forEach(function (m) {
			var win = m[M.win] ? 1 : 0;
			if (!cur || cur.w !== win) cur = { w: win, n: 0, first: m[M.t] };
			cur.n++;
			cur.last = m;
			var top = win ? winStreak : lossStreak;
			if (!top || cur.n > top.n) {
				var streak = { w: win, n: cur.n, first: cur.first, last: m };
				if (win) winStreak = streak;
				else lossStreak = streak;
			}
		});
		var out = Object.keys(best).map(function (key) { return best[key].slice(0, 6); });
		[["ws", winStreak], ["ls", lossStreak]].forEach(function (pair) {
			if (pair[1] && pair[1].n >= 2) out.push([pair[0], pair[1].n, pair[1].last[M.id], pair[1].last[M.hero],
				pair[1].last[M.t], pair[1].first]);
		});
		return out;
	}

	// Records the match history can't give (hero damage, objective damage, healing): every match of the account from
	// deadlock-api's /v1/matches/metadata, three columns of the player's own row only (~1.5 KB of columns a match less than
	// the full stats; ~2 s for 750 matches), REC_PAGE a request (10000 at once is a 504 on big accounts). The best per hero
	// is kept for good in "dlr_pv_rec_<acc>" ({ h: { hero: { dmg | obj | heal: [value, match id, start, won] } },
	// full: when the last read of all matches ended, cur: where an unfinished one goes on, seen: the last whole answer }),
	// so a later read asks only for the newer matches, and a failed one still shows what is kept. (Was one /v1/sql query:
	// it answered late or 504, and that endpoint is being removed.)
	// Resolves [[key, value, match id, hero, start, win]] for dmg, obj and heal (filter: one hero's; 0 all), with a 7th
	// element 1 when deadlock-api didn't answer and these are the kept ones; rejects when it didn't and nothing is kept.
	// all: { "0": those rows over all heroes, hero id: that hero's } instead (the game then needs one ask a profile).
	var REC_PAGE = 2000, REC_PAGES = 10, REC_KEEP = 10 * MIN, REC_FULL = 7 * 24 * HOUR, REC_OVERLAP = 3 * 24 * 3600;
	var REC_KINDS = [["dmg", "max_player_damage"], ["obj", "max_boss_damage"], ["heal", "max_player_healing"]];
	function recordRows(store, hero, stale) {
		var out = [];
		REC_KINDS.forEach(function (kind) {
			var key = kind[0], top = null, on = 0;
			Object.keys(store.h).forEach(function (id) {
				var best = store.h[id][key];
				if (best && (!hero || Number(id) === hero) && (!top || best[0] > top[0])) { top = best; on = Number(id); }
			});
			if (top) out.push([key, top[0], top[1], on, top[2], top[3]].concat(stale ? [1] : []));
		});
		return out;
	}
	function recordAll(store, stale) {
		var out = { 0: recordRows(store, 0, stale) };
		Object.keys(store.h).forEach(function (id) {
			var rows = recordRows(store, Number(id), stale);
			if (rows.length) out[id] = rows;
		});
		return out;
	}
	// one page of matches into the kept bests (never lowered); returns the lowest match id of the page
	function recordsMerge(store, list) {
		var low = 0;
		list.forEach(function (match) {
			var player = (match.players || [])[0];
			if (!player || !match.match_id) return;
			if (!low || match.match_id < low) low = match.match_id;
			var at = match.start_time;
			if (typeof at === "string") at = Math.round(Date.parse(at.replace(" ", "T") + "Z") / 1000);
			var hero = store.h[player.hero_id] || (store.h[player.hero_id] = {});
			REC_KINDS.forEach(function (kind) {
				var value = Number(player[kind[1]]) || 0;
				if (value > 0 && (!hero[kind[0]] || value > hero[kind[0]][0]))
					hero[kind[0]] = [value, match.match_id, at || 0, player.team === match.winning_team ? 1 : 0];
			});
		});
		return low;
	}
	function detailRecords(acc, hero, all_) {
		acc = String(acc);
		hero = Math.max(0, Math.floor(Number(hero) || 0));
		if (!/^\d+$/.test(acc)) return Promise.reject("account");
		var key = "dlr_pv_rec_" + acc;
		var store = DLRPage.read(key, 3650 * 24 * HOUR) || { h: {}, full: 0, cur: 0, seen: 0 };
		var now = Date.now(), kept = recordRows(store, hero);
		function answer(stale) { return all_ ? recordAll(store, stale) : recordRows(store, hero, stale); }
		if (store.seen && now - store.seen < REC_KEEP) return Promise.resolve(answer());
		// (saved answer first, as cached() does)
		if (kfState && kept.length) { kfState.stale++; return Promise.resolve(answer()); }
		var all = !store.full || now - store.full > REC_FULL;
		var base = "/v1/matches/metadata?account_ids=" + acc + "&only_filtered_players=true&include_info=true" +
			"&game_mode=normal&match_mode=unranked,ranked&order_by=match_id&order_direction=desc" +
			"&extra_player_columns=" + REC_KINDS.map(function (kind) { return kind[1]; }).join(",") + "&limit=" + REC_PAGE +
			"&min_unix_timestamp=" + (all ? 0 : Math.floor(store.seen / 1000) - REC_OVERLAP);
		function page(below, left) {
			return api(base + (below ? "&max_match_id=" + (below - 1) : "")).then(function (list) {
				list = list || [];
				var low = recordsMerge(store, list), more = list.length >= REC_PAGE && low > 0;
				if (all) store.cur = more ? low : 0;
				if (!more) {
					if (all) store.full = now;
					store.seen = now;
				}
				// (kept after every page: a read cut short goes on from here next time)
				DLRPage.write(key, store);
				if (more && left > 1) return page(low, left - 1);
				return answer();
			});
		}
		return page(all ? store.cur : 0, REC_PAGES).catch(function (err) {
			return recordRows(store, hero, 1).length ? answer(1) : Promise.reject(err);
		});
	}

	// rank points won / lost per hero in ranked matches (season: "all", "cur" or a season number): { hero: [points,
	// ranked games with points known] }
	// (its own name: as a second "rankPoints" the later declaration below, the rank line's, replaced it)
	function heroPoints(list, season) {
		var range = seasonRange(season), out = {};
		list.forEach(function (m) {
			if (m[M.mode] !== 4 || m[M.nat] || typeof m[M.delta] !== "number") return;
			if (range && (m[M.t] < range[0] || (range[1] && m[M.t] >= range[1]))) return;
			var entry = out[m[M.hero]] || (out[m[M.hero]] = [0, 0]);
			entry[0] += m[M.delta]; entry[1]++;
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
	function statDue(tries, key) {
		var entry = tries[key];
		return !entry || Date.now() - entry[0] >= STAT_BACKOFF[Math.min(Math.max(entry[1], 1), STAT_BACKOFF.length) - 1];
	}
	function finalStats(player) {
		var snaps = (player.stats || []).filter(function (snap) { return snap && typeof snap.player_damage === "number"; });
		if (!snaps.length) return null;
		var last = snaps.reduce(function (a, b) { return (b.time_stamp_s || 0) >= (a.time_stamp_s || 0) ? b : a; });
		return [Math.round(last.player_damage || 0), Math.round(last.boss_damage || 0), Math.round(last.player_healing || 0)];
	}
	// Items, numbers and award of the player's finished matches, which don't change, in one key: "account:match" ->
	// [saved unix s, item ids or 0, [hero damage, objective damage, healing] or 0, mvp_rank (0 none, null not asked)],
	// the newest MX_MAX of the last MX_DAYS. Every save merges into what is stored then. unsaved: what a full storage did
	// not take, still used by this page. Before, items and numbers were kept a week (OLD_KEYS): taken over once.
	var MX_KEY = "dlr_pv_mx1", MX_DAYS = 365, MX_MAX = 4000, OLD_KEYS = [BUILDS_KEY, BSTATS_KEY];
	var unsaved = {}, asking = {};
	function mxOld() {
		var out = {};
		OLD_KEYS.forEach(function (name, n) {
			var kept = DLRPage.read(name, 7 * DAYMS);
			Object.keys((kept && kept.m) || {}).forEach(function (key) {
				var entry = out[key] || (out[key] = [Math.round(kept.at / 1000), 0, 0, null]), value = kept.m[key];
				if (value && value.length) entry[n + 1] = value;
			});
		});
		return out;
	}
	function mxRead() {
		var kept = DLRPage.read(MX_KEY, MX_DAYS * DAYMS), all = kept ? kept.m || {} : mxOld();
		Object.keys(unsaved).forEach(function (key) { all[key] = unsaved[key]; });
		return all;
	}
	function mxSave(changed) {
		var all = mxRead(), oldest = Date.now() / 1000 - MX_DAYS * 86400;
		Object.keys(changed).forEach(function (key) { all[key] = changed[key]; });
		var keys = Object.keys(all).filter(function (key) {
			if (all[key][0] >= oldest) return true;
			delete all[key];
			return false;
		});
		if (keys.length > MX_MAX) keys.sort(function (a, b) { return all[b][0] - all[a][0]; }).slice(MX_MAX)
			.forEach(function (key) { delete all[key]; });
		if (!DLRPage.write(MX_KEY, { m: all })) {
			Object.keys(changed).forEach(function (key) { unsaved[key] = changed[key]; });
			return;
		}
		unsaved = {};
		OLD_KEYS.forEach(function (name) { try { localStorage.removeItem(name); } catch (e) { } });
	}
	// field n of the saved entries of these matches, the empty ones left out: {match id: value}
	function mxPick(acc, ids, n) {
		var all = mxRead(), out = {};
		ids.forEach(function (id) { var entry = all[acc + ":" + id]; if (entry && entry[n]) out[id] = entry[n]; });
		return out;
	}
	function cachedBuilds(acc, ids) { return mxPick(acc, ids, 1); }
	function matchStats(acc, ids) { return mxPick(acc, ids, 2); }
	// the matches the player has an award in: 1 MVP, 2 or 3 key player
	function awards(acc, ids) { return mxPick(acc, ids, 3); }

	// every player's award of one match (the drawer's scoreboard): {account: mvp_rank}, only players with one. The
	// newest MVP_MAX matches are kept (a finished match doesn't change); a match deadlock-api doesn't know isn't
	var MVP_KEY = "dlr_pv_mvp1", MVP_MAX = 300;
	// match id -> [kept at (unix s), awards]
	function keptAwards() {
		var saved = DLRPage.read(MVP_KEY, MX_DAYS * DAYMS);
		return (saved && saved.m) || {};
	}
	function keepAwards(id, awarded) {
		var book = keptAwards();
		book[id] = [Math.round(Date.now() / 1000), awarded];
		Object.keys(book)
			.sort(function (a, b) { return book[b][0] - book[a][0]; })
			.forEach(function (old, place) {
				if (place >= MVP_MAX) delete book[old];
			});
		DLRPage.write(MVP_KEY, { m: book });
	}
	function matchAwards(id) {
		var saved = keptAwards()[id];
		if (saved) return Promise.resolve(saved[1]);
		// (the items request without an account: the form known to give mvp_rank, finding 2026-12-25)
		var path = "/v1/matches/metadata?match_ids=" + id +
			"&include_player_items=true&include_player_info=true&include_info=false&include_player_stats=true";
		return api(path).then(function (answer) {
			var players = (answer && answer[0] && answer[0].players) || [], awarded = {};
			players.forEach(function (player) {
				var rank = Number(player.mvp_rank);
				if (rank) awarded[player.account_id] = rank;
			});
			if (players.length) keepAwards(id, awarded);
			return awarded;
		}, function (err) {
			if (/HTTP 404/.test(String(err))) return {};
			return Promise.reject(err);
		});
	}

	// which of these matches (newest first) have an award not known yet: { ids: the next 20 to ask, left: how many can
	// be asked, na: how many can't be checked now (no id, or deadlock-api had nothing and the pause isn't over) }
	function awardTodo(acc, ids) {
		var all = mxRead(), tries = (DLRPage.read(BSTATS_TRY_KEY, 7 * DAYMS) || {}).m || {}, out = { ids: [], left: 0, na: 0 };
		ids.forEach(function (id) {
			var key = acc + ":" + id, entry = all[key];
			if (entry && entry[3] !== null && entry[3] !== undefined) return;
			if (!(id > 0) || (!(entry && entry[1]) && !statDue(tries, key))) return out.na++;
			out.left++;
			if (out.ids.length < 20) out.ids.push(id);
		});
		return out;
	}
	// the known awards of these matches, "none" (0) too: {match id: mvp_rank}
	function awardsKnown(acc, ids) {
		var all = mxRead(), out = {};
		ids.forEach(function (id) {
			var entry = all[acc + ":" + id];
			if (entry && entry[3] !== null && entry[3] !== undefined) out[id] = entry[3];
		});
		return out;
	}

	// ---------- asking for matches' details ----------
	// The player's rows of these matches. With the player stats asked for first; when deadlock-api refuses that (400: a
	// query it does not know), the plain request, so the items never wait on the numbers. A 429 / cooldown is NOT
	// swallowed: it goes back to the game as an error (with the seconds left), which retries after the cooldown instead
	// of marking the matches empty. strict (the awards check): 404, "none of these known", is an answer (null), so the
	// check goes on with older ones.
	function askDetails(acc, ids, strict) {
		var path = "/v1/matches/metadata?match_ids=" + ids.join(",") +
			"&include_player_items=true&include_player_info=true&include_info=false" +
			"&account_ids=" + acc + "&only_filtered_players=true";
		function plainly(err) {
			return /429|cooldown/.test(String(err)) ? Promise.reject(err) : api(path);
		}
		function unknown(err) {
			return strict && /HTTP 404/.test(String(err)) ? null : Promise.reject(err);
		}
		return api(path + "&include_player_stats=true").catch(plainly).catch(unknown);
	}
	// the items a player ended with, bought order, each once, the last BUILD_MAX
	function finalBuild(player) {
		var held = (player.items || []).filter(function (item) {
			return item.item_id && !item.sold_time_s && item.game_time_s > 0;
		});
		held.sort(function (a, b) { return a.game_time_s - b.game_time_s; });
		var ids = new Set(held.map(function (item) { return item.item_id; }));
		return Array.from(ids).slice(-BUILD_MAX);
	}
	// The matches asked for that still have no numbers are asked again later, after a growing pause
	function noteTries(acc, asked, entryOf) {
		var tries = keptTries();
		asked.forEach(function (id) {
			var key = acc + ":" + id, entry = entryOf(key);
			if (entry && entry[2]) delete tries[key];
			else tries[key] = [Date.now(), Math.min(((tries[key] && tries[key][1]) || 0) + 1, STAT_BACKOFF.length)];
		});
		return tries;
	}
	function keptTries() {
		var saved = DLRPage.read(BSTATS_TRY_KEY, 7 * DAYMS);
		return (saved && saved.m) || {};
	}
	// puts an answer of askDetails (null / a list of matches) into what is saved
	function saveDetails(acc, asked, answer) {
		var saved = mxRead(), changed = {}, now = Math.round(Date.now() / 1000);
		// (a copy to change, saved below)
		function edit(key) {
			return changed[key] || (changed[key] = (saved[key] || [now, 0, 0, null]).slice());
		}
		(answer || []).forEach(function (meta) {
			var player = (meta.players || []).find(function (one) { return String(one.account_id) === String(acc); });
			if (!player) return;
			var entry = edit(acc + ":" + meta.match_id), build = finalBuild(player), stats = finalStats(player);
			if (build.length) entry[1] = build;
			if (stats) entry[2] = stats;
			entry[3] = Number(player.mvp_rank) || 0;
		});
		// (saved before awards were, and not in this answer: none, not asked again)
		if (answer) asked.forEach(function (id) {
			var key = acc + ":" + id, entry = changed[key] || saved[key];
			if (entry && entry[1] && entry[3] === null) edit(key)[3] = 0;
		});
		var tries = noteTries(acc, asked, function (key) { return changed[key] || saved[key]; });
		mxSave(changed);
		// (as many as matches are kept: the awards check goes through all of them)
		var waiting = Object.keys(tries);
		waiting.slice(0, Math.max(0, waiting.length - MX_MAX)).forEach(function (key) { delete tries[key]; });
		DLRPage.write(BSTATS_TRY_KEY, { m: tries });
	}

	// The items of up to 20 matches: saved ones at once, the rest asked for. A match another job is asking for right
	// now is waited for, not asked again (asking: "account:match" -> that request); a failed ask is forgotten.
	// strict (the awards check): a failed request is an error even when every match has saved items
	function builds(acc, ids, strict) {
		var saved = mxRead(), tries = keptTries(), want = [], waits = [];
		ids.forEach(function (id) {
			var key = acc + ":" + id, entry = saved[key];
			// (no items: "deadlock-api had none yet", not an answer. No award: saved before awards were)
			var complete = entry && entry[1] && entry[3] !== null && (entry[2] || !statDue(tries, key));
			if (complete) return;
			if (asking[key]) waits.push(asking[key]);
			else want.push(id);
		});
		var now = want.slice(0, 20);
		if (now.length) {
			var request = askDetails(acc, now, strict).then(function (answer) { saveDetails(acc, now, answer); });
			var release = function () {
				now.forEach(function (id) { delete asking[acc + ":" + id]; });
			};
			now.forEach(function (id) { asking[acc + ":" + id] = request; });
			request.then(release, release);
			waits.push(request);
		}
		return Promise.all(waits).then(function () {
			return cachedBuilds(acc, ids);
		}, function (err) {
			// transient trouble (cooldown, network): what is kept goes out, and the game hears that the rest failed
			var held = cachedBuilds(acc, ids);
			return !strict && Object.keys(held).length >= ids.length ? held : Promise.reject(err);
		});
	}

	// Items in few messages (the mod asks for them with sh=1): a message is { i: its item ids once, ID_LEN characters
	// of ID_CHARS each (an id is 32 bits), m: [[match id, award, the items as two base-36 digits each: places in i]] },
	// at most max characters each. ID_CHARS: nothing a page title or JSON would change (the mod has the same list)
	var ID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!$()*+,-./:;=?@[]^_{|}~", ID_LEN = 5;
	function shortId(id) {
		var out = "";
		for (var i = 0; i < ID_LEN; i++, id = Math.floor(id / ID_CHARS.length)) out = ID_CHARS.charAt(id % ID_CHARS.length) + out;
		return out;
	}
	function shortBuilds(byMatch, byAward, max) {
		var out = [], ids, places, rows, size;
		function start() { ids = []; places = {}; rows = []; size = 16; }
		function push() { if (rows.length) out.push({ i: ids.join(""), m: rows }); }
		start();
		var matches = Object.keys(byMatch);
		Object.keys(byAward).forEach(function (id) { if (!byMatch[id]) matches.push(id); });
		matches.forEach(function (match) {
			var build = byMatch[match] || [];
			function cost() {
				return build.reduce(function (sum, id) { return sum + (id in places ? 0 : ID_LEN); },
					2 * build.length + String(match).length + 9);
			}
			var add = cost();
			if (size + add > max && rows.length) { push(); start(); add = cost(); }
			size += add;
			rows.push([Number(match), byAward[match] || 0, build.map(function (id) {
				if (!(id in places)) places[id] = ids.push(shortId(id)) - 1;
				return (places[id] < 36 ? "0" : "") + places[id].toString(36);
			}).join("")]);
		});
		push();
		return out;
	}

	// ---------- a match over time ----------
	// For the Matches drawer's Timeline and Per minute tabs, asked only when one of them is opened: one match, one request
	// (the match id alone goes out), kept in one key: "account:match" -> entry, the newest TL_MAX, about 1 kB each.
	// Entry (times in seconds on the match clock; a missing field = not in deadlock-api's answer, never 0):
	//   t [time of each reading]; s, hd, od, hl [souls, hero damage, objective damage, healing so far, at each t];
	//   l [the player's team's souls minus the other's at each t]; k, x [times of his kills, deaths];
	//   i [[item id (abilities too), bought, sold or 0]], bought order
	// or { miss: [when, tries] }: deadlock-api had no readings yet, asked again after STAT_BACKOFF.
	// Another shape needs another key. The answer (finding 2026-12-22-deadlock-api-match-over-time): readings every 3
	// minutes to 15:00, then every 5, and one at the end; team is a text here ("Team0" / "Team1").
	var TL_KEY = "dlr_pv_tl1", TL_MAX = 60, TL_ITEMS = 60;
	function tlReadings(player) {
		var last = -1;
		return (player.stats || []).filter(function (snap) { return snap && snap.time_stamp_s > 0; })
			.sort(function (a, b) { return a.time_stamp_s - b.time_stamp_s; })
			.filter(function (snap) { var ok = snap.time_stamp_s > last; last = snap.time_stamp_s; return ok; });
	}
	function tlSeries(snaps, field) {
		var known = snaps.length && snaps.every(function (snap) { return typeof snap[field] === "number"; });
		return known ? snaps.map(function (snap) { return Math.round(snap[field]); }) : null;
	}
	function tlTimes(list) {
		return list.map(function (death) { return Math.round(death.game_time_s); }).sort(function (a, b) { return a - b; });
	}
	function compactTimeline(meta, acc) {
		var players = (meta && meta.players) || [], me = players.filter(function (player) {
			return String(player.account_id) === String(acc);
		})[0];
		var snaps = me ? tlReadings(me) : [], out = {};
		if (!snaps.length) return null;
		out.t = snaps.map(function (snap) { return Math.round(snap.time_stamp_s); });
		[["s", "net_worth"], ["hd", "player_damage"], ["od", "boss_damage"], ["hl", "player_healing"]].forEach(function (pair) {
			var series = tlSeries(snaps, pair[1]);
			if (series) out[pair[0]] = series;
		});
		// the lead only when every player's souls and team are known: a missing one would tilt it
		var sides = [0, 0], all = players.map(function (player) {
			var own = tlReadings(player), mine = player.team === me.team;
			sides[mine ? 0 : 1]++;
			return player.team != null && tlSeries(own, "net_worth") ? { sign: mine ? 1 : -1, snaps: own } : null;
		});
		// (a player who left has no later readings: his last souls count on; one with a reading missing before a later one
		// isn't known at that time)
		var gap = false, lead = sides[0] === sides[1] && all.every(Boolean) && out.t.map(function (t) {
			return all.reduce(function (sum, player) {
				var past = player.snaps.filter(function (snap) { return snap.time_stamp_s <= t + 1; }), last = past[past.length - 1];
				if (!last || (last.time_stamp_s < t - 1 && past.length < player.snaps.length)) { gap = true; return 0; }
				return sum + player.sign * Math.round(last.net_worth);
			}, 0);
		});
		if (lead && !gap) out.l = lead;
		function timed(player) {
			return Array.isArray(player.death_details) && player.death_details.every(function (death) {
				return death && typeof death.game_time_s === "number";
			});
		}
		if (timed(me)) out.x = tlTimes(me.death_details);
		if (typeof me.player_slot === "number" && players.every(timed)) out.k = tlTimes([].concat.apply([], players.map(function (player) {
			return player === me ? [] : player.death_details.filter(function (death) { return death.killer_player_slot === me.player_slot; });
		})));
		var seen = {};
		out.i = (me.items || []).filter(function (item) { return item && item.item_id && item.game_time_s > 0; })
			.sort(function (a, b) { return a.game_time_s - b.game_time_s; })
			.filter(function (item) {
				// (an ability has a row per point: the first; an item bought again after it was sold is a buy of its own)
				var before = seen[item.item_id];
				if (before && !(before.sold_time_s > 0 && before.sold_time_s <= item.game_time_s)) return false;
				seen[item.item_id] = item;
				return true;
			})
			.map(function (item) { return [item.item_id, Math.round(item.game_time_s), Math.round(item.sold_time_s || 0)]; })
			.slice(0, TL_ITEMS);
		return out;
	}
	// start (unix s), dur (s): the match as the mod knows it; nothing is asked or given for one that isn't over
	function timeline(acc, id, start, dur) {
		if (!(id > 0) || !(start > 0) || !(dur > 0) || (start + dur) * 1000 > Date.now()) return Promise.reject("not over");
		var key = acc + ":" + id, kept = ((DLRPage.read(TL_KEY) || {}).m || {})[key];
		if (kept && !kept.miss) return Promise.resolve(kept);
		if (kept && !statDue({ m: kept.miss }, "m")) return Promise.reject("no readings");
		function keep(entry) {
			var all = (DLRPage.read(TL_KEY) || {}).m || {};
			delete all[key];
			all[key] = entry;
			var keys = Object.keys(all);
			keys.slice(0, Math.max(0, keys.length - TL_MAX)).forEach(function (old) { delete all[old]; });
			DLRPage.write(TL_KEY, { m: all });
		}
		return api("/v1/matches/metadata?match_ids=" + id + "&include_player_items=true&include_player_info=true&include_info=false" +
			"&include_player_stats=true&include_player_death_details=true").catch(function (err) {
			// (404: it doesn't know the match (yet), the same as an empty list)
			return /HTTP 404/.test(String(err)) ? [] : Promise.reject(err);
		}).then(function (list) {
			var meta = (list || []).filter(function (one) { return one && Number(one.match_id) === Number(id); })[0];
			var entry = compactTimeline(meta, acc);
			keep(entry || { miss: [Date.now(), Math.min(((kept && kept.miss[1]) || 0) + 1, STAT_BACKOFF.length)] });
			return entry || Promise.reject("no readings");
		});
	}

	// ---------- most built items ----------
	// The items a player buys the most, with his win % with them (hero: one hero's games; 0 all): [[item id, games,
	// wins]], most games first, ITEM_TOP of them, items in fewer than ITEM_MIN games left out. deadlock-api's item
	// stats for the player first; when it fails, the final builds of his last ITEM_RECENT normal games (asked 20 at a
	// time like the match list's, kept a week).
	var ITEM_TOP = 12, ITEM_MIN = 3, ITEM_RECENT = 60;
	function topItems(rows) {
		return rows.filter(function (row) { return row[1] >= ITEM_MIN; }).sort(function (a, b) {
			return b[1] - a[1] || b[2] - a[2];
		}).slice(0, ITEM_TOP);
	}
	function itemStats(acc, hero) {
		return cached("dlr_pv_is_" + acc + "_" + (hero || 0), 30 * MIN, function () {
			return api("/v1/analytics/item-stats?account_id=" + acc + "&game_mode=normal" +
				(hero ? "&hero_id=" + hero : "")).then(function (list) {
				var rows = (list || []).filter(function (stat) {
					return stat && stat.item_id && stat.matches > 0;
				}).map(function (stat) {
					return [stat.item_id, stat.matches, stat.wins || 0];
				});
				if (!rows.length) return Promise.reject("no item stats");
				return topItems(rows);
			}).catch(function (err) {
				if (/429|cooldown/.test(String(err))) return Promise.reject(err);
				return itemsFromBuilds(acc, hero);
			});
		});
	}
	function itemsFromBuilds(acc, hero) {
		return history(acc, false).then(function (hist) {
			var sel = hist.d.filter(function (m) {
				return counted(m) && !m[M.nat] && m[M.id] > 0 && (!hero || m[M.hero] === hero);
			}).slice(0, ITEM_RECENT);
			var ids = sel.map(function (m) { return m[M.id]; }), chain = Promise.resolve(), got = {};
			for (var i = 0; i < ids.length; i += 20) (function (part) {
				chain = chain.then(function () {
					return builds(acc, part).then(function (byMatch) {
						for (var matchId in byMatch) got[matchId] = byMatch[matchId];
					}, function () { });
				});
			})(ids.slice(i, i + 20));
			return chain.then(function () {
				var byItem = {};
				sel.forEach(function (m) {
					(got[m[M.id]] || []).forEach(function (item) {
						var entry = byItem[item] || (byItem[item] = [item, 0, 0]);
						entry[1]++; entry[2] += m[M.win];
					});
				});
				return topItems(Object.keys(byItem).map(function (item) { return byItem[item]; }));
			});
		});
	}

	// ---------- item cards ----------
	// What the shop tells of an item, for the mod's own card of it (dlr_pv.js itemCard): deadlock-api's asset list of
	// upgrades in the game's language (2 MB: kept compact in localStorage for ITEMS_MS), per item
	// [name, tier, cost, slot, sections]; a section: [innate | passive | active, its text, [[label, value], ...],
	// cooldown]
	var ITEMS_PREFIX = "dlr_pv_items_", ITEMS_MS = 2 * DAYMS, itemsMem = {};
	var FILL_IN = /\{[^}]*\}/g;
	// the asset texts are HTML with fill-ins: applied in this order, one after the other
	var PLAIN_TEXT = [[/<br\s*\/?>/gi, "\n"], [/<[^>]+>/g, ""], [/&nbsp;/g, " "], [/&amp;/g, "&"], [/&lt;/g, "<"],
		[/&gt;/g, ">"], [FILL_IN, ""], [/[ \t]+/g, " "], [/\n\s*/g, "\n"]];
	function itemText(markup) {
		var text = String(markup || "");
		PLAIN_TEXT.forEach(function (rule) { text = text.replace(rule[0], rule[1]); });
		return text.trim();
	}
	// a property's value as the card shows it; "" for none, zero, switched off or not a number
	function itemValue(prop) {
		var given = String(prop.value == null ? "" : prop.value).trim(), amount = Number(given);
		if (!given || !amount || !isFinite(amount) || given === String(prop.disable_value)) return "";
		var plus = amount > 0 && /\{s:sign\}/.test(prop.prefix || "") ? "+" : "";
		var unit = String(prop.postfix || "").replace(FILL_IN, "");
		return plus + Math.round(100 * amount) / 100 + unit;
	}
	// one tooltip section; null when it says nothing
	function itemSection(props, section) {
		var kind = section.section_type || "innate", texts = [], lines = new Map();
		function addLine(name) {
			var prop = props[name] || {}, hidden = /cooldown/.test(prop.css_class || "");
			var value = prop.label && !hidden ? itemValue(prop) : "";
			if (!value) return;
			var line = [itemText(prop.label), value];
			lines.set(line.join(""), lines.get(line.join("")) || line);
		}
		(section.section_attributes || []).forEach(function (part) {
			if (part.loc_string) texts.push(itemText(part.loc_string));
			[part.properties, part.elevated_properties, part.important_properties].forEach(function (names) {
				(names || []).forEach(addLine);
			});
		});
		if (!texts.length && !lines.size) return null;
		var cooldown = kind === "active" && props.AbilityCooldown ? itemValue(props.AbilityCooldown) : "";
		return [kind, texts.join("\n"), Array.from(lines.values()), cooldown];
	}
	function compactItem(item) {
		var props = item.properties || {};
		var sections = (item.tooltip_sections || []).map(function (section) {
			return itemSection(props, section);
		}).filter(Boolean);
		// (no sections: the description alone)
		var about = item.description;
		var only = !sections.length && about && (about.desc || about.passive || about.active);
		if (only) sections.push(["innate", itemText(only), [], ""]);
		return [itemText(item.name), item.item_tier || 0, item.cost || 0, item.item_slot_type || "", sections];
	}
	function fetchItemTable(lang) {
		return api("/v1/assets/items/by-type/upgrade?language=" + lang).then(function (assets) {
			var table = {};
			(assets || []).filter(function (item) {
				return item && item.id && item.item_slot_type && item.item_tier;
			}).forEach(function (item) { table[item.id] = compactItem(item); });
			DLRPage.write(ITEMS_PREFIX + lang, { d: table });
			return table;
		});
	}
	// { item id: card } of every shop item: from this page, else the storage, else deadlock-api
	function itemTable(lang) {
		if (itemsMem[lang]) return Promise.resolve(itemsMem[lang]);
		var saved = DLRPage.read(ITEMS_PREFIX + lang, ITEMS_MS);
		var table = saved && saved.d ? Promise.resolve(saved.d) : fetchItemTable(lang);
		return table.then(function (cards) { return (itemsMem[lang] = cards); });
	}
	// the cards of these items ({ id: card }); another language than English that fails: the English ones
	function itemCards(lang, ids) {
		function cardsIn(language) {
			return itemTable(language).then(function (table) {
				var picked = {};
				ids.forEach(function (id) {
					if (table[id]) picked[id] = table[id];
				});
				return picked;
			});
		}
		var asked = /^[a-z]{2,20}$/.test(lang || "") ? lang : "english";
		return cardsIn(asked).catch(function (err) {
			return asked === "english" ? Promise.reject(err) : cardsIn("english");
		});
	}

	// ---------- per-hero stats ----------

	// which: "" / "all" (no range: null), "pre" (everything before Season 1), "cur" or a season number -> [start, end
	// (0: still going)], unix s; null for an unknown season
	function seasonRange(which) {
		if (!which || which === "all") return null;
		var list = DLRPage.seasons();
		if (which === "pre") return [1, list[0].start];
		var season = which === "cur" ? DLRPage.seasonAt(Date.now() / 1000) : list.find(function (one) {
			return String(one.n) === String(which);
		});
		return season ? [season.start, season.end || 0] : null;
	}
	function rangeQuery(range) {
		if (!range) return "";
		var until = range[1] ? "&max_unix_timestamp=" + range[1] : "";
		return "&min_unix_timestamp=" + range[0] + until;
	}
	// no range takes every time
	function inRange(time, range) { return !range || (time >= range[0] && (!range[1] || time < range[1])); }

	// 1.98 rebuild 8 (user 2026-12-14, saved answer first): while a pv job's first pass runs (keptFirst(state), set by
	// bridge-pv.js kfRun), cached() answers from a kept copy however old and counts it in state.stale; the second pass
	// (state off) then loads what was old as before
	var kfState = null;
	function keptFirst(state) { kfState = state || null; }

	// load() kept under key as { d: data } for ttl; when it fails, a copy from before
	function cached(key, ttl, load) {
		var young = DLRPage.read(key, ttl), hit = young || (kfState && DLRPage.read(key));
		if (hit) {
			if (!young) kfState.stale += 1;
			return Promise.resolve(hit.d);
		}
		function keep(data) {
			DLRPage.write(key, { d: data });
			return data;
		}
		function fallBack(err) {
			var old = DLRPage.read(key);
			return old ? old.d : Promise.reject(err);
		}
		return load().then(keep, fallBack);
	}

	// One hero of deadlock-api's hero-stats as [hero, games, wins, k, d, a, souls a game, hero damage a game, seconds
	// played, last played, accuracy, headshot rate, total hero damage, total objective damage, total souls, last hits,
	// denies]
	function heroStatRow(stat) {
		var games = stat.matches_played, played = stat.time_played || 0, minutes = played / 60;
		var measured = DLRPage.aimMeasured(stat);
		// (a rate a minute, over one game's minutes or all of them)
		function over(rate, span) { return Math.round((rate || 0) * span); }
		function share(part) { return Math.round(part * 1e4) / 1e4; }
		var counts = [stat.wins, stat.kills, stat.deaths, stat.assists].map(function (n) { return n || 0; });
		return [stat.hero_id, games].concat(counts, [
			over(stat.networth_per_min, minutes / games), over(stat.damage_per_min, minutes / games),
			played, stat.last_played || 0,
			measured ? share(stat.accuracy) : null,
			measured && typeof stat.crit_shot_rate === "number" ? share(stat.crit_shot_rate) : null,
			stat.total_player_damage || 0, stat.total_boss_damage || 0,
			over(stat.networth_per_min, minutes), over(stat.last_hits_per_min, minutes), over(stat.denies_per_match, games)
		]);
	}
	// those rows of a season and match mode ("" all), most played first
	function heroStats(acc, season, mode) {
		var path = "/v1/players/hero-stats?account_ids=" + acc + "&game_mode=normal" + rangeQuery(seasonRange(season));
		if (mode) path += "&match_mode=" + mode;
		function load() {
			return api(path).then(function (answer) {
				var out = [];
				for (var stat of answer || []) if (stat.matches_played > 0) out.push(heroStatRow(stat));
				return out.sort(function (a, b) { return b[1] - a[1]; });
			});
		}
		return cached("dlr_pv_hs_" + acc + "_" + season + "_" + mode, 10 * MIN, load);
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
	// wins, k, d, a, souls, hero damage]] (k .. hero damage a game; your VR_HEROES most played heroes in that time) as
	// rows, and rank: { hero: [their games, wins, k, d, a, souls, hero damage] } for every hero
	var VR_DAYS = 60, VR_MIN = 10, VR_KEEP = 12 * HOUR, VR_HEROES = 9, XH_KEEP = 3 * DAYMS, XH_DAYS = 30;
	function vrSince(days) {
		return Math.floor(Date.now() / DAYMS) * 86400 - (days || VR_DAYS) * 86400;
	}
	function vrBadges(tier) {
		return tier > 0 ? "&min_average_badge=" + (tier * 10 + 1) + "&max_average_badge=" + (tier * 10 + 6) : "";
	}
	// shot accuracy [13] and headshot rate [14] of a row are unknown where the accuracy isn't measured (shared.js
	// aimMeasured); also run on rows read back from storage, which may have been kept with zeros
	function aimRow(row) {
		if (row && !DLRPage.aimMeasured({ accuracy: row[13] })) row[13] = row[14] = null;
		return row;
	}
	function vrRow(list) {
		var avg = (list || [])[0];
		if (!avg || !avg.total_matches) return null;
		function num(field) { return typeof avg[field] === "number" && isFinite(avg[field]) ? avg[field] : 0; }
		function round3(value) { return Math.round(value * 1000) / 1000; }
		var out = [avg.total_matches, num("avg_duration_s"), num("avg_kills"), num("avg_deaths"), num("avg_assists"),
			num("avg_net_worth"), num("avg_last_hits"), num("avg_denies"), num("avg_player_damage"),
			num("avg_player_damage_taken"), num("avg_damage_mitigated"), num("avg_player_healing"),
			num("avg_self_healing"), num("avg_accuracy"), num("avg_crit_rate"), num("avg_permanent_buffs_per_min"),
			num("avg_gold_lane_creep") + num("avg_gold_lane_creep_orbs"),
			num("avg_gold_neutral_creep") + num("avg_gold_neutral_creep_orbs"),
			num("avg_gold_player") + num("avg_gold_player_orbs") + num("avg_gold_assists"),
			num("avg_gold_boss") + num("avg_gold_boss_orb") + num("avg_gold_team_bonus"),
			num("avg_gold_treasure") + num("avg_gold_breakable") + num("avg_gold_ability_assassinate") +
				num("avg_gold_item_goose_egg") + num("avg_gold_item_trophy_collector") + num("avg_gold_item_cultist_sacrifice")
		].map(round3);
		return aimRow(out);
	}
	// the player's side: the last VR_DAYS days, or all time with too few matches in them ([row, all])
	function vrMine(acc) {
		var since = vrSince();
		return cached("dlr_pv_vry_" + acc, 30 * MIN, function () {
			return api("/v1/analytics/game-stats?game_mode=normal&account_ids=" + acc + "&min_unix_timestamp=" +
				since).then(function (data) {
				var mine = vrRow(data);
				if (mine && mine[0] >= VR_MIN) return [mine, 0];
				return api("/v1/analytics/game-stats?game_mode=normal&account_ids=" + acc).then(function (allTime) {
					return [vrRow(allTime), 1];
				});
			});
		});
	}
	// (build 134, vsAll: "vs all players": the other side is every unranked match (match_mode=unranked, no badge filter);
	// the player's side stays as for vs rank)
	function vrMode(tier, vsAll) {
		return vsAll ? "&match_mode=unranked" : vrBadges(tier);
	}
	function vsRank(acc, tier, vsAll) {
		tier = vsAll ? 0 : Math.max(0, Math.min(11, Math.floor(Number(tier) || 0)));
		var since = vrSince();
		var rank = cached("dlr_pv_vrr_" + (vsAll ? "u" : tier), VR_KEEP, function () {
			return api("/v1/analytics/game-stats?game_mode=normal&min_unix_timestamp=" + since +
				vrMode(tier, vsAll)).then(vrRow);
		});
		return Promise.all([vrMine(acc), rank]).then(function (both) {
			return { b: tier, u: vsAll ? 1 : 0, all: both[0][1], y: aimRow(both[0][0]), r: aimRow(both[1]) };
		});
	}
	function vsRankHeroes(acc, tier, all, vsAll) {
		tier = vsAll ? 0 : Math.max(0, Math.min(11, Math.floor(Number(tier) || 0)));
		var since = vrSince();
		var mine = cached("dlr_pv_vrhy_" + acc + "_" + (all ? 1 : 0), 30 * MIN, function () {
			return api("/v1/players/hero-stats?account_ids=" + acc + "&game_mode=normal" +
				(all ? "" : "&min_unix_timestamp=" + since));
		});
		var rank = cached("dlr_pv_vrhr_" + (vsAll ? "u" : tier), VR_KEEP, function () {
			return api("/v1/analytics/hero-stats?game_mode=normal&min_unix_timestamp=" + since +
				vrMode(tier, vsAll)).then(function (list) {
				var out = {};
				(list || []).forEach(function (row) {
					var games = row.matches || 0;
					if (games) out[row.hero_id] = [games, row.wins || 0, (row.total_kills || 0) / games,
						(row.total_deaths || 0) / games, (row.total_assists || 0) / games,
						(row.total_net_worth || 0) / games, (row.total_player_damage || 0) / games];
				});
				return out;
			});
		});
		function round1(value) { return Math.round(value * 10) / 10; }
		return Promise.all([mine, rank]).then(function (both) {
			// (rank: every hero's [games, wins, k, d, a, souls, hero damage] (a game) for the Vanilla view, whose heroes are
			// the game's most played ones)
			var rankRows = {};
			Object.keys(both[1] || {}).forEach(function (hero) {
				var theirs = both[1][hero];
				rankRows[hero] = [theirs[0], theirs[1], round1(theirs[2]), round1(theirs[3]), round1(theirs[4]),
					Math.round(theirs[5]), Math.round(theirs[6])];
			});
			return {
				rank: rankRows,
				rows: (both[0] || []).filter(function (row) { return row.matches_played > 0; })
					.sort(function (a, b) { return b.matches_played - a.matches_played; })
					.slice(0, VR_HEROES).map(function (row) {
						var games = row.matches_played, per = (row.time_played || 0) / 60 / games,
							theirs = both[1][row.hero_id] || [0, 0, 0, 0, 0, 0, 0];
						return [row.hero_id, games, row.wins || 0, round1((row.kills || 0) / games),
							round1((row.deaths || 0) / games), round1((row.assists || 0) / games),
							Math.round((row.networth_per_min || 0) * per), Math.round((row.damage_per_min || 0) * per),
							theirs[0], theirs[1], round1(theirs[2]), round1(theirs[3]), round1(theirs[4]),
							Math.round(theirs[5]), Math.round(theirs[6])];
					})
			};
		});
	}

	// all-time totals (or one hero's) for the stats tab: { t: [games, wins, k, d, a, objective dmg, hero dmg, souls,
	// last hits, denies, seconds played], acc: [value, percentile], hs: [value, percentile], h: [[hero, games]] }
	// (1.65, user 2026-12-09: hero-stats lags the match history (fewer games), so with the history's (deadlock-api's rows
	// only, list) normal games more than hero-stats', games / wins / K/D/A / souls / last hits / denies / seconds come
	// from those games; damage stays hero-stats' (the history has none): hn = [its games, its seconds], so per match / per
	// minute damage divide by hero-stats' own games and time)

	// where each total is in a heroStats row
	var TOTAL_COLUMNS = [1, 2, 3, 4, 5, 13, 12, 14, 15, 16, 8];
	// which totals the history also has, and its column for each (null: one a match)
	var TOTALS_FROM_HISTORY = [[0, null], [1, "win"], [2, "k"], [3, "d"], [4, "a"], [7, "nw"], [8, "lh"], [9, "dn"],
		[10, "dur"]];

	function sumColumn(rows, at) {
		return rows.reduce(function (sum, one) { return sum + (one[at] || 0); }, 0);
	}
	// accuracy and headshot rate over the heroes that have both, each by its games: [accuracy, headshot rate] as
	// [value, percentile (not known here)], null without any
	function shotAverages(rows) {
		var measured = rows.filter(function (one) { return typeof one[10] === "number" && typeof one[11] === "number"; });
		var games = sumColumn(measured, 1);
		return [10, 11].map(function (at) {
			if (!games) return null;
			var weighted = measured.reduce(function (sum, one) { return sum + one[at] * one[1]; }, 0);
			return [Math.round(weighted / games * 1e4) / 1e4, null];
		});
	}
	function stats(acc, hero, list) {
		return heroStats(acc, "all", "").then(function (rows) {
			var picked = hero ? rows.filter(function (one) { return one[0] === hero; }) : rows;
			var totals = TOTAL_COLUMNS.map(function (at) { return sumColumn(picked, at); });
			var normal = (list || []).filter(function (m) {
				return !m[M.nat] && counted(m) && (!hero || m[M.hero] === hero);
			});
			var out = { t: totals, h: rows.map(function (one) { return [one[0], one[1]]; }) };
			if (normal.length > totals[0]) {
				out.hn = [totals[0], totals[10]];
				TOTALS_FROM_HISTORY.forEach(function (from) {
					var name = from[1];
					totals[from[0]] = !name ? normal.length : name === "win" ? normal.filter(function (m) { return m[M.win]; }).length
						: sumColumn(normal, M[name]);
				});
			}
			// (all heroes: the profile's own numbers, with their percentiles, when the bridge has them)
			var saved = !hero && typeof stored === "function" ? stored(acc) : null, profile = (saved && saved.p) || {};
			var shots = shotAverages(picked);
			out.acc = profile.acc || shots[0];
			out.hs = profile.hs || shots[1];
			return out;
		});
	}

	// The death model for the Vanilla Stats KDA (the game shows no deaths): per hero, from deadlock-api's history,
	// deaths and games and seconds split by win / loss, then the game's own matches deadlock-api lacks (M.nat). Those with
	// the K/D/A the mod read from their scoreboard (withKda: M.nat 2; build 151) count with their real deaths; the rest
	// (M.nat 1) get theirs estimated from that hero's deaths a minute in wins (or in losses), shrunk toward the
	// player's all-hero rate by DM_PRIOR games (the real game-only ones help that rate). { h: { hero: [win deaths, win
	// games, loss deaths, loss games, win secs, loss secs, nat games, nat wins, nat est. deaths ×10, kills + assists of
	// the deadlock-api games, known nat win games, known nat win deaths, known nat loss games, known nat loss deaths,
	// Street Brawl [14]-[17], non-bot secs, newest non-bot start, Played games, non-bot games (1.89)] },
	// a: [the same, all heroes], c: [hero-stats games (-1 without hs), history normal games, history bot games] }
	// (1.87: the games the game's per-hero Played counts, played(): ranked / unranked / placement / Street Brawl, Not
	// Scored ones over 2 min (1.88; list from withNatives with ns), no bots, no low priority, not left early (1.88); up
	// to 1.86 counted() only). Street Brawl games learn their own rates (1.87). The game side takes its base from here
	// whenever the history has the hero's games (dlr_pv.js estBase, build 151): hero-stats has no mode filter beyond
	// game_mode=normal (bots *unverified*).
	var DM_PRIOR = 10;
	function deathModel(list, hs) {
		var byHero = {}, all = emptyRow(), nat = [], bots = 0, norm = 0, rates = {}, allRates = [0, 0, 0, 0, 0, 0],
			sbRates = {}, sbAllRates = [0, 0, 0, 0, 0, 0];
		function emptyRow() { return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; }
		function row(hero) { return byHero[hero] || (byHero[hero] = emptyRow()); }
		// (1.87, user 2026-12-10: fewer deaths in Street Brawl: its games learn their own rates (sbRates / sbAllRates) and
		// add to [14]-[17] (Street Brawl games with real deaths: win deaths, win games, loss deaths, loss games), which
		// dlr_pv estDeaths takes out of the normal rates)
		function isSb(m) { return modeCode(m) === 9; }
		function sbAdd(m) {
			if (!isSb(m)) return;
			var col = m[M.win] ? 14 : 16;
			[row(m[M.hero]), all].forEach(function (target) { target[col] += m[M.d]; target[col + 1]++; });
		}
		// (deaths and seconds of every real normal game, deadlock-api's and the known game-only ones: the rates' base)
		function learn(m) {
			var table = isSb(m) ? sbRates : rates, col = m[M.win] ? 0 : 2, heroRates = table[m[M.hero]]
				|| (table[m[M.hero]] = [0, 0, 0, 0, 0, 0]);
			[heroRates, isSb(m) ? sbAllRates : allRates].forEach(function (target) {
				target[col] += m[M.d];
				target[col + 1]++;
				target[4 + col / 2] += m[M.dur] || 0;
			});
			sbAdd(m);
		}
		(list || []).forEach(function (m) {
			if (!m[M.nat] && m[M.gmode] === 1 && m[M.mode] === 3) bots++;
			// (1.87, user 2026-12-10: the games Played counts (played: Street Brawl and Not Scored Street Brawl too, no low
			// priority); up to 1.86 counted only, so every Street Brawl game was an estimate with no row to load)
			// (1.89, user 2026-12-10: Heroes tab Time played / Last played on Vanilla. Time counts every mode but bots,
			// deadlock-api's rows and the game's: [18] seconds, [21] games, [19] newest start; [20] the games Played counts)
			if (modeCode(m) !== 3) {
				var timeRow = row(m[M.hero]);
				[timeRow, all].forEach(function (target) {
					target[18] += m[M.dur] || 0;
					target[21]++;
					if (m[M.t] > target[19]) target[19] = m[M.t];
				});
				if (played(m)) { timeRow[20]++; all[20]++; }
			}
			if (!played(m)) return;
			if (m[M.nat] === 2 && typeof m[M.d] === "number") {
				var knownRow = row(m[M.hero]), knownCol = m[M.win] ? 10 : 12;
				[knownRow, all].forEach(function (target) { target[knownCol]++; target[knownCol + 1] += m[M.d]; });
				return learn(m);
			}
			if (m[M.nat]) return nat.push(m);
			if (typeof m[M.d] !== "number") return;
			norm++;
			var col = m[M.win] ? 0 : 2, heroRow = row(m[M.hero]);
			heroRow[col] += m[M.d]; heroRow[col + 1]++; heroRow[4 + col / 2] += m[M.dur] || 0;
			all[col] += m[M.d]; all[col + 1]++; all[4 + col / 2] += m[M.dur] || 0;
			var killsAssists = (m[M.k] || 0) + (m[M.a] || 0);
			heroRow[9] += killsAssists; all[9] += killsAssists;
			learn(m);
		});
		// deaths a second in wins (o 0) or losses (o 2): the hero's, shrunk toward the all-hero rate
		// (1.87: sb: from Street Brawl games (the hero's, shrunk toward the player's Street Brawl rate); none known: the
		// normal rate)
		function rate(hero, col, sb) {
			var table = rates, allTable = allRates;
			if (sb && sbAllRates[col + 1] > 0) { table = sbRates; allTable = sbAllRates; }
			var heroRates = table[hero] || [0, 0, 0, 0, 0, 0], allSecs = allTable[4 + col / 2],
				allRate = allSecs > 0 ? allTable[col] / allSecs : 0, avgSecs = allTable[col + 1] ? allSecs / allTable[col + 1] : 0;
			return (heroRates[col] + DM_PRIOR * avgSecs * allRate) / Math.max(1, heroRates[4 + col / 2] + DM_PRIOR * avgSecs);
		}
		nat.forEach(function (m) {
			var sb = isSb(m) && sbAllRates[(m[M.win] ? 0 : 2) + 1] > 0, table = sb ? sbRates : rates,
				allTable = sb ? sbAllRates : allRates;
			var heroRow = row(m[M.hero]), heroRates = table[m[M.hero]] || [0, 0, 0, 0, 0, 0], col = m[M.win] ? 0 : 2;
			var dur = m[M.dur] || (heroRates[col + 1] ? heroRates[4 + col / 2] / heroRates[col + 1]
				: allTable[col + 1] ? allTable[4 + col / 2] / allTable[col + 1] : 0);
			var est = rate(m[M.hero], col, sb) * dur;
			heroRow[6]++; heroRow[7] += m[M.win] ? 1 : 0; heroRow[8] += est;
			all[6]++; all[7] += m[M.win] ? 1 : 0; all[8] += est;
		});
		function finalRow(heroRow) { return heroRow.slice(0, 8).concat([Math.round(heroRow[8] * 10)], heroRow.slice(9)); }
		var heroes = {}, hsGames = 0;
		Object.keys(byHero).forEach(function (hero) { heroes[hero] = finalRow(byHero[hero]); });
		(hs || []).forEach(function (row) { hsGames += (row && row[1]) || 0; });
		return { h: heroes, a: finalRow(all), c: [hs ? hsGames : -1, norm, bots] };
	}

	// ---------- teammates / opponents ----------

	// Steam names (and friends) of players: asked STEAM_CHUNK at a time (each answer carries every one's friends: one
	// for 60 players is ~0.5 MB, which a slow or cut line may never get whole), names kept (NAMES_KEY, NAMES_MAX, the
	// newest) so a failed answer still has the ones known before
	var STEAM_CHUNK = 15, NAMES_KEY = "dlr_pv_names", NAMES_MAX = 3000;
	// account -> [name, when it was answered]
	function keptNames() {
		var saved = DLRPage.read(NAMES_KEY, 365 * DAYMS);
		return (saved && saved.m) || {};
	}
	function keepNames(names) {
		var accounts = Object.keys(names), surplus = accounts.length - NAMES_MAX;
		if (surplus > 0) {
			accounts.sort(function (a, b) { return names[a][1] - names[b][1]; });
			accounts.slice(0, surplus).forEach(function (acc) { delete names[acc]; });
		}
		DLRPage.write(NAMES_KEY, { m: names });
	}
	// (1.98 rebuild 5) the names kept from earlier answers, without asking: {account: {n, f: [], old: 1}}; into adds
	// them to profiles already there
	function steamKnown(accs, names, into) {
		var from = names || keptNames(), out = into || {};
		for (var acc of accs) {
			var entry = from[acc];
			if (entry && !out[acc]) out[acc] = { n: entry[0], f: [], old: 1 };
		}
		return out;
	}
	// {account: {n: name, f: [friend accounts]}} of these accounts
	function steamProfiles(accs) {
		if (!accs.length) return Promise.resolve({});
		var names = keptNames(), requests = [];
		function none() { return []; }
		for (var from = 0; from < accs.length; from += STEAM_CHUNK)
			requests.push(api("/v1/players/steam?account_ids=" + accs.slice(from, from + STEAM_CHUNK).join(",")).catch(none));
		return Promise.all(requests).then(function (answers) {
			var profiles = {}, named = 0;
			answers.forEach(function (answer) {
				(answer || []).forEach(function (player) {
					var id = player.account_id, name = player.personaname || "";
					var friends = (player.friends || []).map(function (friend) { return friend.account_id; });
					profiles[id] = { n: name, f: friends };
					if (!name) return;
					names[id] = [name, Date.now()];
					named += 1;
				});
			});
			steamKnown(accs, names, profiles);
			if (named) keepNames(names);
			return profiles;
		});
	}

	// The K/D/A sums of some games: known = how many had numbers
	function newTally() { return { games: 0, wins: 0, known: 0, sums: [0, 0, 0] }; }
	function addGame(tally, m, kda) {
		tally.games += 1;
		tally.wins += m[M.win];
		if (!kda) return;
		tally.known += 1;
		kda.forEach(function (value, i) { tally.sums[i] += value || 0; });
	}

	// { r: [[account, name, games, wins, last played together, friend, badge (tier * 10 + subrank, 0 none, -1 unknown),
	// badge from an earlier season, my kills, deaths, assists in those games, those games found in my history, my most
	// played hero in them, the last 5 of them newest first ("W" / "L"), my win % in them minus my usual win % (points,
	// null when unknown; side "with": my party games, as Duo Score; side "vs": all my games), Duo Score (side "with",
	// DUO_MIN games or more; else null), how many of those games have kills / deaths / assists (not the game's own
	// rows)]], s: [party games, party wins, solo games, solo wins, party k, d, a, solo k, d, a, party / solo games with k,
	// d, a] (side "with") , b: [name, games, wins] best duo }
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
	function setNl(map) { NL = map || {}; }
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
			var board = sb[id], mine = board && board.p && board.p[acc];
			if (!/^\d+$/.test(id) || apiIds[id] || !Array.isArray(mine) || !mine[9]) return;
			var m = byId[id];
			if (!m && board.st > 15e8 && board.dur > 0) {
				var bestIdx = -1, bestScore = 1e9;
				noId.forEach(function (row, i) {
					if (!row || Math.abs(row[M.t] - board.st) > 180 || Math.abs(row[M.dur] - board.dur) > 3) return;
					var score = Math.abs(row[M.t] - board.st) / 60 + Math.abs(row[M.dur] - board.dur);
					if (score < bestScore) { bestScore = score; bestIdx = i; }
				});
				if (bestIdx >= 0) { m = noId[bestIdx]; noId[bestIdx] = null; }
			}
			if (!m) return;
			used[m[M.id] > 0 ? "i" + m[M.id] : "t" + m[M.t]] = 1;
			var copy = m.slice();
			copy[M.id] = Number(id); copy[M.k] = Number(mine[0]) || 0; copy[M.d] = Number(mine[1]) || 0;
			copy[M.a] = Number(mine[2]) || 0; copy[M.nat] = 2;
			var mates = [], enemies = [];
			Object.keys(board.p).forEach(function (playerAcc) {
				var player = board.p[playerAcc];
				if (playerAcc === String(acc) || !Array.isArray(player) || !player[9]) return;
				(player[9] === mine[9] ? mates : enemies).push(Number(playerAcc));
			});
			out.push([copy, mates, enemies]);
		});
		Object.keys(byId).forEach(function (id) { used["i" + id] || out.left.push(byId[id]); });
		noId.forEach(function (row) { row && !used["t" + row[M.t]] && out.left.push(row); });
		// (out.all: every game-only row, bots / Street Brawl / lobbies too, for the line's "not ranked or unranked")
		out.all = out.left.slice();
		out.cant = out.left.filter(function (m) { return counted(m) && isNl(m); });
		out.left = out.left.filter(function (m) { return counted(m) && !isNl(m); });
		return out;
	}

	// (1.64, user 2026-12-09: the Matches tab's Vanilla line) [loaded, not loaded] game-only matches under the tab's
	// other filters (filter: hero, mode, res, season, day). van 2 "To load for Teammates": as Teammates counts them
	// (counted modes; loaded = scoreboard kept with teams, sbGames). van 1 "Vanilla only": every game-only row; loaded =
	// its K/D/A is known (withKda, M.nat 2), not loaded = the rows the list shows (M.nat 1)
	function vanCounts(acc, mh, sb, kda, filter) {
		var filters = { hero: filter.hero, mode: filter.mode, res: filter.res, awards: filter.awards, season: filter.season, day: filter.day };
		if (filter.van === 2) {
			var games = sbGames(acc, mh, sb), cantTeams = games.cant ? matches(games.cant, filters).length : 0,
				teamCounts = [matches(games.map(function (entry) { return entry[0]; }).filter(counted), filters).length,
					matches(games.left, filters).length];
			// ([2]: can't be loaded, 1.80; only when any)
			return cantTeams ? teamCounts.concat([cantTeams]) : teamCounts;
		}
		// (1.87, user 2026-12-10: the Not Scored rows Played counts count too (their deaths are in the estimate, loading
		// them makes it real); 1.88: every mode but the 2 min ones (played()), 1.87 Street Brawl only)
		var rows = matches(withKda(withNatives(acc, mh, 1), kda), filters).filter(function (m) {
			return !m[M.ns] || played(m);
		}),
			cantRows = rows.filter(function (m) { return m[M.nat] === 1 && isNl(m); }).length,
			rowCounts = [rows.filter(function (m) { return m[M.nat] === 2; }).length, rows.filter(function (m) {
				return m[M.nat] === 1 && !isNl(m);
			}).length];
		return cantRows ? rowCounts.concat([cantRows]) : rowCounts;
	}
	// (1.72, user 2026-12-09) the rows "Vanilla only (Ranked + Unranked)" shows as not loaded (sbGames left: no kept
	// scoreboard with the teams, also ones whose K/D/A is known from an older scoreboard): { "i<id>" / "t<start>": 1 }
	function needTeams(acc, mh, sb) {
		var out = {};
		var games = sbGames(acc, mh, sb);
		games.left.forEach(function (m) { out[m[M.id] > 0 ? "i" + m[M.id] : "t" + m[M.t]] = 1; });
		// (1.80: can't be loaded: 3)
		(games.cant || []).forEach(function (m) { out["i" + m[M.id]] = 3; });
		return out;
	}
	// 1.60 rebuild (user 2026-12-09): a game-only match's K/D/A estimated (the game's own rows have none): that hero's
	// kills, deaths, assists a second in wins (or in losses), shrunk toward the all-hero rate by DM_PRIOR games, times
	// its length (or the usual length). Rates from every counted game with real K/D/A in list. -> function(m) -> [k, d, a]
	function kdaRates(list) {
		var rates = {}, allRates = emptyRates();
		function emptyRates() { return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; }
		(list || []).forEach(function (m) {
			if (!counted(m) || m[M.nat] === 1 || typeof m[M.d] !== "number" || !(m[M.dur] > 0)) return;
			var col = m[M.win] ? 0 : 5, heroRow = rates[m[M.hero]] || (rates[m[M.hero]] = emptyRates());
			[heroRow, allRates].forEach(function (target) {
				target[col] += m[M.k] || 0;
				target[col + 1] += m[M.d];
				target[col + 2] += m[M.a] || 0;
				target[col + 3] += m[M.dur];
				target[col + 4]++;
			});
		});
		return function (m) {
			var col = m[M.win] ? 0 : 5, heroRates = rates[m[M.hero]] || emptyRates(),
				avgSecs = allRates[col + 4] ? allRates[col + 3] / allRates[col + 4] : 0;
			var dur = m[M.dur] > 0 ? m[M.dur] : heroRates[col + 4] ? heroRates[col + 3] / heroRates[col + 4] : avgSecs;
			return [0, 1, 2].map(function (i) {
				var allRate = allRates[col + 3] > 0 ? allRates[col + i] / allRates[col + 3] : 0;
				return (heroRates[col + i] + DM_PRIOR * avgSecs * allRate) /
					Math.max(1, heroRates[col + 3] + DM_PRIOR * avgSecs) * dur;
			});
		};
	}
	// PROBE (1.60 rebuild 7): Teammates' cards vs the header, by where each row comes from and its mode (modeCode)
	function mtParts(acc, apiRows, sbx, range, cards) {
		var MODE_NAMES = { 4: "ranked", 1: "unranked", 8: "placement", 10: "lowpri", 3: "bots", 2: "lobby",
			9: "brawl", 7: "labs", 0: "other" };
		function inR(m) { return !(range && (m[M.t] < range[0] || (range[1] && m[M.t] >= range[1]))); }
		function describe(list) {
			var byMode = {}, total = 0, countedN = 0;
			list.forEach(function (m) {
				if (!inR(m)) return;
				var name = MODE_NAMES[modeCode(m)] || "other";
				if (!modeCode(m)) name += "(" + m[M.mode] + "/" + m[M.gmode] + ")";
				byMode[name] = (byMode[name] || 0) + 1; total++; counted(m) && countedN++;
			});
			return total + " rows, " + countedN + " counted {" + Object.keys(byMode).map(function (name) {
				return name + " " + byMode[name];
			}).join(", ") + "}";
		}
		var api = (apiRows || []).filter(function (m) { return !m[M.nat]; });
		var hdr = withNatives(acc, apiRows || []), gameOnly = hdr.filter(function (m) { return m[M.nat] === 1; });
		return "cards " + cards + ", header-style " + hdr.filter(function (m) { return counted(m) && inR(m); }).length +
			" | api: " + describe(api) + " | game-only: " + describe(gameOnly) +
			" | read with teams " + sbx.filter(function (entry) { return counted(entry[0]) && inR(entry[0]); }).length +
			", not yet " + sbx.left.filter(inR).length + ", range " + (range ? range[0] + "-" + (range[1] || "now") : "all");
	}
	function matesKey(acc, side, season, sb) {
		// (build 160: the key carries how many kept scoreboards have this player's team, so a new one shows at once)
		var nsb = 0;
		Object.keys(sb || {}).forEach(function (id) {
			var mine = sb[id] && sb[id].p && sb[id].p[acc];
			if (Array.isArray(mine) && mine[9]) nsb++;
		});
		// (Teammates' API / Vanilla box: sb only with Vanilla; null = deadlock-api's matches alone)
		return "dlr_pv_mt18_" + acc + "_" + side + "_" + season + "_" + (sb ? "v" + nsb : "a");
	}
	// (1.98 rebuild 4) the ranks loadMates left unknown (data.rp: deadlock-api's /rank answers that need a match-history
	// ask, bridge.html rankFix): resolves {account: [badge, earlier season]}, and puts them into data and its kept copy
	// (same time kept, so it still goes stale when it would have)
	function mateRanks(acc, side, season, sb, data) {
		var ask = (data && data.rp) || [];
		if (!ask.length || typeof rankFix !== "function") return Promise.resolve({});
		return rankFix(ask).then(function (fixed) {
			var out = {};
			(fixed || []).forEach(function (player) {
				var badge = typeof player.badge === "number" ? player.badge : 0;
				out[player.account_id] = [badge, player.pending && player.keptOld ? 1 : 0];
			});
			(data.r || []).forEach(function (row) {
				if (out[row[0]]) { row[6] = out[row[0]][0]; row[7] = out[row[0]][1]; }
			});
			delete data.rp;
			// (data.f: a Mode's answer, never written over the unfiltered kept copy)
			var key = matesKey(acc, side, season, sb), kept = !data.f && DLRPage.read(key);
			if (kept) DLRPage.put(key, JSON.stringify({ d: data, at: kept.at }));
			return out;
		});
	}
	// (1.98 rebuild 5) names and friend marks loadMates sent from what was kept (data.nl: players/steam took 7-16 s, and
	// held the whole answer back): resolves {account: [name, friend]} once Steam answers, and puts them into data and
	// its kept copy. The request loadMates started is reused (lateSteam); a kept copy still marked nl asks again
	var lateSteam = {}, STEAM_GRACE_MS = 300;
	function mateNames(acc, side, season, sb, data) {
		if (!data || !data.nl) return Promise.resolve({});
		var accs = [Number(acc)].concat((data.r || []).map(function (row) { return row[0]; }));
		var p = lateSteam[acc] || steamProfiles(accs);
		delete lateSteam[acc];
		return p.then(function (profiles) {
			var friends = mateFriends(acc, data.r || [], profiles), out = {};
			(data.r || []).forEach(function (row) {
				var name = profiles[row[0]] && profiles[row[0]].n;
				if (name) row[1] = String(name).slice(0, 32);
				row[5] = friends[row[0]] ? 1 : 0;
				out[row[0]] = [row[1], row[5]];
			});
			delete data.nl;
			// (estimated list: a friend Steam names now who is not in the rows was left out by the kept marks: the next
			// look builds the list again)
			var inRows = {}, leftOut = 0;
			(data.r || []).forEach(function (row) { inRows[row[0]] = 1; });
			if (data.e) Object.keys(friends).forEach(function (id) { if (!inRows[id] && profiles[id]) leftOut = 1; });
			data.miss = (data.r || []).some(function (row) { return !(profiles[row[0]] && profiles[row[0]].n); }) ? 1 : 0;
			var key = matesKey(acc, side, season, sb), kept = !data.f && DLRPage.read(key);
			if (kept) DLRPage.put(key, JSON.stringify({ d: data, at: leftOut ? 0 : data.miss ? kept.at : Math.max(kept.at, Date.now() - 5 * MIN) }));
			return out;
		});
	}
	// friends either way round (a private Steam friends list answers none, so a mate whose own list has this player
	// counts too); with a fresh answer (not only kept names) they are kept for the next early draw (FRIENDS_KEY)
	var FRIENDS_KEY = "dlr_pv_fr_";
	function mateFriends(acc, rows, profiles) {
		var friends = {}, myId = Number(acc), fresh = profiles[acc] && !profiles[acc].old;
		((profiles[acc] || {}).f || []).forEach(function (id) { friends[id] = 1; });
		rows.forEach(function (row) { if (((profiles[row[0]] || {}).f || []).indexOf(myId) >= 0) friends[row[0]] = 1; });
		if (fresh) {
			var keep = {}, before = (DLRPage.read(FRIENDS_KEY + acc, 365 * DAYMS) || {}).m || {};
			// (mates not in this list keep their old mark; the ones in it get the answer's)
			var inList = {};
			rows.forEach(function (row) { inList[row[0]] = 1; });
			Object.keys(before).forEach(function (id) { if (!inList[id]) keep[id] = 1; });
			Object.keys(friends).forEach(function (id) { keep[id] = 1; });
			DLRPage.write(FRIENDS_KEY + acc, { m: keep });
		} else {
			// (no fresh answer for this player: the marks kept from the last one stay)
			var kept = keptFriends(acc);
			Object.keys(kept).forEach(function (id) { friends[id] = 1; });
		}
		return friends;
	}
	function keptFriends(acc) { return (DLRPage.read(FRIENDS_KEY + acc, 365 * DAYMS) || {}).m || {}; }
	// mode: a Mode's numbers are worked out each time from the kept lists (not kept themselves)
	function mates(acc, side, season, sb, mode) {
		if (mode) return loadMates(acc, side, season, sb, mode);
		var key = matesKey(acc, side, season, sb);
		var kf = kfState;
		return cached(key, 15 * MIN, function () { return loadMates(acc, side, season, sb); }).then(function (data) {
			// (names missing: the next look asks again rather than keep account numbers for a quarter of an hour; not on a
			// saved-answer-first pass: it would make an old copy look 14 min old, and the second pass would keep it)
			if (data && data.miss && !kf) DLRPage.put(key, JSON.stringify({ d: data, at: Date.now() - 14 * MIN }));
			return data;
		});
	}

	var SP_EMPTY = "dlr_pv_spe2_", SP_EMPTY_MS = 3 * DAYMS;
	// the matches with one player: {match id: 1}; "with" = on this player's team (deadlock-api's party list, the same team
	// list when that one is empty, as Teammates), plus kept scoreboards of game-only matches. brawl: Street Brawl too
	// (deadlock-api leaves it out unless asked); the match list's filter asks for it, the drawer's numbers (mateRows) don't
	function mateIds(acc, mate, side, sb, brawl) {
		var base = "/v1/players/" + acc + (side === "with" ? "/mate-stats?" : "/enemy-stats?") + "min_matches_played=1" +
			(brawl ? "&game_mode=normal,street_brawl" : "");
		var find = function (list) {
			return (list || []).filter(function (row) { return Number(side === "with" ? row.mate_id : row.enemy_id) === mate; })[0];
		};
		var ask = side === "with" ? api(base + "&same_party=true").then(function (list) { return find(list) || api(base).then(find); }) : api(base).then(find);
		return Promise.all([ask, history(acc, false)]).then(function (both) {
			var ids = {};
			((both[0] && both[0].matches) || []).forEach(function (id) { ids[id] = 1; });
			sbGames(acc, both[1].d, sb).forEach(function (entry) {
				if (entry[side === "with" ? 1 : 2].indexOf(mate) >= 0) ids[entry[0][M.id]] = 1;
			});
			return ids;
		});
	}
	// who was in this player's party in match id: account ids ([] = none, or deadlock-api has no party flag for them)
	// ids: players of the match; those who are Steam friends of acc (either way, as Teammates marks them: mateFriends)
	// are added to the party
	function partyOf(acc, id, ids) {
		var friends = !ids || !ids.length ? Promise.resolve([]) : steamProfiles([Number(acc)].concat(ids)).then(function (profiles) {
			var all = mateFriends(acc, ids.map(function (x) { return [x]; }), profiles);
			return ids.filter(function (x) { return all[x]; });
		});
		// (user 2026-12-23: also everyone on the Teammates "with" list: ever in the party; when deadlock-api flags no
		// party for this player, the list's own estimate, shared.js partyLike)
		var party = cached("dlr_pv_pm1_" + acc, 30 * MIN, function () {
			return api("/v1/players/" + acc + "/mate-stats?same_party=true&min_matches_played=1").then(function (list) {
				var out = {};
				(list || []).forEach(function (row) { (row.matches || []).slice(-200).forEach(function (match) { (out[match] = out[match] || []).push(row.mate_id); }); });
				return out;
			});
		}).then(function (byMatch) {
			var ever = [];
			Object.keys(byMatch).forEach(function (key) { ever = ever.concat(byMatch[key]); });
			if (ever.length || !ids || !ids.length) return { now: byMatch[id] || [], ever: ever };
			return cached("dlr_pv_pmp2_" + acc, 30 * MIN, function () {
				return api("/v1/players/" + acc + "/mate-stats?min_matches_played=" + DLRPage.MATE_MIN).then(function (list) {
					return (list || []).filter(function (row) { return DLRPage.partyLike(row.matches_played, row.matches); })
						.map(function (row) { return row.mate_id; });
				});
			}).then(function (top) { return { now: byMatch[id] || [], ever: top }; });
		});
		return Promise.all([party, friends]).then(function (both) {
			var ever = both[0].ever.map(String), out = both[0].now.slice(), have = out.map(String);
			(ids || []).forEach(function (x) {
				if (have.indexOf(String(x)) < 0 && (ever.indexOf(String(x)) >= 0 || both[1].indexOf(x) >= 0)) out.push(x);
			});
			return out;
		});
	}

	// ---------- the drawers' Vs Others rows ----------
	// Both sides in vrRow's shape (match totals; [1] the length). A row made from one match's details also has [21]
	// objective damage, which game-stats lacks. Shot, crit and buff numbers a match lacks are null.
	function finalRow(player, duration) {
		var snaps = (player.stats || []).filter(function (snap) { return snap && typeof snap.player_damage === "number"; });
		if (!snaps.length) return null;
		var s = snaps.reduce(function (a, b) { return (b.time_stamp_s || 0) >= (a.time_stamp_s || 0) ? b : a; });
		function ratio(a, b) { return b > 0 ? a / b : null; }
		var buffs = player.power_up_buffs ? player.power_up_buffs.reduce(function (n, b) {
			return n + (b.is_permanent ? b.value || 0 : 0);
		}, 0) : null;
		return aimRow([1, duration || 0, player.kills || 0, player.deaths || 0, player.assists || 0, player.net_worth || 0,
			player.last_hits || 0, player.denies || 0, s.player_damage || 0, s.player_damage_taken || 0,
			s.damage_mitigated || 0, s.player_healing || 0, s.self_healing || 0,
			ratio(s.shots_hit || 0, (s.shots_hit || 0) + (s.shots_missed || 0)),
			ratio(s.hero_bullets_hit_crit || 0, s.hero_bullets_hit || 0),
			null === buffs || !(duration > 0) ? null : buffs / (duration / 60), 0, 0, 0, 0, 0, s.boss_damage || 0]);
	}
	function avgRows(rows) {
		return rows[0].map(function (v, i) {
			if (i === 0) return rows.length;
			var known = rows.filter(function (r) { return r[i] !== null; });
			if (!known.length) return null;
			return Math.round(1000 * known.reduce(function (a, r) { return a + r[i]; }, 0) / known.length) / 1000;
		});
	}
	// {match id: {account: row}} of up to 20 matches, the named accounts only
	function finalRows(ids, accs) {
		return api("/v1/matches/metadata?match_ids=" + ids.join(",") + "&include_info=true&include_player_info=true" +
			"&include_player_kda=true&include_player_stats=true&account_ids=" + accs.join(",") + "&only_filtered_players=true")
			.then(function (list) {
				var out = {};
				(list || []).forEach(function (meta) {
					var rows = out[meta.match_id] = {};
					(meta.players || []).forEach(function (player) {
						var row = finalRow(player, meta.duration_s);
						if (row) rows[player.account_id] = { r: row, team: String(player.team) };
					});
				});
				return out;
			});
	}
	function gameStats(query) {
		return api("/v1/analytics/game-stats?game_mode=normal" + query).then(vrRow);
	}
	// y: this player on the hero (the last VR_DAYS days, all time with too few), r: the others at the rank on it
	function heroRows(acc, hero, tier, vsAll) {
		hero = Math.floor(Number(hero) || 0);
		tier = vsAll ? 0 : Math.max(0, Math.min(11, Math.floor(Number(tier) || 0)));
		var mine = "&account_ids=" + acc + "&hero_ids=" + hero, since = "&min_unix_timestamp=" + vrSince();
		var y = cached("dlr_pv_xhy_" + acc + "_" + hero, 30 * MIN, function () {
			// (the list's kept hero stats already tell when the recent ones are too few: one ask, not two)
			var kept = DLRPage.read("dlr_pv_vrhy_" + acc + "_0", 30 * MIN), all = DLRPage.read("dlr_pv_vry_" + acc, 30 * MIN);
			var few = !!(all && all.d && all.d[1]) || !!(kept && kept.d && !(kept.d || []).some(function (row) {
				return row.hero_id === hero && row.matches_played >= VR_MIN;
			}));
			if (few) return gameStats(mine);
			return gameStats(mine + since).then(function (row) { return row && row[0] >= VR_MIN ? row : gameStats(mine); });
		});
		// (each hero's own slow query, so XH_DAYS only, about twice as fast as VR_DAYS with near the same averages (user
		// 2026-12-23), and kept XH_KEEP, longer than the other rank sides)
		var r = cached("dlr_pv_xhr30_" + hero + "_" + (vsAll ? "u" : tier), XH_KEEP, function () {
			return gameStats("&hero_ids=" + hero + "&min_unix_timestamp=" + vrSince(XH_DAYS) + vrMode(tier, vsAll));
		});
		return Promise.all([y, r]).then(function (both) { return { y: aimRow(both[0]), r: aimRow(both[1]) }; });
	}
	// y: one match of this player, r: the player's usual on that hero (all time)
	function matchRows(acc, id, hero) {
		hero = Math.floor(Number(hero) || 0);
		var y = cached("dlr_pv_xm_" + acc + "_" + id, DAYMS, function () {
			return finalRows([id], [acc]).then(function (all) {
				var mine = (all[id] || {})[acc];
				return mine ? mine.r : Promise.reject("no details");
			});
		});
		var r = cached("dlr_pv_xhu_" + acc + "_" + hero, 30 * MIN, function () {
			return gameStats("&account_ids=" + acc + "&hero_ids=" + hero);
		});
		return Promise.all([y, r]).then(function (both) { return { y: aimRow(both[0]), r: aimRow(both[1]) }; });
	}
	// y / r: this player's and the other's average over their newest shared matches (side "with": one team, "vs": two);
	// n: how many of them had details for both
	function mateRows(acc, mate, side, sb) {
		return cached("dlr_pv_xt_" + acc + "_" + mate + "_" + side, 15 * MIN, function () {
			return mateIds(acc, Number(mate), side, sb).then(function (byId) {
				var ids = Object.keys(byId).map(Number).filter(function (id) { return id > 0; })
					.sort(function (a, b) { return b - a; }).slice(0, 20);
				if (!ids.length) return { n: 0, y: null, r: null };
				return finalRows(ids, [acc, mate]).then(function (all) {
					var y = [], r = [];
					Object.keys(all).forEach(function (id) {
						var me = all[id][acc], him = all[id][mate];
						if (!me || !him || (me.team === him.team) !== (side !== "vs")) return;
						y.push(me.r);
						r.push(him.r);
					});
					return y.length ? { n: y.length, y: avgRows(y), r: avgRows(r) } : { n: 0, y: null, r: null };
				});
			});
		});
	}

	// a promise's value if it is there within STEAM_GRACE_MS, else nothing
	function withinGrace(promise) {
		return Promise.race([promise, new Promise(function (ok) { setTimeout(ok, STEAM_GRACE_MS); })]);
	}
	// deadlock-api's mate-stats / enemy-stats rows as [account, games, wins, [match ids]], most games first
	function mateStatRows(answer, side) {
		var who = side === "with" ? "mate_id" : "enemy_id";
		var rows = (answer || []).map(function (stat) {
			return [stat[who], stat.matches_played, stat.wins || 0, stat.matches || []];
		});
		rows.sort(function (a, b) { return b[1] - a[1]; });
		return rows;
	}
	// What is kept for Teammates: r the rows shown; est 1 when they are a guess at the party; a / p the accounts and the
	// match ids of every party mate on record, not only the listed ones (party / solo count them all)
	function partyRecord(party, shown, est) {
		var games = new Set();
		party.forEach(function (row) { row[3].forEach(function (id) { games.add(Number(id)); }); });
		return {
			a: party.map(function (row) { return row[0]; }),
			p: Array.from(games).sort(function (a, b) { return a - b; }),
			r: shown,
			est: est
		};
	}
	// deadlock-api's party flag is missing for some accounts' matches (same_party=true answers [] for them, while the
	// same query for a friend lists them): then the plain same-team list is used, and only the Steam friends of this
	// player, or the rows shared.js partyLike counts, are kept as the people they play with (est). Missing = no party
	// row for all time: a season that is empty for a player with party data had no party games
	function estimatedParty(acc, range) {
		// (the player's own friend list, to find friends below the 60 most played: not waited for long, the kept marks
		// stand in)
		var steam = steamProfiles([Number(acc)]);
		var path = "/v1/players/" + acc + "/mate-stats?" + (range + "&min_matches_played=2").slice(1);
		return api(path).then(function (answer) {
			return withinGrace(steam).then(function (profiles) {
				var friends = keptFriends(acc), rows = mateStatRows(answer, "with");
				var own = profiles && profiles[acc];
				((own && own.f) || []).forEach(function (id) { friends[id] = 1; });
				var likely = new Set(rows.filter(function (row) {
					return friends[row[0]] || DLRPage.partyLike(row[1], row[3]);
				}));
				// (shown: the 60 most played, plus every row that counts)
				var shown = rows.filter(function (row, at) { return at < 60 || likely.has(row); });
				return partyRecord(Array.from(likely), shown, 1);
			});
		});
	}
	// the party list from deadlock-api's own flag, the estimate when it has none
	function flaggedParty(acc, season, range) {
		function estimate() { return estimatedParty(acc, range); }
		// (1.98 rebuild 4: an account without party data is asked the plain list at once for SP_EMPTY_MS (the empty ask
		// cost 7-9 s every time); the page's kept flag "dlr_pv_spe2_<acc>" (also written by bridge-ranks.js partyMates))
		if (DLRPage.read(SP_EMPTY + acc, SP_EMPTY_MS)) return estimate();
		var base = "/v1/players/" + acc + "/mate-stats?same_party=true";
		// (party mates: 1 game is asked for, so the boxes count every party game; the list starts at 2)
		return api(base + range + "&min_matches_played=1").then(function (answer) {
			var every = mateStatRows(answer, "with");
			function listed() {
				var shown = every.filter(function (row) { return row[1] >= 2; }).slice(0, 60);
				return partyRecord(every, shown, 0);
			}
			function unflagged() {
				DLRPage.write(SP_EMPTY + acc, { d: 1 });
				return estimate();
			}
			if (every.length) return listed();
			if (season === "all") return unflagged();
			return api(base + "&min_matches_played=1").then(function (ever) {
				return (ever || []).length ? listed() : unflagged();
			});
		});
	}
	// Kept under a key of its own, without the kept-scoreboard count (1.75): a newly saved scoreboard only redoes the
	// merge in loadMates, and a failed ask (429 hold, network) falls back to the kept list.
	function mateList(acc, side, season) {
		return cached("dlr_pv_mtl2_" + acc + "_" + side + "_" + season, 15 * MIN, function () {
			var range = rangeQuery(seasonRange(season));
			if (side === "with") return flaggedParty(acc, season, range);
			var path = "/v1/players/" + acc + "/enemy-stats?" + (range + "&min_matches_played=2").slice(1);
			return api(path).then(function (answer) {
				return { r: mateStatRows(answer, side).slice(0, 60), est: 0 };
			});
		});
	}

	function loadMates(acc, side, season, sb, mode) {
		var load = mateList(acc, side, season);
		return Promise.all([load, history(acc, false).catch(function () { return { d: [] }; })]).then(function (both) {
			var kept = both[0], mh = both[1].d, startOf = {}, byId = {};
			var est = kept.est, partyAccs = kept.a || [], partyGames = kept.p || [];
			// (copies: the merge below replaces rows, never edits the kept ones)
			var list = kept.r.map(function (row) { return [row[0], row[1], row[2], (row[3] || []).slice()]; });
			// (build 160: the game-only matches with a read scoreboard and teams join the history here)
			var sbx = sbGames(acc, mh, sb);
			if (sbx.length) mh = mh.concat(sbx.map(function (entry) { return entry[0]; })).sort(function (a, b) {
				return b[M.t] - a[M.t];
			});
			// (rank points are worked out from the whole history, whatever the Mode)
			var full = mh;
			if (mode) mh = mh.filter(function (m) { return modeOk(m, mode); });
			mh.forEach(function (m) { startOf[m[M.id]] = m[M.t]; byId[m[M.id]] = m; });
			// (my overall win % over the same time range, for the "with / against them" difference)
			var range = seasonRange(season), all = [0, 0, 0, 0, 0];
			// (Vanilla: [game-only matches counted, game-only matches without a scoreboard with teams] in the range)
			var inR1 = function (match) { return inRange(match[M.t], range); };
			// [2]: game-only matches not counted at all (bots, Street Brawl, lobbies...), [3]: the game's rows kept here
			var vn = sb ? [sbx.filter(function (entry) { return counted(entry[0]) && inR1(entry[0]); }).length,
				sbx.left.filter(inR1).length,
				(sbx.all || []).filter(function (match) { return !counted(match) && inR1(match); }).length,
				natives(acc).length] : null;
			mh.forEach(function (m) {
				if (!counted(m) || !inR1(m)) return;
				all[0]++; all[1] += m[M.win];
				if (m[M.nat] !== 1) { all[2] += m[M.k] || 0; all[3] += m[M.d] || 0; all[4] += m[M.a] || 0; }
			});
			var ranks = list.length ? api("/v1/players/rank?account_ids=" +
				list.map(function (row) { return row[0]; }).join(",")).then(function (rankList) {
				// (build 137: an answer without the newest match's rank data keeps the last known badge, bridge.html rankFix;
				// 1.98 rebuild 4: only a kept one here, no match-history asks (3-9 of them, up to 10 s each, held the answer
				// back): those players go out as unknown (-1) in data.rp, and mateRanks asks them after the answer is sent)
				return typeof rankFix === "function" ? rankFix(rankList, 1) : rankList;
			}).then(function (rankList) {
				var out = {}, start = DLRPage.seasonAt(Date.now() / 1000).start;
				(rankList || []).forEach(function (player) {
					if (player.ask) return void (out[player.account_id] = [-1, 0, player]);
					var badge = typeof player.badge === "number" ? player.badge : 0,
						lastStart = player.last_match && player.last_match.start_time;
					out[player.account_id] = [badge,
						player.pending ? (player.keptOld ? 1 : 0) : badge > 0 && lastStart && start && lastStart < start ? 1 : 0];
				});
				return out;
			}, function () { return {}; }) : Promise.resolve({});
			// (1.98 rebuild 5: Steam's answer is waited for only when it is in by the time the ranks are; else the kept
			// names and friend marks go now, data.nl, and mateNames sends Steam's later. Rebuild 7: the estimated list
			// too (est: friends pick its rows; the kept marks pick them now, and a new friend left out makes the kept
			// copy go stale, mateNames))
			var steamAccs = [Number(acc)].concat(list.map(function (row) { return row[0]; })), steamIn = null,
				steamP = steamProfiles(steamAccs).then(function (p) { steamIn = p; return p; });
			return ranks.then(function (badges) {
				// (a short grace: Steam's answer close behind the ranks still goes in the first answer)
				return steamIn ? badges : withinGrace(steamP)
					.then(function () { return badges; });
			}).then(function (badges) {
				if (steamIn) return steamP.then(function (p) { return [p, badges, 0]; });
				lateSteam[acc] = steamP;
				return [steamKnown(steamAccs), badges, 1];
			}).then(function (answers) {
				var profiles = answers[0], badges = answers[1], namesLate = answers[2];
				var friends = namesLate ? keptFriends(acc) : mateFriends(acc, list, profiles);
				if (est) list = list.filter(function (row) { return friends[row[0]] || DLRPage.partyLike(row[1], row[3]); });
				// (build 160: each listed mate's games also get the game-only ones where they were on this player's team)
				if (sbx.length) list = list.map(function (row) {
					var add = sbx.filter(function (entry) {
						var m = entry[0];
						return entry[side === "with" ? 1 : 2].indexOf(Number(row[0])) >= 0 && counted(m)
							&& !(range && (m[M.t] < range[0] || (range[1] && m[M.t] >= range[1])));
					});
					if (!add.length) return row;
					var wins = 0;
					add.forEach(function (entry) { wins += entry[0][M.win] ? 1 : 0; });
					return [row[0], row[1] + add.length, row[2] + wins, row[3].concat(add.map(function (entry) {
						return entry[0][M.id];
					}))];
				});
				// (a Mode: each mate's games are the listed ones of that mode)
				if (mode) list = list.map(function (row) {
					var ids = row[3].filter(function (id) { return byId[id]; }), wins = 0;
					ids.forEach(function (id) { wins += byId[id][M.win] ? 1 : 0; });
					return [row[0], ids.length, wins, ids];
				}).filter(function (row) { return row[1]; }).sort(function (a, b) { return b[1] - a[1]; });
				// (build 149: ranked points together: the rank line's points (deadlock-api's, kept, or the season's rules),
				// placements left out)
				var rankFixed = null, rankAsk = [];
				try { rankFixed = side === "with" ? rankedFix(acc, full) : null; } catch (z) { rankFixed = null; }
				var rows = list.map(function (row) {
					var lastTogether = 0;
					row[3].forEach(function (id) { if (startOf[id] > lastTogether) lastTogether = startOf[id]; });
					var mine = row[3].map(function (id) { return byId[id]; }).filter(Boolean).sort(function (a, b) {
						return b[M.t] - a[M.t];
					});
					var kills = 0, deaths = 0, assists = 0, kdaGames = 0, heroes = {}, top = 0;
					mine.forEach(function (m) {
						if (m[M.nat] !== 1) { kills += m[M.k] || 0; deaths += m[M.d] || 0; assists += m[M.a] || 0; kdaGames++; }
						heroes[m[M.hero]] = (heroes[m[M.hero]] || 0) + 1;
						if (!top || heroes[m[M.hero]] > heroes[top]) top = m[M.hero];
					});
					var last5 = mine.slice(0, 5).map(function (m) { return m[M.win] ? "W" : "L"; }).join("");
					var diff = all[0] && row[1] ? Math.round(100 * (row[2] / row[1] - all[1] / all[0])) : null, badge = badges[row[0]];
					// [17]: [ranked points together, ranked games with points] (side "with"; null otherwise)
					var rankPts = null;
					rankFixed && mine.forEach(function (m) {
						if (m[M.mode] !== 4 || isPlace(rankFixed, m)) return;
						var delta = deltaOf(rankFixed, m);
						if (typeof delta !== "number") return;
						rankPts = rankPts || [0, 0]; rankPts[0] += delta; rankPts[1]++;
					});
					if (badge && badge[2]) rankAsk.push(badge[2]);
					return [row[0], ((profiles[row[0]] || {}).n || String(row[0])).slice(0, 32), row[1], row[2], lastTogether,
						friends[row[0]] ? 1 : 0, badge ? badge[0] : -1, badge ? badge[1] : 0, kills, deaths, assists,
						mine.length, top, last5, diff, null, kdaGames, rankPts];
				});
				var out = { r: rows, f: mode || undefined, e: est, vn: vn, rp: rankAsk.length ? rankAsk : undefined, nl: namesLate || undefined,
					miss: list.some(function (row) { return !(profiles[row[0]] && profiles[row[0]].n); }) ? 1 : 0 };
				if (side === "with") {
					var seasonSpan = seasonRange(season), party = new Set(partyGames), unlisted = new Set(partyAccs);
					list.forEach(function (row) {
						row[3].forEach(function (id) { party.add(id); });
					});
					// (game-only matches with a party mate who has no row)
					sbx.forEach(function (entry) {
						if (entry[1].some(function (id) { return unlisted.has(id); })) party.add(entry[0][M.id]);
					});
				// [games, wins] and the K/D/A, over the games that have them, of the party games and of the solo ones
				var together = newTally(), alone = newTally(), loaded = [0, 0];
				mh.forEach(function (m) {
					if (!counted(m) || !inRange(m[M.t], seasonSpan)) return;
					var inParty = party.has(m[M.id]);
					// (PROBE 1.62: loaded game-only matches (M.nat 2) by card: loaded = [In a party, Solo])
					if (m[M.nat] === 2) loaded[inParty ? 0 : 1] += 1;
					addGame(inParty ? together : alone, m, m[M.nat] !== 1 ? [m[M.k], m[M.d], m[M.a]] : null);
				});
				// (1.60 rebuild, user 2026-12-09: Vanilla: the game-only matches without a scoreboard with teams ("not yet")
				// count as solo, games and wins too, with estimated K/D/A (kdaRates); opening one moves it to its real card.
				// s[12..15]: [those games, their estimated kills, deaths, assists])
				var guessed = newTally();
				if (sb) {
					var estimate = kdaRates(mh);
					sbx.left.forEach(function (m) {
						if (!inRange(m[M.t], seasonSpan)) return;
						var numbers = estimate(m);
						addGame(alone, m, numbers);
						addGame(guessed, m, numbers);
					});
				}
				function round1(value) { return Math.round(value * 10) / 10; }
				// s: [party games, wins, solo games, wins, my kills, deaths, assists in the party games [4..6], in the solo games
				// [7..9], how many of each have them [10] [11], then guessed [12..15]]
				var split = [together.games, together.wins, alone.games, alone.wins].concat(together.sums,
					alone.sums.map(round1), [together.known, alone.known, guessed.games], guessed.sums.map(round1));
				// PROBE (1.60 rebuild 7, user 2026-12-09): why Solo + In a party is below the header's matches,
					// and which modes deadlock-api's own rows have. vn[4]: a text the game logs
					if (vn) try { vn[4] = mtParts(acc, both[1].d, sbx, seasonSpan, split[0] + split[2]) + " | loaded in cards: " +
						loaded[0] + " party, " + loaded[1] + " solo" + ldWho();
					// (PROBE 1.62: who each loaded match went to: listed mates on my team, by name, with how many)
					function ldWho() {
						var ids = {}, counts = {};
						list.forEach(function (row) { ids[row[0]] = 1; });
						sbx.forEach(function (entry) {
							if (!counted(entry[0]) || (seasonSpan && (entry[0][M.t] < seasonSpan[0]
								|| (seasonSpan[1] && entry[0][M.t] >= seasonSpan[1])))) return;
							entry[1].forEach(function (id) {
								if (ids[id]) {
									var name = ((profiles[id] || {}).n || String(id)).slice(0, 32);
									counts[name] = (counts[name] || 0) + 1;
								}
							});
						});
						var names = Object.keys(counts);
						return names.length ? " (to " + names.map(function (name) {
							return name + " x" + counts[name];
						}).join(", ") + ")" : " (to no listed mate)";
					} } catch (err) { vn[4] = "parts failed: " + err; }
					out.s = split;
					// Duo Score (build 149, user's brief: "who do I play best with"), in win-% points: +6 = about 6% more wins
					// with them than expected. Win part + play part, both scaled down for few games: each counts
					// DUO_PAD extra average games (user 2026-12-16; was 10-60 for wins, from my duos' spread, and 10 for play).
					// - win part: weighted win % together minus my usual win % in my OTHER party games (a party at all changes
					//   the win rate), that leaned toward all my party games when there are few others (DUO_BASE games) ->
					//   × n / (n + DUO_PAD)
					// - play part: each game's K+A / min, deaths / min, souls / min against my usual numbers on that game's hero FOR
					//   THAT RESULT (winners farm more; without this it counts the wins again), averaged in log ratios ->
					//   × n / (n + DUO_PAD) -> × how much my play moves my results (slope of win on play over my games, 0.2-0.8)
					// - row[15] score (the sum of the two rounded parts), row[18] = [win part, play part, games, weighted games,
					//   win % together, my usual win %, play vs. usual in % (null: no stats)] for the hover; dimmed under 10
					var DUO_MIN = 5, DUO_BASE = 20, DUO_PAD = 40;
					function weightOf(m) { return 1; } // (every game counts the same: user 2026-12-08, recency weighting taken out)
					function inR(m) {
						return counted(m) && !(seasonSpan && (m[M.t] < seasonSpan[0] || (seasonSpan[1] && m[M.t] >= seasonSpan[1])));
					}
					var games = mh.filter(inR);
					// my usual play per hero and result: rates per minute over my games with stats
					function rates(list) {
						var totals = [0, 0, 0, 0];
						list.forEach(function (m) {
							totals[0] += (m[M.k] || 0) + (m[M.a] || 0);
							totals[1] += m[M.d] || 0;
							totals[2] += m[M.nw] || 0;
							totals[3] += m[M.dur] / 60;
						});
						return totals[3] > 0 ? [totals[0] / totals[3], totals[1] / totals[3], totals[2] / totals[3], list.length] : null;
					}
					var statGames = games.filter(function (m) { return !m[M.nat] && m[M.dur] > 60; });
					var gAll = rates(statGames), gRes = [rates(statGames.filter(function (m) {
						return !m[M.win];
					})), rates(statGames.filter(function (m) { return m[M.win]; }))];
					var byHero = {};
					statGames.forEach(function (m) { (byHero[m[M.hero]] = byHero[m[M.hero]] || []).push(m); });
					Object.keys(byHero).forEach(function (hero) { byHero[hero] = rates(byHero[hero]); });
					// play of one game: 0 = my usual for that hero and result; +0.1 = about 10% better
					function playOf(m) {
						if (m[M.nat] === 1 || !(m[M.dur] > 60) || !gAll) return null;
						var heroBase = byHero[m[M.hero]], resultRates = gRes[m[M.win] ? 1 : 0] || gAll;
						var base = heroBase && heroBase[3] >= 3 ? heroBase : gAll;
						// (the hero's usual, moved by how my numbers change in a win or a loss overall)
						var expected = [0, 1, 2].map(function (i) { return base[i] * (gAll[i] > 0 ? resultRates[i] / gAll[i] : 1); });
						var mins = m[M.dur] / 60, kaRate = ((m[M.k] || 0) + (m[M.a] || 0)) / mins, deathRate = (m[M.d] || 0) / mins,
							soulRate = (m[M.nw] || 0) / mins;
						return (Math.log((kaRate + 0.1) / (expected[0] + 0.1)) - Math.log((deathRate + 0.05) / (expected[1] + 0.05)) +
							Math.log((soulRate + 50) / (expected[2] + 50))) / 3;
					}
					// how much my play moves my results: slope of win on raw play (not result-adjusted) over my games
					var slope = 0.5;
					(function () {
						var points = [];
						statGames.forEach(function (m) {
							var heroBase = byHero[m[M.hero]], base = heroBase && heroBase[3] >= 3 ? heroBase : gAll, mins = m[M.dur] / 60;
							var play = (Math.log((((m[M.k] || 0) + (m[M.a] || 0)) / mins + 0.1) / (base[0] + 0.1)) -
								Math.log(((m[M.d] || 0) / mins + 0.05) / (base[1] + 0.05)) +
								Math.log(((m[M.nw] || 0) / mins + 50) / (base[2] + 50))) / 3;
							points.push([play, m[M.win] ? 1 : 0]);
						});
						if (points.length < 30) return;
						var meanPlay = 0, meanWin = 0, cov = 0, varPlay = 0;
						points.forEach(function (point) { meanPlay += point[0]; meanWin += point[1]; });
						meanPlay /= points.length;
						meanWin /= points.length;
						points.forEach(function (point) {
							cov += (point[0] - meanPlay) * (point[1] - meanWin);
							varPlay += (point[0] - meanPlay) * (point[0] - meanPlay);
						});
						if (varPlay > 0) slope = Math.max(0.2, Math.min(0.8, cov / varPlay));
					})();
					// my party games (weighted), and each mate's games with me
					var inParty = {};
					list.forEach(function (row) { row[3].forEach(function (id) { inParty[id] = 1; }); });
					var partyTotals = [0, 0], allTotals = [0, 0];
					games.forEach(function (m) {
						var weight = weightOf(m);
						allTotals[0] += weight;
						allTotals[1] += weight * m[M.win];
						if (inParty[m[M.id]]) { partyTotals[0] += weight; partyTotals[1] += weight * m[M.win]; }
					});
					var mate = {};
					list.forEach(function (row) {
						var tally = mate[row[0]] = { n: 0, w: 0, c: 0, pn: 0, ps: 0 };
						row[3].forEach(function (id) {
							var m = byId[id];
							if (!m || !inR(m)) return;
							var weight = weightOf(m), play = playOf(m);
							tally.c++; tally.n += weight; tally.w += weight * m[M.win];
							if (play !== null) { tally.pn += weight; tally.ps += weight * play; }
						});
					});
					// my usual win % without this mate: other party games, leaned toward all my party games (else all games)
					function baseOf(acc) {
						var tally = mate[acc] || { n: 0, w: 0 },
							pAll = partyTotals[0] > 0 ? partyTotals[1] / partyTotals[0]
								: allTotals[0] > 0 ? allTotals[1] / allTotals[0] : 0.5;
						return (partyTotals[1] - tally.w + DUO_BASE * pAll) / Math.max(1e-9, partyTotals[0] - tally.n + DUO_BASE);
					}
					// (Win ± against the same baseline, plain: not scaled down)
					rows.forEach(function (row) {
						var tally = mate[row[0]];
						row[14] = tally && tally.n > 0 ? Math.round(100 * (tally.w / tally.n - baseOf(row[0]))) : null;
					});
					out.ds = Math.round(slope * 100) / 100;
					var scored = rows.filter(function (row) { return mate[row[0]] && mate[row[0]].c >= DUO_MIN; }).map(function (row) {
						var tally = mate[row[0]], base = baseOf(row[0]);
						var winPart = tally.n > 0 ? 100 * (tally.w / tally.n - base) * tally.n / (tally.n + DUO_PAD) : 0;
						var playPart = tally.pn > 0 ? 100 * slope * (tally.ps / tally.pn) * tally.pn / (tally.pn + DUO_PAD) : 0;
						winPart = Math.round(winPart * 10) / 10;
						playPart = Math.round(playPart * 10) / 10;
						row[18] = [winPart, playPart, tally.c, Math.round(tally.n * 10) / 10,
							tally.n > 0 ? Math.round(100 * tally.w / tally.n) : null, Math.round(100 * base),
							tally.pn > 0 ? Math.round(100 * (Math.exp(tally.ps / tally.pn) - 1)) : null];
						return [row, Math.round((winPart + playPart) * 10) / 10];
					}).sort(function (a, b) { return b[1] - a[1] || b[0][2] - a[0][2]; });
					// (each row's score at [15]: null under DUO_MIN games)
					rows.forEach(function (row) { row[15] = null; });
					scored.forEach(function (entry) { entry[0][15] = entry[1]; });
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
		mates = mates.filter(function (mateId) { return /^\d+$/.test(mateId); }).slice(0, MATE_HERO_MAX);
		var range = seasonRange(season);
		return history(acc, false).then(function (hist) {
			var mine = {};
			hist.d.forEach(function (m) {
				if (!range || (m[M.t] >= range[0] && (!range[1] || m[M.t] < range[1]))) mine[m[M.id]] = m[M.win];
			});
			var out = {}, queue = mates.slice();
			function one(mate) {
				var key = "dlr_pv_mhero_" + acc + "_" + mate + "_" + side + "_" + season, kept = DLRPage.read(key, MATE_HERO_KEEP);
				if (kept) { out[mate] = kept.d; return Promise.resolve(); }
				return api("/v1/players/" + mate + "/match-history").then(function (list) {
					var counts = {}, top = 0;
					(list || []).forEach(function (m) {
						if (!m || !(m.match_id in mine)) return;
						var win = m.player_team === m.match_result ? 1 : 0;
						if ((side === "vs") !== (win !== mine[m.match_id])) return;
						counts[m.hero_id] = (counts[m.hero_id] || 0) + 1;
						if (!top || counts[m.hero_id] > counts[top]) top = m.hero_id;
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
	// Which ranked matches count, their points, and the profile's chart of a season (rankHistory).

	// build 147: the ranked matches that count for a player's rank line and season numbers. A season with deadlock-api
	// placement flags: its first 8 ranked matches are placements (no rank yet): left out. Your own account (the
	// settings' me): a match deadlock-api has no points for takes the points the mod kept (settings pg: the game's
	// Ranked page list / post-game screen), so it's on the line and counted; its badge may be 0 (the chart works it
	// out from the line). -> { place: {id or "t"+start: 1}, pts: {id: points} }
	function rankedFix(acc, list) {
		// (build 148: with the game's own rows too: deadlock-api lacks some placements, so its first 8 ranked matches of
		// season 1 held rated ones; 1.47 left no season 1 point and the chart fell back to season 2)
		if (acc && typeof withNatives === "function") list = withNatives(acc, list);
		var place = placements(list), seasons = rankedBySeason(list), pts = {}, calc = {};
		// (build 148: a finished season's rated match deadlock-api has no points for (any profile) takes the season's
		// rules: a loss -base (0 with a shield used), a win +base plus the streak bonus (+70 at the 3rd win in a row,
		// then 90 / 110 / 130). Season 1 (deadlock-api's ranked_delta on season 1 rows): base 300, same bonus as season 2
		// (350). The current season is left to the mod's own calculation (rkState). Kept points still win (below))
		var running = DLRPage.seasonAt(Math.floor(Date.now() / 1000)).n;
		Object.keys(seasons).forEach(function (season) {
			var base = DLRPage.RANK_BASE[season], inARow = 0;
			if (!base || Number(season) === running) return;
			seasons[season].filter(function (m) {
				return m[M.mode] === 4 && !place[placeKey(m)];
			}).forEach(function (m) {
				inARow = m[M.win] ? inARow + 1 : 0;
				// (game-only rows too: their id is the game's or minus their start, as withNatives gives them)
				var id = m[M.id];
				if (!id || typeof m[M.delta] === "number") return;
				var lost = m[M.prot] ? 0 : -base;
				pts[id] = m[M.win] ? DLRPage.winPts(season, inARow) : lost;
				calc[id] = 1;
			});
		});
		try {
			var cfg = (JSON.parse(localStorage.getItem("dlr_cfg") || "null") || {}).c || {};
			if (String(cfg.me || "") === String(acc) && cfg.pg) Object.keys(cfg.pg).forEach(function (id) {
				if (cfg.pg[id] && cfg.pg[id][2] !== 1) { pts[id] = cfg.pg[id][0]; delete calc[id]; }
			});
		} catch (x) { }
		// (build 149: calc = ids whose points are the rules' (shown with "~"))
		return { place: place, pts: pts, calc: calc };
	}
	function isPlace(fix, m) { return !!fix.place[placeKey(m)]; }
	function deltaOf(fix, m) {
		return typeof m[M.delta] === "number" ? m[M.delta] : typeof fix.pts[m[M.id]] === "number" ? fix.pts[m[M.id]] : null;
	}

	// build 148: the rank line's points, one per rated ranked match, oldest first: [start, badge (0: the curve works it
	// out), points, match id (0: game-only)]. Shared by rankHistory (bridge: hover rows, season numbers) and
	// rank-history.html (the chart page), which built them apart until 1.48. list: the match history with the game's own
	// rows (withNatives). Placements left out; a match with points but no badge is kept. -> { pts, F: rankedFix }
	function rankPoints(acc, list) {
		var pts = [], seen = {}, fix = rankedFix(acc, list);
		list.forEach(function (m) {
			if (m[M.mode] !== 4 || !m[M.t] || seen[m[M.id]] || isPlace(fix, m)) return;
			var delta = deltaOf(fix, m);
			if (!(m[M.badge] > 0) && delta === null) return;
			seen[m[M.id]] = 1;
			pts.push([m[M.t], m[M.badge] > 0 ? m[M.badge] : 0, delta || 0, m[M.id] > 0 ? m[M.id] : 0]);
		});
		pts.sort(function (x, y) { return x[0] - y[0]; });
		return { pts: pts, F: fix };
	}

	// ---------- the native rank chart ----------
	// one season's rank, match by match, for the profile's native chart: { t0, t1: the season's start and the next one's
	// (build 146: the mod adds only its own matches in between), s: season shown, ss: seasons with ranked matches,
	// p: [level after each match, oldest first] (level = (tier-1)*6 + subrank-1 + share of the subrank; at most RH_MAX of
	// them, evenly picked, the last always kept), b: [first badge, last badge], st: seasonNumbers, hm: hoverRow of each }
	var RH_MAX = 120;

	// every step-th of the points, and the last one
	function thinned(points) {
		var step = Math.max(1, points.length / RH_MAX), out = [];
		for (var at = 0; at < points.length; at += step) out.push(points[Math.floor(at)]);
		var last = points[points.length - 1];
		if (last && out[out.length - 1] !== last) out.push(last);
		return out;
	}

	// the season's ranked numbers: [games, wins, kills, deaths, assists, rank points won in all, longest win streak,
	// rank points of the best match, longest loss streak, the streak now (+wins / -losses in a row)]. rated: the season's
	// ranked matches without the placements (build 147), oldest first
	function seasonNumbers(rated, fix) {
		var games = 0, wins = 0, kills = 0, deaths = 0, assists = 0, total = 0, best = 0;
		var streak = 0, longestWins = 0, longestLosses = 0;
		rated.forEach(function (m) {
			var points = deltaOf(fix, m);
			// (build 148: a game-only row counts once it has points (a finished season's take the rules); the current
			// season's join through the mod's own count (seasonNums), as before)
			if (m[M.nat] && points === null) return;
			games += 1;
			if (m[M.win]) {
				wins += 1;
				streak = Math.max(streak, 0) + 1;
			} else streak = Math.min(streak, 0) - 1;
			longestWins = Math.max(longestWins, streak);
			longestLosses = Math.max(longestLosses, -streak);
			kills += m[M.k] || 0;
			deaths += m[M.d] || 0;
			assists += m[M.a] || 0;
			total += points || 0;
			best = Math.max(best, points || 0);
		});
		return [games, wins, kills, deaths, assists, total, longestWins, best, longestLosses, streak];
	}

	// A chart point's match, for the chart's hover (as rank-history.html draws them): [match id, hero, win, rank points,
	// k, d, a, badge after, placement, demotion protection used, souls, start, 1 when the points are the season's rules
	// (build 149: "~")]. point: [start, level, badge, season]
	function hoverRow(point, m, fix) {
		var start = point[0], badge = point[2];
		if (!m) return [0, 0, -1, null, 0, 0, 0, badge, 0, 0, 0, start];
		function or0(name) { return m[M[name]] || 0; }
		var byRules = typeof m[M.delta] !== "number" && fix.calc[m[M.id]];
		return [Math.max(m[M.id], 0), m[M.hero], m[M.win], deltaOf(fix, m), or0("k"), or0("d"), or0("a"), badge, or0("cal"),
			or0("prot"), or0("nw"), start, byRules ? 1 : 0];
	}

	function rankHistory(acc, season) {
		var both = [history(acc, false), DLRPage.loadSeasons()];
		return Promise.all(both).then(function (ready) {
			// (build 148: with the game's own rows: a finished season's match only the game has (season 1's 10/18 loss)
			// takes the season's rules and is on the line, in the hover and counted)
			var all = withNatives(acc, ready[0].d), rank = rankPoints(acc, all), fix = rank.F;
			// (the rank the bridge knows now, from what it has kept: [badge, points])
			var now = ((typeof stored === "function" && stored(acc)) || {}).g;
			var curve = DLRPage.curve(rank.pts, now ? [now[0], now[1]] : null);
			var seasons = Array.from(new Set(curve.map(function (point) { return point[3]; })));
			// (build 148: a season asked for that has no point gets nothing, not the newest season's line and numbers)
			if (season && !seasons.includes(season))
				return { t0: 0, t1: 0, s: season, ss: seasons, p: [], b: [0, 0], st: null, hm: [] };
			var shown = season && seasons.includes(season) ? season : seasons[seasons.length - 1] || 0;
			var points = curve.filter(function (point) { return point[3] === shown; });
			var line = thinned(points);
			var ranked = all.filter(function (m) { return m[M.mode] === 4 && m[M.t]; });
			var atStart = new Map();
			ranked.forEach(function (m) { atStart.set(m[M.t], m); });
			var rated = ranked.filter(function (m) {
				return DLRPage.seasonAt(m[M.t]).n === shown && !isPlace(fix, m);
			}).sort(function (a, b) { return a[M.t] - b[M.t]; });
			var known = DLRPage.seasons(), at = known.findIndex(function (one) { return one.n === shown; });
			return {
				t0: at < 0 ? 0 : known[at].start,
				t1: at >= 0 && known[at + 1] ? known[at + 1].start : 0,
				s: shown,
				ss: seasons,
				p: line.map(function (point) { return Math.round(100 * point[1]) / 100; }),
				b: line.length ? [line[0][2], line[line.length - 1][2]] : [0, 0],
				st: seasonNumbers(rated, fix),
				hm: points.map(function (point) { return hoverRow(point, atStart.get(point[0]), fix); })
			};
		});
	}

	// ---------- what bridge-*.js and the tests use (DLRPV) ----------
	var shared = { M: M };
	function share(list) {
		list.forEach(function (one) { shared[one.name] = one; });
	}
	// kept histories and the game's matches
	share([history, readKept, keepHistory, keptFirst, keepNatives, natives, withNatives, idNatives, pruneNatives,
		clearNatives, withKda]);
	// which matches, rows, summaries
	share([counted, matches, sortMatches, fillStats, streaks, row, summary, dayCounts, best, habits, records]);
	// ranked
	share([rankedFix, isPlace, deltaOf, rankPoints, heroPoints, rankHistory]);
	// matches' details
	share([builds, cachedBuilds, matchStats, shortBuilds, timeline, awards, awardTodo, awardsKnown, matchAwards]);
	// heroes, items, stats
	share([heroStats, stats, deathModel, detailRecords, itemStats, itemCards, compactItem, vsRank, vsRankHeroes,
		heroRows, matchRows]);
	// teammates and game-only scoreboards
	share([mates, mateRows, mateIds, partyOf, mateRanks, mateNames, mateHeroes, sbGames, needTeams, vanCounts,
		setNl]);
	return shared;
})();
