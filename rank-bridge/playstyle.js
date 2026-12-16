// DLRStyle: the numbers behind the Playstyle radar (playstyle.html on the old profile, the bridge's "style" job on
// the new one). 1.95 rebuild 6: own code.
//
// Six axes, clockwise from the top: Damage, Farming, Tank, Support, Early impact, Pusher. Each is a 0-100 score:
// where the player's average over the last 30 days sits among every player's averages over the same days (50 = the
// middle). Early impact compares souls and kills + assists at 10:00 with the community's at 10:00 (normal curve).
// No match in 30 days: the player's per-hero stats of all time instead (no Support or Early impact there), all = 1.
//
// DLRStyle.load(acc[, now])
//   -> { sc: [6 scores or null], all: 0 | 1, pv: [6 scores of days 60..30 ago, or null] | null }
//   now = true skips pv (the trend arrows), saving two requests.
var DLRStyle = (function () {
	"use strict";

	var DAY_S = 86400, SPAN_DAYS = 30, TEN_MIN = 600;
	var KEEP_COMMUNITY = 6 * 3600 * 1000, KEEP_PLAYER = 30 * 60 * 1000;
	var MODES = "match_mode=ranked,unranked";
	// metric per axis; null = Early impact, worked out from the curves
	var AXIS_METRIC = ["player_damage_per_min", "net_worth_per_min", "player_damage_taken_per_min",
		"player_healing_per_min", null, "boss_damage_per_min"];
	var CURVE_KEYS = ["net_worth_avg", "net_worth_std", "kills_avg", "kills_std", "assists_avg", "assists_std"];
	// metric -> /players/hero-stats field (all-time fallback)
	var HERO_KEY = { player_damage_per_min: "damage_per_min", net_worth_per_min: "networth_per_min",
		player_damage_taken_per_min: "damage_taken_per_min", boss_damage_per_min: "obj_damage_per_min" };
	var PCT_AT = [1, 5, 10, 25, 50, 75, 90, 95, 99];

	// ---------- time windows ----------

	// start of the 30-day window: midnight UTC, 30 days back
	function windowStart() {
		return Math.floor(Date.now() / 1000 / DAY_S) * DAY_S - SPAN_DAYS * DAY_S;
	}

	function range(from, to) {
		return "&min_unix_timestamp=" + from + (to ? "&max_unix_timestamp=" + to : "");
	}

	// ---------- trimming the answers (only this is kept in storage) ----------

	function keepMetrics(d) {
		var out = {};
		AXIS_METRIC.forEach(function (k) {
			if (k && d && d[k]) out[k] = d[k];
		});
		return out;
	}

	// the curve samples on both sides of 10:00 (and any at 10:00 itself)
	function keepCurve(list) {
		var pts = (list || []).filter(function (p) { return p && typeof p.game_time === "number"; });
		pts.sort(function (a, b) { return a.game_time - b.game_time; });
		var out = [];
		pts.forEach(function (p, i) {
			var t = p.game_time, prev = pts[i - 1], next = pts[i + 1];
			var keep = t === TEN_MIN ||
				(t < TEN_MIN && next && next.game_time >= TEN_MIN) ||
				(t > TEN_MIN && prev && prev.game_time <= TEN_MIN);
			if (!keep) return;
			var e = { game_time: t };
			CURVE_KEYS.forEach(function (k) { e[k] = p[k]; });
			out.push(e);
		});
		return out;
	}

	// ---------- loading ----------

	// 1.98 rebuild 9: saved answer first, as pvdata.js keptFirst: while the bridge's first pass runs, kept() answers from
	// a kept copy however old and counts it in state.stale
	var kfState = null;
	function keptFirst(state) { kfState = state || null; }

	// kept copy younger than ttl, else load and keep; a failed load falls back to any kept copy
	function kept(key, ttl, load) {
		var hit = DLRPage.read(key, ttl);
		if (hit) return Promise.resolve(hit.d);
		var saved = kfState ? DLRPage.read(key) : null;
		if (saved) return kfState.stale++, Promise.resolve(saved.d);
		return load().then(function (d) {
			DLRPage.write(key, { d: d });
			return d;
		}, function (err) {
			var old = DLRPage.read(key);
			if (old) return old.d;
			throw err;
		});
	}

	function metrics(who, span) {
		return DLRPage.get("/v1/analytics/player-stats/metrics?" + who + MODES + span, "analytics").then(keepMetrics);
	}

	function curve(who, span) {
		return DLRPage.get("/v1/analytics/player-performance-curve?resolution=0&" + who + MODES + span, "analytics")
			.then(keepCurve);
	}

	// one player's [metrics, curve] in a span; a missing curve only empties Early impact
	function playerSpan(acc, span) {
		var who = "account_ids=" + acc + "&";
		return Promise.all([metrics(who, span), curve(who, span).catch(function () { return []; })]);
	}

	function anyAxis(m) {
		return AXIS_METRIC.some(function (k) { return k && m[k] && typeof m[k].avg === "number"; });
	}

	// everyone's [metrics, curve] of the window
	function community() {
		var span = range(windowStart());
		return Promise.all([
			kept("dlr_ps_comm", KEEP_COMMUNITY, function () { return metrics("", span); }),
			kept("dlr_ps_curve", KEEP_COMMUNITY, function () { return curve("", span); })
		]);
	}

	// { m: metrics, c: curve, all: 0 | 1 }
	function current(acc) {
		return kept("dlr_ps_" + acc, KEEP_PLAYER, function () {
			return playerSpan(acc, range(windowStart())).then(function (r) {
				if (anyAxis(r[0])) return { m: r[0], c: r[1], all: 0 };
				// the analytics only cover recent matches: fall back to per-hero stats of all time
				return DLRPage.get("/v1/players/hero-stats?account_ids=" + acc).then(function (heroes) {
					return { m: allTime(heroes || []), c: [], all: 1 };
				});
			});
		});
	}

	// { m, c } of days 60..30 ago, or { none: 1 } (no match there, or it failed)
	function previous(acc) {
		var start = windowStart();
		return kept("dlr_ps_prev_" + acc, KEEP_PLAYER, function () {
			return playerSpan(acc, range(start - SPAN_DAYS * DAY_S, start)).then(function (r) {
				return anyAxis(r[0]) ? { m: r[0], c: r[1] } : { none: 1 };
			});
		}).catch(function () { return { none: 1 }; });
	}

	// per-hero stats -> metrics: each hero weighted by its matches
	function allTime(heroes) {
		var out = {};
		Object.keys(HERO_KEY).forEach(function (k) {
			var sum = 0, games = 0;
			heroes.forEach(function (h) {
				var v = h[HERO_KEY[k]];
				if (typeof v !== "number" || !h.matches_played) return;
				sum += v * h.matches_played;
				games += h.matches_played;
			});
			if (games) out[k] = { avg: sum / games };
		});
		return out;
	}

	// ---------- scoring ----------

	// rank (1-99) of value among the community's percentile1..percentile99 thresholds, linear between them
	function rankIn(value, dist) {
		if (!dist || typeof value !== "number") return null;
		var lastAt = null, lastV = null;
		for (var i = 0; i < PCT_AT.length; i++) {
			var v = dist["percentile" + PCT_AT[i]];
			if (typeof v !== "number") return null;
			if (value < v) {
				if (lastAt === null) return PCT_AT[0];
				if (lastV === v) return lastAt;
				return lastAt + (PCT_AT[i] - lastAt) * (value - lastV) / (v - lastV);
			}
			lastAt = PCT_AT[i];
			lastV = v;
		}
		return PCT_AT[PCT_AT.length - 1];
	}

	// standard normal CDF (Abramowitz & Stegun 7.1.26 erf)
	function normal(z) {
		if (z < 0) return 1 - normal(-z);
		var x = z / Math.SQRT2, t = 1 / (1 + 0.3275911 * x);
		var erf = 1 - t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) *
			Math.exp(-x * x);
		return 0.5 * (1 + erf);
	}

	// the curve's values at 10:00, linear between the samples around it
	function atTen(list) {
		var lo = null, hi = null;
		(list || []).forEach(function (p) {
			if (p.game_time <= TEN_MIN && (!lo || p.game_time > lo.game_time)) lo = p;
			if (p.game_time >= TEN_MIN && (!hi || p.game_time < hi.game_time)) hi = p;
		});
		if (!lo || !hi) return null;
		var f = hi.game_time === lo.game_time ? 0 : (TEN_MIN - lo.game_time) / (hi.game_time - lo.game_time);
		var out = {};
		for (var i = 0; i < CURVE_KEYS.length; i++) {
			var k = CURVE_KEYS[i];
			if (typeof lo[k] !== "number" || typeof hi[k] !== "number") return null;
			out[k] = lo[k] + (hi[k] - lo[k]) * f;
		}
		return out;
	}

	// Early impact: mean of the souls and kills + assists standings at 10:00, kept within 1..99
	function earlyImpact(mine, everyone) {
		var me = atTen(mine), all = atTen(everyone);
		if (!me || !all || !(all.net_worth_std > 0)) return null;
		var spread = Math.sqrt(all.kills_std * all.kills_std + all.assists_std * all.assists_std);
		if (!(spread > 0)) return null;
		var souls = normal((me.net_worth_avg - all.net_worth_avg) / all.net_worth_std);
		var fights = normal((me.kills_avg + me.assists_avg - all.kills_avg - all.assists_avg) / spread);
		return Math.min(99, Math.max(1, (souls + fights) / 2 * 100));
	}

	function score(pl, comm) {
		return AXIS_METRIC.map(function (k) {
			if (!k) return earlyImpact(pl.c, comm[1]);
			var mine = pl.m[k];
			return mine && typeof mine.avg === "number" ? rankIn(mine.avg, comm[0][k]) : null;
		});
	}

	function load(acc, now) {
		return Promise.all([current(acc), community()]).then(function (r) {
			var out = { sc: score(r[0], r[1]), all: r[0].all || 0, pv: null };
			if (out.all || now) return out;
			return previous(acc).then(function (p) {
				if (!p.none) out.pv = score(p, r[1]);
				return out;
			});
		});
	}

	return { load: load, keptFirst: keptFirst };
})();
