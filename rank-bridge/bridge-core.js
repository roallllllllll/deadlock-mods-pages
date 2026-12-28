// The bridge page's transport (bridge.html): how a job arrives, how its messages leave as page titles, and what every
// other bridge-*.js file needs from the browser storage.

// ===== browser storage =====

var Kept = {
	// the parsed entry under key, or null
	json: function (key) {
		try { return JSON.parse(localStorage.getItem(key) || "null"); } catch (broken) { return null; }
	},
	// the entry if it was stored less than ttl ms ago; stamp: which field holds the time
	young: function (key, ttl, stamp) {
		var entry = Kept.json(key);
		return entry && Date.now() - entry[stamp === undefined ? "at" : stamp] < ttl ? entry : null;
	},
	save: function (key, value) { return DLRPage.put(key, JSON.stringify(value)); },
	remove: function (key) {
		try { localStorage.removeItem(key); } catch (denied) { }
	},
	// what follows prefix in every key that starts with it
	suffixes: function (prefix) {
		var found = [];
		try {
			Array.from({ length: localStorage.length }).forEach(function (unused, n) {
				var key = localStorage.key(n) || "";
				if (key.startsWith(prefix)) found.push(key.slice(prefix.length));
			});
		} catch (denied) { }
		return found;
	}
};

// text of a job parameter holding JSON, or null when it is missing or broken
function jsonParam(job, name) {
	try { return JSON.parse(job.P.get(name) || "null"); } catch (broken) { return null; }
}

function isNumber(text) { return /^\d+$/.test(text); }

// ===== titles =====

var MAX_MESSAGE = 1800;
var current = null;   // the job being answered
var savedState = null;   // the saved-answer-first state that is on (bridge-pv.js keepFirst)

// Titles leave one at a time, far enough apart for the game to see each of them.
var Outbox = (function () {
	var GAP_MS = 250;
	var waiting = [], pumping = false, count = 0;

	function title(entry) {
		var job = entry.job;
		if (entry.ack) return "ACK" + job.prefix + job.req;
		count += 1;
		// a: how the last deadlock-api request ended (shared.js), told once; left out when there was none since
		var reached = DLRPage.apiFetch.up;
		DLRPage.apiFetch.up = undefined;
		return job.prefix + JSON.stringify({ q: job.req, s: count, f: entry.last ? 1 : 0, a: reached, d: entry.data });
	}

	function pump() {
		var entry = waiting.shift();
		pumping = entry !== undefined;
		if (!pumping) return;
		document.title = title(entry);
		setTimeout(pump, GAP_MS);
	}

	function start() {
		if (!pumping) pump();
	}

	return {
		add: function (entry) { waiting.push(entry); start(); },
		// ahead of everything else
		rush: function (entry) { waiting.unshift(entry); start(); },
		// drops what waits, except the entries keep() accepts
		filter: function (keep) { waiting = waiting.filter(keep); }
	};
})();

// ===== one job =====

// Its messages carry its own prefix and request number; once the next job starts, it stays silent.
function Job(params) {
	this.P = params;
	this.prefix = params.get("p") || "";
	this.req = Number(params.get("q"));
	this.asked = false;   // an answer was queued
}

// items in groups whose summed cost stays within room (one that is too big alone gets a group of its own)
function pack(items, room, cost) {
	var groups = [], used = Infinity;
	items.forEach(function (item) {
		var size = cost(item);
		if (used + size > room) {
			groups.push([]);
			used = 0;
		}
		groups[groups.length - 1].push(item);
		used += size;
	});
	return groups;
}

function entryCost(map) {
	return function (name) { return JSON.stringify(map[name]).length + name.length + 4; };
}

function subset(map, names) {
	return names.reduce(function (out, name) {
		out[name] = map[name];
		return out;
	}, {});
}

