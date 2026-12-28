// The job "pv": the mod's profile page as the game draws it (dlr_pv.js), one part per job (pvdata.js has what each
// carries). part=
//   mh&hero=&mode=&res=&season=&day=&sort=&dir=&from=&n=&wait=   summary of the whole history, then the filtered rows
//                                      from..from+n (sorted)
//   b&ids=<match ids>                  final builds of those matches
//   items&lang=&ids=<item ids>         the shop's cards of those items
//   heroes&season=&mode= | mates&side=&season= | style | stats&hero= | rh&season= | ib&hero= | vr&tier= | rcx&hero= |
//   tl&id=&st=&dur= | pm&id=&ids= | x16&kind= | mvp&id= | sbput&sb= | sbm&id= | hs[&put=]   (the last three:
//   bridge-saved.js)
// A part gets ask = { job, acc, P: the job's parameters, fail(error) }.

jobs.pv = function (job) {
	// (1.98 rebuild 8, user 2026-12-14: a tab's ask with kf=1 gets the saved answer first)
	if (job.P.get("kf") === "1" && KF_PARTS.test(job.P.get("part") || "")) return kfRun(job);
	jobs.pvRun(job);
};

jobs.pvRun = function (job) {
	var P = job.P;
	var ask = { job: job, P: P, acc: P.get("acc") || "", fail: function (error) { job.fail(error); } };
	if (!isNumber(ask.acc)) return ask.fail("account");
	DLRPage.loadSeasons();
	var part = P.get("part");
	if (pvParts.hasOwnProperty(part)) pvParts[part](ask);
	else ask.fail("part");
};

function numberParam(ask, name) { return Number(ask.P.get(name)) || 0; }

function sideParam(ask, name) { return ask.P.get(name) === "vs" ? "vs" : "with"; }

// the match ids of "ids", at most `limit`
function idList(ask, limit) {
	return String(ask.P.get("ids") || "").split(",").filter(isNumber).slice(0, limit);
}

// one message of kind with what the data layer gives, the last one
function answerWith(ask, kind, promise) {
	promise.then(function (data) { ask.job.send({ k: kind, d: data }, 1); }, ask.fail);
}

// ===== builds =====

// the items of matches: the short form (kind "bx", pvdata.js shortBuilds: with each match's award) to a mod build that
// asks for it (sh=1), else match id -> item ids (kind "b"), which older builds read
function sendBuilds(ask, ids, byMatch, fin) {
	var job = ask.job;
	if (ask.P.get("sh") !== "1") return job.sendMap("b", byMatch, fin);
	var messages = DLRPV.shortBuilds(byMatch, DLRPV.awards(ask.acc, ids), MAX_MESSAGE - 120);
	if (fin && !messages.length) job.done();
	messages.forEach(function (data, n) {
		job.send({ k: "bx", d: data }, fin && n === messages.length - 1 ? 1 : 0);
	});
}

// each match's [hero damage, objective damage, healing] in a message of its own; false when none is known
function sendMatchStats(ask, ids, fin) {
	var stats = DLRPV.matchStats(ask.acc, ids);
	if (!Object.keys(stats).length) return false;
	ask.job.sendMap("bs", stats, fin);
	return true;
}

pvParts.b = function (ask) {
	var ids = idList(ask, 20);
	// (aw=1, the awards check: after the items "aw" {match: mvp_rank, 0 none} of the matches now known, and a failed
	// request is an error even with every item saved)
	var awards = ask.P.get("aw") === "1";
	function sendAwards(fin) {
		if (awards) ask.job.send({ k: "aw", d: DLRPV.awardsKnown(ask.acc, ids) }, fin);
	}
	DLRPV.builds(ask.acc, ids, awards).then(function (builds) {
		var stats = Object.keys(DLRPV.matchStats(ask.acc, ids)).length > 0;
		sendBuilds(ask, ids, builds, !stats && !awards);
		sendMatchStats(ask, ids, !awards);
		sendAwards(1);
	}, function (error) {
		// (the request failed, e.g. deadlock-api's cooldown: what is kept still goes out, then the error, which the game
		// answers with a retry later rather than with empty builds)
		sendBuilds(ask, ids, DLRPV.cachedBuilds(ask.acc, ids), 0);
		sendMatchStats(ask, ids, 0);
		sendAwards(0);
		ask.fail(error);
	});
};

