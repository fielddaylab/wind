// OGD 1.0 enrichment measurement for Wind.
//
//   node test/ogdlog.bytes.js            (run `make bundle` first)
//
// Measures MEAN BYTES PER EVENT ON THE WIRE, baseline vs enriched, by driving a
// representative Wind session through the REAL built bundle
// (src/utils/ogdlog.bundle.js) with a fake XMLHttpRequest and summing the
// actual POST bodies the logger produces. Nothing here is estimated: every
// number printed is the byte length of request bodies log.php would receive.
//
// Percentage = (enriched - baseline) / baseline * 100.
//
// The per-field table is a DIFFERENTIAL CAPTURE: each field is measured by
// re-running the whole session with that field removed and diffing the totals.
// That is why it accounts for base64 expansion (4/3) and the urlencoding of the
// `data=` payload, which hand-counting the raw JSON would miss.
//
// Wire shape of opengamedata-log-js 3.0.0-rc1, verified by reading
// node_modules/opengamedata-log-js/src/{OGDLogger,LogUtils}.js:
//   * game_state and game_segment are serialised INTO EACH EVENT, then the
//     whole batch is JSON'd, base64'd and urlencoded into the `data=` field.
//   * log_version, game_version, source_version, session_id, platform,
//     player_history, game_configuration, condition, player_id and instance_id
//     are session form fields written ONCE PER POST.
//   * At human pace each logEvent() flushes on its own 0ms timer, so real play
//     is ~1 event per POST and the "once per POST" fields are paid on
//     effectively every event. This harness reproduces that pacing rather than
//     logging synchronously, which would batch everything and understate the
//     per-POST cost.
//
// BASELINE NOTE: the OGD1.0 migration (PR #4) already added event_id and
// game_segment, and the package always sends platform. Those are in the
// baseline. This round measures only what is added on top.
//
// WIND IS SHAPED DIFFERENTLY from the other Yard games in this batch: the
// migration kept the legacy `slog` wrapper, whose log(data) takes the old
// simplelog payload object. The enrichment therefore goes through the wrapper's
// new setState() rather than touching the four call sites, which stay byte-for
// byte as they were.
const fs = require("fs");
const vm = require("vm");
const path = require("path");

// ---------------------------------------------------------------------------
// Representative session (also recorded on the Planka card).
//
// Derived from Wind's actual logging call sites, not guessed:
//   * 9 levels exist (grep "self.levels.push" in src/scenes/gameplayScene.js);
//     index 0 is the open playground (see the L_TYPE_NONE level at ~1207).
//   * log_level_begin fires once per level entry (line 1665).
//   * log_drag_arrow -> FLAG_RELEASE fires when the player finishes dragging a
//     flag's target arrow (line 969) - the answer-setting action.
//   * log_drag_wind -> WIND_RELEASE fires when the player finishes dragging a
//     pressure system (line 477) - the main simulation input, and the most
//     frequent event since each level is solved by repeated adjustment.
//   * log_level_complete fires once per solved level (line 1868), gated on all
//     flags being met for req_timer ticks.
// A session that works through most of the levels:
const SESSION = [
    { evt: "BEGIN", n: 8 },
    { evt: "WIND_RELEASE", n: 30 },
    { evt: "FLAG_RELEASE", n: 11 },
    { evt: "COMPLETE", n: 7 },
];
const TOTAL_EVENTS = SESSION.reduce((a, s) => a + s.n, 0); // 56

// Flag.getInfo() really returns this shape (line 868).
const flagInfo = (i) => ({
    position: { x: 0.33 + i * 0.07, y: 0.5 - i * 0.04 },
    goal: { x: 1.2, y: -0.8 },
    direction: { x: 0.94 + i * 0.02, y: -0.71 },
    magnitude: 1.1832 + i * 0.03,
});

