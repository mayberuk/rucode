#!/bin/sh
# Runs one airspace shard command. airspace starts shards with an empty environment, so this
# restores HOME and the toolchain PATH, and gives the command a short TMPDIR: airspace's own
# per-shard TMPDIR is about 95 characters under ~/.local/state, which overflows the 107-byte
# Unix socket path limit and trips tests that skip hidden directories.
# Not exec'd: the EXIT trap has to outlive the command to remove the TMPDIR.
#
# usage: shard.sh [--no-vp] [--homebrew-first] command [args...]
# --no-vp skips the check that vp resolves, for commands that never run it (cargo, python3).
# --homebrew-first puts Homebrew ahead of /usr/bin, for the dbus-daemon the kde-snap-shot
# transport tests spawn: this host's /usr/bin/dbus-daemon needs a newer libdbus than /lib64 has.
# $HOME/.cargo/bin still leads, so cargo comes from rustup and never from Homebrew.

homebrew_first=
need_vp=1
while :; do
  case "$1" in
    --homebrew-first) homebrew_first=1 ;;
    --no-vp) need_vp= ;;
    *) break ;;
  esac
  shift
done

[ -n "$HOME" ] || HOME=$(getent passwd "$(id -u)" | cut -d: -f6)
repo=$(cd "$(dirname "$0")/../.." && pwd) || exit 1

path="$repo/node_modules/.bin:${PATH:+$PATH:}"
for dir in "$HOME/.local/bin" "$HOME/.cargo/bin" /home/linuxbrew/.linuxbrew/bin /usr/bin /bin; do
  case ":$path" in *":$dir:"*) continue ;; esac
  [ -d "$dir" ] && path="$path$dir:"
done
path=${path%:}
if [ -n "$homebrew_first" ]; then
  path="$HOME/.cargo/bin:/home/linuxbrew/.linuxbrew/bin:$path"
fi
PATH=$path
export HOME PATH

if [ -n "$need_vp" ] && ! command -v vp >/dev/null 2>&1; then
  echo "airspace: vp not found in $repo/node_modules/.bin; run vp i in the checkout" >&2
  exit 127
fi

if [ -n "$need_vp" ] && command -v mise >/dev/null 2>&1; then
  want=$(sed -n '/"engines"/,/}/p' "$repo/package.json" | grep '"node"' | sed -n '1s/[^0-9]*\([0-9][0-9]*\).*/\1/p')
  if [ -n "$want" ]; then
    have=$(mise exec -- node -p process.versions.node 2>/dev/null)
    if [ "${have%%.*}" != "$want" ]; then
      echo "airspace: node $have, package.json wants $want (mise.local.toml missing?)" >&2
      exit 127
    fi
  fi
fi

d=$(mktemp -d /tmp/as.XXXXXX) || exit 1
trap 'rm -r "$d"' EXIT
trap 'exit 143' HUP INT TERM
TMPDIR=$d
export TMPDIR

"$@"
exit $?
