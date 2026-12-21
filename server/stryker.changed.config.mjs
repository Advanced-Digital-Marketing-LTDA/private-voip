import base from './stryker.config.mjs';

/** Pull request run: only the changed files, held to the same 80% as the full run. The JSON report lets scripts/mutate-changed.mjs check that each changed file was reached. */
export default {
  ...base,
  incremental: false,
  reporters: [...base.reporters, 'json'],
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
};
