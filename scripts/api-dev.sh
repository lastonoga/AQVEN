#!/bin/zsh
# Session-independent Studio JSON API with tsx watch hot reload + dead-worker self-heal.
# Usage: scripts/api-dev.sh [start|stop|status|restart]
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PIDFILE="$ROOT/.aqven/api.pid"
LOG="$ROOT/.aqven/api.log"
PORT="${PORT:-4174}"

is_pid_alive() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; }
is_port_up() { nc -z 127.0.0.1 "$PORT" >/dev/null 2>&1; }
is_http_healthy() { curl -fsS -m 3 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; }

stop_proc() {
	if is_pid_alive; then
		local pid
		pid="$(cat "$PIDFILE")"
		# Signal the detached supervisor process group cleanly (negative PID targets its own session PGID)
		kill -TERM "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
		for _ in 1 2 3 4 5 6; do
			kill -0 "$pid" 2>/dev/null || break
			sleep 0.5
		done
		kill -0 "$pid" 2>/dev/null && (kill -KILL "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true)
		echo "stopped"
	else
		echo "not running"
	fi
	rm -f "$PIDFILE"
}

case "${1:-restart}" in
	start)
		if is_pid_alive && is_port_up; then
			echo "already running and healthy on http://localhost:$PORT (pid $(cat "$PIDFILE"))"
			exit 0
		fi
		if is_pid_alive; then
			echo "detected dead worker under supervisor pid $(cat "$PIDFILE"); restarting..."
			stop_proc >/dev/null
		fi
		cd "$ROOT"
		mkdir -p "$(dirname "$PIDFILE")"
		# Preserve existing PROBE_DIR if .env sets it; tsx --env-file=.env loads .env when PROBE_DIR isn't forced.
		python3 -c "
import os, signal, socket, subprocess, sys, time

root = '$ROOT'
log_path = '$LOG'
port = int('$PORT')

# Spawn a tiny session-leader supervisor in its own process group so stop_proc (-PGID) cleans up tsx + child cleanly
pid = os.fork()
if pid > 0:
    print(pid)
    sys.exit(0)

os.setsid()
default_probes = 'example/probes' if os.path.isdir(os.path.join(root, 'example/probes')) else 'packages/boilerplate/template/probes'
default_pipelines = 'example/pipelines' if os.path.isdir(os.path.join(root, 'example/pipelines')) else 'packages/boilerplate/template/pipelines'
env = dict(
    os.environ,
    PROBE_DIR=os.environ.get('PROBE_DIR', default_probes),
    PIPELINE_DIR=os.environ.get('PIPELINE_DIR', default_pipelines),
)
if '--max-old-space-size' not in env.get('NODE_OPTIONS', ''):
    env['NODE_OPTIONS'] = (env.get('NODE_OPTIONS', '') + ' --max-old-space-size=8192').strip()

devnull = open(os.devnull, 'r')
os.dup2(devnull.fileno(), 0)
log = open(log_path, 'a', buffering=1)
os.dup2(log.fileno(), 1)
os.dup2(log.fileno(), 2)

# Project-agnostic watch exclusions: user probes, pipelines, shared project modules,
# and aqven.config.* hot-reload in-process via withHotImportScope without restarting
# the HTTP API or interrupting active requests; tsx watch restarts ONLY on platform (packages/*) edits.
ignore_globs = ['.aqven/**', 'datasets/**', '**/datasets/**', '**/aqven.config.*']
for user_dir in (env['PROBE_DIR'], env['PIPELINE_DIR']):
    abs_u = os.path.abspath(os.path.join(root, user_dir))
    rel_u = os.path.relpath(abs_u, root)
    if not rel_u.startswith('..'):
        ignore_globs.append(f'{rel_u}/**')
    else:
        ignore_globs.append(f'{abs_u}/**')
    parent_u = os.path.dirname(abs_u)
    rel_parent = os.path.relpath(parent_u, root)
    if rel_parent not in ('.', 'packages') and not rel_parent.startswith('packages/'):
        if not rel_parent.startswith('..'):
            ignore_globs.append(f'{rel_parent}/**')
        else:
            ignore_globs.append(f'{parent_u}/**')
    elif rel_parent == '.':
        for sibling in ('agents', 'schemas', 'utils'):
            ignore_globs.append(f'{sibling}/**')

ignore_args = []
for g in dict.fromkeys(ignore_globs):
    ignore_args.extend(['--ignore', g])

cmd = [
    'node_modules/.bin/tsx', 'watch', '--env-file=.env',
    *ignore_args,
    '--conditions=@aqven/source', 'packages/runtime/src/api/main.ts',
    '--port', str(port),
]
child = None
stopping = False

def shutdown(signum, _frame):
    global stopping
    stopping = True
    if child and child.poll() is None:
        try:
            child.terminate()
        except Exception:
            pass

signal.signal(signal.SIGTERM, shutdown)
signal.signal(signal.SIGINT, shutdown)

def port_open():
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=1.0):
            return True
    except OSError:
        return False

while not stopping:
    child = subprocess.Popen(cmd, cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
    # Startup grace window (up to 15s)
    for _ in range(30):
        if stopping or child.poll() is not None or port_open():
            break
        time.sleep(0.5)
    missed = 0
    while not stopping and child.poll() is None:
        time.sleep(5.0)
        if stopping or child.poll() is not None:
            break
        if port_open():
            missed = 0
        else:
            missed += 1
            # tsx watch keeps its parent alive even when the inner worker crashes (e.g. OOM); respawn after 3 missed checks
            if missed >= 3:
                log.write(f'[api-supervisor] port {port} unresponsive for 15s under tsx watch; respawning worker...\n')
                try:
                    child.terminate()
                    child.wait(timeout=5)
                except Exception:
                    try:
                        child.kill()
                    except Exception:
                        pass
                break
    if not stopping:
        time.sleep(1.5)

if child and child.poll() is None:
    try:
        child.wait(timeout=4)
    except Exception:
        try:
            child.kill()
        except Exception:
            pass
" > "$PIDFILE"
		for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
			is_port_up && break
			sleep 0.5
		done
		if is_pid_alive && is_port_up; then
			echo "api started with tsx watch + self-heal: http://localhost:$PORT (pid $(cat "$PIDFILE"), log $LOG)"
		else
			echo "FAILED — see $LOG"
			exit 1
		fi
		;;
	stop)
		stop_proc
		;;
	status)
		if is_pid_alive && is_http_healthy; then
			echo "running and healthy with tsx watch (pid $(cat "$PIDFILE"), port $PORT)"
		elif is_pid_alive && is_port_up; then
			echo "degraded (supervisor pid $(cat "$PIDFILE") alive, port $PORT open, /api/health unresponsive within 3s)"
			exit 1
		elif is_pid_alive; then
			echo "crashed worker (supervisor pid $(cat "$PIDFILE") alive, port $PORT down)"
			exit 1
		else
			echo "not running"
			exit 1
		fi
		;;
	restart)
		"$0" stop
		"$0" start
		;;
	*)
		echo "usage: $0 [start|stop|status|restart]"
		exit 1
		;;
esac