// Realistic payloads, matching the real log_data objects the call sites build.
const PAYLOADS = {
    BEGIN: (i) => {
        // log_level_begin sends the completion state of all 9 levels
        const complete = {};
        for (let l = 0; l < 9; l++) complete[l] = l < i;
        return { level: i, event: "BEGIN", event_data_complex: JSON.stringify(complete) };
    },
    FLAG_RELEASE: (i) => ({
        level: 1 + (i % 8), event: "CUSTOM", event_custom: 1,
        event_data_complex: JSON.stringify({
            event_custom: "FLAG_RELEASE",
            startPosition: { x: 0.31 + i * 0.01, y: 0.52 },
            endPosition: { x: 0.44 + i * 0.01, y: 0.38 },
            time: 0.74 + (i % 5) * 0.2,
            startVector: { x: 0, y: -1.5 }, endVector: { x: 1.2, y: -0.8 },
            goalVector: { x: 1.25, y: -0.75 },
        }),
    }),
    WIND_RELEASE: (i) => {
        // log_drag_wind attaches every flag's full getInfo()
        const flags = {};
        const n = 1 + (i % 4);
        for (let f = 0; f < n; f++) flags[f] = flagInfo(f);
        return {
            level: 1 + (i % 8), event: "CUSTOM", event_custom: 2,
            event_data_complex: JSON.stringify({
                event_custom: "WIND_RELEASE",
                startPosition: { x: 0.5 + (i % 7) * 0.03, y: 0.5 },
                endPosition: { x: 0.62 + (i % 7) * 0.03, y: 0.44 },
                time: 1.14 + (i % 6) * 0.25,
                orientation: i % 2 === 0 ? "HIGH" : "LOW",
                flags: flags,
            }),
        };
    },
    COMPLETE: (i) => ({
        event: "COMPLETE", level: 1 + i,
        event_data_complex: JSON.stringify({
            levelTime: 48.6 + i * 15, vectorsEnabled: i % 2 === 0, particlesEnabled: true,
        }),
    }),
};

// ---------------------------------------------------------------------------
// Enrichment fields, each independently switchable so each one's real cost can
// be captured by difference.
const FIELDS = {
    // --- game_state: how close the player is to solving, and what they can
    // actually see of the field. Wind is solved by making every flag point at
    // its goal, so "flags met / flags total" IS the progress variable, and it
    // appears nowhere in the current data.
    fm: { scope: "state", why: "flags currently meeting their goal - the progress-to-solution variable" },
    nf: { scope: "state", why: "flags in this level (denominator for fm)" },
    // The two visualisation toggles. They appear in COMPLETE.event_data today,
    // but NOT on the drag events, where they matter most: whether the player
    // could see the vector field changes what a drag means.
    vc: { scope: "state", why: "vectors overlay on (self.vec_mode)" },
    ai: { scope: "state", why: "particles/air overlay on (self.air_mode)" },
};

function runSession(enabled) {
    const on = (k) => enabled.has(k);
    const sent = [];

    class FakeXHR {
        constructor() { this.readyState = 0; this.status = 0; this.responseText = ""; }
        open(method, url) { this.method = method; this.url = url; }
        setRequestHeader(k, v) { this.headers = Object.assign(this.headers || {}, { [k]: v }); }
        send(body) {
            sent.push(body);
            // OGDLogger assigns onreadystatechange AFTER send(), so the response
            // must land on a later turn or the queue never drains.
            setTimeout(() => {
                this.readyState = 4; this.status = 200; this.responseText = "ok";
                if (this.onreadystatechange) this.onreadystatechange();
            }, 0);
        }
    }
    FakeXHR.DONE = 4;

    const sandbox = {
        console, setTimeout, clearTimeout,
        XMLHttpRequest: FakeXHR,
        TextEncoder,
        btoa: (s) => Buffer.from(s, "binary").toString("base64"),
        performance: { now: () => 1234.5 },
        // a real desktop Chrome UA: platform.user_agent rides every POST
        navigator: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
        Date, Math, JSON, encodeURIComponent,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);

    const bundle = path.join(__dirname, "..", "src", "utils", "ogdlog.bundle.js");
    if (!fs.existsSync(bundle)) {
        console.error("missing " + bundle + " -- run `make bundle` first");
        process.exit(1);
    }
    vm.runInContext(fs.readFileSync(bundle, "utf8"), sandbox);

    const { slog } = sandbox;
    // exactly how the game constructs it: new slog("WIND", 1)
    const mySlog = new slog("WIND", 1);

    // Simulated game variables the enriched game_state reads from.
    let flagsMet = 0, flagCount = 1, vecMode = false, airMode = true;
    const tick = () => new Promise((r) => setTimeout(r, 2));

    const logOne = (name, i) => {
        if (name === "BEGIN") { flagCount = 1 + (i % 4); flagsMet = 0; vecMode = false; airMode = true; }
        if (name === "WIND_RELEASE") { flagCount = 1 + (i % 4); flagsMet = i % (flagCount + 1); vecMode = i % 3 === 0; }
        if (name === "FLAG_RELEASE") { flagsMet = i % 2; }
        if (name === "COMPLETE") { flagsMet = flagCount; vecMode = i % 2 === 0; }

        // The enrichment goes through the wrapper, not the call sites.
        if (typeof mySlog.setState === "function") {
            const st = {};
            if (on("fm")) st.fm = flagsMet;
            if (on("nf")) st.nf = flagCount;
            if (on("vc")) st.vc = vecMode ? 1 : 0;
            if (on("ai")) st.ai = airMode ? 1 : 0;
            mySlog.setState(Object.keys(st).length > 0 ? st : undefined);
        }

        mySlog.log(PAYLOADS[name](i));
    };

    return (async () => {
        for (const step of SESSION) {
            for (let i = 0; i < step.n; i++) {
                logOne(step.evt, i);
                await tick(); // human pacing: one flush per event
            }
        }
        mySlog.flush();
        await tick(); await tick();
        return {
            posts: sent.length,
            bytes: sent.reduce((a, b) => a + Buffer.byteLength(b, "utf8"), 0),
            sample: sent[sent.length - 1],
        };
    })();
}

