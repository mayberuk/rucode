#!/usr/bin/env bash
# Shares a scratch copy of this checkout's built server on the home network. Runs until the
# forwarder's time limit, Ctrl-C, or either process ends.
#
#   scripts/lan-copy.sh [--ttl-hours N]   (default 4)
set -u

die() {
  printf 'lan-copy: %s\n' "$1" >&2
  exit "${2:-1}"
}

ttl_hours=4
while [ $# -gt 0 ]; do
  case "$1" in
    --ttl-hours)
      [ $# -ge 2 ] || die "--ttl-hours needs a value" 2
      ttl_hours="$2"
      shift 2
      ;;
    *) die "usage: scripts/lan-copy.sh [--ttl-hours N]" 2 ;;
  esac
done

root="$(cd "$(dirname "$0")/.." && pwd -P)" || die "cannot find this checkout" 2
[ -f "$root/apps/server/dist/bin.mjs" ] ||
  die "no built server in $root. Build it first: mise exec -- vp run --filter t3 build" 2

fleet="${GITTY_FLEET_LAN:-}"
if [ -z "$fleet" ]; then
  plugin="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/cache/cc-plugins/gitty"
  newest="$(for file in "$plugin"/*/scripts/fleet-lan.sh; do
    [ -f "$file" ] || continue
    directory="${file%/scripts/fleet-lan.sh}"
    printf '%s\n' "${directory##*/}"
  done | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)"
  [ -z "$newest" ] || fleet="$plugin/$newest/scripts/fleet-lan.sh"
fi
[ -f "$fleet" ] ||
  die "gitty's fleet-lan.sh was not found. Install the gitty plugin or set GITTY_FLEET_LAN." 2

# The forwarder identifies the copy by the checkout it runs from.
cd "$root" || die "cannot enter $root" 2

# An inherited T3CODE_* can point this copy at the running install or widen who reaches it, and
# VITE_DEV_SERVER_URL would serve the dev app instead of the build.
for name in $(compgen -e); do
  case "$name" in T3CODE_* | VITE_DEV_SERVER_URL) unset "$name" ;; esac
done
export T3CODE_LAN=false

home="$(mktemp -d)" || die "cannot create a scratch home"
port="$(node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')" ||
  die "cannot find a free port"

signalled=0
forwarding=0
trap 'signalled=130' INT
trap 'signalled=143' TERM

# finish <status> — stop whatever is still running. A second signal must not cut this short.
finish() {
  trap '' INT TERM
  [ "$forwarding" -eq 0 ] || bash "$fleet" stop >&2
  kill "$server" 2>/dev/null
  wait "$server" 2>/dev/null
  exit "$1"
}

abort() {
  printf 'lan-copy: %s\n' "$1" >&2
  finish 1
}

check_signal() {
  [ "$signalled" -eq 0 ] || finish "$signalled"
}

# The server prints its own loopback pairing link at startup, so its output stays off the terminal.
log="$home/server.log"
node apps/server/dist/bin.mjs serve --base-dir "$home" --host 127.0.0.1 --port "$port" --no-browser \
  >"$log" 2>&1 </dev/null &
server=$!

probe='fetch(`http://127.0.0.1:${process.argv[1]}/.well-known/t3/environment`,{signal:AbortSignal.timeout(2000)}).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))'
deadline=$(($(date +%s) + 60))
until node -e "$probe" "$port"; do
  check_signal
  kill -0 "$server" 2>/dev/null || abort "the scratch server exited before it answered; see $log"
  [ "$(date +%s)" -lt "$deadline" ] || abort "the scratch server did not answer within 60 seconds; see $log"
  sleep 0.2
done
check_signal

# The forwarder only echoes this value back and it shows in the process list, so it is not the code.
started="$(bash "$fleet" start --asked --port "$port" --ttl-hours "$ttl_hours" \
  --login-code see-pairing-link --json)"
status=$?
if [ "$status" -ne 0 ]; then
  [ -z "$started" ] || printf '%s\n' "$started" >&2
  check_signal
  # No `stop` here: a refusal can mean another copy of this checkout is running.
  finish "$status"
fi
forwarding=1
check_signal

# JSON arrives on stdin because the pairing answer holds the code, which must not show in `ps`.
json_field() {
  node -e 'const v=JSON.parse(require("node:fs").readFileSync(0,"utf8"))[process.argv[1]];if(v===undefined)process.exit(1);console.log(v)' "$1"
}

url="$(printf '%s' "$started" | json_field url)" &&
  stops_at="$(printf '%s' "$started" | json_field stopsAt)" &&
  forwarder="$(printf '%s' "$started" | json_field pid)" ||
  abort "could not read the forwarder's answer"
link="$(node apps/server/dist/bin.mjs auth pairing create --base-dir "$home" --base-url "$url" --json |
  json_field pairUrl)" || abort "could not create a pairing link"
check_signal

printf 'LAN address:  %s\nPairing link: %s\nStops at:     %s\n' "$url" "$link" "$stops_at"
printf 'Press Ctrl-C to stop sooner.\n'

while :; do
  check_signal
  kill -0 "$server" 2>/dev/null || abort "the scratch server exited; see $log"
  if ! kill -0 "$forwarder" 2>/dev/null; then
    forwarding=0
    printf 'lan-copy: the copy has stopped.\n'
    finish 0
  fi
  sleep 1
done
