// Runs the tests of the check-descriptor-read script template under this repository's own test command, which
// only globs `.github/scripts/*/*.test.mjs`. The template carries its test so an adopter copies both. The
// script reads the TypeScript syntax tree: the repo-guards workflow fetches `typescript` before this runs.
import '../../script-templates/check-descriptor-read/check-descriptor-read.test.mjs';
