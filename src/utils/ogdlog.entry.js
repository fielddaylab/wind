// Entry point bundled to src/utils/ogdlog.bundle.js by `npm run build:log` (esbuild).
//
// Wind loads its scripts as plain <script> tags, so the ES module package
// opengamedata-log-js cannot be imported by the game directly. This entry
// bundles it to an IIFE and re-publishes a `slog` constructor on window with
// the SAME signature the hand-rolled src/utils/simplelog.js had, so every
// existing call site in src/scenes/gameplayScene.js keeps working unchanged.
//
// This is a transport swap, not a redesign: event names and their payloads are
// exactly what the simplelog era sent. What changed is that each event now also
// carries a real numeric event_id from the OpenGameData event standard, and the
// request is built by the package rather than by hand.
//
// The logging endpoint and schema version are deliberately NOT set here: the
// module's shipped defaults are used as-is (per David's ruling, OGD1.0 migration).
import { OGDLogger, OGDEvents } from "opengamedata-log-js";

// Log version carried over verbatim from the simplelog call site
// (`new slog("WIND", 1)` -> app version 1). The package requires an explicit
// log version as its third argument.
const LOG_VERSION = "1";

// Wind's four real events, mapped onto the OpenGameData event standard.
// Names are unchanged from the simplelog era so downstream queries keep
// matching; only the transport and the added numeric id are new.
const WindEvents = Object.freeze({
    // level start, was event:"BEGIN"
    BEGIN: {
        id: OGDEvents.Segmentation.ExclusiveTopologicalSegments.StartSegmentLevel,
        name: "BEGIN"
    },
    // level solved, was event:"COMPLETE"
    COMPLETE: {
        id: OGDEvents.Segmentation.ExclusiveTopologicalSegments.EndSegmentLevel,
        name: "COMPLETE"
    },
    // was event:"CUSTOM" / event_custom:1 -- player drags an arrow to aim a flag
    FLAG_RELEASE: {
        id: OGDEvents.PlayerAction.PuzzleConstructedResponse.EndRotateObject,
        name: "FLAG_RELEASE"
    },
    // was event:"CUSTOM" / event_custom:2 -- player drags to set the wind
    WIND_RELEASE: {
        id: OGDEvents.PlayerAction.Simulation.AdjustParameter,
        name: "WIND_RELEASE"
    }
});

// Fail loudly at build/boot time rather than shipping `event_id: undefined`:
// a mistyped OGDEvents path silently yields undefined.
for (const [key, evt] of Object.entries(WindEvents)) {
    if (typeof evt.id !== "number") {
        throw new Error("[wind] WindEvents." + key + " has no numeric event_id");
    }
}

// Drop-in replacement for the old `slog` constructor.
//   var mySlog = new slog("WIND", 1);
//   mySlog.log({ level: 3, event: "BEGIN", event_data_complex: "..." });
function slog(app_id, app_version) {
    const self = this;

    self.logger = new OGDLogger(String(app_id), String(app_version), LOG_VERSION);
    self.events = WindEvents;

    // OGD 1.0 enrichment: the game's per-event game_state.
    //
    // This lives on the wrapper rather than at the four call sites so that
    // log_level_begin / log_drag_arrow / log_drag_wind / log_level_complete in
    // gameplayScene.js keep their exact existing shape: the game pushes state
    // once per tick via setState() and every subsequent event carries it.
    //
    //   fm - flags currently meeting their goal  (progress toward the solution)
    //   nf - flags in this level                 (denominator for fm)
    //   vc - vectors overlay on   (1/0)
    //   ai - particles/air overlay on (1/0)
    //
    // Two-character keys and 1/0 instead of true/false are deliberate:
    // game_state is serialised into EVERY event, so each character is paid
    // dozens of times per session. Measured cost: see test/ogdlog.bytes.js.
    //
    // fm/nf are the real progress variable - a Wind level is solved by making
    // every flag point at its goal - and they appear nowhere in the existing
    // data. vc/ai appear in COMPLETE.event_data today but NOT on the drag
    // events, where they matter most: whether the player could see the vector
    // field changes what a drag means.
    self.setState = function (state) {
        self.logger.setGameState(state);
    };

    // Resolves a legacy log_data object to one of WindEvents.
    // The simplelog era encoded a custom event as event:"CUSTOM" plus a numeric
    // event_custom, with the human-readable name inside event_data_complex.
    self.resolveEvent = function (data) {
        if (data.event && data.event !== "CUSTOM") {
            return self.events[data.event] || null;
        }
        // event_data_complex is already a JSON string by the time log() is called
        if (typeof data.event_data_complex === "string") {
            const m = data.event_data_complex.match(/"event_custom":"([A-Z_]+)"/);
            if (m && self.events[m[1]]) return self.events[m[1]];
        }
        return null;
    };

    self.log = function (data) {
        const evt = self.resolveEvent(data);
        if (!evt) {
            console.warn("[wind] unmapped log event, dropped:", data.event, data.event_custom);
            return;
        }

        // The level was a top-level field on every simplelog payload; in OGD 1.0
        // it belongs in the game segment.
        if (typeof data.level !== "undefined") {
            self.logger.setGameSegment({ level: data.level });
        }

        // Preserve the exact payload the game assembled, minus the routing
        // fields the package now owns (event / event_custom / level).
        const event_data = {};
        for (const k of Object.keys(data)) {
            if (k === "event" || k === "event_custom" || k === "level") continue;
            event_data[k] = data[k];
        }

        self.logger.logEvent(evt.id, evt.name, event_data);
    };

    // simplelog flushed on every log() call and exposed flush() publicly.
    self.flush = function () {
        self.logger.flush();
    };
}

window.OGDLogger = OGDLogger;
window.OGDEvents = OGDEvents;
window.WindEvents = WindEvents;
window.slog = slog;
