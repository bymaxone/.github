#!/usr/bin/env bash
# Raises the runner's swap to at most 8 GiB before a shard runs. It logs what the runner already
# has, and it never fails the shard: when the disk cannot spare the file, or a command is refused,
# it says so and exits 0.
set -u
proc=${PROC_ROOT:-/proc}
dir=${SWAP_DIR:-/mnt}
file="$dir/mutation-swapfile"
ceiling=8192
# Left free on the disk after the file exists, for the sandbox and the reports.
reserve=10240

swapon --show || true
free -m || true

total=$(awk '/^SwapTotal:/ {printf "%d", $2 / 1024}' "$proc/meminfo" 2>/dev/null)
if [ -z "$total" ]; then
  echo "swap: none added, the existing swap could not be read."
  exit 0
fi
# Rounded up to whole GiB: a 4 GiB swapfile reports a page less than 4096 MiB.
add=$((ceiling - (total + 1023) / 1024 * 1024))
if [ "$add" -lt 1024 ]; then
  echo "swap: none added, the runner already has ${total} MiB of the ${ceiling} MiB ceiling."
  exit 0
fi
# A file already there is never written to or removed: it may be live swap.
if [ -e "$file" ] || awk -v f="$file" '$1 == f {found = 1} END {exit !found}' "$proc/swaps" 2>/dev/null; then
  echo "swap: none added, $file already exists or is in use."
  exit 0
fi
free_mib=$(df -Pm "$dir" 2>/dev/null | awk 'NR == 2 {print $4}')
case "$free_mib" in
  '' | *[!0-9]*)
    echo "swap: none added, the free space of $dir could not be read."
    exit 0
    ;;
esac
if [ "$free_mib" -lt $((add + reserve)) ]; then
  echo "swap: none added, $dir has ${free_mib} MiB free and ${add} MiB plus ${reserve} MiB of reserve are needed."
  exit 0
fi
if sudo fallocate -l "${add}M" "$file" && sudo chmod 600 "$file" && sudo mkswap "$file" && sudo swapon "$file"; then
  echo "swap: added ${add} MiB in $file, on top of ${total} MiB."
  swapon --show || true
else
  echo "swap: none added, creating $file failed."
  sudo rm -f "$file" || true
fi
exit 0
