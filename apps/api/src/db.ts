import { Pool, type PoolClient, type QueryResultRow } from "pg";

export const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 2500,
  statement_timeout: 6000,
  idleTimeoutMillis: 10000,
  application_name: "smartclinic",
});
db.on("error", () => console.error(JSON.stringify({ event: "idle_database_connection_error" })));

export async function one<T extends QueryResultRow>(
  client: Pool | PoolClient,
  sql: string,
  args: unknown[] = [],
): Promise<T | undefined> {
  const result = await client.query<T>(sql, args);
  return result.rows[0];
}

export async function transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let destroyed = false;
  try {
    await client.query("BEGIN");
    await client.query(
      "SET LOCAL statement_timeout = '5s'; SET LOCAL lock_timeout = '3s'; SET LOCAL idle_in_transaction_session_timeout = '8s'",
    );
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      client.release(true);
      destroyed = true;
    }
    throw error;
  } finally {
    if (!destroyed) client.release();
  }
}
