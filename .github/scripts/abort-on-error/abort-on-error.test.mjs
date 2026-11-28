// Runs the tests of the check-abort-on-error script template under this repository's own test command, which
// only globs `.github/scripts/*/*.test.mjs`. The template carries its test so an adopter copies both. The
// script reads the TypeScript syntax tree: the repo-guards workflow fetches `typescript` before this runs.
import '../../script-templates/check-abort-on-error/check-abort-on-error.test.mjs';
