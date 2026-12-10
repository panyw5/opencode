/**
 * `opencode-remote`: a POSIX sh supervisor that OpenCode Desktop installs on an
 * SSH host at ~/.opencode-desktop/bin/opencode-remote.
 *
 * It installs the OpenCode build matching the desktop version, keeps one
 * `opencode serve` running per user (bound to 127.0.0.1, password protected)
 * that survives SSH disconnects, and stops it after a period with no client
 * and no busy session. Desktop talks to it with one command per SSH call and
 * reads a single `OPENCODE_REMOTE {json}` line from stdout.
 *
 * Kept as String.raw: the script must never contain the two-character
 * sequence dollar-brace or backticks (template interpolation).
 */
export const REMOTE_DAEMON_VERSION = 1

export const REMOTE_DAEMON_MARKER = "OPENCODE_REMOTE"

export const REMOTE_DAEMON_SCRIPT = String.raw`#!/bin/sh
# opencode-remote — installed and driven by OpenCode Desktop. Safe to delete;
# Desktop reinstalls it on the next connection.
DAEMON_VERSION=1
ROOT="$OPENCODE_REMOTE_ROOT"
[ -n "$ROOT" ] || ROOT="$HOME/.opencode-desktop"
RUN="$ROOT/run"
STATE="$RUN/state"
LOGS="$ROOT/logs"
umask 077

emit() { printf 'OPENCODE_REMOTE %s\n' "$1"; }
log() { printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$*" >>"$LOGS/daemon.log" 2>/dev/null; }
json_str() { printf '"%s"' "$(printf '%s' "$1" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g')"; }
fail() { log "fail: $1"; emit "{\"status\":\"error\",\"message\":$(json_str "$1")}"; exit 0; }

setup() {
  mkdir -p "$ROOT/bin" "$ROOT/versions" "$RUN" "$LOGS" || fail "cannot create $ROOT"
  chmod 700 "$ROOT" 2>/dev/null
}

lock() {
  tries=0
  while ! mkdir "$RUN/lock" 2>/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -gt 60 ]; then
      # A crashed ensure leaves the lock behind; take it over after 60s.
      log "lock: stale, taking over"
      rm -rf "$RUN/lock"
      tries=0
      continue
    fi
    sleep 1
  done
  trap 'rm -rf "$RUN/lock"' EXIT INT TERM HUP
}

sha256() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 | cut -c1-64
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -c1-64
  else cksum | tr -d ' '
  fi
}

platform() {
  os=$(uname -s)
  arch=$(uname -m)
  case "$os" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "unsupported OS: $os" ;;
  esac
  case "$arch" in
    x86_64 | amd64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *) fail "unsupported CPU: $arch" ;;
  esac
  suffix=""
  if [ "$arch" = x64 ]; then
    if [ "$os" = darwin ]; then
      sysctl -n machdep.cpu.leaf7_features 2>/dev/null | grep -qi avx2 || suffix="-baseline"
    else
      grep -qi avx2 /proc/cpuinfo 2>/dev/null || suffix="-baseline"
    fi
  fi
  if [ "$os" = linux ] && { ldd --version 2>&1 | grep -qi musl || [ -f /etc/alpine-release ]; }; then
    suffix="$suffix-musl"
  fi
  ASSET="opencode-$os-$arch$suffix"
  EXT=zip
  [ "$os" = linux ] && EXT=tar.gz
}

fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 2 --connect-timeout 15 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else return 1
  fi
}

# Verify a candidate binary actually runs here, then move it into place.
place() {
  chmod 755 "$1" || return 1
  "$1" --version >/dev/null 2>&1 || return 1
  mkdir -p "$ROOT/versions/$VERSION" && mv -f "$1" "$BIN"
}

download() {
  url="https://github.com/$REPO/releases/download/v$VERSION/$ASSET.$EXT"
  tmp="$ROOT/versions/.download.$$"
  rm -rf "$tmp" && mkdir -p "$tmp" || return 1
  log "download $url"
  if ! fetch "$url" "$tmp/archive"; then rm -rf "$tmp"; return 1; fi
  if fetch "$url.sha256" "$tmp/archive.sha256"; then
    want=$(cut -c1-64 <"$tmp/archive.sha256")
    got=$(sha256 <"$tmp/archive")
    if [ "$want" != "$got" ]; then log "checksum mismatch want=$want got=$got"; rm -rf "$tmp"; return 1; fi
  fi
  if [ "$EXT" = zip ]; then
    if command -v unzip >/dev/null 2>&1; then unzip -q -o "$tmp/archive" -d "$tmp/x" || { rm -rf "$tmp"; return 1; }
    else ditto -x -k "$tmp/archive" "$tmp/x" || { rm -rf "$tmp"; return 1; }
    fi
  else
    mkdir -p "$tmp/x" && tar -xzf "$tmp/archive" -C "$tmp/x" || { rm -rf "$tmp"; return 1; }
  fi
  found="$tmp/x/opencode"
  [ -f "$found" ] || found="$tmp/x/bin/opencode"
  place "$found"
  status=$?
  rm -rf "$tmp"
  return $status
}

# Keep the requested version plus the newest other one.
prune() {
  ls -1t "$ROOT/versions" 2>/dev/null | grep -v '^\.' | grep -vx "$VERSION" | tail -n +2 | while read -r old; do
    log "prune version $old"
    rm -rf "$ROOT/versions/$old"
  done
}

read_state() {
  PID=""; PORT=""; RUNNING_VERSION=""; PASSWORD=""; SECRETS=""; SERVE_LOG=""; WATCH_PID=""
  [ -f "$STATE" ] && . "$STATE"
}

alive() {
  [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null || return 1
  curl -fsS --max-time 5 -u "opencode:$PASSWORD" "http://127.0.0.1:$PORT/global/health" >/dev/null 2>&1
}

stop_pid() {
  [ -n "$1" ] || return 0
  kill "$1" 2>/dev/null || return 0
  n=0
  while kill -0 "$1" 2>/dev/null && [ "$n" -lt 50 ]; do sleep 0.1; n=$((n + 1)); done
  kill -9 "$1" 2>/dev/null
  return 0
}

start_serve() {
  PASSWORD=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  ls -1t "$LOGS"/serve-*.log 2>/dev/null | tail -n +6 | while read -r old; do rm -f "$old"; done
  # Unique per start: two starts within one second must not share a log, or
  # the port of the previous (dead) serve would be read back.
  SERVE_LOG="$LOGS/serve-$(date +%Y%m%d-%H%M%S)-$$.log"
  : >"$SERVE_LOG"
  (
    export OPENCODE_SERVER_USERNAME=opencode
    export OPENCODE_SERVER_PASSWORD="$PASSWORD"
    export OPENCODE_CLIENT=desktop
    [ -n "$AUTH" ] && export OPENCODE_AUTH_CONTENT="$AUTH"
    [ -n "$CONFIG" ] && export OPENCODE_CONFIG_CONTENT="$CONFIG"
    # nohup: survive the SSH session that started us.
    exec nohup "$BIN" --print-logs --log-level INFO serve --hostname 127.0.0.1 --port 0
  ) >>"$SERVE_LOG" 2>&1 </dev/null &
  PID=$!
  log "serve started pid=$PID version=$VERSION log=$SERVE_LOG"
  PORT=""
  n=0
  while [ "$n" -lt 600 ]; do
    kill -0 "$PID" 2>/dev/null || fail "opencode exited during startup: $(tail -n 5 "$SERVE_LOG" 2>/dev/null)"
    PORT=$(sed -n 's#.*listening on http://127\.0\.0\.1:\([0-9][0-9]*\).*#\1#p' "$SERVE_LOG" 2>/dev/null | tail -n 1)
    if [ -n "$PORT" ] && curl -fsS --max-time 2 -u "opencode:$PASSWORD" "http://127.0.0.1:$PORT/global/health" >/dev/null 2>&1; then
      break
    fi
    sleep 0.1
    n=$((n + 1))
  done
  [ -n "$PORT" ] || { stop_pid "$PID"; fail "opencode did not report a port: $(tail -n 5 "$SERVE_LOG" 2>/dev/null)"; }
  RUNNING_VERSION="$VERSION"
  nohup sh "$SELF" watch "$PID" "$IDLE_HOURS" >/dev/null 2>&1 </dev/null &
  WATCH_PID=$!
  printf 'PID=%s\nPORT=%s\nRUNNING_VERSION=%s\nPASSWORD=%s\nSECRETS=%s\nSERVE_LOG=%s\nWATCH_PID=%s\n' "$PID" "$PORT" "$VERSION" "$PASSWORD" "$WANT_SECRETS" "$SERVE_LOG" "$WATCH_PID" >"$STATE.tmp" && mv -f "$STATE.tmp" "$STATE"
}

cmd_ensure() {
  VERSION=""; REPO="panyw5/opencode"; IDLE_HOURS=24
  while [ $# -gt 0 ]; do
    case "$1" in
      --version) VERSION="$2"; shift 2 ;;
      --repo) REPO="$2"; shift 2 ;;
      --idle-hours) IDLE_HOURS="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  [ -n "$VERSION" ] || fail "missing --version"
  # Secrets arrive on stdin (never argv): line 1 auth JSON, line 2 config JSON.
  IFS= read -r AUTH
  IFS= read -r CONFIG
  WANT_SECRETS=$(printf '%s\n%s\n' "$AUTH" "$CONFIG" | sha256 | cut -c1-16)
  setup
  lock
  platform
  BIN="$ROOT/versions/$VERSION/opencode"
  if [ ! -x "$BIN" ]; then
    download || { emit "{\"status\":\"need-binary\",\"asset\":\"$ASSET\",\"ext\":\"$EXT\"}"; exit 0; }
    prune
  fi
  read_state
  started=false
  if alive && [ "$RUNNING_VERSION" = "$VERSION" ]; then
    log "reuse pid=$PID port=$PORT"
  else
    [ -n "$PID" ] && log "replace pid=$PID version=$RUNNING_VERSION"
    [ -n "$WATCH_PID" ] && kill "$WATCH_PID" 2>/dev/null
    stop_pid "$PID"
    start_serve
    SECRETS="$WANT_SECRETS"
    started=true
  fi
  stale=false
  [ "$SECRETS" != "$WANT_SECRETS" ] && stale=true
  emit "{\"status\":\"ready\",\"port\":$PORT,\"password\":\"$PASSWORD\",\"version\":$(json_str "$RUNNING_VERSION"),\"pid\":$PID,\"started\":$started,\"secretsStale\":$stale,\"asset\":\"$ASSET\",\"daemon\":$DAEMON_VERSION}"
}

cmd_install() {
  VERSION=""; FROM=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --version) VERSION="$2"; shift 2 ;;
      --from) FROM="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  [ -n "$VERSION" ] && [ -f "$FROM" ] || fail "install needs --version and --from"
  setup
  lock
  BIN="$ROOT/versions/$VERSION/opencode"
  place "$FROM" || { rm -f "$FROM"; fail "uploaded binary does not run on this host"; }
  prune
  log "installed $VERSION from upload"
  emit "{\"status\":\"installed\",\"version\":$(json_str "$VERSION")}"
}

cmd_stop() {
  setup
  lock
  read_state
  log "stop pid=$PID"
  [ -n "$WATCH_PID" ] && kill "$WATCH_PID" 2>/dev/null
  stop_pid "$PID"
  rm -f "$STATE"
  emit '{"status":"stopped"}'
}

cmd_status() {
  setup
  read_state
  running=false
  alive && running=true
  versions=$(ls -1 "$ROOT/versions" 2>/dev/null | grep -v '^\.' | sed 's/.*/"&"/' | paste -sd, -)
  emit "{\"status\":\"status\",\"running\":$running,\"version\":$(json_str "$RUNNING_VERSION"),\"pid\":\"$PID\",\"installed\":[$versions],\"daemon\":$DAEMON_VERSION}"
}

# Idle watchdog: exits with serve; stops serve after IDLE hours with no TCP
# client on its port and no busy session.
cmd_watch() {
  WPID="$1"; HOURS="$2"
  [ -n "$WPID" ] || exit 0
  INTERVAL="$OPENCODE_REMOTE_WATCH_INTERVAL"
  [ -n "$INTERVAL" ] || INTERVAL=300
  LIMIT=$(awk "BEGIN { printf \"%d\", $HOURS * 3600 }")
  last=$(date +%s)
  log "watch pid=$WPID idle-hours=$HOURS"
  while kill -0 "$WPID" 2>/dev/null; do
    sleep "$INTERVAL"
    read_state
    [ "$PID" = "$WPID" ] || exit 0
    active=0
    # Work in progress writes INFO logs; /session/status only covers one directory.
    if [ -n "$SERVE_LOG" ] && [ -n "$(find "$SERVE_LOG" -mmin -$((INTERVAL / 60 + 1)) 2>/dev/null)" ]; then
      active=1
    elif curl -fsS --max-time 5 -u "opencode:$PASSWORD" "http://127.0.0.1:$PORT/session/status" 2>/dev/null | grep -q '"type":"\(busy\|retry\)"'; then
      active=1
    elif command -v lsof >/dev/null 2>&1; then
      [ -n "$(lsof -nP -iTCP:"$PORT" -sTCP:ESTABLISHED 2>/dev/null | tail -n +2)" ] && active=1
    elif command -v ss >/dev/null 2>&1; then
      [ -n "$(ss -Htn state established "( sport = :$PORT )" 2>/dev/null)" ] && active=1
    else
      active=1
    fi
    now=$(date +%s)
    [ "$active" = 1 ] && last=$now
    if [ $((now - last)) -ge "$LIMIT" ]; then
      log "idle for $((now - last))s; stopping pid=$WPID"
      stop_pid "$WPID"
      read_state
      [ "$PID" = "$WPID" ] && rm -f "$STATE"
      exit 0
    fi
  done
}

SELF="$0"
case "$1" in
  version) echo "$DAEMON_VERSION" ;;
  ensure) shift; cmd_ensure "$@" ;;
  install) shift; cmd_install "$@" ;;
  stop) shift; cmd_stop "$@" ;;
  status) shift; cmd_status "$@" ;;
  watch) shift; cmd_watch "$@" ;;
  *) echo "usage: opencode-remote version|ensure|install|stop|status" >&2; exit 2 ;;
esac
`
