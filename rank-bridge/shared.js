// DLRPage: helpers shared by the mod's web pages: the chart pages (rank-history, heroes, playstyle) and the bridge
// (bridge.html, pvdata.js, playstyle.js). 1.95 rebuild 1: own code.
//
// The game shows chart pages in a visible HTML panel blended with "screen" (black = see-through) and reads only the
// page title back: <prefix>{"q": job id, "k": "ready" | "empty" | "error", ...}. Every page shares the same origin,
// so localStorage written by the bridge is there for the chart pages too.
var DLRPage = (function () {
	"use strict";

	var DAY = 24 * 3600 * 1000;

	// ---------- page job and answer ----------

	// The job is in the hash (the game changes only the hash between players), else in the query.
	function params() {
		var h = location.hash.slice(1);
		return new URLSearchParams(h || location.search.slice(1));
	}

	// Answers the game through the title. extra: more fields (e.g. the rank chart's seasons).
	function tell(p, kind, extra) {
		var msg = { q: +p.get("q"), k: kind };
		if (extra) Object.keys(extra).forEach(function (k) { msg[k] = extra[k]; });
		try { document.title = (p.get("p") || "") + JSON.stringify(msg); } catch (e) { }
	}

	var ESC = { "&": "&#38;", "<": "&#60;", ">": "&#62;", '"': "&#34;", "'": "&#39;" };
	function esc(s) {
		return String(s).replace(/[&<>"']/g, function (c) { return ESC[c]; });
	}

	// ---------- localStorage ----------

	function load(key) {
		try { return JSON.parse(localStorage.getItem(key) || "null"); } catch (e) { return null; }
	}

	// ---------- a full storage ----------
	// Saved deadlock-api answers, and what is worked out from them: the only entries that may be deleted to make room.
	// Every other key stays, unknown ones too (NOTES.md "Loading and saved answers" lists all of them). A new key is
	// kept until it is added here.
	var DOWNLOADABLE = ["dlr_player_", "dlr_badge_", "dlr_rh_", "dlr_metrics", "dlr_lb", "dlr_region", "dlr_party",
		"dlr_ph", "dlr_seasons", "dlr_heroes_", "dlr_hp2_", "dlr_ps_", "dlr_pv_mh", "dlr_pv_builds", "dlr_pv_bstats",
		"dlr_pv_mx", "dlr_pv_mvp", "dlr_pv_tl", "dlr_pv_rec_", "dlr_pv_is_", "dlr_pv_items_", "dlr_pv_hs_", "dlr_pv_vr", "dlr_pv_xh",
		"dlr_pv_xm_", "dlr_pv_xt_", "dlr_pv_names", "dlr_pv_fr_", "dlr_pv_mt", "dlr_pv_spe", "dlr_pv_pm"];
	// room is made at most once a ROOM_MS; an entry that can't be downloaded again always tries
	var ROOM_MS = 60 * 1000, madeRoom = 0;

	function downloadable(key) {
		return DOWNLOADABLE.some(function (prefix) { return String(key).indexOf(prefix) === 0; });
	}

	// the deletable keys but skip, the ones saved the longest ago first ({at}, {t}, or [badge, time, ..])
	function spare(skip) {
		var all = [];
		try {
			for (var i = 0; i < localStorage.length; i++) {
				var key = localStorage.key(i);
				if (key && key !== skip && downloadable(key)) all.push([key, 0]);
			}
		} catch (e) { }
		all.forEach(function (pair) {
			var v = load(pair[0]);
			// (an array has a method called at)
			pair[1] = Number(Array.isArray(v) ? v[1] : v && (v.at || v.t)) || 0;
		});
		return all.sort(function (a, b) { return a[1] - b[1]; }).map(function (pair) { return pair[0]; });
	}

	// stores text under key; a full storage is given room and tried again. False: not saved
	function put(key, text) {
		function set() {
			try { localStorage.setItem(key, text); return true; } catch (e) { return false; }
		}
		if (set()) return true;
		if (downloadable(key) && Date.now() - madeRoom < ROOM_MS) return false;
		madeRoom = Date.now();
		return spare(key).some(function (old) {
			try { localStorage.removeItem(old); } catch (e) { }
			return set();
		});
	}
	function save(key, value) {
		var text;
		try { text = JSON.stringify(value); } catch (e) { return false; }
		return put(key, text);
	}

	// A kept entry ({..., at: ms}) younger than ttl (default 60 days), else null.
	function read(key, ttl) {
		var e = load(key);
		return e && Date.now() - e.at < (ttl || 60 * DAY) ? e : null;
	}
	function write(key, value) {
		value.at = Date.now();
		return save(key, value);
	}

	// ---------- deadlock-api ----------
	// Two routes: deadlock-api itself and the mirror (some providers cut Cloudflare connections after a few KB). The
	// second is asked when the first fails, or as well when the first has sent nothing for SECOND_MS (1.98 rebuild 11).
	// A route fails on a network error, a body that stalls for IDLE_MS, everything past MAX_MS, or when no route has
	// sent anything SILENT_MS after the start; any HTTP status is an answer. A mirror that worked after a cut is
	// remembered for ROUTE_MS ("dlr_via").
	var ROUTES = ["https://api.deadlock-api.com", "https://deadlock-rank-mirror.vercel.app"];
	var ROUTE_KEY = "dlr_via", ROUTE_MS = 6 * 3600 * 1000;
	var SECOND_MS = 4000, SILENT_MS = 12000, IDLE_MS = 10000, MAX_MS = 120000;
	// one route after the other (strictly limited requests): the first's share of SILENT_MS
	var TURN_MS = 8000;

	function keptRoute() {
		var v = load(ROUTE_KEY);
		return v && Date.now() - v.t < ROUTE_MS && ROUTES.indexOf(v.w) > 0 ? v.w : "";
	}
	function keepRoute(w) {
		if (w === ROUTES[0]) { try { localStorage.removeItem(ROUTE_KEY); } catch (e) { } }
		else save(ROUTE_KEY, { w: w, t: Date.now() });
	}

	// One request. Resolves { status, headers, data } (data: parsed JSON when ok, else null); rejects { net: why }.
	// silentMs: how long it may send nothing; onSent: called once it sends something. The promise's stop() drops it.
	function fetchJson(url, fresh, silentMs, onSent) {
		var stop = null;
		var asked = new Promise(function (resolve, reject) {
			var t0 = Date.now(), timer = null, over = false, ctl = null;
			try { ctl = new AbortController(); } catch (e) { }

			function finish(ok, value) {
				if (over) return;
				over = true;
				clearTimeout(timer);
				if (ok) resolve(value);
				else {
					try { if (ctl) ctl.abort(); } catch (e) { }
					reject({ net: value });
				}
			}
			function watch(ms, why) {
				clearTimeout(timer);
				timer = setTimeout(function () { finish(false, why); }, Math.max(1, Math.min(ms, MAX_MS - (Date.now() - t0))));
			}
			function answer(r, data) {
				finish(true, { status: r.status, headers: r.headers, data: data });
			}

			stop = function () { finish(false, "dropped"); };
			watch(silentMs, "no answer");
			var opts = {};
			if (ctl) opts.signal = ctl.signal;
			// fresh: skip the browser cache (deadlock-api allows 5 minutes)
			if (fresh) opts.cache = "no-cache";

			fetch(url, opts).then(function (r) {
				if (over) return;
				onSent();
				if (!r.ok) return answer(r, null);
				var rd = null;
				try { if (r.body && r.body.getReader && typeof TextDecoder === "function") rd = r.body.getReader(); } catch (e) { }
				if (!rd) {
					watch(MAX_MS, "stalled");
					return r.json().then(function (d) { answer(r, d); }, function (e) { finish(false, "body: " + e); });
				}
				// stream: a slow body is fine as long as it keeps moving
				var dec = new TextDecoder(), parts = [];
				function next() {
					watch(IDLE_MS, "stalled");
					return rd.read().then(function (c) {
						if (over) return;
						if (!c.done) { parts.push(dec.decode(c.value, { stream: true })); return next(); }
						parts.push(dec.decode());
						var d;
						try { d = JSON.parse(parts.join("")); } catch (e) { return finish(false, "broken body"); }
						answer(r, d);
					}, function (e) { finish(false, "body: " + (e && e.message || e)); });
				}
				return next();
			}).catch(function (e) { finish(false, String(e && e.message || e)); });
		});
		asked.stop = stop;
		return asked;
	}

	// deadlock-api path through the routes, the remembered one first. The first route's answer is final, whatever its
	// status; an HTTP error of the second counts only once the first has failed. inTurn: never both at once.
	function apiFetch(path, fresh, inTurn) {
		var first = keptRoute();
		var order = first ? [first].concat(ROUTES.filter(function (w) { return w !== first; })) : ROUTES.slice();
		return new Promise(function (resolve, reject) {
			var t0 = Date.now(), timer = null, reqs = [], failed = [], held = null, sent = false, cut = false;

			// (1.98 rebuild 4: the mirror is kept only after deadlock-api's own route was cut mid-answer (stalled / body),
			// the mirror's reason to exist; after a slow or failed ask ("no answer", Failed to fetch: also deadlock-api's
			// 504 without CORS) it serves that ask only: it reaches the same deadlock-api, and a kept mirror made every ask
			// of the next 6 h go there first. A kept one is not renewed by its answers: it ends ROUTE_MS after the cut, or
			// when it fails and deadlock-api answers)
			function done(n, x) {
				clearTimeout(timer);
				if (order[n] === ROUTES[0] ? first && failed[0] : cut) keepRoute(order[n]);
				reqs.forEach(function (req) { req.stop(); });
				resolve(x);
			}
			function ask(n) {
				clearTimeout(timer);
				// (the other route sent something before it failed: this one gets the full time)
				var ms = n === 0 && inTurn ? TURN_MS : sent ? SILENT_MS : SILENT_MS - (Date.now() - t0);
				reqs[n] = fetchJson(order[n] + path, fresh, ms, function () {
					sent = true;
					if (n === 0) clearTimeout(timer);
				});
				reqs[n].then(function (x) {
					if (n === 1 && !failed[0] && (x.status < 200 || x.status > 299)) held = x;
					else done(n, x);
				}, function (e) {
					failed[n] = e;
					if (order[n] === ROUTES[0] && /^(stalled|body|broken body)/.test(String(e && e.net || ""))) cut = true;
					if (held) done(1, held);
					else if (!reqs[1]) ask(1);
					else if (failed[0] && failed[1]) reject(e);
				});
			}
			ask(0);
			if (!inTurn) timer = setTimeout(function () { ask(1); }, SECOND_MS);
		});
	}

	// Families deadlock-api allows only a few requests an hour (single match metadata, bridge.html teamFill)
	var IN_TURN = { tfm: 1 };

	// Cooldowns per family ("dlr_cool_<family>": ms timestamp), shared with bridge.html.
	function coolKey(family) { return "dlr_cool_" + family; }
	function coolLeft(family) {
		var until = Number(load(coolKey(family))) || 0;
		return Math.max(0, until - Date.now());
	}

	// JSON of a deadlock-api path. Rejects "cooldown Ns", "HTTP n" or "network <why>" (callers test these words).
	// family: a 429 starts that family's cooldown (retry-after, default 60 s, at most an hour).
	function get(path, family, fresh) {
		var left = family ? coolLeft(family) : 0;
		if (left > 0) return Promise.reject("cooldown " + Math.ceil(left / 1000) + "s");
		return apiFetch(path, fresh, IN_TURN[family]).then(function (r) {
			if (r.status === 429 && family) {
				var s = 0;
				try { s = +r.headers.get("retry-after"); } catch (e) { }
				save(coolKey(family), Date.now() + Math.min(s > 0 ? s : 60, 3600) * 1000);
			}
			if (r.status < 200 || r.status > 299) throw "HTTP " + r.status;
			return r.data;
		}, function (e) {
			throw "network " + (e && e.net || e);
		});
	}

	// ---------- ranks and seasons ----------
	// badge = tier * 10 + subrank (tiers 1-11, subranks 1-6). Rank points per subrank come from the season's
	// sub_rank_xp (6 steps; a tier spans their sum). Eternus (11) ranks by percentile: no points range.

	var MAX_TIER = 11;
	var COLORS = ["#333333", "#6A3E1E", "#882355", "#5C6DAB", "#719C47", "#DDA326", "#EE4F57", "#B47FEB", "#955138", "#7C7C7C", "#C39751", "#5CE9A9"];
	var ROMAN = ["", "I", "II", "III", "IV", "V", "VI"];

	// Seasons oldest first: { n, name, start, end (unix s), xp: [6 step sizes], lb: leaderboard id }. deadlock-api's
	// list (kept a day in "dlr_seasons2") replaces the shipped one.
	var SEASONS_KEY = "dlr_seasons2";
	var SHIPPED = [
		{ n: 1, name: "Beta Season 1", start: 1785430800, end: 1793908800, xp: [1000, 1000, 1000, 1000, 1000, 2000], lb: 1001 },
		{ n: 2, name: "Beta Season 2", start: 1793908800, end: 1804802400, xp: [1000, 1000, 1000, 1000, 1000, 1500], lb: 1002 }
	];
	var known = null;

	function fromApi(list) {
		var out = [];
		(list || []).forEach(function (s) {
			var iv = s.intervals && s.intervals[0], xp = null;
			(s.rank_info || []).some(function (r) { return (xp = r.sub_rank_xp); });
			if (!iv || !(iv.start_timestamp > 0) || !xp || xp.length !== 6) return;
			var num = /(\d+)\s*$/.exec(s.name || s.class_name || "");
			out.push({ n: num ? +num[1] : out.length + 1, name: s.name || "", start: iv.start_timestamp, end: iv.end_timestamp || 0, xp: xp.slice(), lb: iv.leaderboard_id || 0 });
		});
		return out.sort(function (a, b) { return a.start - b.start; });
	}

	function seasons() {
		if (!known) {
			var e = load(SEASONS_KEY);
			if (e && e.list && e.list.length) known = e.list;
		}
		return known || SHIPPED;
	}

	// Refreshes the season list from deadlock-api at most once a day; always resolves with the list.
	function loadSeasons() {
		var e = load(SEASONS_KEY);
		if (e && e.list && e.list.length && Date.now() - e.at < DAY) {
			known = e.list;
			return Promise.resolve(known);
		}
		if (typeof fetch !== "function") return Promise.resolve(seasons());
		return get("/v1/assets/ranked-seasons").then(function (list) {
			var got = fromApi(list);
			if (got.length) {
				known = got;
				save(SEASONS_KEY, { at: Date.now(), list: got });
			}
			return seasons();
		}, seasons);
	}

	// Season of unix time t: the last one started by then (the first for earlier times).
	function seasonAt(t) {
		var list = seasons(), s = list[0];
		list.forEach(function (x) { if (x.start <= t) s = x; });
		return s;
	}

	// [tier, subrank] of a badge, or null.
	function split(badge) {
		var t = Math.floor(badge / 10), s = badge % 10;
		return t > 0 && t <= MAX_TIER && s > 0 && s < 7 ? [t, s] : null;
	}

	// { start, need }: where a badge's subrank starts in season points and its size; null for no rank / Eternus.
	function range(badge, season) {
		var ts = split(badge);
		if (!ts || ts[0] === MAX_TIER) return null;
		var xp = season.xp, start = 0, i;
		for (i = 0; i < 6; i++) start += xp[i] * (ts[0] - 1) + (i < ts[1] - 1 ? xp[i] : 0);
		return { start: start, need: xp[ts[1] - 1] };
	}

	// Badge whose subrank holds points fp in a season, or 0.
	function badgeOf(fp, season) {
		for (var b = 11; b < MAX_TIER * 10; b++) {
			var r = range(b, season);
			if (r && fp >= r.start && fp < r.start + r.need) return b;
		}
		return 0;
	}

	// { pts, need } inside the badge's subrank for points fp reached at unix time t (default now), or null.
	function progress(badge, fp, t) {
		if (typeof fp !== "number") return null;
		var r = range(badge, seasonAt(t || Math.floor(Date.now() / 1000)));
		return r && fp >= r.start && fp < r.start + r.need ? { pts: fp - r.start, need: r.need } : null;
	}

	// Points after match `last` of a season, inferred from its matches alone: walking back from it, each badge
	// bounds the points (shifted by the gains since); stop at the first match that contradicts the bounds. Middle of
	// the bounds, or null. Matches with points but no badge only add their gain.
	function inferPoints(pts, first, last, season) {
		var lo = -Infinity, hi = Infinity, gained = 0;
		for (var i = last; i >= first; i--) {
			var p = pts[i];
			if (p[1]) {
				var r = range(p[1], season);
				if (!r) break;
				var a = Math.max(lo, r.start + gained), b = Math.min(hi, r.start + r.need - 1 + gained);
				if (a > b) break;
				lo = a;
				hi = b;
			}
			gained += p[2] || 0;
		}
		return lo > -Infinity && hi < Infinity ? Math.round((lo + hi) / 2) : null;
	}

	// The rank line. pts: [[unix time, badge, points the match gave], ...] oldest first; now: [badge, points] from
	// /rank or null. Value = (tier - 1) * 6 + (subrank - 1) + fraction of the subrank (0.5 without points).
	// Per season, newest match first: start from `now` (newest season, same badge) or inferPoints (unless noGuess),
	// clamp into each match's badge range, subtract its gain. A match without badge gets the badge its points fall
	// in, or is skipped. Returns [[time, value, badge, season n, [points in subrank, size] | null], ...] oldest first.
	function curve(pts, now, noGuess) {
		var out = [], last = pts.length - 1;
		while (last >= 0) {
			var season = seasonAt(pts[last][0]), first = last;
			while (first > 0 && seasonAt(pts[first - 1][0]) === season) first--;
			var fp = null;
			if (last === pts.length - 1 && now && now[0] === pts[last][1] && typeof now[1] === "number") fp = now[1];
			else if (!noGuess) fp = inferPoints(pts, first, last, season);
			for (var i = last; i >= first; i--) {
				var badge = pts[i][1];
				if (!badge && fp !== null) badge = badgeOf(fp, season);
				var ts = split(badge);
				if (!ts) {
					if (pts[i][1]) fp = null;
					continue;
				}
				var r = range(badge, season), frac = 0.5, at = null;
				if (!r) fp = null;
				else if (fp !== null) {
					fp = Math.max(r.start, Math.min(r.start + r.need - 1, fp));
					frac = (fp - r.start) / r.need;
					at = [fp - r.start, r.need];
					fp -= pts[i][2] || 0;
				}
				out.push([pts[i][0], Math.round(((ts[0] - 1) * 6 + ts[1] - 1 + frac) * 1000) / 1000, badge, season.n, at]);
			}
			last = first - 1;
		}
		return out.reverse();
	}

	// Ranked points rules, page side (the game's copy: DLR.rkWinPts, dlr_common.js): base points per season and the
	// streak bonus from the 3rd win in a row.
	var RANK_BASE = { 1: 300, 2: 350 }, STREAK = [70, 90, 110, 130];
	// Points of a win making `run` wins in a row in season sn; null when the season's rules are unknown.
	function winPts(sn, run) {
		var base = RANK_BASE[sn];
		if (!base) return null;
		return run < 3 ? base : base + STREAK[Math.min(run - 3, STREAK.length - 1)];
	}

	// ---------- drawing ----------

	function r2(v) {
		return Math.round(v * 100) / 100;
	}

	// SVG path of a monotone cubic (Fritsch-Carlson) through points with rising xs: smooth, no overshoot.
	function monotonePath(xs, ys) {
		var n = xs.length;
		if (!n) return "";
		var pt = function (x, y) { return r2(x) + "," + r2(y); };
		var path = "M" + pt(xs[0], ys[0]);
		if (n === 1) return path;
		var sl = [], tg = [], i;
		for (i = 0; i < n - 1; i++) sl[i] = (ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]);
		tg[0] = sl[0];
		tg[n - 1] = sl[n - 2];
		for (i = 1; i < n - 1; i++) tg[i] = sl[i - 1] * sl[i] > 0 ? (sl[i - 1] + sl[i]) / 2 : 0;
		for (i = 0; i < n - 1; i++) {
			if (!sl[i]) { tg[i] = tg[i + 1] = 0; continue; }
			var a = tg[i] / sl[i], b = tg[i + 1] / sl[i], q = a * a + b * b;
			if (q > 9) {
				var k = 3 / Math.sqrt(q);
				tg[i] = k * a * sl[i];
				tg[i + 1] = k * b * sl[i];
			}
		}
		for (i = 0; i < n - 1; i++) {
			var h = (xs[i + 1] - xs[i]) / 3;
			path += " C" + pt(xs[i] + h, ys[i] + tg[i] * h) + " " + pt(xs[i + 1] - h, ys[i + 1] - tg[i + 1] * h) + " " + pt(xs[i + 1], ys[i + 1]);
		}
		return path;
	}

	// #rrggbb moved 35% toward white (dark tier colors on the see-through background).
	function lift(color) {
		var v = parseInt(String(color || "#ffffff").slice(1), 16), out = "#";
		for (var sh = 16; sh >= 0; sh -= 8) {
			var c = Math.round(((v >> sh) & 255) * 0.65 + 89.25);
			out += (c < 16 ? "0" : "") + c.toString(16);
		}
		return out;
	}

	// Dates like the mod's DLR.date (dlr_common.js). df: "us" (12/4/2026) or "dmy" (04.12.2026); default: the page's
	// &df= (the game's Dates and times setting), else "us". t: unix s. style: "long" (default), "short" (2-digit
	// year), "month", "text" (Dec 4, 2026 / 4 Dec 2026).
	var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
	function two(n) { return n < 10 ? "0" + n : "" + n; }
	function date(t, style, df) {
		var x = new Date(t * 1000), d = x.getDate(), m = x.getMonth() + 1, y = x.getFullYear();
		var us = (df || params().get("df")) !== "dmy";
		if (style === "month") return us ? m + "/" + y : two(m) + "." + y;
		if (style === "text") return us ? MONTHS[m - 1] + " " + d + ", " + y : d + " " + MONTHS[m - 1] + " " + y;
		if (style === "short") y = String(y).slice(-2);
		return us ? m + "/" + d + "/" + y : two(d) + "." + two(m) + "." + y;
	}

	// ---------- hero stats ----------
	// deadlock-api gives accuracy 0 for a hero whose shots it doesn't measure: such a hero-stats row says nothing about
	// accuracy or headshot rate (a 0% headshot rate beside a real accuracy is a real one)
	function aimMeasured(hero) {
		return typeof hero.accuracy === "number" && hero.accuracy > 0;
	}

	// ---------- party mates without party data ----------
	// deadlock-api has no party flag for some accounts (same_party=true answers [] for them over all time). Then a row
	// of the plain same-team list counts as a party mate with MATE_SURE games together, or with MATE_MIN and MATE_SHARE
	// of them started shortly after the previous shared one (match ids rise with time: MATE_GAP ids is about three times
	// 90 minutes). Steam friends are added by the callers. games: matches_played, ids: the row's shared match ids
	var MATE_MIN = 10, MATE_SURE = 30, MATE_GAP = 111000, MATE_SHARE = 0.35;
	function partyLike(games, ids) {
		if (!(games >= MATE_MIN)) return false;
		if (games >= MATE_SURE) return true;
		var sorted = (ids || []).map(Number).sort(function (a, b) { return a - b; }), close = 0;
		for (var i = 1; i < sorted.length; i++) if (sorted[i] - sorted[i - 1] <= MATE_GAP) close++;
		return close >= MATE_SHARE * games;
	}

	return {
		aimMeasured: aimMeasured,
		partyLike: partyLike, MATE_MIN: MATE_MIN,
		put: put, downloadable: downloadable,
		params: params, tell: tell, esc: esc, read: read, write: write, get: get, apiFetch: apiFetch,
		MAX_TIER: MAX_TIER, COLORS: COLORS, ROMAN: ROMAN, split: split, range: range, progress: progress, curve: curve,
		seasons: seasons, loadSeasons: loadSeasons, seasonAt: seasonAt, RANK_BASE: RANK_BASE, winPts: winPts,
		r2: r2, monotonePath: monotonePath, lift: lift, date: date
	};
})();

