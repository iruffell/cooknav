# Cook Navigator

A modular boat navigation system. A **core** gathers sensor data and does the navigation maths; web
**modules** attached to it provide the screens (chart plotter, instruments) in the style of Garmin /
B&G / Raymarine / OpenCPN.

```
sensors / simulator ──NMEA 0183 TCP──▶  core.py  ──HTTP + SSE──▶  browser shell ─▶ modules/chart
 (nmea2k_sim.py)                         state, nav, AIS CPA,                      modules/instruments
                                         alarms, track, routes,                    modules/<yours>
                                         OpenSeaMap tile cache
```

## Run

    ./run.sh            # simulator (:8080) + core (:8090)  ->  http://localhost:8090/

Or separately: `python3 core.py --nmea-host <host> --nmea-port 10110 --web 8090`. Point it at any
NMEA 0183 TCP source (real multiplexer, SignalK, the simulator). Pass `--sim-http ''` to disable the
simulator-only AIS feed.

## Screens

* **Chart**: OpenStreetMap + OpenSeaMap seamarks (tiles cached on disk in `data/tiles`, so previously
  viewed areas work offline), north / course / heading up, track, routes, saved waypoints, AIS with
  CPA/TCPA, data bar, MOB (press twice). Tap the chart: Go to / Add to route / Save waypoint.
* **Instruments**: Overview, Wind (dial + trend), Steer (heading tape, XTE, BTW/DTW/TTG/ETA), Depth
  (trace + alarm), Boat (heel, pitch, rudder, environment).
* Settings (gear): units, alarm limits, sound. Theme button cycles Night / Day / Red night vision.

## Adding a module

Create `modules/<id>/module.json` (`{"title","icon","order"}`) and `module.js`:

```js
CN.registerModule({ id: "<id>", mount(el) {}, update(state) {}, unmount() {} });
```

`state` is the core snapshot (`state.d` sensors, `state.nav`, `state.ais`, `state.alarms`); helpers on
`CN`: `fmt` (unit-aware formatting), `tile()`, `geo`, `get/post`, `LS`. No restart of the core is needed.

## Notes / next steps

* OSM tile policy: the proxy sends a User-Agent and caches; don't bulk-prefetch from the public servers.
* Planned sources: SocketCAN N2K (PGN decode), serial NMEA, real AIS (AIVDM), your OpenCPN KAP charts.
