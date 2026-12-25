#!/bin/sh
# Stand-in for dp in tests. With FAKE_DP_DIR set it logs each call's arguments, tab-joined, to
# calls.log, and replays scripted outcomes <n>.out, <n>.err and <n>.code while next names one.
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)

if [ -n "${FAKE_DP_DIR:-}" ]; then
  tab=$(printf '\t')
  line=""
  sep=""
  for arg in "$@"; do
    line="$line$sep$arg"
    sep=$tab
  done
  printf '%s\n' "$line" >>"$FAKE_DP_DIR/calls.log"

  if [ -f "$FAKE_DP_DIR/next" ]; then
    n=$(cat "$FAKE_DP_DIR/next")
    case "$n" in
      '' | *[!0-9]*) ;;
      *)
        if [ -f "$FAKE_DP_DIR/$n.out" ]; then
          cat "$FAKE_DP_DIR/$n.out"
          if [ -f "$FAKE_DP_DIR/$n.err" ]; then cat "$FAKE_DP_DIR/$n.err" >&2; fi
          code=0
          if [ -f "$FAKE_DP_DIR/$n.code" ]; then code=$(cat "$FAKE_DP_DIR/$n.code"); fi
          printf '%s\n' "$((n + 1))" >"$FAKE_DP_DIR/next"
          exit "$code"
        fi
        ;;
    esac
  fi
fi

# Unscripted close flow outcomes, with dp's real exit codes: FAKE_DP_INITIATIVE (open, closed or
# missing) and FAKE_DP_CLOSE (success, consult_missing or design_sweep_open).
case "$1 $2" in
  "initiative close")
    case "${FAKE_DP_CLOSE:-}" in
      success) printf 'Initiative %s closed.\n' "$3" ;;
      consult_missing)
        printf 'dp: no consult covers HEAD of the checkout; run a consult or pass --consult-skip\nERROR_CODE=consult_missing\n' >&2
        exit 7
        ;;
      design_sweep_open)
        printf 'dp: design sweep for %s is still open\nERROR_CODE=design_sweep_open\n' "$3" >&2
        exit 4
        ;;
      *)
        printf 'dp: unknown command: %s\nERROR_CODE=usage\n' "$*" >&2
        exit 2
        ;;
    esac
    ;;
  "initiative show")
    case "${FAKE_DP_INITIATIVE:-open}" in
      missing)
        printf 'dp: initiative %s does not exist\nERROR_CODE=not_found\n' "$3" >&2
        exit 2
        ;;
      closed) closed=true ;;
      *) closed=false ;;
    esac
    printf '{"initiative":{"slug":"%s","title":null,"repos":null},"parts":null,"waves":null,"closed":%s}\n' "$3" "$closed"
    ;;
  catalog*) printf '%s\n' '{"version":"0.81.0","nouns":[]}' ;;
  *)
    printf 'dp: unknown command: %s\nERROR_CODE=usage\n' "$*" >&2
    exit 2
    ;;
esac
