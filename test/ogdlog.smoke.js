// Runtime smoke test for the OGD 1.0 logger port.
//
//   node test/ogdlog.smoke.js        (run `make bundle` first)
//
// Loads the real built bundle (src/utils/ogdlog.bundle.js) with a minimal
// browser stub, logs Wind's four real events exactly as
// src/scenes/gameplayScene.js does, and asserts the request the logger would
// send. No network call is made: XMLHttpRequest.send is intercepted, so this
// does not depend on the logging server being reachable.
//
// The endpoint and schema version are NOT overridden by this port, so this test
// asserts the package's own shipped defaults, read from the package rather than
// hardcoded here. If upstream repoints the default, this test follows it.
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const sent = [];

class FakeXHR {
    constructor() { this.readyState = 0; this.status = 0; this.responseText = ""; }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(k, v) { this.headers = Object.assign(this.headers || {}, { [k]: v }); }
    send(body) {
        sent.push({ method: this.method, url: this.url, headers: this.headers, body });
        // Answer like the real log.php does. The logger holds a `_flushing` latch that
        // it only clears in onreadystatechange on DONE (OGDLogger.js), so a stub that
        // never responds leaves the logger permanently mid-flush and every event after
        // the first silently stops being delivered. A stub that cannot deliver twice
        // cannot test delivery. The handler is attached AFTER send() by the logger, so
        // the response is dispatched asynchronously.
        setTimeout(() => {
            this.readyState = FakeXHR.DONE;
            this.status = 200;
            this.responseText = "SUCCESS: logged";
            if (typeof this.onreadystatechange === "function") this.onreadystatechange();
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
    navigator: { userAgent: "node-smoke-test" },
    Date, Math, JSON, encodeURIComponent,
    location: { search: "" },
    document: { cookie: "" },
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

const { OGDLogger, OGDEvents, WindEvents, slog } = sandbox;

// The shipped defaults this port inherits, read out of the package's own
// LogConsts.js. Parsed as text rather than require()d: the package is ESM with
// extensionless internal imports, so Node cannot load that file directly.
const constsSrc = fs.readFileSync(
    path.join(__dirname, "..", "node_modules", "opengamedata-log-js", "src", "LogConsts.js"), "utf8");
function constFromPackage(name, label) {
    const m = constsSrc.match(new RegExp("export const " + name + "\\s*=\\s*\"([^\"]+)\""));
    if (!m) throw new Error("could not read " + label + " from the package's LogConsts.js");
    return m[1];
}
const DEFAULT_ENDPOINT = constFromPackage("OGDLogEndpoint", "default endpoint");
// SchemaVersion default is OGDSchemaVersion.V1_0 in OGDLogDefaults.
const DEFAULT_SCHEMA = (constsSrc.match(/V1_0\s*:\s*"([^"]+)"/) || [])[1];
if (!DEFAULT_SCHEMA) throw new Error("could not read the default schema version from the package");

let failures = 0;
function check(cond, label) {
    if (cond) { console.log("  ok   " + label); }
    else { console.log("  FAIL " + label); failures++; }
}

check(!!OGDLogger, "bundle exposes window.OGDLogger");
check(!!OGDEvents, "bundle exposes window.OGDEvents");
check(!!WindEvents, "bundle exposes window.WindEvents");
check(typeof slog === "function", "bundle exposes the drop-in window.slog constructor");

check(Object.values(WindEvents).every(e => typeof e.id === "number"),
      "every mapped event carries a numeric event_id (no undefined OGDEvents path)");

// exactly how src/scenes/gameplayScene.js constructs it: new slog("WIND", 1)
const mySlog = new slog("WIND", 1);
check(mySlog.logger.getSchemaVersion() === DEFAULT_SCHEMA,
      "schema version is the package default (" + DEFAULT_SCHEMA + "), not overridden");

// The four real call sites, with their real payload shapes.
function logTheRealEvents() {
    mySlog.log({ level: 0, event: "BEGIN", event_data_complex: JSON.stringify({ 0: false, 1: false }) });
    mySlog.log({ level: 0, event: "CUSTOM", event_custom: 1,
        event_data_complex: JSON.stringify({ event_custom: "FLAG_RELEASE", startPosition: { x: 1, y: 2 },
            endPosition: { x: 3, y: 4 }, time: 0.8, startVector: {}, endVector: {}, goalVector: {} }) });
    mySlog.log({ level: 0, event: "CUSTOM", event_custom: 2,
        event_data_complex: JSON.stringify({ event_custom: "WIND_RELEASE", startPosition: { x: 1, y: 2 },
            endPosition: { x: 3, y: 4 }, time: 1.2, orientation: "N", flags: {} }) });
    mySlog.log({ event: "COMPLETE", level: 0,
        event_data_complex: JSON.stringify({ levelTime: 42, vectorsEnabled: true, particlesEnabled: false }) });
}

// Delivery must be established under the REAL calling pattern. The hand-rolled
// src/utils/simplelog.js:27 called self.flush() inside every log(), so an event was
// on the wire as soon as it was logged. The package does NOT flush synchronously --
// it queues and schedules one (OGDLogger.js: `setTimeout(() => this.flush(), 0)` on
// logEvent). src/scenes/gameplayScene.js never calls mySlog.flush(), so a test that
// flushes itself proves delivery on a path the game never takes and would still pass
// if the adapter lost its delivery entirely.
//
// So: log exactly as gameplay does, call NOTHING else, and let the event loop run.
// A setTimeout(0) in this test is queued after the logger's own, so by the time it
// runs the flush must already have happened.
function drain() { return new Promise((resolve) => setTimeout(resolve, 0)); }

(async function main() {
    logTheRealEvents();

    // Nothing may be on the wire yet, and nothing may be lost: the batch is queued.
    check(sent.length === 0, "nothing is sent synchronously (the package queues, as it documents)");

    await drain();

    check(sent.length === 1,
          "gameplay's own calls deliver with NO explicit flush() (the game never calls flush)");
    if (sent.length !== 1) {
        console.log("\n" + failures + " FAILURE(S)");
        process.exit(1);
    }

    const req = sent[0];
    const params = new URLSearchParams(req.body);
    const events = JSON.parse(Buffer.from(params.get("data"), "base64").toString("utf8"));
    const url = new URL(req.url);

    check(req.method === "POST", "POSTs");
    check(url.searchParams.get("game_id") === "WIND", "game_id=WIND");
    check(params.get("log_version") === "1", "log_version sent as a session form field");
    check(params.get("session_id") && params.get("session_id").length === 17, "17-digit session_id");
    check(events.length === 4, "all four events in the batch");
    check(JSON.stringify(events.map(e => e.event_name)) ===
          JSON.stringify(["BEGIN", "FLAG_RELEASE", "WIND_RELEASE", "COMPLETE"]),
          "event names preserved from the simplelog era (CUSTOM resolved to its real name)");
    check(events.every(e => typeof e.event_id === "number"), "every event carries a numeric event_id");
    check(events.every(e => "event_data" in e), "every event carries event_data (log.php rejects v1.0 events without it)");
    check(events.every(e => "game_segment" in e), "game_segment carries the level");
    check(events.every(e => "session_sequence_index" in e), "session_sequence_index present");
    // The package serialises event_data to a JSON string on the wire, so parse it
    // back before inspecting the payload.
    const dataOf = (e) => typeof e.event_data === "string" ? JSON.parse(e.event_data) : (e.event_data || {});
    check(events.every(e => !("level" in dataOf(e))),
          "level moved out of event_data into game_segment");
    check(JSON.parse(dataOf(events[1]).event_data_complex).startPosition.x === 1,
          "original event_data_complex payload preserved verbatim");

    // Endpoint must be whatever the module ships with -- this port sets no override.
    check(url.origin + url.pathname === DEFAULT_ENDPOINT,
          "endpoint is the package default (" + DEFAULT_ENDPOINT + "), not overridden by the game");

    // A later event must also reach the wire on its own, so delivery is not a
    // one-off that happens to work for the first batch only.
    mySlog.log({ event: "COMPLETE", level: 1,
        event_data_complex: JSON.stringify({ levelTime: 7, vectorsEnabled: true, particlesEnabled: false }) });
    await drain();
    check(sent.length === 2, "a later event delivers on its own too (no flush() call)");

    console.log(failures === 0 ? "\nPASS" : "\n" + failures + " FAILURE(S)");
    process.exit(failures === 0 ? 0 : 1);
})();