Object.assign(Job.prototype, {
	send: function (data, fin) {
		if (current !== this) return;
		var job = this;
		// (an answer says as much as a "started" still waiting to go out)
		if (!this.asked) Outbox.filter(function (entry) { return !(entry.ack && entry.job === job); });
		this.asked = true;
		Outbox.add({ job: this, data: data, last: fin });
	},

	// the last message: nothing more to say, or what went wrong
	done: function () { this.send({ k: "done" }, 1); },
	fail: function (error) { this.send({ k: "e", e: String(error) }, 1); },

	// {key: value} as messages of kind, short enough for a page title; fin marks the last one
	sendMap: function (kind, map, fin) {
		var job = this;
		var groups = pack(Object.keys(map), MAX_MESSAGE, entryCost(map));
		if (fin && !groups.length) job.done();
		groups.forEach(function (names, n) {
			job.send({ k: kind, d: subset(map, names) }, fin && n === groups.length - 1 ? 1 : 0);
		});
	},

	// a list as messages { k, i: index of the first item, d: items, ...extra }; fin marks the last one
	sendList: function (kind, list, fin, extra) {
		var job = this, first = 0;
		var groups = pack(list, MAX_MESSAGE - 120, function (item) { return JSON.stringify(item).length + 1; });
		if (!groups.length) groups = [[]];
		groups.forEach(function (items, n) {
			var message = Object.assign({ k: kind, i: first, d: items }, extra);
			first += items.length;
			job.send(message, fin && n === groups.length - 1 ? 1 : 0);
		});
	},

	// A message whose d can outgrow a page title (2.00 tasks 6.2, 6.9). For a script that says it can put parts together
	// (pt=1, dlr_common.js Bridge): the message without the maps named in `maps`, with split: the number of parts, then
	// those parts { k: "+", at: map, d: some of its entries }. Older scripts get the message whole.
	sendSplit: function (message, maps, fin) {
		var job = this;
		if (job.P.get("pt") !== "1" || JSON.stringify(message.d).length <= MAX_MESSAGE - 120) return job.send(message, fin);
		var rest = Object.assign({}, message.d), parts = [];
		maps.forEach(function (at) {
			var map = rest[at];
			if (!map) return;
			delete rest[at];
			pack(Object.keys(map), MAX_MESSAGE - 120, entryCost(map)).forEach(function (names) {
				parts.push({ k: "+", at: at, d: subset(map, names) });
			});
		});
		if (!parts.length) return job.send(message, fin);
		job.send(Object.assign({}, message, { d: rest, split: parts.length }), 0);
		parts.forEach(function (part, n) { job.send(part, fin && n === parts.length - 1 ? 1 : 0); });
	},

	// the accounts of a comma-separated parameter ("accs" if none is named)
	accounts: function (name) {
		return String(this.P.get(name || "accs") || "").split(",").filter(isNumber);
	}
});

// ===== a job arrives =====

var ACK_MS = 50;   // a job with no answer by then says "started" (1.98 rebuild 10)
var jobs = {};     // name -> what it does (bridge-saved.js, bridge-ranks.js, bridge-pv.js)

// The job is in the part after "#" (also on the first load); older script builds put it in the query string.
function start() {
	var text = location.hash.slice(1) || location.search.slice(1);
	var job = new Job(new URLSearchParams(text));
	if (current && current.prefix === job.prefix && current.req === job.req) return;
	current = job;
	// an earlier job still running on saved answers (kfRun) must not lend that to this one (2.00 task 6.8)
	if (savedState) keepFirst(null);
	// messages still waiting from the previous job are of no use any more
	Outbox.filter(function (entry) { return entry.job === job; });
	// "ACK<prefix><req>" tells the mod the page has the job, so it waits past its 12 s "unreachable" check for a slow
	// deadlock-api answer. Script builds that don't know it take only titles starting with the prefix. Not for an answer
	// that is there at once: each title costs the gap.
	if (job.prefix) setTimeout(function () {
		if (current === job && !job.asked) Outbox.rush({ job: job, ack: true });
	}, ACK_MS);
	var name = job.P.get("job");
	if (Object.prototype.hasOwnProperty.call(jobs, name)) jobs[name](job);
	else job.fail("unknown job");
}
