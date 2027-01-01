# Observability

## Local traces and event-loop stalls

Choose the server's state directory first. Local traces are always on. Stdout is ephemeral
except for SSH launches (`~/.t3/ssh-launch/<state>/server.log`).

| Server                      | State directory                        |
| --------------------------- | -------------------------------------- |
| Linked worktree             | `$PWD/.t3/userdata` from the repo root |
| Plain dev                   | `$HOME/.t3/dev`                        |
| Production or explicit home | `<home>/userdata`                      |

To summarize a linked worktree offline, even if the server is stalled, run

```sh
T3CODE_TRACE_FILE="$PWD/.t3/userdata/logs/server.trace.ndjson" t3 trace summary --since 30m --limit 40
```

- Stalls over two seconds produce `server.eventLoop.stall` spans and `event-loop-stalls.ndjson`
  beside the trace. For SQLite, check `db.connection` and subtract `db.lock_wait_ms` (queue time).
- MCP answers above 12,000 characters of text add one line to `large-tool-answers.ndjson` beside the
  trace. Each line holds the ISO timestamp, tool name and character count. Answer contents are never kept.

  ```sh
  jq -s 'group_by(.tool) | map({tool: .[0].tool, answers: length, largest: (map(.characters) | max)}) | sort_by(-.answers)' large-tool-answers.ndjson
  ```

- At Info or above with timing enabled, local traces and Diagnostics sample about 1/256 of
  successful, event-free routine spans under 10 ms. This biases counts and averages for SQLite,
  routine workflow spans and `routineSpan` operations. Use `T3CODE_TRACE_MIN_LEVEL=Debug` for full
  traces. OTLP is unaffected.
- Metrics stay in-process without export. Active-span logs become span events unless
  `T3CODE_OTLP_LOGS_URL` exports them directly.

## Local OTLP stack (Grafana LGTM)

```sh
docker run --name lgtm -p 3000:3000 -p 4317:4317 -p 4318:4318 --rm -ti grafana/otel-lgtm
```

Open `http://localhost:3000` (`admin`/`admin`), export OTLP URLs in the shell, and restart the server from that same shell (packaged desktop apps launched from Finder/Dock/Start Menu do not inherit shell env vars):

```sh
export T3CODE_OTLP_TRACES_URL=http://localhost:4318/v1/traces
export T3CODE_OTLP_METRICS_URL=http://localhost:4318/v1/metrics
export T3CODE_OTLP_LOGS_URL=http://localhost:4318/v1/logs
export OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=development
vp run dev
```

To test export from the packaged macOS app, launch its executable from the same shell after setting
the variables above.

```sh
"/Applications/RuCode (Beta).app/Contents/MacOS/RuCode (Beta)"
```

