#!/usr/bin/env bash
# One line of a shard's memory and disk, appended every 15 s to reports/shard-N.resources.
# `procs` lists the resident set of each Stryker process. A worker in a sandbox under the directory
# this runs in is the test runner and the other worker is the checker; with no worker in a sandbox (in place, or
# before the runner moved there) neither can be told apart and each is `worker`.
set -u
proc=${PROC_ROOT:-/proc}
here=$(pwd -P)

table=$(ps -eo pid=,rss=,args= 2>/dev/null || true)
total=$(awk '{s += $2} END {printf "%d", s / 1024}' <<<"$table")

procs=''
workers=()
sandboxed=0
while read -r pid rss args; do
  case "$args" in
    *child-process-proxy-worker*)
      case "$(readlink "$proc/$pid/cwd" 2>/dev/null || true)" in
        "$here"/sandbox-* | "$here"/*/sandbox-*) workers+=("runner:$((rss / 1024))"); sandboxed=1 ;;
        *) workers+=("other:$((rss / 1024))") ;;
      esac
      ;;
    # Stryker titles its main process, which replaces the arguments `ps` shows.
    stryker) procs+="stryker:$((rss / 1024))," ;;
  esac
done <<<"$table"
other=worker
[ "$sandboxed" = 0 ] || other=checker
for worker in ${workers[@]+"${workers[@]}"}; do
  procs+="${worker/#other:/$other:},"
done

printf '%s rss_mib=%s avail_mib=%s tmp_mib=%s disk_free_gib=%s swap_used_mib=%s procs=%s\n' \
  "$(date -u +%H:%M:%S)" \
  "$total" \
  "$(awk '/^MemAvailable:/ {printf "%d", $2 / 1024}' "$proc/meminfo")" \
  "$(du -sm .stryker-tmp 2>/dev/null | cut -f1 || true)" \
  "$(df -BG --output=avail . 2>/dev/null | tail -1 | tr -dc 0-9)" \
  "$(awk '/^SwapTotal:/ {t = $2} /^SwapFree:/ {f = $2} END {printf "%d", (t - f) / 1024}' "$proc/meminfo")" \
  "${procs%,}"