// ===== the match list =====

var ALL_SB_SPAN = 172800;   // a kept scoreboard this far from the shown rows may still be theirs

function seconds(time) {
	var value = Number(time) || 0;
	return value > 1e11 ? value / 1000 : value;
}

// whether a kept scoreboard may be used by one of the rows: the same id, a start within 2 days, or a length within 3 s
// (the mod joins game rows without an id by length)
function usedBy(rows) {
	var shown = (rows || []).filter(Boolean);
	var ids = new Set(shown.map(function (row) { return String(row[0]); }));
	var lengths = shown.filter(function (row) { return row[3]; }).map(function (row) { return Number(row[3]); });
	var starts = shown.map(function (row) { return seconds(row[2]); }).filter(Boolean);
	var from = Math.min.apply(null, starts), to = Math.max.apply(null, starts);
	return function (id, board) {
		if (ids.has(String(id))) return true;
		var start = seconds(board.st);
		if (start && start >= from - ALL_SB_SPAN && start <= to + ALL_SB_SPAN) return true;
		return Boolean(board.dur) && lengths.some(function (length) { return Math.abs(length - board.dur) <= 3; });
	};
}

function MatchList(ask) {
	var P = ask.P;
	this.ask = ask;
	this.acc = ask.acc;
	var day = P.get("day") || "";
	var van = P.get("van");
	this.filter = {
		hero: numberParam(ask, "hero"), mode: P.get("mode") || "", res: P.get("res") || "",
		season: numberParam(ask, "season"), day: /^\d{8}$/.test(day) ? day : "", sort: P.get("sort") || "",
		dir: Number(P.get("dir")) === -1 ? -1 : 1, van: van === "1" ? 1 : van === "2" ? 2 : 0
	};
	// (build 153, "Vanilla only": the game-only matches whose K/D/A is known (kept, kept scoreboards, kda: the mod's))
	this.gameKda = this.filter.van ? jsonParam(ask.job, "kda") : null;
	this.from = Math.max(0, numberParam(ask, "from"));
	// (1.75: 300: the Matches tab re-asks every row shown)
	this.count = Math.max(1, Math.min(300, numberParam(ask, "n") || 30));
	// (nonat=1: deadlock-api's matches alone, the game's come in the mod's next ask (build 110). two=1 (build 111): both
	// in this job, deadlock-api's first (sum st 1 + rows), then with the game's merged in (st 2))
	this.noNatives = P.get("nonat") === "1";
	this.twoSteps = P.get("two") === "1";
	this.boardsSent = {};
	this.allBoards = false;
}

