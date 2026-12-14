# Changelog

Releases before 1.25.1 are described on the [releases page](https://github.com/bymaxone/.github/releases).

## 1.25.1

- `mutation-full` shards raise the runner's swap to at most 8 GiB in total, and go on without it
  when the disk cannot spare the file.
- Each shard samples swap in use and the memory of each Stryker process, and the run summary gives
  its lowest available memory, with a warning under 1 GiB.

Inputs and check names are unchanged.
