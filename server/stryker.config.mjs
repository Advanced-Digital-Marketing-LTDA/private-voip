/** Source files Stryker does not mutate: the page scripts and markup that run in the browser (the E2E suite covers them), and the entry points that only wire modules together (the container checks in CI run them). */
export const unmutated = ['src/*Client.ts', 'src/pages.ts', 'src/main.ts', 'src/bin/**'];

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  ignoreStatic: true,
  vitest: { configFile: 'vitest.config.ts' },
  // The tests share one real Postgres database, so mutants run one at a time.
  concurrency: 1,
  mutate: ['src/**/*.ts', ...unmutated.map(pattern => `!${pattern}`)],
  reporters: ['clear-text', 'progress', 'html'],
  htmlReporter: { fileName: 'reports/mutation/index.html' },
  thresholds: { high: 90, low: 80, break: 80 },
  incremental: true,
  incrementalFile: 'reports/stryker-incremental.json',
  tempDirName: '.stryker-tmp',
  cleanTempDir: 'always'
};
