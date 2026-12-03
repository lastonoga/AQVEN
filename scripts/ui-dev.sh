#!/bin/zsh
# Session-independent UI server: survives agent sessions (no pattern-based
# process termination or shell-bound background jobs). Usage: scripts/ui-dev.sh [start|stop|status|restart]
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PIDFILE="$ROOT/.aqven/ui.pid"
LOG="$ROOT/.aqven/ui.log"
PORT="${PORT:-4173}"

is_running() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; }

case "${1:-restart}" in
	start)
		if is_running; then echo "already running (pid $(cat "$PIDFILE"))"; exit 0; fi
		cd "$ROOT"
		# Detach into its own session: nohup alone keeps the harness' process
		# group, and the harness group-kills finished shell commands (UI died
		# silently 3× on 2026-11-21). python setsid = own session, no group kill.
		python3 -c "
import os, subprocess, sys
env = dict(os.environ, PROBE_DIR=os.environ.get('PROBE_DIR', 'packages/boilerplate/template/probes'))
log = open('$LOG', 'a')
p = subprocess.Popen(['node_modules/.bin/tsx', 'watch', '--env-file=.env', '--conditions=@aqven/source', 'packages/runtime/src/cli.ts', 'ui', '--port', '$PORT'], cwd='$ROOT', env=env, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
print(p.pid)
" > "$PIDFILE"
		sleep 5
		if is_running; then echo "ui started: http://localhost:$PORT (pid $(cat "$PIDFILE"), log $LOG)"; else echo "FAILED — see $LOG"; exit 1; fi
		;;
	stop)
		if is_running; then kill "$(cat "$PIDFILE")" && echo "stopped"; else echo "not running"; fi
		rm -f "$PIDFILE"
		;;
	status)
		if is_running; then echo "running (pid $(cat "$PIDFILE"))"; else echo "not running"; fi
		;;
	restart)
		"$0" stop; "$0" start
		;;
	*) echo "usage: $0 [start|stop|status|restart]"; exit 1 ;;
esac
