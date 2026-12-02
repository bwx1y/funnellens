/**
 * Non-interactive schema sync, used by docker-entrypoint.sh.
 *
 * Why not `bunx drizzle-kit push` directly: drizzle-kit 0.31.x raises a TTY-only
 * interactive prompt (rename-or-create conflict) whenever the DB holds objects
 * missing from the schema (tables, enum types, or columns of a shared table),
 * and exits 0 even when that prompt fails in a container. The result was a
 * silent stale schema at boot.
 *
 * Two-phase approach:
 *  1. Drift sweep: DROP (CASCADE) tables, enum types, and columns present in the
 *     DB but absent from the Drizzle schema — exactly what `drizzle-kit push`
 *     would ask about. After this, the rename-or-create prompt cannot trigger.
 *  2. `bunx drizzle-kit push --force` with stdin ignored: only data-loss
 *     confirmations remain, which `--force` answers non-interactively.
 *
 * The CLI is still used for phase 2 (instead of re-implementing DDL diffing). Its
 * exit code is unreliable, so success requires the "Changes applied" / "No
 * changes detected" marker in the output; otherwise this script exits 1 and the
 * entrypoint fail-fasts instead of booting with a stale schema.
 */
import { is } from "drizzle-orm";
import { getTableConfig, isPgEnum, PgTable } from "drizzle-orm/pg-core";
import postgres from "postgres";
import { Config } from "@/config";
import * as schema from "./schema";

const sql = postgres({
    host: Config.database.host,
    port: Config.database.port,
    user: Config.database.user,
    password: Config.database.password,
    database: Config.database.name,
    max: 1,
    onnotice: () => {},
});

const SCHEMA_NAME = "public";

const schemaTables: string[] = Object.values(schema)
    .filter((exported) => is(exported, PgTable))
    .map((table) => {
        const { name, schema: tableSchema } = getTableConfig(table);
        if (tableSchema && tableSchema !== SCHEMA_NAME) {
            throw new Error(`Unsupported table schema "${tableSchema}" (table "${name}"): drift sweep only handles "${SCHEMA_NAME}"`);
        }
        return name;
    });

// Map of declared columns per table, needed to sweep stale columns: drizzle-kit
// push also prompts (rename-or-create) when a DB table holds a column that the
// schema no longer declares.
const schemaColumns = new Map<string, string[]>();
for (const table of Object.values(schema).filter((exported) => is(exported, PgTable))) {
    const { name, columns } = getTableConfig(table);
    schemaColumns.set(name, columns.map((column) => column.name));
}

const dbColumns: { tableName: string; columnName: string }[] = await sql`
    select table_name, column_name
    from information_schema.columns
    where table_schema = ${SCHEMA_NAME}
`.then((rows) => rows.map((row) => ({ tableName: row.table_name, columnName: row.column_name })));

const dbTables: string[] = await sql`
    select table_name
    from information_schema.tables
    where table_schema = ${SCHEMA_NAME} and table_type = 'BASE TABLE'
`.then((rows) => rows.map((row) => row.table_name));

const schemaEnums: string[] = Object.values(schema)
    .filter((exported) => isPgEnum(exported))
    .map((pgEnum) => pgEnum.enumName);

const dbEnums: string[] = await sql`
    select t.typname
    from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = ${SCHEMA_NAME} and t.typtype = 'e'
`.then((rows) => rows.map((row) => row.typname));

// drizzle-kit push also raises the interactive rename-or-create prompt for
// stale enums (e.g. one left behind by a dropped table), so sweep those too.
const staleTables = dbTables.filter((name) => !schemaTables.includes(name));
const staleEnums = dbEnums.filter((name) => !schemaEnums.includes(name));

const staleColumns: { table: string; column: string }[] = [];
for (const { tableName, columnName } of dbColumns) {
    const declared = schemaColumns.get(tableName);
    // Columns of stale tables go away with the table itself; only columns on
    // tables that survive the sweep can trigger the column-level prompt.
    if (declared && !declared.includes(columnName) && !staleTables.includes(tableName)) {
        staleColumns.push({ table: tableName, column: columnName });
    }
}

if (staleTables.length > 0 || staleEnums.length > 0 || staleColumns.length > 0) {
    console.log(
        `[Schema Sync] Found stale database objects missing from the Drizzle schema:`
            + (staleTables.length > 0 ? ` tables: ${staleTables.join(", ")}` : "")
            + (staleEnums.length > 0 ? ` enums: ${staleEnums.join(", ")}` : "")
            + (staleColumns.length > 0
                ? ` columns: ${staleColumns.map(({ table, column }) => `${table}.${column}`).join(", ")}`
                : ""),
    );
    await sql.begin(async (tx) => {
        for (const name of staleTables) {
            await tx.unsafe(`drop table if exists "${name.replace(/"/g, '""')}" cascade`);
            console.log(`[Schema Sync] Dropped table "${name}" (cascade)`);
        }
        for (const name of staleEnums) {
            // CASCADE: a stale enum is typically still attached to a column the
            // schema no longer declares (e.g. wa_phone.status), which push would
            // drop anyway; plain DROP TYPE would fail on that dependency.
            await tx.unsafe(`drop type if exists "${name.replace(/"/g, '""')}" cascade`);
            console.log(`[Schema Sync] Dropped enum type "${name}" (cascade)`);
        }
        for (const { table, column } of staleColumns) {
            await tx.unsafe(
                `alter table "${table.replace(/"/g, '""')}" drop column if exists "${column.replace(/"/g, '""')}" cascade`,
            );
            console.log(`[Schema Sync] Dropped column "${table}.${column}" (cascade)`);
        }
    });
} else {
    console.log("[Schema Sync] No stale tables, enums, or columns; database matches Drizzle schema.");
}

// Schema declares a GIN trigram index (leads.idx_leads_name_trgm), and migration
// 0018 creates this extension for the same reason. `push` never runs migrations,
// so create it here or the index statement fails.
await sql`create extension if not exists pg_trgm`;

await sql.end();

console.log("[Schema Sync] Running drizzle-kit push (non-interactive, stdin ignored)...");
const push = Bun.spawnSync({
    cmd: ["bunx", "drizzle-kit", "push", "--force"],
    cwd: import.meta.dir + "/../../..", // project root, where drizzle.config.ts lives
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, CI: "true", DRIZZLE_PUSH_NO_PROMPT: "1" },
});

const output = [push.stdout.toString(), push.stderr.toString()].join("\n").trim();
if (output) console.log(output);

// drizzle-kit exits 0 even when a statement fails (it only logs the error), so
// the completion marker is the real signal. The TTY check covers the case where
// a rename-or-create prompt is still reached.
const applied = /Changes applied|No changes detected/.test(output);
if (push.exitCode !== 0 || /Interactive prompts require a TTY/i.test(output) || !applied) {
    console.error(
        "[Schema Sync] drizzle-kit push did not complete (see output above). Statements show what it attempted; resolve manually or extend sync.ts. Exiting.",
    );
    process.exit(1);
}

console.log("[Schema Sync] Database schema synchronized.");