Object.assign(MatchList.prototype, {
	// keeps what the mod sends along: its own matches (nat), [start, hero, match id] of game-only matches it matched to a
	// scoreboard (natid, build 119), match ids the game couldn't load (nl, 1.80; every ask reads the kept ones)
	takeGameData: function () {
		var job = this.ask.job;
		var natives = jsonParam(job, "nat"), ids = jsonParam(job, "natid");
		if (natives) DLRPV.keepNatives(this.acc, natives);
		if (ids) DLRPV.idNatives(this.acc, ids);
		nlAdd(jsonParam(job, "nl"));
	},

	// the history's matches, with the game's own where they are wanted
	merged: function (history) {
		return this.noNatives ? history : DLRPV.withNatives(this.acc, history, 1);
	},

	// (build 115, sb=1: the scoreboards kept for this account ("sbs": match id -> { p: { acc: [...] }, dur, t }), so rows
	// fill in from them after a restart. 1.90 rebuild 2: many of them are many titles and every message after them
	// waited, so each list of rows is followed at once by the kept ones its rows may use (wanted), the rest after the
	// game's rows)
	sendBoards: function (wanted) {
		if (this.allBoards || this.ask.P.get("sb") !== "1") return;
		if (!wanted) this.allBoards = true;
		var list = this, boards = sbKept(), out = {};
		Object.keys(boards).forEach(function (id) {
			var board = boards[id], row = board && board.p && board.p[list.acc];
			if (!row || list.boardsSent[id] || (wanted && !wanted(id, board))) return;
			var own = {};
			own[list.acc] = row;
			out[id] = { p: own, dur: board.dur, t: board.t, st: board.st || 0 };
			list.boardsSent[id] = true;
		});
		if (Object.keys(out).length) this.ask.job.sendMap("sbs", out, 0);
	},

	// (mate=<account>&mside=with|vs: only the matches with that player) then the history, kept or asked
	load: function () {
		var list = this, ask = this.ask, mate = numberParam(ask, "mate");
		var ids = mate ? DLRPV.mateIds(this.acc, mate, sideParam(ask, "mside"), sbKept(), true) : Promise.resolve(null);
		return ids.then(function (found) {
			if (found) list.filter.ids = found;
			return DLRPV.history(list.acc, ask.P.get("wait") === "1");
		}).catch(function (error) {
			// (deadlock-api out of reach: the history is the game's own matches alone)
			if (!list.noNatives && DLRPV.natives(list.acc).length) return { d: [], stale: false, failed: true, natOnly: true };
			throw error;
		});
	},

	// (1.73: on the Vanilla filters, kept scoreboards without teams get them from deadlock-api first, up to 6 s)
	fillTeams: function (history) {
		if (!this.filter.van) return history;
		var job = this.ask.job;
		return teamFillFor(this.acc, history.d, 6000).then(function (fill) {
			if (fill && (fill[1] || fill[2])) job.send({ k: "tf", n: fill[0], m: fill[1], cd: fill[2] || 0 }, 0);
			return history;
		});
	},

	// what every list of this job shares
	prepare: function (history) {
		this.history = history;
		// (res=m: MVP or a key player, from the saved awards)
		if (this.filter.res === "m") {
			this.filter.awards = DLRPV.awards(this.acc, this.merged(history.d).map(function (row) { return row[0]; }));
		}
		// (1.64: the Matches tab's Vanilla line: [loaded, not loaded] game-only matches of this filter)
		this.vanilla = null;
		if (this.filter.van) {
			try {
				this.vanilla = DLRPV.vanCounts(this.acc, history.d || [], sbKept(), kdaFor(this.acc, this.gameKda), this.filter);
			} catch (broken) { }
		}
	},

	// the summary (with stage 1 / 2 in a two-step answer), the calendar's days and the shown rows. Returns those rows.
	// before(rows): called just ahead of them
	emit: function (rows, stage, fin, before) {
		var job = this.ask.job, acc = this.acc, filter = this.filter;
		// (1.81: the rows may hold the game's Not Scored matches (row [20]): listed (gray), counted nowhere else)
		var counted = rows.filter(function (row) { return !row[20]; });
		var usable = filter.van ? DLRPV.withKda(rows, kdaFor(acc, this.gameKda)) : rows;
		var selected = DLRPV.sortMatches(acc, DLRPV.matches(usable, filter), filter);
		var streaks = DLRPV.streaks(counted), saved = stored(acc);
		if (/^(hdmg|odmg|heal)$/.test(filter.sort)) DLRPV.fillStats(acc, selected);
		// (the calendar's days: the matches of the same filters on any day)
		var anyDay = Object.assign({}, filter);
		["day", "sort", "dir"].forEach(function (name) { delete anyDay[name]; });
		var days = DLRPV.dayCounts(filter.day ? DLRPV.matches(usable, anyDay) : selected);
		// (the days go in messages of their own: in the summary, a long history made it longer than a page title)
		var summary = { k: "sum", d: DLRPV.summary(counted, saved && saved.g, filter), stale: this.history.stale ? 1 : 0,
			total: selected.length, dcs: 1 };
		if (stage) summary.st = stage;
		if (this.vanilla) summary.vn = this.vanilla;
		job.send(summary, 0);
		if (filter.res === "m") this.sendAwardTodo(usable);
		job.sendList("dc", days, 0, { n: days.length });
		var shown = selected.slice(this.from, this.from + this.count).map(function (row) { return DLRPV.row(row, streaks); });
		this.markUnloaded(shown);
		// (the kept scoreboards these rows use go just before them: game rows without an id join by length)
		if (before) before(shown);
		job.sendList("rows", shown, fin, { from: this.from, total: selected.length });
		return shown;
	},

	// (res=m: "aws" which matches of the other filters still need their award asked for, for the mod to ask)
	sendAwardTodo: function (usable) {
		var ids = DLRPV.matches(usable, Object.assign({}, this.filter, { res: "" })).map(function (row) { return row[0]; });
		var todo = DLRPV.awardTodo(this.acc, ids);
		this.ask.job.send({ k: "aws", ids: todo.ids, left: todo.left, na: todo.na }, 0);
	},

	// (1.72, user 2026-12-09: on "Vanilla only (Ranked + Unranked)" a row with no kept scoreboard with the teams says so
	// ([13] 2): the game shows it unloaded until reopened. 1.80: a match the game can't load: [13] 3, on Vanilla only
	// (All modes) too)
	markUnloaded: function (shown) {
		try {
			if (this.filter.van === 2) {
				var missing = DLRPV.needTeams(this.acc, this.history.d || [], sbKept());
				shown.forEach(function (row) {
					if (row[13] && (missing["i" + row[0]] || missing["t" + row[2]])) row[13] = missing["i" + row[0]] === 3 ? 3 : 2;
				});
			} else if (this.filter.van === 1) {
				var broken = nlKept();
				shown.forEach(function (row) {
					if (row[13] && row[0] > 0 && broken["i" + row[0]]) row[13] = 3;
				});
			}
		} catch (unreadable) { }
	},

	// deadlock-api's list with the game's matches merged in, then the rest of the kept scoreboards
	finish: function () {
		var list = this;
		this.emit(this.merged(this.history.d), this.twoSteps ? 2 : 0, 0, function (rows) { list.sendBoards(usedBy(rows)); });
		this.sendBoards();
		this.ask.job.done();
	},

	// (build 113, bld=1: the shown deadlock-api matches' builds and damage / healing, then "apidone": everything from
	// deadlock-api is in. Waits up to 30 s; a failed request sends what is kept. 1.98 rebuild 19, keptOnly: for a kept,
	// old history nothing is asked, the mod's wait=1 ask right after it loads the rest)
	addBuilds: function (shown, keptOnly, then) {
		var list = this, ask = this.ask;
		var ids = shown.map(function (row) { return row[0]; }).filter(function (id) { return id > 0; }).slice(0, 20).map(String);
		var over = false;
		function close() {
			if (over) return;
			over = true;
			try { sbPrune(list.acc, list.history.d); } catch (unreadable) { }
			try { DLRPV.pruneNatives(list.acc, list.history.d); } catch (unreadable) { }
			ask.job.send({ k: "apidone" }, 0);
			then();
		}
		function deliver(builds) {
			sendBuilds(ask, ids, builds, 0);
			sendMatchStats(ask, ids, 0);
			close();
		}
		function fromKept() { deliver(DLRPV.cachedBuilds(list.acc, ids)); }
		if (ask.P.get("bld") !== "1" || !ids.length) return close();
		if (keptOnly) return fromKept();
		setTimeout(close, 30000);
		DLRPV.builds(list.acc, ids).then(function (builds) {
			if (!over) deliver(builds);
		}, function () {
			if (!over) fromKept();
		});
	},

	// two=1: deadlock-api's rows and their builds first, then the list with the game's matches merged in. Without it
	// (more rows, reloads): the merged list, then the builds of its rows. (1.98 rebuild 19, saved answer first: a kept, old
	// history goes out merged at once, so the summary is whole in the first message and waits for no request)
	deliver: function (history) {
		var list = this;
		this.prepare(history);
		if (history.natOnly) return this.finish();
		var shown;
		if (this.twoSteps && !history.stale) {
			shown = this.emit(history.d, 1, 0);
			this.sendBoards(usedBy(shown));
			return this.addBuilds(shown, false, function () { list.finish(); });
		}
		if (this.ask.P.get("bld") !== "1") return this.finish();
		shown = this.emit(this.merged(history.d), 0, 0);
		this.sendBoards(usedBy(shown));
		this.addBuilds(shown, history.stale, function () {
			list.sendBoards();
			list.ask.job.done();
		});
	}
});

