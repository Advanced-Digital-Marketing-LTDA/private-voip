// Runs Stryker on the source files a pull request changes and fails if they score under 80%.
// A change to the tests or the test setup can weaken any file's tests, so it runs the full mutation run instead.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unmutated } from '../stryker.config.mjs';
import { changedFiles, testSetupChanges } from './mutation-plan.mjs';

const base = process.argv[2];
if (!base) throw new Error('Pass the base commit or branch to compare against, for example origin/main');
if (!/^[A-Za-z0-9][\w./-]*$/.test(base)) throw new Error(`Not a branch or commit name: ${base}`);
const STRYKER = fileURLToPath(new URL('../node_modules/@stryker-mutator/core/bin/stryker.js', import.meta.url));

function stryker(args) {
  const result = spawnSync(process.execPath, [STRYKER, 'run', ...args], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`Stryker was stopped by ${result.signal}`);
  return result.status;
}

const testSetup = testSetupChanges(base, process.cwd());
if (testSetup.length > 0) {
  console.log(`The tests or their setup changed, so every file is mutated:\n${testSetup.join('\n')}`);
  process.exit(stryker(['stryker.config.mjs']));
}

const changed = changedFiles(base, process.cwd());
const sources = changed.filter(file => file.startsWith('src/'));
const isSkipped = file => unmutated.some(pattern => matchesGlob(file, pattern));
const files = sources.filter(file => file.endsWith('.ts') && !isSkipped(file));
for (const file of sources.filter(file => !files.includes(file))) {
  if (!isSkipped(file)) throw new Error(`${file} is neither TypeScript to mutate nor listed in stryker.config.mjs as left to the E2E suite`);
  console.log(`::warning file=server/${file}::Not mutation tested; the E2E suite or the container checks must cover this change`);
}
if (files.length === 0) {
  console.log('No changed TypeScript source files to mutate.');
  process.exit(0);
}
console.log(`Mutating ${files.length} changed file(s):\n${files.join('\n')}`);
const status = stryker(['stryker.changed.config.mjs', ...files.flatMap(file => ['--mutate', file])]);
if (status !== 0) process.exit(status);

// Stryker passes when it finds nothing to mutate, so check that it reached every changed file.
const report = JSON.parse(readFileSync('reports/mutation/mutation.json', 'utf8'));
const missing = files.filter(file => !Object.keys(report.files).some(path => path.endsWith(file)));
if (missing.length > 0) throw new Error(`Stryker did not mutate these changed files:\n${missing.join('\n')}`);
