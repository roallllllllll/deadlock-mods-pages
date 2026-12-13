// Shared code of the rank mod's chart pages (rank-history.html, playstyle.html). The game shows these pages in a
// visible html panel blended with "screen", so their pure black background is see-through; it reads nothing but the
// page title: <prefix>{"q": request id, "k": "ready" | "empty" | "error"}.
// The pages share the browser storage with the bridge page (same site), so what it already loaded shows at once.
var DLRPage = (function () {
	var API = "https://api.deadlock-api.com";
	var KEEP_MS = 60 * 24 * 3600 * 1000;

	// the job comes in the part after "#" (the game only changes that part between players)
	function params() {
		return new URLSearchParams(location.hash.slice(1) || location.search.slice(1));
	}

	// extra: more fields for the game (the rank history's seasons)
	function tell(P, kind, extra) {
		var msg = { q: Number(P.get("q")), k: kind };
		for (var k in extra || {}) if (Object.prototype.hasOwnProperty.call(extra, k)) msg[k] = extra[k];
		try { document.title = (P.get("p") || "") + JSON.stringify(msg); } catch (e) { }
	}

	function esc(s) {
		return String(s).replace(/[&<>"']/g, function (c) { return "&#" + c.charCodeAt(0) + ";"; });
	}

	// ---------- storage ----------

	function read(key, ttl) {
		try {
			var e = JSON.parse(localStorage.getItem(key) || "null");
			return e && Date.now() - e.at < (ttl || KEEP_MS) ? e : null;
		} catch (x) {
			return null;
		}
	}

	function write(key, value) {
		value.at = Date.now();
		try { localStorage.setItem(key, JSON.stringify(value)); } catch (x) { }
	}

	// ---------- requests (with the bridge page's 429 cooldown) ----------

	var COOLDOWN_PREFIX = "dlr_cool_";

	function cooldownLeft(family) {
		try { return Math.max(0, Number(JSON.parse(localStorage.getItem(COOLDOWN_PREFIX + family) || "0")) - Date.now()); } catch (e) { return 0; }
	}

	// ---------- the ways to deadlock-api ----------
	// Some Russian providers cut connections to Cloudflare (deadlock-api's host) after the first ~16 KB, some block
	// foreign hosts or their names outright. So deadlock-api is reached one of several ways, the same paths and answers
	// each: straight; the mod's gateway in Yandex Cloud (GATEWAY, yc/ in the mod's sources: reachable from Russia, it
	// also serves this very page for players GitHub Pages fails for); the mod's mirror on Vercel (mirror/). A request
	// that gets no whole answer one way (network error, no answer, a stalled body) goes the next way, and the page keeps
	// to the way that worked for a while (VIA_MS, in its storage). An HTTP answer (429, 404, 5xx) is an answer: no other
	// way for it. A page served by the gateway itself goes through it (same site) first.
	var GATEWAY = /*GATEWAY*/"";
	var VERCEL = "https://deadlock-rank-mirror.vercel.app";
	var SELF = typeof location !== "undefined" && location && /\.apigw\.yandexcloud\.net$/.test(location.host || "") ? location.protocol + "//" + location.host : "";
	// the gateway passes /v1/... to deadlock-api, and /v/v1/... to the Vercel mirror (should its own way to Cloudflare be
	// cut as well)
	var WAYS = (SELF ? [SELF, API, SELF + "/v", VERCEL] : [API, GATEWAY, GATEWAY && GATEWAY + "/v", VERCEL]).filter(function (w, i, all) { return w && all.indexOf(w) === i; });
	var VIA_KEY = "dlr_via", VIA_MS = 6 * 3600 * 1000;
	// no answer at all by FIRST_MS, or no new data of the body for IDLE_MS: that way is cut; a slow but moving download
	// goes on (a big match history takes long on a slow line)
	var FIRST_MS = 10000, IDLE_MS = 10000, MAX_MS = 120000;

	function viaWay() {
		try {
			var v = JSON.parse(localStorage.getItem(VIA_KEY) || "null");
			return v && Date.now() - v.t < VIA_MS && WAYS.indexOf(v.w) > 0 ? v.w : "";
		} catch (e) { return ""; }
	}

	function keepWay(w) {
		try {
			if (w && w !== WAYS[0]) localStorage.setItem(VIA_KEY, JSON.stringify({ w: w, t: Date.now() }));
			else localStorage.removeItem(VIA_KEY);
		} catch (e) { }
	}

	// { status, headers, data } of an answer (data: its json when ok); rejects { net } when no whole answer came
	function fetchJson(url, fresh) {
		return new Promise(function (resolve, reject) {
			var over = false, ctl = null, timer = null, started = Date.now();
			try { ctl = typeof AbortController === "function" ? new AbortController() : null; } catch (e) { ctl = null; }
			function fail(why) {
				if (over) return;
				over = true;
				stop();
				try { if (ctl) ctl.abort(); } catch (e) { }
				reject({ net: why });
			}
			function stop() {
				try { if (timer !== null) clearTimeout(timer); } catch (e) { }
				timer = null;
			}
			function wait(ms, why) {
				stop();
				if (typeof setTimeout === "function" && typeof clearTimeout === "function") timer = setTimeout(function () { fail(why); }, Math.min(ms, Math.max(1, MAX_MS - (Date.now() - started))));
			}
			function done(x) {
				if (over) return;
				over = true;
				stop();
				resolve(x);
			}
			wait(FIRST_MS, "no answer");
			var opts = {};
			if (ctl) opts.signal = ctl.signal;
			// fresh: asked again past the browser's own cache (deadlock-api lets it keep answers 5 minutes)
			if (fresh) opts.cache = "no-cache";
			fetch(url, opts).then(function (r) {
				if (over) return;
				if (!r.ok) return done({ status: r.status, headers: r.headers, data: null });
				var reader = null;
				try { reader = r.body && typeof r.body.getReader === "function" && typeof TextDecoder === "function" ? r.body.getReader() : null; } catch (e) { reader = null; }
				if (!reader) {
					// no stream to watch: the whole body within the time left
					wait(MAX_MS, "stalled");
					return r.json().then(function (d) { done({ status: r.status, headers: r.headers, data: d }); }, function (e) { fail("body: " + e); });
				}
				var dec = new TextDecoder(), text = "";
				wait(IDLE_MS, "stalled");
				function pump() {
					return reader.read().then(function (c) {
						if (over) return;
						if (c.done) {
							text += dec.decode();
							var d;
							try { d = JSON.parse(text); } catch (e) { return fail("broken body"); }
							return done({ status: r.status, headers: r.headers, data: d });
						}
						text += dec.decode(c.value, { stream: true });
						wait(IDLE_MS, "stalled");
						return pump();
					}, function (e) { fail("body: " + (e && e.message || e)); });
				}
				return pump();
			}).catch(function (e) { fail(String(e && e.message || e)); });
		});
	}

	// deadlock-api: the kept way first, then each way in order
	function apiFetch(path, fresh) {
		var kept = viaWay(), order = kept ? [kept].concat(WAYS.filter(function (w) { return w !== kept; })) : WAYS.slice();
		function from(i, last) {
			if (i >= order.length) return Promise.reject(last || { net: "no way" });
			return fetchJson(order[i] + path, fresh).then(function (x) {
				if (i > 0 || kept) keepWay(order[i]);
				return x;
			}, function (e) { return from(i + 1, e); });
		}
		return from(0);
	}

	function viaMirror() {
		return !!viaWay();
	}

	function get(path, family, fresh) {
		var left = family ? cooldownLeft(family) : 0;
		if (left > 0) return Promise.reject("cooldown " + Math.ceil(left / 1000) + "s");
		return apiFetch(path, fresh).then(function (r) {
			if (r.status === 429 && family) {
				var s = 0;
				try { s = Number(r.headers.get("retry-after")); } catch (e) { s = 0; }
				if (!(s > 0)) s = 60;
				try { localStorage.setItem(COOLDOWN_PREFIX + family, JSON.stringify(Date.now() + Math.min(s, 3600) * 1000)); } catch (e) { }
			}
			return r.status >= 200 && r.status < 300 ? r.data : Promise.reject("HTTP " + r.status);
		}, function (e) {
			return Promise.reject("network " + (e && e.net || e));
		});
	}

	// ---------- ranks ----------
	// A badge is tier * 10 + subrank. Rank points depend on the ranked season (its sub_rank_xp: the points of each
	// subrank step, the last one on to the next tier). Beta Season 1: 1000 per subrank, VI 2000, so a tier spans 7000;
	// Beta Season 2: VI 1500, a tier 6500. Subrank s of tier t starts at (t - 1) * span + the steps before s.
	// Eternus (tier 11) subranks are percentile cuts instead, so they have no points range.

	var MAX_TIER = 11;
	var COLORS = ["#333333", "#6A3E1E", "#882355", "#5C6DAB", "#719C47", "#DDA326", "#EE4F57", "#B47FEB", "#955138", "#7C7C7C", "#C39751", "#5CE9A9"];
	var ROMAN = ["", "I", "II", "III", "IV", "V", "VI"];

	// ranked seasons, oldest first: { n, name, start, end (unix s), xp: points per subrank step, lb: leaderboard id }.
	// deadlock-api's list
	// (/v1/assets/ranked-seasons, kept a day) replaces this built-in copy once loaded.
	var SEASONS_KEY = "dlr_seasons2", SEASONS_MS = 24 * 3600 * 1000;
	var BUILT_IN = [
		{ n: 1, name: "Beta Season 1", start: 1785430800, end: 1793908800, xp: [1000, 1000, 1000, 1000, 1000, 2000], lb: 1001 },
		{ n: 2, name: "Beta Season 2", start: 1793908800, end: 1804802400, xp: [1000, 1000, 1000, 1000, 1000, 1500], lb: 1002 }
	];
	var seasonList = null;

	function parseSeasons(list) {
		var out = [];
		(list || []).forEach(function (s) {
			var iv = (s.intervals || [])[0], info = (s.rank_info || []).filter(function (r) { return r.sub_rank_xp; })[0];
			var xp = info && info.sub_rank_xp;
			if (!iv || !(iv.start_timestamp > 0) || !xp || xp.length !== 6) return;
			var m = /(\d+)\s*$/.exec(s.name || s.class_name || "");
			out.push({ n: m ? Number(m[1]) : out.length + 1, name: s.name || "", start: iv.start_timestamp, end: iv.end_timestamp || 0, xp: xp.slice(), lb: iv.leaderboard_id || 0 });
		});
		return out.sort(function (a, b) { return a.start - b.start; });
	}

	function seasons() {
		if (seasonList) return seasonList;
		try {
			var e = JSON.parse(localStorage.getItem(SEASONS_KEY) || "null");
			if (e && e.list && e.list.length) seasonList = e.list;
		} catch (x) { }
		return seasonList || BUILT_IN;
	}

	// brings deadlock-api's season list (at most once a day); resolves either way
	function loadSeasons() {
		try {
			var e = JSON.parse(localStorage.getItem(SEASONS_KEY) || "null");
			if (e && e.list && e.list.length && Date.now() - e.at < SEASONS_MS) { seasonList = e.list; return Promise.resolve(seasonList); }
		} catch (x) { }
		if (typeof fetch !== "function") return Promise.resolve(seasons());
		return get("/v1/assets/ranked-seasons")
			.then(function (list) {
				var got = parseSeasons(list);
				if (got.length) {
					seasonList = got;
					try { localStorage.setItem(SEASONS_KEY, JSON.stringify({ at: Date.now(), list: got })); } catch (x) { }
				}
				return seasons();
			}, function () { return seasons(); });
	}

	// the season a time (unix s) falls in: the latest one started by then (the first one for older times)
	function seasonAt(t) {
		var list = seasons(), cur = list[0];
		for (var i = 0; i < list.length; i++) if (list[i].start <= t) cur = list[i];
		return cur;
	}

	function nowS() {
		return Math.floor(Date.now() / 1000);
	}

	function split(badge) {
		var t = Math.floor(badge / 10), s = badge % 10;
		return t >= 1 && t <= MAX_TIER && s >= 1 && s <= 6 ? [t, s] : null;
	}

	// { start, need } rank points of a badge's subrank in a season, or null (no rank, Eternus)
	function range(badge, season) {
		var ts = split(badge);
		if (!ts || ts[0] >= MAX_TIER) return null;
		var xp = season.xp, span = 0, i, start;
		for (i = 0; i < 6; i++) span += xp[i];
		start = (ts[0] - 1) * span;
		for (i = 0; i < ts[1] - 1; i++) start += xp[i];
		return { start: start, need: xp[ts[1] - 1] };
	}

	// build 147: the badge whose subrank holds rank points fp in a season, or 0
	function badgeAt(fp, season) {
		for (var t = 1; t < MAX_TIER; t++)
			for (var k = 1; k <= 6; k++) {
				var r = range(t * 10 + k, season);
				if (r && fp >= r.start && fp < r.start + r.need) return t * 10 + k;
			}
		return 0;
	}

	// { pts, need } inside the badge's subrank, or null (no rank, Eternus, points outside the badge). t: when the
	// points were reached (unix s; picks the season), now by default.
	function progress(badge, fp, t) {
		var r = typeof fp === "number" ? range(badge, seasonAt(t || nowS())) : null;
		return r && fp >= r.start && fp < r.start + r.need ? { pts: fp - r.start, need: r.need } : null;
	}

	// The rank points after the newest of a season's matches, guessed from the matches alone: every match's points
	// (newest minus the gains since) have to sit in the badge it reported; going back from the newest match, the
	// possible range narrows until a match does not fit any more (a gain missing from the history). Middle of what
	// is left, or null.
	function guessLast(points, from, to, season) {
		var lo = -Infinity, hi = Infinity, since = 0;
		for (var i = to; i >= from; i--) {
			// (build 148: a match with points but no badge (the season's newest can be one) is passed over, its points
			// counted: 1.47 stopped there and a season ending on one had no guess, so its badgeless matches were dropped)
			if (!points[i][1]) { since += points[i][2] || 0; continue; }
			var r = range(points[i][1], season);
			if (!r) break;
			var l = Math.max(lo, r.start + since), h = Math.min(hi, r.start + r.need - 1 + since);
			if (l > h) break;
			lo = l;
			hi = h;
			since += points[i][2] || 0;
		}
		return isFinite(lo) && isFinite(hi) ? Math.round((lo + hi) / 2) : null;
	}

	// The rank after each ranked match as one continuous number, tier bands of 6: (tier - 1) * 6 + (subrank - 1) +
	// share of the subrank's points. points: [[start time, badge, rank points the match gave], ...] oldest first;
	// last: [badge, rank points] now (from /rank). Each season is worked out by itself (a new season resets the
	// points, and its scale can differ): backwards from the points of its newest match (now's, for the newest
	// season's, when the badges agree; else guessed with guessLast, unless noGuess) with the matches' gains; where
	// that leaves the badge a match reported, the line takes up the badge's range again (a match missing from the
	// history). Without points the line sits mid-subrank. Returns [[time, value, badge, season number, [points, need] or null], ...].
	function curve(points, last, noGuess) {
		var out = [], n = points.length, end = n - 1;
		while (end >= 0) {
			var season = seasonAt(points[end][0]), begin = end;
			while (begin > 0 && seasonAt(points[begin - 1][0]) === season) begin--;
			var fp = null;
			if (end === n - 1 && last && last[0] === points[end][1] && typeof last[1] === "number") fp = last[1];
			else if (!noGuess) fp = guessLast(points, begin, end, season);
			for (var i = end; i >= begin; i--) {
				var b = points[i][1], ts = split(b);
				// (build 147: a match with points but no badge (deadlock-api left it out; the mod kept its points): the
				// badge whose range holds the line's points there; without points to go on it's skipped, the line goes on)
				if (!ts && !b) {
					if (fp === null) continue;
					b = badgeAt(fp, season);
					ts = split(b);
					if (!ts) continue;
				}
				if (!ts) { fp = null; continue; }
				var base = (ts[0] - 1) * 6 + (ts[1] - 1), share = 0.5, r = range(b, season), pin = null;
				if (r) {
					if (fp !== null) {
						fp = Math.min(r.start + r.need - 1, Math.max(r.start, fp));
						share = (fp - r.start) / r.need;
						pin = [fp - r.start, r.need];
						fp -= points[i][2] || 0;
					}
				} else {
					fp = null;
				}
				// (build 144: [4] = [points into the subrank, its size] when known, else null: the hover shows them)
				out.push([points[i][0], Math.round((base + share) * 1000) / 1000, b, season.n, pin]);
			}
			end = begin - 1;
		}
		return out.reverse();
	}

	// build 148: the ranked rules' numbers in one place (bridge side; the game's are DLR.rkWinPts in dlr_common.js): a
	// match's base points by season (season 1 +-300 from deadlock-api's season 1 ranked_delta; season 2 +-350) and the
	// win streak bonus from the 3rd win in a row
	var RANK_BASE = { 1: 300, 2: 350 }, RANK_BONUS = [70, 90, 110, 130];
	// points of a win that makes run wins in a row in season sn (null: the season's rules unknown)
	function winPts(sn, run) {
		var base = RANK_BASE[sn];
		return base ? base + (run >= 3 ? RANK_BONUS[Math.min(run - 3, RANK_BONUS.length - 1)] : 0) : null;
	}

	// ---------- drawing ----------

	function r2(v) {
		return Math.round(v * 100) / 100;
	}

	// Fritsch-Carlson monotone cubic through points with increasing xs: smooth, never overshoots its neighbours
	function monotonePath(xs, ys) {
		var n = xs.length, i;
		if (!n) return "";
		if (n === 1) return "M" + r2(xs[0]) + "," + r2(ys[0]);
		var d = [], m = [];
		for (i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]));
		m.push(d[0]);
		for (i = 1; i < n - 1; i++) m.push(d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2);
		m.push(d[n - 2]);
		for (i = 0; i < n - 1; i++) {
			if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
			var a = m[i] / d[i], b = m[i + 1] / d[i], h = a * a + b * b;
			if (h > 9) { var k = 3 / Math.sqrt(h); m[i] = k * a * d[i]; m[i + 1] = k * b * d[i]; }
		}
		var p = "M" + r2(xs[0]) + "," + r2(ys[0]);
		for (i = 0; i < n - 1; i++) {
			var dx = (xs[i + 1] - xs[i]) / 3;
			p += " C" + r2(xs[i] + dx) + "," + r2(ys[i] + m[i] * dx) + " " + r2(xs[i + 1] - dx) + "," + r2(ys[i + 1] - m[i + 1] * dx) + " " + r2(xs[i + 1]) + "," + r2(ys[i + 1]);
		}
		return p;
	}

	// an API color mixed 35% toward white, so dark tiers stay readable on the see-through background
	function lift(color) {
		var v = parseInt(String(color || "#ffffff").slice(1), 16);
		return "#" + [16, 8, 0].map(function (sh) {
			return ("0" + Math.round(((v >> sh) & 255) * 0.65 + 255 * 0.35).toString(16)).slice(-2);
		}).join("");
	}

	// Dates as the mod writes them (the same styles as DLR.date in the mod's dlr_common.js). df: "us" (12/4/2026,
	// 3:05 PM) or "dmy" (04.12.2026, 15:05); left out, the page's own &df= (the game sends its Dates and times
	// setting), else "us". t: unix seconds. style: "long" (default), "short" (2-digit year), "month", "text".
	function date(t, style, df) {
		var x = new Date(t * 1000), d = x.getDate(), m = x.getMonth() + 1, y = x.getFullYear(), us = dateStyle(df) === "us";
		if (style === "month") return us ? m + "/" + y : pad2(m) + "." + y;
		if (style === "text") {
			var mn = "Jan,Feb,Mar,Apr,May,Jun,Jul,Aug,Sep,Oct,Nov,Dec".split(",")[m - 1];
			return us ? mn + " " + d + ", " + y : d + " " + mn + " " + y;
		}
		var yy = style === "short" ? String(y).slice(-2) : y;
		return us ? m + "/" + d + "/" + yy : pad2(d) + "." + pad2(m) + "." + yy;
	}
	function time(t, df) {
		var x = new Date(t * 1000), h = x.getHours(), mi = pad2(x.getMinutes());
		return dateStyle(df) === "us" ? (h % 12 || 12) + ":" + mi + " " + (h < 12 ? "AM" : "PM") : pad2(h) + ":" + mi;
	}
	function dateStyle(df) {
		df = df || params().get("df");
		return df === "dmy" ? "dmy" : "us";
	}
	function pad2(n) { return (n < 10 ? "0" : "") + n; }

	function message(text) {
		document.body.innerHTML = '<p class="msg">' + esc(text) + "</p>";
	}

	return {
		params: params, tell: tell, esc: esc, read: read, write: write, get: get, apiFetch: apiFetch, viaMirror: viaMirror, viaWay: viaWay, WAYS: WAYS, KEEP_MS: KEEP_MS,
		MAX_TIER: MAX_TIER, COLORS: COLORS, ROMAN: ROMAN, split: split, progress: progress, curve: curve,
		seasons: seasons, loadSeasons: loadSeasons, seasonAt: seasonAt, range: range, parseSeasons: parseSeasons,
		RANK_BASE: RANK_BASE, winPts: winPts, monotonePath: monotonePath, lift: lift, r2: r2, message: message, date: date, time: time
	};
})();

// build 115: the profile's "Text outline" setting (the game adds &ol=1): a thin black outline on the chart pages' text,
// like the profile page's own (SVG text gets a stroke under its fill, page text a tight shadow). 1.94 rebuild 20 (user
// 2026-12-13): slimmer, like the game's (stroke 2.5 -> 1.5 px, shadow 4 layers -> 2), hovers included (they are divs)
(function () {
	var CSS = "text,tspan{paint-order:stroke fill;stroke:#000;stroke-width:1.5px;stroke-linejoin:round}" +
		"body,div,span,p,td,th,b,i,a,label{text-shadow:0 0 1px #000,0 0 1px #000}";
	function apply() {
		var on = DLRPage.params().get("ol") === "1", st = document.getElementById("dlrOutline");
		if (on && !st) {
			st = document.createElement("style");
			st.id = "dlrOutline";
			st.textContent = CSS;
			(document.head || document.documentElement).appendChild(st);
		} else if (!on && st) st.parentNode.removeChild(st);
	}
	try { apply(); window.addEventListener("hashchange", apply); } catch (e) { }
})();
