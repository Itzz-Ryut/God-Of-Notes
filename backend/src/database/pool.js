import pg from "pg";
import env from "../config/env.js";

const { Pool } = pg;

const pool = new Pool({
  connectionString: env.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

// A discarded connection may receive a late server termination packet after
// release. pg-pool removes it, but its error event must not crash the process.
// Log only the code; pg errors can carry a client object with private details.
pool.on("error", (error) => {
  console.error("PostgreSQL idle connection discarded", { code: error.code ?? "CONNECTION_ERROR" });
});

export default pool;
