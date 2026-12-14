import assert from "node:assert/strict";

/** Database URLs for the tests; see .github/workflows/infra.yml. */
export function env(name: string): string {
  const value = process.env[name];
  assert.ok(value, `${name} must be set to run the database tests`);
  return value;
}