pvParts.mh = function (ask) {
	var list = new MatchList(ask);
	list.takeGameData();
	list.load().then(function (history) { return list.fillTeams(history); })
		.then(function (history) { list.deliver(history); }, ask.fail);
};

// ===== one match =====

// one match over time (st: start, dur: length): pvdata.js timeline, its fields as map "tl" (a field a key, so a long one
// never outgrows a page title), then done; "e" "not over" / "no readings" when there is nothing to show
pvParts.tl = function (ask) {
	DLRPV.timeline(ask.acc, numberParam(ask, "id"), numberParam(ask, "st"), numberParam(ask, "dur")).then(function (entry) {
		ask.job.sendMap("tl", entry, 0);
		ask.job.done();
	}, ask.fail);
};

// who was in the player's party in one match, and which of its players (ids) are Steam friends of theirs
pvParts.pm = function (ask) {
	var ids = String(ask.P.get("ids") || "").split(",").map(Number).filter(Boolean).slice(0, 12);
	answerWith(ask, "pm", DLRPV.partyOf(ask.acc, numberParam(ask, "id"), ids));
};

// (the match drawer's trophies) every player's award of one match: "mvp" { account: mvp_rank }
pvParts.mvp = function (ask) {
	answerWith(ask, "mvp", DLRPV.matchAwards(numberParam(ask, "id")));
};

