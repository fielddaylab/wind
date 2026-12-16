# Wind

A Yard game about pressure systems and wind. Players drag high- and low-pressure
systems to steer the wind field until every flag points at its goal, across nine
levels (level 0 is an open playground).

    make bundle   # build the OGD logger bundle (esbuild)
    make test     # logger smoke test: asserts the real wire format, no network
    make bytes    # byte budget: baseline vs enriched POST bodies
    make build    # produce dist/ for the Vault CDN
    make server   # play locally at http://localhost:8000

## Telemetry / data schema

Wind logs to OpenGameData through the `opengamedata-log-js` package. The game
keeps its original `slog` call sites: `src/utils/ogdlog.entry.js` publishes a
drop-in `window.slog` whose `log(data)` takes the legacy simplelog payload,
resolves it to a real event, and forwards it to the package. The endpoint and
schema version are inherited from the package — the game sets neither.

Schema: **OGD 1.0**. `game_id` is `WIND`, app version `1`, log version `1`.

### Elements sent on every event

| Element | Source | Value |
| --- | --- | --- |
| `game_id` | package | `WIND` |
| `session_id` | package | 17-digit session identifier |
| `timestamp` | package | local time with UTC offset |
| `session_sequence_index` | package | 0-based counter within the session |
| `game_time` | package | seconds since the logger was constructed |
| `source_version` / `game_version` | package | `1` |
| `schema_version` | package | `1.0` |
| `log_version` | package | `1` |
| `platform` | package | `{ user_agent }` |
| `event_id` | game | standard catalog code, see below |
| `event_name` | game | the real name, including for the legacy `CUSTOM` events |
| `event_data` | game | the original `event_data_complex` payload, verbatim |
| `game_segment` | game | `{ level }` — the current level |
| `game_state` | game | `{ fm, nf, vc, ai }` — see below |

Not sent, left at the schema default: `player_id`, `instance_id`, `condition`,
`game_configuration`, `player_history`, `authoritative_timestamp`,
`private_metadata`.

### `game_state`

Progress toward the solution, plus what the player can actually see of the wind
field. Four small scalars with short keys, because this object is serialised
into every event:

| Key | Meaning |
| --- | --- |
| `fm` | flags currently meeting their goal |
| `nf` | flags in this level (denominator for `fm`) |
| `vc` | vectors overlay on (`1`/`0`) |
| `ai` | particles/air overlay on (`1`/`0`) |

`fm`/`nf` are the real progress variable — a Wind level is solved by making
every flag point at its goal — and they appeared nowhere in the pre-enrichment
data. `vc`/`ai` were only in `COMPLETE.event_data`, never on the drag events,
where they matter most: whether the player could see the vector field changes
what a drag means.

The toggles are sent as `1`/`0` rather than `true`/`false` to save bytes on
every event.

Set by `syncGameState()` in `src/scenes/gameplayScene.js`, called once per tick
from the flag-evaluation loop where `f.met` is already computed, then pushed to
the logger through the wrapper's `setState()`. The four `log_*` functions are
unchanged from the migration — that is why the state lives on the wrapper.

### `game_segment`

`{ "level": <int> }`. The level used to be a top-level field on every simplelog
payload; under 1.0 it is session context, so the wrapper moves it into the
segment and strips it from `event_data`.

### Events

Event ids are reserved codes from the OpenGameData event catalog
(`opengamedata/ogd-standards`), read from the package's generated `OGDEvents.js`.

| `event_name` | `event_id` | Catalog type | Was | Fires when |
| --- | --- | --- | --- | --- |
| `BEGIN` | 3100 | Segmentation → Exclusive Topological Segments → StartSegmentLevel | `event:"BEGIN"` | a level starts |
| `FLAG_RELEASE` | 4105 | Player Action → Puzzle/Constructed Response → EndRotateObject | `event:"CUSTOM"`, `event_custom:1` | the player finishes dragging a flag's target arrow |
| `WIND_RELEASE` | 4603 | Player Action → Simulation → AdjustParameter | `event:"CUSTOM"`, `event_custom:2` | the player finishes dragging a pressure system |
| `COMPLETE` | 3101 | Segmentation → Exclusive Topological Segments → EndSegmentLevel | `event:"COMPLETE"` | a level is solved |

The two `CUSTOM` events are now distinguishable by name and id rather than by a
magic number buried in the payload.

`event_data` is the original `event_data_complex` object, unchanged:

- `BEGIN` — a map of level index → completion flag for all nine levels
- `FLAG_RELEASE` — `event_custom`, `startPosition`, `endPosition`, `time`,
  `startVector`, `endVector`, `goalVector`
- `WIND_RELEASE` — `event_custom`, `startPosition`, `endPosition`, `time`,
  `orientation`, `flags` (each flag's `position`/`goal`/`direction`/`magnitude`)
- `COMPLETE` — `levelTime`, `vectorsEnabled`, `particlesEnabled`

### Data volume

`make bytes` captures real POST bodies from the built bundle and compares the
enriched build against the pre-enrichment baseline. For a representative session
of 56 events (8 `BEGIN`, 30 `WIND_RELEASE`, 11 `FLAG_RELEASE`, 7 `COMPLETE`):

| | total | mean bytes/event |
| --- | --- | --- |
| baseline (`event_id` + `game_segment` only) | 64,738 B | 1,156.0 |
| enriched (adds `game_state`) | 68,672 B | 1,226.3 |

**+3,934 B, +6.08%.** The budget is under 20%, so this is implemented. CI fails
the build if the figure reaches 20%.

Wind's events are the largest in this family — `WIND_RELEASE` embeds every
flag's full state — so four extra scalars are proportionally cheap here. All
four candidates were kept; nothing had to be cut.
