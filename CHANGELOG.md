# Changelog

Releases before 1.25.1 are described on the [releases page](https://github.com/bymaxone/.github/releases).

## Unreleased

- Every child process the script templates start (the scripts, and the specs and tests that run them)
  has a timeout and is killed with SIGKILL when it passes it, so a hung `git` or `node` fails the
  gate with `ETIMEDOUT` and no longer holds the job. A copy changes, so each adopter recopies it.

Inputs and check names are unchanged.

## 1.25.1

- `mutation-full` shards raise the runner's swap to at most 8 GiB in total, and go on without it
  when the disk cannot spare the file.
- Each shard samples swap in use and the memory of each Stryker process, and the run summary gives
  its lowest available memory, with a warning under 1 GiB.

Inputs and check names are unchanged.
