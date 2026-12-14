import { randomBytes } from "node:crypto";
import pg from "pg";

// SQLSTATEs Postgres returns when it refuses a login: invalid_password and
// invalid_authorization_specification (no pg_hba entry, or authentication failed).
const LOGIN_REFUSED = new Set(["28P01", "28000"]);

const CONNECT_TIMEOUT_MS = 10_000;

/**
 * Startup check for the app's own database user. Returns one line per problem;
 * an empty list means the user is safe to run with. Throws when the database
 * can't be checked, so a check that didn't run never counts as a pass.
 */
export async function findUnsafeDatabaseUser(databaseUrl: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  await client.connect();
  const problems: string[] = [];
  let user: string;
  try {
    const role = await client.query<{ rolname: string; rolsuper: boolean }>(
      "select rolname, rolsuper from pg_roles where rolname = current_user",
    );
    const row = role.rows[0];
    if (row === undefined) {
      throw new Error("could not read the database user's role");
    }
    user = row.rolname;
    if (row.rolsuper) {
      problems.push(`database user ${user} is a superuser`);
    }
    // Owning a table, directly or through a role it belongs to, lets the user
    // drop it, alter it or turn off its row security.
    const owned = await client.query<{ name: string }>(
      `select n.nspname || '.' || c.relname as name
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
          and n.nspname <> 'information_schema'
          and n.nspname !~ '^pg_'
          and pg_has_role(current_user, c.relowner, 'MEMBER')
        order by 1`,
    );
    if (owned.rows.length > 0) {
      const names = owned.rows.slice(0, 5).map((r) => r.name).join(", ");
      const more = owned.rows.length > 5 ? ` and ${owned.rows.length - 5} more` : "";
      problems.push(`database user ${user} owns ${names}${more}`);
    }
  } finally {
    await client.end();
  }
  if (await logsInWithoutPassword(databaseUrl)) {
    problems.push(`database user ${user} can log in without a password`);
  }
  return problems;
}

async function logsInWithoutPassword(databaseUrl: string): Promise<boolean> {
  // Same connection string, including TLS and other options, so the probe takes the
  // same authentication path as the app; only the password changes, to a random one
  // that can't be the real one: a server that checks the password refuses it, a
  // server that trusts the connection lets it in.
  // node-postgres takes a password query parameter over the URL's own password, so
  // that one is replaced too.
  const url = new URL(databaseUrl);
  const wrongPassword = randomBytes(32).toString("hex");
  url.password = wrongPassword;
  if (url.searchParams.has("password")) {
    url.searchParams.set("password", wrongPassword);
  }
  const probe = new pg.Client({
    connectionString: url.toString(),
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  try {
    await probe.connect();
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && LOGIN_REFUSED.has(code)) {
      return false;
    }
    throw err;
  }
  await probe.end();
  return true;
}