[Endpoint precedence](../user/telemetry.md#export-diagnostics-to-your-own-opentelemetry-receiver)
matters when mixing exporters. RuCode (`T3CODE_*`) URLs take priority and use RuCode headers. Standard endpoints
use OTEL headers. Distinguish installs with `OTEL_RESOURCE_ATTRIBUTES`. Service names are fixed.
`T3CODE_OTEL_SDK_DISABLED=true` stops server and desktop exports while local traces continue.

## Heap snapshots

On macOS or Linux, choose the state directory above. For a linked worktree, verify the process
before sending anything. Never signal Electron or the launcher.

```sh
state="$PWD/.t3/userdata"
pid="$(jq -er '.pid' "$state/server-runtime.json")" && ps -p "$pid" -o command=
```

Only after confirming the target server, run `kill -USR2 "$pid"` **once**. This can pause it for
over a minute and needs roughly one heap's worth of free RAM. Avoid swapping hosts.

Open `$state/logs/server-<pid>-<timestamp>.heapsnapshot` in Chrome DevTools Memory. It contains
tokens, secrets and thread content. Never share publicly. Delete it when finished.

## What Chief would not have to ask

Set `state` to the server's state folder above. The database is `statev2.sqlite` in that folder.
Use `-readonly` for both queries. Use the counts in this order.

Count the questions from the seven-day trial of #246 by what answering sets off. The cutoff
uses the same `T`-separated timestamp format as `created_at`.

```sh
sqlite3 -readonly "$state/statev2.sqlite" <<'SQL'
SELECT coalesce(json_extract(body_json,'$.touches'),'not marked') AS touches, count(*) AS asked, count(*) FILTER (WHERE json_extract(body_json,'$.answer.by')='person') AS answered
FROM coordinator_records WHERE kind='chief-card' AND created_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now','-7 days') GROUP BY 1;
SQL
```

From the first query, add up `answered` for questions whose `touches` is empty, only `money`, or
only `new-work`. If the seven-day trial has fewer than five, stop here and remove the standing
permission lookup. Never count `message` or `looks`. The standing list allows no posts in the
person's name and covers no changes to looks.

Count the questions that name an action, grouped by kind of action.

```sh
sqlite3 -readonly "$state/statev2.sqlite" <<'SQL'
SELECT json_extract(body_json,'$.goAhead.request.action') AS kind, count(*) AS asked, count(*) FILTER (WHERE json_extract(body_json,'$.goAhead.allowed')=1) AS allowed,
count(*) FILTER (WHERE json_extract(body_json,'$.goAhead.allowed')=1 AND json_extract(body_json,'$.answer.by')='person') AS answered,
count(*) FILTER (WHERE json_extract(body_json,'$.goAhead.allowed')=1 AND json_extract(body_json,'$.answer.by')='person' AND json_extract(body_json,'$.answer.optionKey') IS json_extract(body_json,'$.goAhead.optionKey')) AS agreed
FROM coordinator_records WHERE kind='chief-card' AND json_extract(body_json,'$.goAhead') IS NOT NULL GROUP BY 1;
SQL
```

From the second query, a kind qualifies when `answered` is at least five and `agreed` equals
`answered`. One different answer keeps that kind off. Agreement means the person chose the option
that would let the standing permission apply. Irreversible actions and actions whose permission
could not be read count as disallowed.

Chief still asks every question today. A small follow-up would let Chief go ahead on its own for
a kind that qualifies. The second query starts counting with this release, so the earliest decision
is about a week after installation.

## What the merging watcher would have done

RuCode writes down, for each green pull request the standing permissions allow merging, whether a
merging watcher would have merged it. Set `state` as above, then compare that with what GitHub says
was merged since the first record. This needs `sqlite3`, `jq` and `gh`.

```sh
(
set -eu
paper=$(sqlite3 -readonly -json "$state/statev2.sqlite" <<'SQL'
SELECT json_extract(body_json,'$.repository') AS repository, json_extract(body_json,'$.number') AS number,
  json_extract(body_json,'$.commit') AS head, json_extract(body_json,'$.verdict') AS verdict,
  json_extract(body_json,'$.why') AS why, created_at AS seen
FROM coordinator_records WHERE kind='merge-paper';
SQL
)
if [ -z "$paper" ]; then echo 'No paper records yet.'; exit; fi
since=$(printf '%s' "$paper" | jq -r 'map(.seen) | min[0:10]')
# The paper log goes on stdin, ahead of the merges: as one argument it outgrows the system's limit.
{
printf '%s\n' "$paper"
printf '%s' "$paper" | jq -r 'map(.repository) | unique[]' |
while read -r repository; do
  # A search in a repository `gh` cannot see answers with an empty list, not an error.
  if gh repo view "$repository" --json name </dev/null >/dev/null &&
    merges=$(gh pr list -R "$repository" --state merged --search "merged:>=$since" --limit 1000 \
      --json number,headRefOid,mergedAt </dev/null); then
    printf '%s' "$merges" | jq -c --arg repository "$repository" \
      '{$repository, merges: ., problem: (if length < 1000 then null else "only 1000 merges were read" end)}'
  else
    jq -cn --arg repository "$repository" '{$repository, merges: [], problem: "its merges could not be read"}'
  fi
done
} |
jq -rs '
  def key: "\(.repository)#\(.number)@\(.head)";
  .[0] as $paper | .[1:]
  | map(select(.problem)) as $partial
  | [.[] | .repository as $repository | .merges[] | {$repository, number, head: .headRefOid}] as $merged
  | ($paper | map({(key): .}) | add) as $written
  | [$merged[] | . + ($written[key] as $record
      | if $record == null then {outcome: "not on paper"}
        elif $record.verdict == "would-merge" then {outcome: "agree"}
        else {outcome: "only agents", why: $record.why} end)]
    + [$paper[] | select(.verdict == "would-merge"
        and (key | IN($merged[] | key) | not)
        and (.repository | IN($partial[].repository) | not))
        | . + {outcome: "only paper", why: null}]
  | . as $rows
  | def count($outcome): [$rows[] | select(.outcome == $outcome)] | length;
    ($rows[] | [.outcome, "\(.repository)#\(.number)", .head[0:12], .why // empty] | join("  ")),
    ($partial[] | "\(.repository): \(.problem)."),
    (if $partial == [] then "" else "INCOMPLETE: " end)
      + "agree \(count("agree")), only agents \(count("only agents")), "
      + "not on paper \(count("not on paper")), only paper \(count("only paper")), "
      + "merges read \($merged | length)"
'
)
```

`not on paper` also holds pull requests that no overseen chat had or that nobody watched. A
repository with no paper record at all is not asked.