(async () => {
    const ALL = Object.keys(FIELDS);

    console.log("Wind (WIND) - OGD 1.0 enrichment, bytes on the wire");
    console.log("CAPTURED from the real built bundle via a fake XMLHttpRequest.\n");
    console.log("representative session: " + SESSION.map(s => s.n + " " + s.evt).join(", ")
        + "   (" + TOTAL_EVENTS + " events)\n");

    const base = await runSession(new Set());
    const full = await runSession(new Set(ALL));

    // Differential capture: drop one field, re-run the whole session, diff.
    const costs = [];
    for (const k of ALL) {
        const without = await runSession(new Set(ALL.filter((x) => x !== k)));
        costs.push({ k, bytes: full.bytes - without.bytes, ...FIELDS[k] });
    }

    const report = (label, r) => {
        const d = r.bytes - base.bytes;
        const pct = (d / base.bytes) * 100;
        console.log("  " + label.padEnd(28)
            + String(r.bytes).padStart(6) + " B  "
            + (r.bytes / TOTAL_EVENTS).toFixed(1).padStart(7) + " B/event  "
            + (d === 0 ? "     -" : ("+" + d).padStart(6)) + "  "
            + (d === 0 ? "       -" : ((pct >= 0 ? "+" : "") + pct.toFixed(2) + " %").padStart(8)));
        return pct;
    };

    console.log("                                total   mean/event    delta        pct");
    report("baseline (OGD1.0 head)", base);
    const fullPct = report("enriched (all 4 candidates)", full);

    console.log("\nper-field contribution (differential capture - field removed, session re-run):");
    for (const c of costs.sort((a, b) => b.bytes - a.bytes)) {
        console.log("  " + (c.k + " (" + c.scope + ")").padEnd(18)
            + String(c.bytes).padStart(5) + " B  "
            + ((c.bytes / base.bytes) * 100).toFixed(2).padStart(5) + " %   " + c.why);
    }

    // Whichever game_state fields survive still pay for the shared wrapper (the
    // "game_state":"{...}" key, braces, and the escaping of JSON-inside-JSON),
    // so the marginal costs above do not sum to the total.
    const marginalSum = costs.reduce((a, c) => a + c.bytes, 0);
    const wrapper = (full.bytes - base.bytes) - marginalSum;
    console.log("  " + "game_state wrapper".padEnd(18)
        + String(wrapper).padStart(5) + " B  "
        + ((wrapper / base.bytes) * 100).toFixed(2).padStart(5)
        + " %   shared cost of the key+braces+JSON-in-JSON escaping, paid once per event");
    console.log("  " + "".padEnd(18) + String(marginalSum + wrapper).padStart(5) + " B  "
        + (((marginalSum + wrapper) / base.bytes) * 100).toFixed(2).padStart(5) + " %   = total delta");

    // All four ship: fm/nf are the progress variable and appear nowhere in the
    // current data, and vc/ai only appear on COMPLETE today, not on the drag
    // events where they change what a drag means.
    const SHIPPED = ALL;
    console.log("\n20% GATE  (threshold: <20%)");
    console.log("  rev 1  all 4 candidates [SHIPPED] : +"
        + fullPct.toFixed(2) + " %  -> " + (fullPct < 20 ? "PASS" : "FAIL"));

    console.log("\nlast enriched POST body (truncated):\n  " + full.sample.slice(0, 200) + " ...");

    fs.writeFileSync(path.join(__dirname, "bytes.json"), JSON.stringify({
        game: "WIND",
        measured: "captured POST bodies from the real built bundle",
        session: SESSION, events: TOTAL_EVENTS,
        baseline: { bytes: base.bytes, posts: base.posts, bytes_per_event: +(base.bytes / TOTAL_EVENTS).toFixed(2) },
        enriched_shipped: { bytes: full.bytes, posts: full.posts, bytes_per_event: +(full.bytes / TOTAL_EVENTS).toFixed(2), delta_pct: +fullPct.toFixed(2), shipped: true, fields: SHIPPED },
        per_field: costs.map((c) => ({ field: c.k, scope: c.scope, bytes: c.bytes, pct: +((c.bytes / base.bytes) * 100).toFixed(2) })),
        passes_20pct_gate: fullPct < 20,
    }, null, 2) + "\n");
    console.log("\nwrote test/bytes.json");

    process.exit(fullPct < 20 ? 0 : 1);
})();
