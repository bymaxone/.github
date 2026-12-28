// Runs the tests of the mutate-const-tables script template under this repository's own test command, which
// only globs `.github/scripts/*/*.test.mjs`. The template carries its test so an adopter copies both. The test
// stands a fixture library up in a scratch directory and needs `typescript`, which the repo-guards workflow fetches.
import '../../script-templates/mutate-const-tables/mutate-const-tables.test.mjs';
