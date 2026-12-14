import { loadMigrationUrl } from "../config.js";
import { migrate } from "../migrate.js";

const applied = await migrate(loadMigrationUrl(process.env));
console.log(JSON.stringify({ event: "migrations_applied", ids: applied }));
