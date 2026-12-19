#!/bin/bash
# Start MariaDB (history), the simulator (NMEA 0183 on :10110, its own UI on :8080) and the Cook Navigator core (UI on :8090).
cd "$(dirname "$0")"
[ -d vendor/pymysql ] || python3 -m pip install -q --target vendor -r requirements.txt
./db.sh start || echo "[run] no database, history disabled until one is available"
python3 ../nmea2k_sim.py --tcp 10110 --web 8080 --config ../nmea2k_config.json &
SIM=$!
trap 'kill $SIM 2>/dev/null' EXIT INT TERM
sleep 1
python3 core.py --nmea-port 10110 --web 8090
