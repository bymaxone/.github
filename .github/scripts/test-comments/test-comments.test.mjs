// Runs the tests of the check-test-comments script template under this repository's own test command, which
// only globs `.github/scripts/*/*.test.mjs`. The template carries its test so an adopter copies both. The
// script reads the TypeScript syntax tree: the repo-guards workflow fetches `typescript` before this runs.
import '../../script-templates/check-test-comments/check-test-comments.test.mjs';
