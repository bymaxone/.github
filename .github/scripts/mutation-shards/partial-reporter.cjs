'use strict';
// A Stryker reporter that appends one JSON line per tested mutant to the file named by
// BYMAX_PARTIAL_FILE. Layer: CI tooling for mutation-full.yml; loaded by Stryker from the shard config.
//
// Stryker writes its incremental file only when a run ends, so a shard that is stopped has nothing
// on disk but the log. This file is what a stopped shard leaves of the work it measured.
//
// It observes and never decides: every failure here is swallowed after one warning, so the status
// of a mutant, the score and the exit code are the same with this reporter as without it.
const { appendFileSync } = require('node:fs');

// `@stryker-mutator/api` is the caller's dependency, not ours, and this file lives outside the
// checkout: it is found from the caller's own installed core, as Stryker itself would.
const core = require.resolve('@stryker-mutator/core', { paths: [process.cwd()] });
const { declareClassPlugin, PluginKind } = require(require.resolve('@stryker-mutator/api/plugin', { paths: [core] }));

class PartialReporter {
  constructor() {
    this.file = process.env.BYMAX_PARTIAL_FILE;
    this.broken = !this.file;
  }

  onMutationTestingPlanReady(event) {
    this.write({ planned: event.mutantPlans.length });
  }

  write(entry) {
    if (this.broken) return;
    try {
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`);
    } catch (error) {
      this.broken = true;
      process.stderr.write(`bymax partial reporter: stopped writing ${this.file}: ${error.message}\n`);
    }
  }

  onMutantTested(result) {
    const { id, status, mutatorName, replacement, location, fileName, duration } = result;
    this.write({ id, status, mutatorName, replacement, location, fileName, duration });
  }
}
PartialReporter.inject = [];

module.exports.strykerPlugins = [declareClassPlugin(PluginKind.Reporter, 'bymaxPartial', PartialReporter)];
