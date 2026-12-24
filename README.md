# Cook Navigator

A modular, browser-based boat navigation system in the style of Garmin / B&G / Raymarine / OpenCPN.
A small **core** gathers sensor data and does the navigation maths; web **modules** plug into it to
provide the screens. Chart data is OpenStreetMap plus **OpenSeaMap** seamarks; AIS comes from
[Open Waters](https://openwaters.io/ais/). A built-in **NMEA 2000 boat simulator** stands in for real
sensors while the boat is on the hard.

![Chart: route, depth shading and soundings, wind dial, AIS target details and closest-approach line](docs/chart.jpg)

| Wind | Steer |
| --- | --- |
| ![Wind page](docs/wind.jpg) | ![Steer page](docs/steer.jpg) |

| Polar | History |
| --- | --- |
| ![Polar page: live speed against the boat polar](docs/polar.jpg) | ![History page](docs/history.jpg) |

## Features

* **Chart**: OpenSeaMap seamarks over OSM, optional **depth shading and contours** (Open Waters Seascape, toggle in Layers; tap the chart for the charted depth at that point) and **spot soundings** (numbers in your depth unit, shoals in red), **tide height** (predicted height, rising/falling and next HW/LW at tide stations; tap for a 24 h curve) and **tidal currents** (arrows by rate; Open Waters stations where they exist, otherwise Open-Meteo model grid; zoom in to see them), **wave height and sea state** (Open-Meteo wave model: height, period, direction, swell vs wind waves, Douglas sea state colouring), **wind barbs** and a **weather** layer (Open-Meteo forecast: wind and gusts, pressure, temperature, cloud, rain, visibility; tap for details), with **isobars** (pressure contours with H/L centres) and a **forecast time slider** (now to +72 h) for waves, wind and weather, north / course / heading up, track, routes, saved waypoints,
  man-overboard, tap-to-select AIS targets with an icon per vessel type (cargo, tanker, passenger, sailing, motor, fishing, tug, high-speed, pilot/SAR/military, other; details panel, target list, CPA line), unit-aware data bar.
* **Marinas & harbours** (Layers → *Marinas*, zoom 9+): purple **M** markers from OpenStreetMap (`/api/marinas?bbox=`, fetched by the core
  from Overpass in 0.5° cells and cached on disk for two weeks) with name, VHF channel, phone, website, berths and facilities where mappers have added
  them. OSM rarely holds approach instructions, so tap a marina → *Add notes* to record your own VHF channel and approach/berthing notes (stored in
  `data/marina_notes.json`, `/api/marinas/notes`; a green dot marks marinas with notes). *Add marina* on an empty spot of the chart creates your own.
  `navigator/marinas_seed.json` is a bundled snapshot (shown at any zoom from 8, no network needed); regenerate or extend it from an
  Overpass export (e.g. overpass-turbo.eu: `nwr[leisure=marina]; nwr["seamark:type"=harbour];` → Export → raw OSM data) with
  `python3 navigator/marinas.py export.json navigator/marinas_seed.json`.
  Marina data is incomplete and **not for navigation**: check the pilot book and the harbour authority.
* **Split screen**: the ◫ button in the header shows a second page beside the main one (chart + polar, chart + instruments, …; stacked top/bottom on phones and portrait screens). Each side has its own picker in the header (choosing the other side's page swaps them), and the divider between them drags to resize (double-click for 50/50, arrow keys when focused); `#chart+polar` in the URL opens a pair directly and the choice and split position are remembered.
* **Instruments**: Overview, Wind (dial + trend), Steer (heading tape, XTE, BTW/DTW/TTG/ETA), Depth
  (trace + shallow alarm), Boat (heel, pitch, rudder, environment).
* **History** (MariaDB): the core logs position, speed, wind, depth, temperatures, attitude and every
  event/alarm; the History page explores it with time-range presets or drag-to-zoom, a chart panel per
  signal (min/max envelope, shared crosshair), a speed-coloured track map linked to the crosshair,
  summary statistics (distance, max speed, wind, min depth), a day picker, event list and CSV export.
* **Polar** page: the boat's polar diagram for the current true wind, with the live speed plotted against the target
  (optimal) speed, performance %, VMG against the best VMG, best beat/run angles and a 5 minute speed-vs-target history.
  Settings → *Boat polar* looks boats up on boatpolars.com (ORC certificate data), downloads the polar as CSV
  (`polars/<boat>.csv`, also at `/api/polar/csv`) and makes it the active polar. The simulator follows it: it sails to
  the polar speed, beats upwind by tacking inside a corridor around the leg, and gybes on deep downwind legs
  (each route leg can be set to Sail or Engine in the simulator UI; an engine leg runs at a fixed speed in a straight line, no tacking).
  By default the simulator fetches the active polar from the core over REST (`--core-url`, default
  `http://localhost:8090`, `/api/polar` and `/api/polar/csv`) and follows changes within ~5 s; its own UI (port 8080,
  *Boat polar*) can instead pick an own boat from boatpolars.com. If the core is unreachable it falls back to the shared
  `polars/active.json`. *Run route from Cook Navigator* in the simulator UI reads the core's active route
  (`/api/route`) and sails it (optionally starting from the boat's position) as a stop-at-end simulation.
  *Send route to Cook Navigator* does the reverse: it posts the simulator's route to the core's `/api/route`, so it
  becomes the active route on the chart (the simulator proxies it as `POST /api/core/route`).
* **Engine data**: on engine legs the simulator runs a diesel (RPM, coolant temperature, oil pressure, alternator voltage, fuel rate, fuel level, hours) and sends it as `$IIRPM` plus `$IIXDR` (ENGTEMP, ENGOIL, ALTV, FUELRATE, FUEL, ENGHRS) on the NMEA 0183 feed and as PGN 127488/127489. The core exposes it in `/api/state` and logs it to the History database (explorer series: engine speed, coolant, oil pressure, voltage, fuel rate, fuel level); the chart shows an engine readout while it runs and Instruments has an Engine page (RPM gauge, temperatures, pressures, fuel).
* **ESP32-S3 instrument display** (`esp32-instrument/`): firmware for a 480x480 touch panel that shows the data as dedicated instrument pages (speed, wind dial, depth, compass, nav, engine, boat, position), polling the core's `/api/lite`. See its README.
* **Deployment**: the core runs on `cooknav.local` (UI on port 80) and the simulator on a second Pi, `cooksim.local` (UI on port 80, NMEA 0183 on :10110); the core is started with `--nmea-host cooksim.local --sim-http http://cooksim.local` and the simulator with `--core-url http://cooknav.local`. Binding port 80 as a normal user needs `net.ipv4.ip_unprivileged_port_start=80` (e.g. in `/etc/sysctl.d/`). Both run as systemd user units (`cooknav-core`, `cooknav-sim`).
* **Damping**: speeds and wind are exponentially smoothed in the core (default 4 s, set in Settings, 0 = off) so noisy sensors read steadily.
* **Alarms** for shallow water, cross-track error and AIS collision risk; Night / Day / Red themes;
  configurable units.
* **Core**: NMEA 0183 over TCP in; BTW, DTW, XTE, ETA, VMG; AIS CPA/TCPA; track log; routes and
  waypoints persisted to disk; caching tile proxy so previously viewed areas work offline.
* **Simulator** (`nmea2k_sim.py`): emits NMEA 2000 PGNs (SocketCAN) and NMEA 0183 (TCP), with
  land-aware simulated AIS traffic, its own map-editor UI on port 8080.

## Layout

```
polar.py, polars/     shared polar maths + CSVs (default First 40.7)
navigator/            core.py, history.py, db.sh, run.sh, web/ (shell), modules/chart, modules/instruments, modules/history, modules/polar
nmea2k_sim.py, ui.html   boat simulator and its UI
fetch_charts.sh       downloads OpenSeaMap KAP chart bundles (for OpenCPN, not used by the app yet)
```

## Run

Python 3.8+ standard library for the core; history logging adds PyMySQL (pure Python, installed into
`navigator/vendor` by `run.sh`) and a MariaDB server (`brew install mariadb`, `apt install mariadb-server`).
Without them everything else still works and the History page says why it is empty.

```bash
cd navigator && ./run.sh      # simulator on :8080, Cook Navigator on http://localhost:8090/
```

`run.sh` starts a private socket-only MariaDB instance for you (`navigator/db.sh start|stop|status|sql`, data in
`navigator/data/mariadb`, database `cooknav`). Use your own server instead with `--db-host/--db-port/--db-user/--db-pass`.
On a machine without root (e.g. the Pi): `apt-get download mariadb-server mariadb-server-core mariadb-client-core
mariadb-common liburing2`, unpack with `dpkg -x` into a folder, and run `MDB_ROOT=<folder> ./db.sh run` (a systemd
user unit works well). Options: `--db-interval S` (default 5), `--db-retain-days N` (default 365), `--no-history`.

Point the core at a real NMEA 0183 TCP source instead:

```bash
python3 navigator/core.py --nmea-host 192.168.1.20 --nmea-port 10110 --web 8090
```

Useful options: `--openwaters-radius NM`, `--no-openwaters`, `--sim-http URL` (simulated AIS),
`--ua "CookNavigator/0.1 (your contact)"` (Open Waters asks apps to identify themselves).

Detailed architecture and how to write a module: [navigator/README.md](navigator/README.md).

## Data sources and licences

* Map tiles: © OpenStreetMap contributors, © OpenSeaMap (cached locally by the core; please don't
  bulk-download from the public servers).
* Depth layer: Open Waters Seascape bathymetry (global open data, ~450 m, finer in places). Depths
  are approximate, not tide-corrected and omit hazards: **not for navigation**.
* Marinas and harbours: © OpenStreetMap contributors (ODbL), queried from the Overpass API and cached; notes are your own.
* AIS: Open Waters AIS and its sources (e.g. AISHub); each source has its own terms, attribution is
  shown in the chart footer. **Not for navigation.**

This is a hobby project and **must not be relied on for navigation**.
