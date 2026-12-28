// DLRChart: what the chart pages (heroes, playstyle, rank-history) do alike, on top of shared.js: one job per hash, the
// drawing redrawn when the panel changes size, the answer in the title, and writing SVG.
var DLRChart = (function () {
	"use strict";

	// inner: a string or a list of strings; none: an empty element
	function element(name, attributes, inner) {
		var start = "<" + name + Object.keys(attributes).map(function (key) {
			return " " + key + '="' + attributes[key] + '"';
		}).join("");
		if (inner === undefined) return start + "/>";
		return start + ">" + [].concat(inner).join("") + "</" + name + ">";
	}

	// one line of SVG text, escaped. more: further attributes (anchor, spacing)
	function write(x, y, size, weight, fill, words, more) {
		var attributes = Object.assign({ x: x, y: y, fill: fill, "font-size": size, "font-weight": weight }, more);
		return element("text", attributes, DLRPage.esc(words));
	}

	function sheet(attributes, parts) {
		var fixed = { xmlns: "http://www.w3.org/2000/svg", "font-family": "Radiance, Segoe UI, sans-serif" };
		return element("svg", Object.assign(fixed, attributes), parts);
	}

	// chart:
	//   least, assumed  [width, height]: never drawn smaller; used when the window tells no size
	//   prepare(job, account) -> promise of { paint(width, height) -> markup, extra } or, with nothing to show, { extra }
	// The answer to a job: "ready", "empty" or "error", with extra's fields.
	function serve(chart) {
		var latest = 0;

		function side(measured, n) { return Math.max(chart.least[n], measured || chart.assumed[n]); }

		function show(markup) { document.body.innerHTML = markup; }

		function begin() {
			var number = ++latest, job = DLRPage.params();
			var account = String(job.get("acc"));
			// (a slow answer for an earlier hash is dropped, and so is its redraw)
			function outdated() { return number !== latest; }
			show("");
			if (!/^[0-9]+$/.test(account)) return DLRPage.tell(job, "error");
			chart.prepare(job, account).then(function (result) {
				if (outdated()) return;
				if (!result.paint) {
					DLRPage.tell(job, "empty", result.extra);
					return;
				}
				function redraw() {
					if (outdated()) return;
					show(result.paint(side(window.innerWidth, 0), side(window.innerHeight, 1)));
				}
				redraw();
				window.onresize = redraw;
				DLRPage.tell(job, "ready", result.extra);
			}, function () {
				if (!outdated()) DLRPage.tell(job, "error");
			});
		}

		window.addEventListener("hashchange", begin);
		begin();
	}

	return { element: element, write: write, sheet: sheet, serve: serve };
})();
