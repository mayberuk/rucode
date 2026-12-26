#!/bin/sh
# Stand-in for `dp question` and `dp decision answer`. Logs each call's arguments, tab-joined, to
# calls.log in FAKE_DP_DIR and replays the out, err and code files there, or those in its folder
# named after the verb, such as answer. Like dp, it refuses a person's answer that has neither a
# chat message nor an operator, and a chat message for any id listed in the file `guarded`.
dir=${FAKE_DP_DIR:?}
tab=$(printf '\t')
line=""
sep=""
for arg in "$@"; do
  line="$line$sep$arg"
  sep=$tab
done
printf '%s\n' "$line" >>"$dir/calls.log"

case "$1 $2" in
  "question list" | "question show" | "question answer" | "question not-needed" | "question undo" | "decision answer") ;;
  *)
    printf 'fake dp: unexpected command: %s\n' "$*" >&2
    exit 64
    ;;
esac
if [ "$2" = answer ]; then
  case "$line" in
    *"$tab--operator="*) ;;
    *"$tab--from-turn$tab"*)
      if [ -f "$dir/guarded" ] && grep -Fxq -e "$3" "$dir/guarded"; then
        printf 'a chat message cannot answer question %s with %s\nERROR_CODE=arg_error\n' "$3" "$4" >&2
        exit 2
      fi
      ;;
    *)
      printf -- '--actor person refused: stdin is not a terminal\nERROR_CODE=actor_unbound\n' >&2
      exit 4
      ;;
  esac
fi
if [ -d "$dir/$2" ]; then dir=$dir/$2; fi
if [ ! -f "$dir/out" ]; then
  printf 'fake dp: no scripted outcome for: %s\n' "$*" >&2
  exit 64
fi

cat "$dir/out"
if [ -f "$dir/err" ]; then cat "$dir/err" >&2; fi
code=0
if [ -f "$dir/code" ]; then code=$(cat "$dir/code"); fi
exit "$code"