// the drawers' Vs Others rows (kind=hero&hero=&tier=&un= | match&id=&hero= | mate&mate=&mside=): {y, r, n} in pvdata.js
// vrRow's shape
var VS_ROWS = {
	hero: function (ask, hero) { return DLRPV.heroRows(ask.acc, hero, ask.P.get("tier"), ask.P.get("un") === "1"); },
	match: function (ask, hero) { return DLRPV.matchRows(ask.acc, numberParam(ask, "id"), hero); },
	mate: function (ask) {
		return DLRPV.mateRows(ask.acc, numberParam(ask, "mate"), sideParam(ask, "mside"), sbKept());
	}
};

pvParts.x16 = function (ask) {
	var kind = ask.P.get("kind");
	var rows = VS_ROWS.hasOwnProperty(kind) ? VS_ROWS[kind] : VS_ROWS.mate;
	answerWith(ask, "x16", rows(ask, numberParam(ask, "hero")));
};

// ===== items =====

pvParts.items = function (ask) {
	DLRPV.itemCards(ask.P.get("lang") || "", idList(ask, 60)).then(function (cards) {
		ask.job.sendMap("it", cards, 1);
	}, ask.fail);
};

// the most built items with the win % with them: [[item id, games, wins]]
pvParts.ib = function (ask) {
	DLRPV.itemStats(ask.acc, numberParam(ask, "hero")).then(function (rows) {
		ask.job.sendList("ib", rows, 1);
	}, ask.fail);
};

// ===== heroes =====

function sendHeroes(ask, rows) {
	ask.job.sendList("heroes", rows.map(function (row) { return row.slice(0, 10); }), 1);
}

// the history, then what `of` makes of its matches; null when the history can't be had
function fromMatches(ask, of) {
	return DLRPV.history(ask.acc, false).then(function (history) { return of(history.d); }, function () { return null; });
}

// (all seasons, all modes: the death model for the Vanilla Stats KDA goes first, kind "dm": pvdata.js deathModel.
// Build 151: the game-only matches with the K/D/A the mod read (kept here, plus kda: the game's newest) count with their
// real deaths. 2.00 task 6.9: in parts when it is longer than a page title)
function withDeathModel(ask, rows) {
	var given = jsonParam(ask.job, "kda");
	if (given) {
		var add = {};
		add[ask.acc] = given;
		kdaAdd(add);
	}
	return fromMatches(ask, function (matches) {
		return DLRPV.deathModel(DLRPV.withKda(DLRPV.withNatives(ask.acc, matches, 1), kdaFor(ask.acc)), rows);
	}).then(function (model) {
		if (model) ask.job.sendSplit({ k: "dm", d: model }, ["h"], 0);
		sendHeroes(ask, rows);
	});
}

// (Ranked: each hero's rank points won / lost go first, kind "rp": { hero: [points, games] })
function withRankPoints(ask, rows, season) {
	return fromMatches(ask, function (matches) { return DLRPV.heroPoints(matches, season); }).then(function (points) {
		if (points) ask.job.send({ k: "rp", d: points }, 0);
		sendHeroes(ask, rows);
	});
}

pvParts.heroes = function (ask) {
	var season = ask.P.get("season") || "all", mode = ask.P.get("mode") || "";
	DLRPV.heroStats(ask.acc, season, mode).then(function (rows) {
		if (!mode && season === "all") return withDeathModel(ask, rows);
		if (mode === "ranked") return withRankPoints(ask, rows, season);
		sendHeroes(ask, rows);
	}, ask.fail);
};

