import assert from "node:assert/strict";
import { afterAll, beforeAll, describe, test } from "vitest";
import pg from "pg";
import { findUnsafeDatabaseUser } from "../src/dbSafety.js";

// These tests run against real Postgres servers (see .github/workflows/infra.yml):
//   TEST_ADMIN_URL        superuser on a password-only server where deploy/postgres/10-roles.sh ran
//   TEST_APP_URL          voip_app on that server
//   TEST_OWNER_URL        voip_owner on that server
//   TEST_TRUST_ADMIN_URL  superuser on a second server that trusts every connection
function env(name: string): string {
  const value = process.env[name];
  assert.ok(value, `${name} must be set to run the database tests`);
  return value;
}

const adminUrl = env("TEST_ADMIN_URL");
const appUrl = env("TEST_APP_URL");
const ownerUrl = env("TEST_OWNER_URL");
const trustAdminUrl = env("TEST_TRUST_ADMIN_URL");

function withUser(url: string, user: string, password: string): string {
  const u = new URL(url);
  u.username = user;
  u.password = password;
  return u.toString();
}

async function run(url: string, sql: string): Promise<pg.QueryResult> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}

describe("startup check on the app's database user", () => {
  beforeAll(async () => {
    await run(ownerUrl, "create table if not exists app.t_messages (id bigserial primary key, body text not null)");
    await run(adminUrl, "drop role if exists t_owner_member; drop role if exists t_owner");
  });

  afterAll(async () => {
    await run(ownerUrl, "drop table if exists app.t_messages");
    await run(adminUrl, "drop owned by t_owner_member; drop role if exists t_owner_member");
    await run(trustAdminUrl, "drop role if exists t_nopass");
  });

  test("voip_app passes, and can read and write rows in the owner's tables", async () => {
    assert.deepEqual(await findUnsafeDatabaseUser(appUrl), []);
    await run(appUrl, "insert into t_messages (body) values ('hello')");
    const rows = await run(appUrl, "select body from t_messages");
    assert.deepEqual(rows.rows, [{ body: "hello" }]);
  });

  test("voip_app can't create, alter or drop tables", async () => {
    await assert.rejects(run(appUrl, "create table app.t_app_made (id int)"), { code: "42501" });
    await assert.rejects(run(appUrl, "create table public.t_app_made (id int)"), { code: "42501" });
    await assert.rejects(run(appUrl, "alter table t_messages disable row level security"), { code: "42501" });
    await assert.rejects(run(appUrl, "drop table t_messages"), { code: "42501" });
  });

  test("a superuser is refused", async () => {
    const problems = await findUnsafeDatabaseUser(adminUrl);
    assert.ok(problems.some((p) => p.endsWith("is a superuser")), problems.join("; "));
  });

  test("the user that owns the tables is refused", async () => {
    const problems = await findUnsafeDatabaseUser(ownerUrl);
    // The migrated schema has real tables too, so only the start of the line is fixed.
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? "", /^database user voip_owner owns app\./);
  });

  test("a user that is a member of the owning role is refused", async () => {
    await run(adminUrl, "create role t_owner_member login password 'member-pass' nosuperuser; grant voip_owner to t_owner_member");
    await run(adminUrl, `grant connect on database ${new URL(adminUrl).pathname.slice(1)} to t_owner_member`);
    const problems = await findUnsafeDatabaseUser(withUser(appUrl, "t_owner_member", "member-pass"));
    // The migrated schema has real tables too, so only the start of the line is fixed.
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? "", /^database user t_owner_member owns app\./);
  });

  test("a user that can log in without a password is refused", async () => {
    await run(trustAdminUrl, "create role t_nopass login password 'set-but-not-asked' nosuperuser");
    const problems = await findUnsafeDatabaseUser(withUser(trustAdminUrl, "t_nopass", "set-but-not-asked"));
    assert.deepEqual(problems, ["database user t_nopass can log in without a password"]);
  });

  test("the password probe keeps the connection string's options", async () => {
    // The URL's own host and port point at the server that checks passwords; the
    // port option sends every connection to the server that trusts them. A probe
    // that dropped the options would ask the wrong server and pass.
    const trust = new URL(trustAdminUrl);
    const u = new URL(withUser(appUrl, "t_nopass", "set-but-not-asked"));
    u.pathname = trust.pathname;
    u.searchParams.set("port", trust.port);
    const problems = await findUnsafeDatabaseUser(u.toString());
    assert.deepEqual(problems, ["database user t_nopass can log in without a password"]);
  });

  test("the password probe replaces a password given as a query parameter", async () => {
    // node-postgres prefers ?password= over the URL's own password, so a probe that
    // only changed the URL's password would log in with the real one and fail a safe user.
    const app = new URL(appUrl);
    const u = new URL(appUrl);
    u.searchParams.set("password", decodeURIComponent(app.password));
    assert.deepEqual(await findUnsafeDatabaseUser(u.toString()), []);
  });

  test("an unreachable database throws instead of passing", async () => {
    const u = new URL(appUrl);
    u.port = "1";
    await assert.rejects(findUnsafeDatabaseUser(u.toString()));
  });

  test("a wrong password throws instead of passing", async () => {
    await assert.rejects(findUnsafeDatabaseUser(withUser(appUrl, "voip_app", "wrong")), { code: "28P01" });
  });
});
