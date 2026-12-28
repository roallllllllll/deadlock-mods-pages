// DLRStyle: the numbers of the playstyle radar (playstyle.html on the old profile, the bridge's "style" job on the new).
//
// Six axes, clockwise from the top: Damage, Farming, Tank, Support, Early impact, Pusher, each 0-100: where the player's
// average of the last 30 days sits among everyone's of the same days (50 = the middle). Early impact sets souls and
// kills + assists at 10:00 against the community's at 10:00 (normal curve). No match in 30 days: the player's per-hero
// stats of all time instead (nothing for Support or Early impact there), all = 1.
//
// DLRStyle.load(account[, nowOnly])
//   -> { sc: [6 scores or null], all: 0 | 1, pv: [6 scores of days 60..30 ago] | null }
//   nowOnly skips pv (the trend arrows), saving two requests.
var DLRStyle = (function () {
	"use strict";

	var DAY = 86400, WINDOW = 30 * DAY, TEN = 600;
	var HOUR = 3600 * 1000;
	var FOR_EVERYONE = 6 * HOUR, FOR_ONE = HOUR / 2;
	var QUEUES = "match_mode=ranked,unranked";

	// per axis: deadlock-api's metric and the same number in /players/hero-stats (where there is one); null is Early impact
	function axis(metric, perHero) { return { metric: metric, perHero: perHero }; }
	var AXES = [
		axis("player_damage_per_min", "damage_per_min"),
		axis("net_worth_per_min", "networth_per_min"),
		axis("player_damage_taken_per_min", "damage_taken_per_min"),
		axis("player_healing_per_min"),
		null,
		axis("boss_damage_per_min", "obj_damage_per_min")
	];
	var MEASURED = AXES.filter(Boolean);
	// the curve's columns used, each with _avg and _std
	var COLUMNS = [];
	["net_worth", "kills", "assists"].forEach(function (name) { COLUMNS.push(name + "_avg", name + "_std"); });
	var STEPS = [1, 5, 10, 25, 50, 75, 90, 95, 99];

	function number(value) { return typeof value === "number"; }

	// ----- what is kept of an answer -----

	function trimMetrics(answer) {
		var kept = {};
		if (answer) {
			MEASURED.forEach(function (one) {
				if (answer[one.metric]) kept[one.metric] = answer[one.metric];
			});
		}
		return kept;
	}

	// of the curve only the samples around 10:00: the last before it, any at it, the first after it
	function trimCurve(answer) {
		var samples = (answer || []).filter(function (sample) { return sample && number(sample.game_time); });
		samples.sort(function (one, other) { return one.game_time - other.game_time; });
		function when(test) { return samples.filter(function (sample) { return test(sample.game_time); }); }
		var before = when(function (time) { return time < TEN; });
		var exact = when(function (time) { return time === TEN; });
		var after = when(function (time) { return time > TEN; });
		var near = [].concat(
			exact.length || after.length ? before.slice(-1) : [],
			exact,
			exact.length || before.length ? after.slice(0, 1) : []);
		return near.map(function (sample) {
			return COLUMNS.reduce(function (row, column) {
				row[column] = sample[column];
				return row;
			}, { game_time: sample.game_time });
		});
	}

	// ----- saved answers -----

	// (1.98 rebuild 9, as pvdata.js keptFirst) while the bridge's first pass runs, a saved copy however old answers and is
	// counted in saving.stale
	var saving = null;
	function keptFirst(state) { saving = state || null; }

	// the copy saved under key if younger than life, else load()'s answer (then saved), else any copy there is
	function remember(key, life, load) {
		var copy = DLRPage.read(key, life);
		if (!copy && saving) {
			copy = DLRPage.read(key);
			if (copy) saving.stale++;
		}
		function keep(answer) {
			DLRPage.write(key, { d: answer });
			return answer;
		}
		function older(reason) {
			var last = DLRPage.read(key);
			if (last) return last.d;
			throw reason;
		}
		return copy ? Promise.resolve(copy.d) : load().then(keep, older);
	}

	// ----- asking deadlock-api -----

	// whose: "account_ids=N&", or "" for everyone; from / to: unix s
	function analytics(endpoint, whose, from, to) {
		var path = "/v1/analytics/" + endpoint + whose + QUEUES + "&min_unix_timestamp=" + from;
		if (to) path += "&max_unix_timestamp=" + to;
		return DLRPage.get(path, "analytics");
	}

	function metrics(whose, from, to) {
		return analytics("player-stats/metrics?", whose, from, to).then(trimMetrics);
	}

	function curve(whose, from, to) {
		return analytics("player-performance-curve?resolution=0&", whose, from, to).then(trimCurve);
	}

	// one player's { m: metrics, c: curve }; without a curve only Early impact stays empty
	function span(account, from, to) {
		var whose = "account_ids=" + account + "&";
		var timeline = curve(whose, from, to).catch(function () { return []; });
		return Promise.all([metrics(whose, from, to), timeline]).then(function (both) {
			return { m: both[0], c: both[1] };
		});
	}

	function played(stats) {
		return MEASURED.some(function (one) { return stats[one.metric] && number(stats[one.metric].avg); });
	}

	// midnight UTC, 30 days back
	function since() { return Math.floor(Date.now() / 1000 / DAY) * DAY - WINDOW; }

	function everyone() {
		var from = since();
		return Promise.all([
			remember("dlr_ps_comm", FOR_EVERYONE, function () { return metrics("", from); }),
			remember("dlr_ps_curve", FOR_EVERYONE, function () { return curve("", from); })
		]).then(function (both) { return { m: both[0], c: both[1] }; });
	}

	// per-hero stats as metrics, each hero weighed by its matches
	function lifetime(heroes) {
		return MEASURED.reduce(function (stats, one) {
			if (!one.perHero) return stats;
			var total = 0, matches = 0;
			heroes.forEach(function (hero) {
				if (!hero.matches_played || !number(hero[one.perHero])) return;
				matches += hero.matches_played;
				total += hero[one.perHero] * hero.matches_played;
			});
			if (matches) stats[one.metric] = { avg: total / matches };
			return stats;
		}, {});
	}

	// { m, c, all: 1 } from the per-hero stats
	function allTime(account) {
		var path = "/v1/players/hero-stats?account_ids=" + account;
		return DLRPage.get(path).then(function (heroes) { return lifetime(heroes || []); }).then(function (stats) {
			return { m: stats, c: [], all: 1 };
		});
	}

	// { m, c, all }: the last 30 days, or all time when the analytics (recent matches only) have none
	function recent(account) {
		return remember("dlr_ps_" + account, FOR_ONE, function () {
			return span(account, since()).then(function (stats) {
				return played(stats.m) ? { m: stats.m, c: stats.c, all: 0 } : allTime(account);
			});
		});
	}

	// { m, c } of the 30 days before, or { none: 1 }: no match then, or it could not be had
	function earlier(account) {
		var to = since();
		var nothing = { none: 1 };
		return remember("dlr_ps_prev_" + account, FOR_ONE, function () {
			return span(account, to - WINDOW, to).then(function (stats) { return played(stats.m) ? stats : nothing; });
		}).catch(function () { return nothing; });
	}

	// ----- scores -----

	// 1-99: where value falls among percentile1 .. percentile99, straight between two of them
	function standing(value, spread) {
		if (!spread || !number(value)) return null;
		var marks = STEPS.map(function (step) { return spread["percentile" + step]; });
		var above = marks.findIndex(function (mark) { return !number(mark) || value < mark; });
		if (above < 0) return STEPS[STEPS.length - 1];
		if (!number(marks[above])) return null;
		if (above === 0) return STEPS[0];
		var below = above - 1;
		return STEPS[below] + (STEPS[above] - STEPS[below]) * (value - marks[below]) / (marks[above] - marks[below]);
	}

	// the share of a normal distribution under z (erf as Abramowitz & Stegun 7.1.26)
	function under(z) {
		var x = Math.abs(z) / Math.SQRT2, t = 1 / (1 + 0.3275911 * x);
		var series = [1.061405429, -1.453152027, 1.421413741, -0.284496736, 0.254829592].reduce(function (sum, factor) {
			return (sum + factor) * t;
		}, 0);
		var upper = 1 - series * Math.exp(-x * x) / 2;
		return z < 0 ? 1 - upper : upper;
	}

	// the columns at 10:00, straight between the samples either side; null without them
	function tenMinutes(samples) {
		var early = null, late = null;
		(samples || []).forEach(function (sample) {
			var time = sample.game_time;
			if (time <= TEN && (!early || early.game_time < time)) early = sample;
			if (time >= TEN && (!late || late.game_time > time)) late = sample;
		});
		if (!early || !late) return null;
		var gap = late.game_time - early.game_time;
		var part = gap ? (TEN - early.game_time) / gap : 0;
		var whole = COLUMNS.every(function (column) { return number(early[column]) && number(late[column]); });
		if (!whole) return null;
		return COLUMNS.reduce(function (row, column) {
			row[column] = (1 - part) * early[column] + part * late[column];
			return row;
		}, {});
	}

	// the mean of the standings in souls and in kills + assists at 10:00, within 1..99
	function earlyImpact(own, common) {
		var me = tenMinutes(own), them = tenMinutes(common);
		if (!me || !them) return null;
		var soulSpread = them.net_worth_std;
		var fightSpread = Math.hypot(them.kills_std, them.assists_std);
		if (!(soulSpread > 0 && fightSpread > 0)) return null;
		var souls = under((me.net_worth_avg - them.net_worth_avg) / soulSpread);
		var fights = under((me.kills_avg - them.kills_avg + me.assists_avg - them.assists_avg) / fightSpread);
		return Math.max(1, Math.min(99, 50 * (souls + fights)));
	}

	function scores(player, common) {
		return AXES.map(function (one) {
			if (!one) return earlyImpact(player.c, common.c);
			var mine = player.m[one.metric];
			return mine && number(mine.avg) ? standing(mine.avg, common.m[one.metric]) : null;
		});
	}

	function load(account, nowOnly) {
		return Promise.all([recent(account), everyone()]).then(function (both) {
			var player = both[0], common = both[1];
			var result = { sc: scores(player, common), all: player.all || 0, pv: null };
			if (nowOnly || result.all) return result;
			return earlier(account).then(function (before) {
				if (!before.none) result.pv = scores(before, common);
				return result;
			});
		});
	}

	return { load: load, keptFirst: keptFirst };
})();