// ===== teammates =====

// (1.73: on Vanilla, kept scoreboards without teams get them from deadlock-api first, up to 6 s)
function teamsForMates(ask, vanilla) {
	if (!vanilla) return Promise.resolve(null);
	return DLRPV.history(ask.acc).then(function (history) {
		return teamFillFor(ask.acc, history.d, 6000);
	}, function () { return null; });
}

// (1.98 rebuild 4: mates whose rank needs a match-history ask (rankFix) go out as -1 first; kind "dr" lets the game draw
// now, and their ranks follow as map "mrk" { account: [badge, earlier season] }. A game without "dr" draws at the end as
// before. Rebuild 5: names and friend marks Steam sends late go the same way, as map "mnm" { account: [name, friend] };
// the job ends with "done" once both are in)
function sendMates(ask, mates, late) {
	var job = ask.job, waiting = late.filter(function (part) { return part.load; });
	// (rebuild 8: kfRun's second pass waits for both and sends the whole list once: nothing to draw early)
	if (job.full && waiting.length) {
		return Promise.all(waiting.map(function (part) { return part.load.catch(function () { }); })).then(function () {
			job.sendList("mates", mates.r, 1);
		});
	}
	job.sendList("mates", mates.r, waiting.length ? 0 : 1);
	if (!waiting.length) return;
	job.send({ k: "dr" }, 0);
	var sent = waiting.map(function (part) {
		return part.load.then(function (map) {
			if (map && Object.keys(map).length) job.sendMap(part.kind, map, 0);
		}, function () { });
	});
	return Promise.all(sent).then(function () { job.done(); });
}

pvParts.mates = function (ask) {
	var vanilla = ask.P.get("src") === "van", side = sideParam(ask, "side"), season = ask.P.get("season") || "all";
	var boards = null;
	DLRPV.setNl(nlKept());
	teamsForMates(ask, vanilla).then(function () {
		if (vanilla) boards = sbKept();
		return DLRPV.mates(ask.acc, side, season, boards, ask.P.get("mode") || "");
	}).then(function (mates) {
		ask.job.send({ k: "msum", s: mates.s || null, b: mates.b || null, vn: mates.vn || null }, 0);
		return sendMates(ask, mates, [
			{ kind: "mrk", load: mates.rp ? DLRPV.mateRanks(ask.acc, side, season, boards, mates) : null },
			{ kind: "mnm", load: mates.nl ? DLRPV.mateNames(ask.acc, side, season, boards, mates) : null }
		]);
	}, ask.fail);
};

// ===== charts, records, comparisons =====

// (the chart points' matches go as a list of their own: they can be many)
pvParts.rh = function (ask) {
	DLRPV.rankHistory(ask.acc, numberParam(ask, "season")).then(function (chart) {
		var matches = chart.hm || [];
		delete chart.hm;
		ask.job.send({ k: "rh", d: chart }, 0);
		ask.job.sendList("rhm", matches, 1);
	}, ask.fail);
};

pvParts.style = function (ask) {
	answerWith(ask, "style", DLRStyle.load(ask.acc));
};

// you vs your rank (tier; build 134, un=1: vs all players, every unranked match): kind "vr", then every hero as list "vrh"
// (pvdata.js vsRank / vsRankHeroes) and, for the Vanilla view's heroes, their rank averages as map "vrr"
pvParts.vr = function (ask) {
	var tier = numberParam(ask, "tier"), everyone = ask.P.get("un") === "1";
	DLRPV.vsRank(ask.acc, tier, everyone).then(function (answer) {
		ask.job.send({ k: "vr", d: answer }, 0);
		return DLRPV.vsRankHeroes(ask.acc, tier, answer.all, everyone).then(function (heroes) {
			ask.job.sendList("vrh", heroes.rows, 0);
			ask.job.sendMap("vrr", heroes.rank, 1);
		}, function () { ask.job.done(); });
	}, ask.fail);
};

// the records from match details: kind "rcx", pvdata.js detailRecords. all=1: every hero's as map "rcxa" { hero id, 0 all:
// rows } (hero= stays for builds before 1.99 rebuild 22)
pvParts.rcx = function (ask) {
	var all = ask.P.get("all") === "1";
	DLRPV.detailRecords(ask.acc, numberParam(ask, "hero"), all).then(function (records) {
		if (all) ask.job.sendMap("rcxa", records, 1);
		else ask.job.send({ k: "rcx", d: records }, 1);
	}, ask.fail);
};

