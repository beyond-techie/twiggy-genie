// All mutable state goes through withState(): load, mutate, save, as one atomic step.
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const statePath = process.env.STATE_PATH || path.join(__dirname, "..", "data", "state.json");
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false } })
  : null;

const normalise = (s = {}) => ({ ...s, users: s.users || [], carts: s.carts || {}, orders: s.orders || {}, confirmations: s.confirmations || {}, sessions: s.sessions || {} });

let schema;
const ensureSchema = () => (schema ||= (async () => {
  await pool.query("CREATE TABLE IF NOT EXISTS twiggy_state (id integer PRIMARY KEY, value jsonb NOT NULL)");
  await pool.query("INSERT INTO twiggy_state (id, value) VALUES (1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING");
})().catch((error) => { schema = undefined; throw error; }));

let memory; // fallback when the filesystem is read-only

// fn must be synchronous. If it throws, nothing is saved.
async function withState(fn) {
  if (!pool) {
    let state;
    if (memory) state = structuredClone(memory);
    else state = normalise(fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {});
    const result = fn(state);
    try {
      fs.writeFileSync(`${statePath}.tmp`, JSON.stringify(state));
      fs.renameSync(`${statePath}.tmp`, statePath);
    } catch (error) {
      if (error.code !== "EROFS") throw error;
      memory = state;
    }
    return result;
  }
  await ensureSchema();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Row lock: concurrent requests on any instance wait here, so no update is lost.
    const { rows } = await client.query("SELECT value FROM twiggy_state WHERE id = 1 FOR UPDATE");
    const state = normalise(rows[0].value);
    const result = fn(state);
    await client.query("UPDATE twiggy_state SET value = $1::jsonb WHERE id = 1", [JSON.stringify(state)]);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { withState, close: () => pool?.end() };
