// Runs Stryker on the source files a pull request changes and fails if any mutant in them survives.
// A change to the tests or the test setup can weaken any file's tests, so it runs the full mutation run instead.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { unmutated } from '../stryker.config.mjs';

const base = process.argv[2];
if (!base) throw new Error('Pass the base commit or branch to compare against, for example origin/main');

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`${command} was stopped by ${result.signal}`);
  return result.status;
}

const diff = spawnSync('git', ['diff', '-z', '--relative', '--name-only', '--diff-filter=AMR', `${base}...HEAD`, '--', '.'], { encoding: 'utf8' });
if (diff.error) throw diff.error;
if (diff.status !== 0) throw new Error(`git diff ${base}...HEAD failed with status ${diff.status}: ${diff.stderr}`);
const changed = diff.stdout.split('\0').filter(Boolean);

const testSetup = changed.filter(file => !file.startsWith('src/') && !file.startsWith('scripts/') && file !== '.gitignore');
if (testSetup.length > 0) {
  console.log(`The tests or their setup changed, so every file is mutated:\n${testSetup.join('\n')}`);
  process.exit(run('npx', ['--no-install', 'stryker', 'run', 'stryker.config.mjs', '--incremental', 'false']));
}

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
const status = run('npx', ['--no-install', 'stryker', 'run', 'stryker.changed.config.mjs', ...files.flatMap(file => ['--mutate', file])]);
if (status !== 0) process.exit(status);

// Stryker passes when it finds nothing to mutate, so check that it reached every changed file.
const report = JSON.parse(readFileSync('reports/mutation/mutation.json', 'utf8'));
const missing = files.filter(file => !Object.keys(report.files).some(path => path.endsWith(file)));
if (missing.length > 0) throw new Error(`Stryker did not mutate these changed files:\n${missing.join('\n')}`);