// first the win % by mode and the 5 best games, from the match history (kind "best", pvdata.js best), the records and
// habits cards under them ("rc", "hb"); none of the three when the history can't be had. Then "stats".
// src=van: with the game's own matches deadlock-api lacks, and the K/D/A the mod saw for them (kda)
pvParts.stats = function (ask) {
	var hero = numberParam(ask, "hero"), vanilla = ask.P.get("src") === "van", kda = jsonParam(ask.job, "kda");
	var apiRows = null;
	function cards(history) {
		apiRows = history.d;
		var rows = vanilla ? DLRPV.withKda(DLRPV.withNatives(ask.acc, apiRows, 1), kdaFor(ask.acc, kda)) : apiRows;
		// (1.81: the game's Not Scored matches count for the mode cards' games alone (best md [7]), not for the others)
		var counted = rows.filter(function (row) { return !row[20]; });
		ask.job.send({ k: "best", d: DLRPV.best(rows, { hero: hero }) }, 0);
		ask.job.send({ k: "rc", d: DLRPV.records(counted, { hero: hero }) }, 0);
		ask.job.send({ k: "hb", d: DLRPV.habits(counted, { hero: hero }) }, 0);
	}
	var shown = DLRPV.history(ask.acc, false).then(cards, function () { });
	// (1.65: the history's games beat hero-stats' when it has more, pvdata.js stats)
	answerWith(ask, "stats", shown.then(function () { return DLRPV.stats(ask.acc, hero, apiRows); }));
};

// ===== saved answer first =====
// 1.98 rebuild 8: a tab's ask (kf=1) runs twice. Pass 1 with DLRPV.keptFirst on: every kept copy answers however old
// (stale counts the old ones); its messages go out as they come. Nothing old: "done", as before. Else "kf" (the game
// draws now, and lets an urgent ask take this lane), then pass 2 as before (old copies load and are saved), its messages
// held back: if they differ from pass 1's, "new" and pass 2's messages go out (the game redraws), then "done". A failed
// pass 2 changes nothing (the saved answer stays).

var KF_PARTS = /^(heroes|mates|rh|ib|vr|rcx|stats|style)$/, KF_SKIP = /^(dr|mrk|mnm|done)$/;

// runs the part with its messages collected in out (live: they also go out); resolves at its last one.
// full: nothing is to be sent early (sendMates)
function kfPass(job, out, live, full) {
	var pass = Object.create(job);
	pass.full = full;
	return new Promise(function (resolve) {
		var over = false;
		pass.send = function (data, fin) {
			if (over) return;
			out.push(data);
			if (live) job.send(data, 0);
			if (!fin) return;
			over = true;
			resolve();
		};
		jobs.pvRun(pass);
	});
}

function keepFirst(state) {
	savedState = state;
	DLRPV.keptFirst(state);
	DLRStyle.keptFirst(state);
}

function failedPass(messages) {
	return messages.some(function (message) { return message.k === "e"; });
}

// (pass 1's message objects are compared as they are now: late "mrk" / "mnm" changed its rows in place)
function comparable(messages) {
	return JSON.stringify(messages.filter(function (message) { return !KF_SKIP.test(message.k); }));
}

function kfRun(job) {
	var state = { stale: 0 }, saved = [], fresh = [];
	keepFirst(state);
	kfPass(job, saved, true, false).then(function () {
		// (only while this is still the job: a later one has set its own)
		if (current === job) keepFirst(null);
		if (!state.stale || failedPass(saved)) return job.done();
		job.send({ k: "kf" }, 0);
		var acc = job.P.get("acc") || "";
		var history = state.hist ? DLRPV.history(acc, true).catch(function () { }) : Promise.resolve();
		return history.then(function () { return kfPass(job, fresh, false, true); }).then(function () {
			if (!failedPass(fresh) && comparable(saved) !== comparable(fresh)) {
				job.send({ k: "new" }, 0);
				fresh.filter(function (message) { return !KF_SKIP.test(message.k); })
					.forEach(function (message) { job.send(message, 0); });
			}
			job.done();
		});
	});
}
