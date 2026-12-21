// What a pull request changed, as scripts/mutate-changed.mjs needs it. Kept apart so the tests can run it on a scratch repository.
import { spawnSync } from 'node:child_process';

// An absolute path, so nothing earlier on PATH stands in for git.
const GIT = '/usr/bin/git';

function diff(base, cwd, filter) {
  const result = spawnSync(GIT, ['diff', '-z', '--relative', '--name-only', `--diff-filter=${filter}`, `${base}...HEAD`, '--', '.'], { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git diff ${base}...HEAD failed with status ${result.status}: ${result.stderr}`);
  return result.stdout.split('\0').filter(Boolean);
}

/** Files under cwd added, changed or renamed since base: the only ones that can be mutated. */
export const changedFiles = (base, cwd) => diff(base, cwd, 'AMR');

/** Test and setup files added, changed, renamed or deleted since base. Any one can weaken the tests of every file. */
export function testSetupChanges(base, cwd) {
  return diff(base, cwd, 'AMRD').filter(file => !file.startsWith('src/') && !file.startsWith('scripts/') && file !== '.gitignore');
}
