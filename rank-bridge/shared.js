// DLRPage: the common base of the mod's web pages, both the visible chart pages (rank-history, heroes, playstyle) and
// the hidden bridge (bridge.html, pvdata.js, playstyle.js).
//
// A chart page sits in an HTML panel that the game blends with "screen", so black is see-through. The game reads back
// nothing but the page title: <prefix>{"q": job id, "k": "ready" | "empty" | "error", ...}. All pages have one origin,
// so what the bridge puts into localStorage can be read by the chart pages.
var DLRPage = (function () {
	"use strict";

	var page = {};
	var SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

	function now() { return Date.now(); }

	// ===== the page's job and its answer =====

	// The game swaps only the hash from one player to the next; a page without one has the job in the query.
	function params() {
		var source = location.hash.length > 1 ? location.hash : location.search;
		return new URLSearchParams(source.replace(/^[#?]/, ""));
	}
	page.params = params;

	// extra: further fields of the answer, such as the rank chart's seasons
	page.tell = function (job, kind, extra) {
		var answer = Object.assign({ q: Number(job.get("q")), k: kind }, extra);
		try { document.title = (job.get("p") || "") + JSON.stringify(answer); } catch (ignored) { }
	};

	page.esc = function (text) {
		return String(text).replace(/[&<>"']/g, function (mark) { return "&#" + mark.charCodeAt(0) + ";"; });
	};

	// ===== localStorage =====

	// The only entries that may go when the storage is full: saved deadlock-api answers and what is derived from them.
	// Every other key stays, unknown ones included, so a new key is safe until its prefix is listed here (NOTES.md
	// "A full storage" has the table).
	var REFETCHABLE = /^dlr_(player_|badge_|rh_|metrics|lb|region|party|ph|seasons|heroes_|hp2_|ps_|pv_(mh|builds|bstats|mx|mvp|tl|rec_|is_|items_|hs_|vr|xh|xm_|xt_|names|fr_|mt|spe|pm))/;
	// refetchable entries make room no more often than this; one that can't be had again always may
	var ROOM_PAUSE = MINUTE;
	var roomMadeAt = 0;

	function downloadable(key) { return REFETCHABLE.test(key); }
	page.downloadable = downloadable;

	function take(key) {
		try {
			var text = localStorage.getItem(key);
			return text ? JSON.parse(text) : null;
		} catch (denied) { return null; }
	}

	function attempt(key, text) {
		try { localStorage.setItem(key, text); } catch (full) { return false; }
		return true;
	}

	function drop(key) {
		try { localStorage.removeItem(key); } catch (denied) { }
	}

	// Entries carry their time as {at}, as {t}, or second in a badge's array (arrays have a method named at).
	function savedAt(key) {
		var entry = take(key);
		var stamp = Array.isArray(entry) ? entry[1] : entry && (entry.at || entry.t);
		return Number(stamp) || 0;
	}

	// what may be deleted to fit `wanted`, the longest saved first
	function disposable(wanted) {
		var found = [], age = {};
		try {
			for (var n = 0; n < localStorage.length; n++) {
				var key = localStorage.key(n);
				if (key && key !== wanted && downloadable(key)) found.push(key);
			}
		} catch (denied) { }
		found.forEach(function (key) { age[key] = savedAt(key); });
		return found.sort(function (left, right) { return age[left] - age[right]; });
	}

	// Stores a string, deleting one old entry after another until it fits. False: not saved.
	function put(key, text) {
		var victims = null;
		while (!attempt(key, text)) {
			if (!victims) {
				if (downloadable(key) && now() - roomMadeAt < ROOM_PAUSE) return false;
				roomMadeAt = now();
				victims = disposable(key);
			}
			if (!victims.length) return false;
			drop(victims.shift());
		}
		return true;
	}
	page.put = put;

	function save(key, value) {
		var text;
		try { text = JSON.stringify(value); } catch (cyclic) { return false; }
		return put(key, text);
	}

	// A kept entry is an object with `at` (ms); older than ttl (60 days if not given) it counts as absent.
	page.read = function (key, ttl) {
		var kept = take(key);
		if (kept && now() - kept.at < (ttl || 60 * DAY)) return kept;
		return null;
	};

	page.write = function (key, entry) {
		entry.at = now();
		return save(key, entry);
	};

	// ===== deadlock-api: one request =====

	// a body may pause this long, a whole request may take this long
	var STALL = 10 * SECOND, LONGEST = 2 * MINUTE;

	// Resolves { status, headers, data } for any HTTP status (data: the parsed JSON of a 2xx, else null) and rejects
	// { net: reason }. patience: how long nothing at all may arrive; heard: called when the first thing does. stop() on
	// the returned promise gives the request up.
	function request(url, noCache, patience, heard) {
		var born = now(), alarm = null, closed = false, abort = null, settle = {};
		var result = new Promise(function (yes, no) { settle.yes = yes; settle.no = no; });
		var init = {};
		try {
			abort = new AbortController();
			init.signal = abort.signal;
		} catch (unsupported) { }
		// deadlock-api lets the browser reuse an answer for 5 minutes
		if (noCache) init.cache = "no-cache";

		function close() {
			closed = true;
			clearTimeout(alarm);
		}
		function fail(reason) {
			if (closed) return;
			close();
			try { if (abort) abort.abort(); } catch (ignored) { }
			settle.no({ net: reason });
		}
		function succeed(response, data) {
			if (closed) return;
			close();
			settle.yes({ status: response.status, headers: response.headers, data: data });
		}
		// the clock restarts, never reaching past LONGEST from the start
		function expect(ms, reason) {
			clearTimeout(alarm);
			var room = LONGEST - (now() - born);
			alarm = setTimeout(function () { fail(reason); }, Math.max(1, Math.min(ms, room)));
		}

		// a slow body is fine while it keeps coming, where it can be read in pieces
		function body(response) {
			var stream = null;
			try {
				if (typeof TextDecoder === "function" && response.body && response.body.getReader) stream = response.body.getReader();
			} catch (unsupported) { }
			if (!stream) {
				expect(LONGEST, "stalled");
				return response.json().catch(function (error) { throw "body: " + error; });
			}
			var utf = new TextDecoder(), received = "";
			function piece(step) {
				if (closed) return null;
				if (step.done) {
					try { return JSON.parse(received + utf.decode()); } catch (cut) { throw "broken body"; }
				}
				received += utf.decode(step.value, { stream: true });
				return pull();
			}
			function lost(error) { throw "body: " + (error && error.message || error); }
			function pull() {
				expect(STALL, "stalled");
				return stream.read().then(piece, lost);
			}
			return pull();
		}

		expect(patience, "no answer");
		fetch(url, init).then(function (response) {
			if (closed) return;
			heard();
			if (!response.ok) succeed(response, null);
			else body(response).then(function (data) { succeed(response, data); }, fail);
		}).catch(function (error) {
			fail(String(error && error.message || error));
		});

		result.stop = function () { fail("dropped"); };
		return result;
	}

	// ===== deadlock-api: two routes =====
	// deadlock-api itself and the mod's mirror (some providers cut Cloudflare connections after a few KB). The other
	// route is asked when the one in front fails, and also when it has sent nothing for HEAD_START. An ask ends without
	// an answer when both routes failed; SILENCE after its start a route that never sent anything counts as failed. Any
	// HTTP status is an answer, with one exception: an error status of a kept mirror, other than 404 (deadlock-api's
	// own "no such thing").

	var DIRECT = "https://api.deadlock-api.com";
	var MIRROR = "https://deadlock-rank-mirror.vercel.app";
	var HEAD_START = 4 * SECOND, SILENCE = 12 * SECOND;
	// strictly one after the other: what the front route gets of SILENCE
	var TURN = 8 * SECOND;
	// a failure in the middle of the answer
	var CUT = /^(stalled|body|broken body)/;

	// The mirror goes in front ("dlr_via") for KEEP after deadlock-api's own route was cut and the mirror then answered:
	// that is what it is for. A slow or failed ask (deadlock-api's 504 has no CORS and looks like one) only borrows it,
	// since it reaches the same deadlock-api. Answers don't renew the KEEP; an HTTP error of the mirror ends it, and so
	// does a failure of the mirror when deadlock-api then answers.
	var VIA = "dlr_via", KEEP = 6 * HOUR;

	function mirrorKept() {
		var note = take(VIA);
		return Boolean(note) && now() - note.t < KEEP && note.w === MIRROR;
	}

	// Two lanes, front and back. inTurn: the back one only after the front one has ended.
	function apiFetch(path, noCache, inTurn) {
		var kept = mirrorKept();
		var front = { base: kept ? MIRROR : DIRECT };
		var back = { base: kept ? DIRECT : MIRROR };
		var born = now(), heard = false, cut = false, over = false, headStart = null;

		return new Promise(function (resolve, reject) {
			function deliver(reply) {
				over = true;
				clearTimeout(headStart);
				[front, back].forEach(function (lane) { if (lane.pending) lane.pending.stop(); });
				apiFetch.up = 1;
				resolve(reply);
			}

			// this lane's answer is the one: note what it says about the mirror
			function win(lane, reply) {
				if (lane.base === DIRECT) {
					if (kept && front.error) drop(VIA);
				} else if (cut) save(VIA, { w: MIRROR, t: now() });
				deliver(reply);
			}

			function failed(lane, error) {
				lane.error = error;
				if (lane.base === DIRECT && CUT.test(String(error && error.net || ""))) cut = true;
				if (back.held) win(back, back.held);
				else if (!back.pending) ask(back);
				else if (front.error && back.error) {
					if (front.spare) deliver(front.spare);
					else {
						apiFetch.up = 0;
						reject(error);
					}
				}
			}

			function answered(lane, reply) {
				var good = reply.status >= 200 && reply.status <= 299;
				if (!good && reply.status !== 404 && lane === front && kept) {
					// the kept mirror's error: forget the mirror and go on as if it had failed; its reply is the last resort
					drop(VIA);
					front.spare = reply;
					failed(front, {});
				} else if (!good && lane === back && !front.error) back.held = reply;
				else win(lane, reply);
			}

			function ask(lane) {
				clearTimeout(headStart);
				var patience = SILENCE - (now() - born);
				// (something sent by the other route before it failed: this one gets the full time)
				if (heard) patience = SILENCE;
				if (inTurn && lane === front) patience = TURN;
				lane.pending = request(lane.base + path, noCache, patience, function () {
					heard = true;
					if (lane === front) clearTimeout(headStart);
				});
				lane.pending.then(
					function (reply) { if (!over) answered(lane, reply); },
					function (error) { if (!over) failed(lane, error); });
			}

			ask(front);
			if (!inTurn) headStart = setTimeout(function () { ask(back); }, HEAD_START);
		});
	}
	page.apiFetch = apiFetch;

	// ===== deadlock-api: JSON with cooldowns =====

	// families deadlock-api allows only a few requests an hour are never asked twice at once: single match metadata
	// (bridge.html teamFill)
	var ONE_BY_ONE = { tfm: true };

	function retryAfter(headers) {
		var seconds = 0;
		try { seconds = Number(headers.get("retry-after")); } catch (ignored) { }
		return seconds > 0 ? Math.min(seconds * SECOND, HOUR) : MINUTE;
	}

	// The JSON of a deadlock-api path. Rejects with "cooldown Ns", "HTTP n" or "network <why>": callers test these
	// words. family: a 429 puts it on cooldown ("dlr_cool_<family>": until when in ms, shared with bridge.html).
	function get(path, family, noCache) {
		var stamp = "dlr_cool_" + family;
		var wait = family ? (Number(take(stamp)) || 0) - now() : 0;
		if (wait > 0) return Promise.reject("cooldown " + Math.ceil(wait / SECOND) + "s");
		return apiFetch(path, noCache, ONE_BY_ONE[family]).then(function (reply) {
			if (reply.status === 429 && family) save(stamp, now() + retryAfter(reply.headers));
			if (reply.status >= 200 && reply.status <= 299) return reply.data;
			throw "HTTP " + reply.status;
		}, function (error) {
			throw "network " + (error && error.net || error);
		});
	}
	page.get = get;

	// ===== seasons =====
	// { n, name, start, end (unix s), xp: the sizes of the 6 subrank steps in rank points, lb: leaderboard id }, oldest
	// first. deadlock-api's list, kept for a day in "dlr_seasons2", stands in for the built-in one.

	var KEPT_LIST = "dlr_seasons2";
	var current = null;

	function builtIn(n, start, end, lastStep) {
		return { n: n, name: "Beta Season " + n, start: start, end: end, xp: [1000, 1000, 1000, 1000, 1000, lastStep], lb: 1000 + n };
	}
	var BUILT_IN = [builtIn(1, 1785430800, 1793908800, 2000), builtIn(2, 1793908800, 1804802400, 1500)];

	// one season of deadlock-api's answer, or null if it lacks a start or the steps
	function season(raw, position) {
		var span = raw.intervals && raw.intervals[0];
		var ranked = (raw.rank_info || []).find(function (rank) { return rank.sub_rank_xp; });
		if (!span || !(span.start_timestamp > 0) || !ranked || ranked.sub_rank_xp.length !== 6) return null;
		var digits = /(\d+)\s*$/.exec(raw.name || raw.class_name || "");
		return {
			n: digits ? Number(digits[1]) : position, name: raw.name || "",
			start: span.start_timestamp, end: span.end_timestamp || 0,
			xp: ranked.sub_rank_xp.slice(), lb: span.leaderboard_id || 0
		};
	}

	function parseSeasons(answer) {
		var usable = [];
		(answer || []).forEach(function (raw) {
			var parsed = season(raw, usable.length + 1);
			if (parsed) usable.push(parsed);
		});
		return usable.sort(function (early, late) { return early.start - late.start; });
	}

	function stored() {
		var kept = take(KEPT_LIST);
		return kept && kept.list && kept.list.length ? kept : null;
	}

	function seasons() {
		if (!current) {
			var kept = stored();
			if (kept) current = kept.list;
		}
		return current || BUILT_IN;
	}
	page.seasons = seasons;

	// asks deadlock-api once a day; resolves with the list even when that fails
	page.loadSeasons = function () {
		var kept = stored();
		if (kept && now() - kept.at < DAY) {
			current = kept.list;
			return Promise.resolve(current);
		}
		if (typeof fetch !== "function") return Promise.resolve(seasons());
		return get("/v1/assets/ranked-seasons").then(function (answer) {
			var list = parseSeasons(answer);
			if (!list.length) return seasons();
			current = list;
			save(KEPT_LIST, { at: now(), list: list });
			return seasons();
		}, function () { return seasons(); });
	};

	// the last season started by unix time t, else the first
	function seasonAt(t) {
		var all = seasons();
		return all.reduce(function (latest, one) { return one.start <= t ? one : latest; }, all[0]);
	}
	page.seasonAt = seasonAt;

	// ===== badges =====
	// A badge is tier * 10 + subrank, tiers 1-11 of 6 subranks. A season's steps give the rank points of each subrank, a
	// tier taking their sum. The top tier (Eternus) goes by percentile and has no points.

	var TOP = 11;
	page.MAX_TIER = TOP;
	page.COLORS = "#333333 #6A3E1E #882355 #5C6DAB #719C47 #DDA326 #EE4F57 #B47FEB #955138 #7C7C7C #C39751 #5CE9A9".split(" ");
	page.ROMAN = " I II III IV V VI".split(" ");

	// [tier, subrank], or null for no badge
	function split(badge) {
		var tier = Math.floor(badge / 10), sub = badge % 10;
		var real = tier >= 1 && tier <= TOP && sub >= 1 && sub <= 6;
		return real ? [tier, sub] : null;
	}
	page.split = split;

	function sum(total, step) { return total + step; }

	// { start, need }: the season points at which the badge's subrank begins and how many it holds; null without points
	function range(badge, inSeason) {
		var parts = split(badge);
		if (!parts || parts[0] === TOP) return null;
		var steps = inSeason.xp, under = parts[1] - 1;
		return { start: steps.slice(0, 6).reduce(sum, 0) * (parts[0] - 1) + steps.slice(0, under).reduce(sum, 0), need: steps[under] };
	}
	page.range = range;

	// how far into the badge's subrank season points fp are, or null when they lie outside it
	function within(badge, fp, inSeason) {
		var span = range(badge, inSeason);
		if (!span) return null;
		var into = fp - span.start;
		return into >= 0 && into < span.need ? { pts: into, need: span.need } : null;
	}

	// t: when the points were reached (unix s), now if not given
	page.progress = function (badge, fp, t) {
		if (typeof fp !== "number") return null;
		return within(badge, fp, seasonAt(t || Math.floor(now() / SECOND)));
	};

	// the badge whose subrank holds points fp, or 0
	function badgeFor(fp, inSeason) {
		for (var tier = 1; tier < TOP; tier++) {
			for (var sub = 1; sub <= 6; sub++) {
				if (within(tier * 10 + sub, fp, inSeason)) return tier * 10 + sub;
			}
		}
		return 0;
	}

	// ===== the rank line =====
	// games: [[unix time, badge, points the match gave], ...], oldest first

	// The points after match `end`, from the season's matches alone: going back from it, every badge narrows them down
	// (allowing for the gains in between) until one contradicts the rest. The middle of what is left, or null.
	function estimate(games, end, inSeason) {
		var low = -Infinity, high = Infinity, since = 0;
		for (var n = end; n >= 0 && seasonAt(games[n][0]) === inSeason; n--) {
			var badge = games[n][1];
			if (badge) {
				var span = range(badge, inSeason);
				if (!span) break;
				var floor = Math.max(low, span.start + since);
				var ceiling = Math.min(high, span.start + span.need - 1 + since);
				if (floor > ceiling) break;
				low = floor;
				high = ceiling;
			}
			since += games[n][2] || 0;
		}
		return isFinite(low) && isFinite(high) ? Math.round((low + high) / 2) : null;
	}

	// The points after a season's last match: those of /rank (current: [badge, points]) for the very last match of the
	// same badge, else an estimate unless that is switched off.
	function closing(games, end, current, noGuess, inSeason) {
		var exact = end === games.length - 1 && current && current[0] === games[end][1] && typeof current[1] === "number";
		if (exact) return current[1];
		return noGuess ? null : estimate(games, end, inSeason);
	}

	// Returns [[time, value, badge, season number, [points into the subrank, its size] | null], ...], oldest first;
	// value = (tier - 1) * 6 + (subrank - 1) + the fraction of the subrank (half when the points are unknown). Within a
	// season it goes from the newest match back, keeping the points inside each match's badge and taking off its gain. A
	// match without a badge gets the one its points fall into, or is left out.
	page.curve = function (games, current, noGuess) {
		var line = [], inSeason = null, points = null;
		for (var n = games.length - 1; n >= 0; n--) {
			var time = games[n][0], own = games[n][1], gain = games[n][2] || 0;
			var its = seasonAt(time);
			if (its !== inSeason) {
				inSeason = its;
				points = closing(games, n, current, noGuess, inSeason);
			}
			var badge = own || (points === null ? own : badgeFor(points, inSeason));
			var parts = split(badge);
			if (!parts) {
				if (own) points = null;
				continue;
			}
			var span = range(badge, inSeason), share = 0.5, held = null;
			if (!span) points = null;
			else if (points !== null) {
				var into = Math.max(0, Math.min(span.need - 1, points - span.start));
				held = [into, span.need];
				share = into / span.need;
				points = span.start + into - gain;
			}
			var value = (parts[0] - 1) * 6 + parts[1] - 1 + share;
			line.push([time, Math.round(value * 1000) / 1000, badge, inSeason.n, held]);
		}
		return line.reverse();
	};

	// ===== ranked points =====
	// The pages' copy of the game's rules (DLR.rkWinPts, dlr_common.js): a season's base points for a win, and what the
	// 3rd, 4th, 5th and every later win in a row adds.

	var BASE = { 1: 300, 2: 350 };
	var STREAK_BONUS = [70, 90, 110, 130];
	page.RANK_BASE = BASE;

	// null: season sn's rules are unknown. run: wins in a row, this one counted
	page.winPts = function (sn, run) {
		var base = BASE[sn];
		if (!base) return null;
		var bonus = run < 3 ? 0 : STREAK_BONUS[Math.min(run, 6) - 3];
		return base + bonus;
	};

	// ===== drawing =====

	function r2(value) {
		return Math.round(value * 100) / 100;
	}
	page.r2 = r2;

	// Slopes at the knots of a monotone cubic (Fritsch-Carlson), so the curve never overshoots its points.
	function tangents(xs, ys) {
		var secant = xs.slice(1).map(function (x, n) { return (ys[n + 1] - ys[n]) / (x - xs[n]); });
		var slope = xs.map(function (x, n) {
			var before = secant[n - 1], after = secant[n];
			if (before === undefined) return after;
			if (after === undefined) return before;
			return before * after > 0 ? (before + after) / 2 : 0;
		});
		secant.forEach(function (rise, n) {
			if (!rise) {
				slope[n] = slope[n + 1] = 0;
				return;
			}
			var a = slope[n] / rise, b = slope[n + 1] / rise;
			var square = a * a + b * b;
			if (square <= 9) return;
			var shrink = 3 / Math.sqrt(square);
			slope[n] = shrink * a * rise;
			slope[n + 1] = shrink * b * rise;
		});
		return slope;
	}

	function spot(x, y) { return r2(x) + "," + r2(y); }

	// SVG path data through points with rising xs
	page.monotonePath = function (xs, ys) {
		if (!xs.length) return "";
		var slope = tangents(xs, ys);
		return xs.slice(1).reduce(function (d, x, n) {
			var third = (x - xs[n]) / 3;
			var leaving = spot(xs[n] + third, ys[n] + slope[n] * third);
			var arriving = spot(x - third, ys[n + 1] - slope[n + 1] * third);
			return d + " C" + [leaving, arriving, spot(x, ys[n + 1])].join(" ");
		}, "M" + spot(xs[0], ys[0]));
	};

	// #rrggbb taken 35% of the way to white, for dark tier colors on the see-through background
	page.lift = function (color) {
		var rgb = parseInt(String(color || "#ffffff").slice(1), 16);
		return "#" + [16, 8, 0].map(function (shift) {
			var channel = (rgb >> shift) & 255;
			return Math.round(channel * 0.65 + 89.25).toString(16).padStart(2, "0");
		}).join("");
	};

	var MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

	// Unix time t written like the mod's DLR.date (dlr_common.js). df "us" (12/4/2026) or "dmy" (04.12.2026), by default
	// the page's &df= (the game's Dates and times setting), else "us". style: "long" (default), "short" (2-digit year),
	// "month", "text" (Dec 4, 2026 / 4 Dec 2026).
	page.date = function (t, style, df) {
		var when = new Date(t * SECOND);
		var day = when.getDate(), month = when.getMonth() + 1, year = when.getFullYear();
		var american = (df || params().get("df")) !== "dmy";
		if (style === "text") {
			var name = MONTHS[month - 1];
			return (american ? name + " " + day + "," : day + " " + name) + " " + year;
		}
		function pad(number) { return american ? String(number) : String(number).padStart(2, "0"); }
		var fields = american ? [month, pad(day)] : [pad(day), pad(month)];
		if (style === "month") fields = [pad(month)];
		fields.push(style === "short" ? String(year).slice(-2) : year);
		return fields.join(american ? "/" : ".");
	};

	// ===== hero stats =====

	// deadlock-api reports accuracy 0 for heroes whose shots it doesn't measure: such a hero-stats row tells nothing
	// about accuracy or headshot rate. (A headshot rate of 0% next to a real accuracy is real.)
	page.aimMeasured = function (hero) {
		return typeof hero.accuracy === "number" && hero.accuracy > 0;
	};

	// ===== party mates without party data =====
	// For some accounts deadlock-api has no party flag (same_party=true answers [] over all time). A mate of the plain
	// same-team list then counts as a party mate with SURE games together, or with ENOUGH of which SHARE began soon after
	// the shared game before (match ids grow with time: NEAR ids are about three times 90 minutes). Callers add Steam
	// friends.

	var ENOUGH = 10, SURE = 30, NEAR = 111000, SHARE = 0.35;
	page.MATE_MIN = ENOUGH;

	// games: matches played together; ids: their match ids
	page.partyLike = function (games, ids) {
		if (!(games >= ENOUGH)) return false;
		var order = (ids || []).map(Number).sort(function (low, high) { return low - high; });
		var soon = order.filter(function (id, n) { return n > 0 && id - order[n - 1] <= NEAR; });
		return games >= SURE || soon.length >= SHARE * games;
	};

	return page;
})();
