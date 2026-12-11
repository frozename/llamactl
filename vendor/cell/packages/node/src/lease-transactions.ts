import { type Database, SQLiteError } from "bun:sqlite";

const BUSY_ATTEMPTS = 3;

export function retryBusy<T>(operation: () => T): T {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      if (
        !(error instanceof SQLiteError) ||
        (error.errno & 0xff) !== 5 ||
        attempt >= BUSY_ATTEMPTS
      ) {
        throw error;
      }
    }
  }
}

export function immediate<T>(
  db: Pick<Database, "inTransaction" | "close"> & { run: (sql: string) => void },
  operation: () => T,
): T {
  // Bun's transaction wrapper lets a failed rollback replace the primary error.
  retryBusy(() => {
    db.run("BEGIN IMMEDIATE");
  });
  try {
    const result = operation();
    retryBusy(() => {
      db.run("COMMIT");
    });
    return result;
  } catch (error) {
    if (db.inTransaction) {
      try {
        db.run("ROLLBACK");
      } catch {
        // Do not reuse a connection that may still be in a failed transaction.
        try {
          db.close();
        } catch {
          // Keep the original write error even if both recovery actions fail.
        }
      }
    }
    throw error;
  }
}
