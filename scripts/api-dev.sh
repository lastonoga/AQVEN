#!/bin/zsh
# Session-independent Studio JSON API with tsx watch hot reload.
# Usage: scripts/api-dev.sh [start|stop|status|restart]
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PIDFILE="$ROOT/.aqven/api.pid"
LOG="$ROOT/.aqven/api.log"
PORT="${PORT:-4174}"

is_running() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; }

case "${1:-restart}" in
	start)
		if is_running; then echo "already running (pid $(cat "$PIDFILE"))"; exit 0; fi
		cd "$ROOT"
		python3 -c "
import os, subprocess, sys
env = dict(os.environ, PROBE_DIR=os.environ.get('PROBE_DIR', 'packages/boilerplate/template/probes'))
log = open('$LOG', 'a')
p = subprocess.Popen(['node_modules/.bin/tsx', 'watch', '--env-file=.env', '--conditions=@aqven/source', 'packages/runtime/src/api/main.ts', '--port', '$PORT'], cwd='$ROOT', env=env, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
print(p.pid)
" > "$PIDFILE"
		sleep 5
		if is_running; then echo "api started with tsx watch: http://localhost:$PORT (pid $(cat "$PIDFILE"), log $LOG)"; else echo "FAILED — see $LOG"; exit 1; fi
		;;
	stop)
		if is_running; then kill "$(cat "$PIDFILE")" && echo "stopped"; else echo "not running"; fi
		rm -f "$PIDFILE"
		;;
	status)
		if is_running; then echo "running with tsx watch (pid $(cat "$PIDFILE"))"; else echo "not running"; fi
		;;
	restart)
		"$0" stop; "$0" start
		;;
	*) echo "usage: $0 [start|stop|status|restart]"; exit 1 ;;
esac
