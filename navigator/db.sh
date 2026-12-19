#!/bin/bash
# Private MariaDB instance for Cook Navigator history.  Socket-only (no network), data in ./data/mariadb.
#   ./db.sh start | stop | status | run (foreground, for systemd) | sql "SELECT ..."
# Uses the mariadbd found on PATH, or a user-space install unpacked at $MDB_ROOT (see README).
cd "$(dirname "$0")"
D="$PWD/data/mariadb"; SOCK="$D.sock"; PID="$D.pid"; LOG="$PWD/data/mariadb.log"
mkdir -p data
if [ -n "$MDB_ROOT" ]; then
  BASE="$MDB_ROOT/usr"; BIN="$BASE/sbin"; CLI="$BASE/bin"
  export LD_LIBRARY_PATH="$BASE/lib/aarch64-linux-gnu:$BASE/lib/x86_64-linux-gnu:$LD_LIBRARY_PATH"
  EXTRA=(--lc-messages-dir="$BASE/share/mariadb" --plugin-dir="$BASE/lib/mysql/plugin")
else
  BIN=$(dirname "$(command -v mariadbd)"); CLI=$BIN; BASE=$(dirname "$BIN"); EXTRA=()
fi
OPTS=(--no-defaults --basedir="$BASE" --datadir="$D" --socket="$SOCK" --pid-file="$PID" --skip-networking
      --character-set-server=utf8mb4 --collation-server=utf8mb4_general_ci --innodb-buffer-pool-size=64M
      --max-connections=20 --skip-name-resolve "${EXTRA[@]}")
q() { "$CLI/mariadb" --no-defaults --socket="$SOCK" -uroot "$@"; }
up() { [ -S "$SOCK" ] && q -e "select 1" >/dev/null 2>&1; }

init() {
  [ -d "$D/mysql" ] && return
  echo "[db] initialising $D"
  INST="$CLI/mariadb-install-db"; [ -x "$INST" ] || INST="$BIN/mariadb-install-db"
  "$INST" --no-defaults --basedir="$BASE" --datadir="$D" --auth-root-authentication-method=normal --skip-test-db \
          "${EXTRA[@]}" >"$LOG" 2>&1 || { echo "[db] install-db failed, see $LOG"; exit 1; }
}
setup() {
  q -e "CREATE DATABASE IF NOT EXISTS cooknav CHARACTER SET utf8mb4;
        CREATE USER IF NOT EXISTS 'cooknav'@'localhost'; GRANT ALL ON cooknav.* TO 'cooknav'@'localhost';"
}
case "$1" in
  start)  up && { echo "[db] already running"; exit 0; }
          init; nohup "$BIN/mariadbd" "${OPTS[@]}" >>"$LOG" 2>&1 &
          for i in $(seq 1 60); do up && break; sleep 0.5; done
          up && setup && echo "[db] up (socket $SOCK)" || { echo "[db] failed to start, see $LOG"; exit 1; } ;;
  run)    init
          ( for i in $(seq 1 60); do up && { setup; break; }; sleep 0.5; done ) &
          exec "$BIN/mariadbd" "${OPTS[@]}" ;;
  stop)   [ -f "$PID" ] && kill "$(cat "$PID")" && echo "[db] stopping" ;;
  status) up && echo "up ($SOCK)" || { echo down; exit 1; } ;;
  sql)    shift; q cooknav "$@" ;;
  *)      echo "usage: $0 start|stop|status|run|sql" ; exit 2 ;;
esac
