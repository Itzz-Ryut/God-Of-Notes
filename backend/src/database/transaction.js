import { AsyncLocalStorage } from "node:async_hooks";
import pool from "./pool.js";
import AppError from "../errors/AppError.js";

const scope = new AsyncLocalStorage();
const participants = new WeakMap();
const timeoutError = () => new AppError(503, "TRANSACTION_TIMEOUT", "Operation timed out; retry after resynchronizing");

const afterCommit = (client, callback, recover = () => {}) => {
  const context = participants.get(client);
  if (!context || context.closed || context.phase !== "transaction") {
    throw new Error("afterCommit requires an active transaction participant");
  }
  context.effects.push({ callback, recover });
};

const withTransaction = async (callback, existingClient, options = {}) => {
  const parent = scope.getStore();
  if (existingClient) {
    const context = participants.get(existingClient);
    if (!context || context !== parent || context.closed || context.phase !== "transaction") {
      throw new Error("Invalid nested transaction participant");
    }
    return callback(existingClient);
  }
  // Fail immediately rather than waiting for a lock held by this async chain.
  if (parent) throw new Error("Nested transactions require the current client and cannot start in post-commit effects");

  const lockTimeoutMs = options.lockTimeoutMs ?? 1000;
  const transactionTimeoutMs = options.transactionTimeoutMs ?? 10000;
  if (![lockTimeoutMs, transactionTimeoutMs].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new Error("Transaction timeouts must be positive integer milliseconds");
  }
  const raw = await pool.connect(); // pool checkout is already bounded by pool configuration
  const context = { effects: [], closed: false, phase: "transaction" };
  const cleanupQuery = (text, values) => raw.query({ text, values, query_timeout: 1000 });
  const client = { query: (...args) => {
    if (context.closed) return Promise.reject(timeoutError());
    return raw.query(...args).then((result) => {
      if (context.closed) throw timeoutError();
      return result;
    });
  } };
  participants.set(client, context);
  let locked = false, committed = false, commitStarted = false, expired = false;
  let releaseError, previous, timer;
  let rejectConnection;
  const connectionFailure = new Promise((_, reject) => { rejectConnection = reject; });
  // PostgreSQL can terminate an idle checked-out client when no query promise
  // exists. Consume that event and fail the operation instead of crashing Node.
  const onConnectionError = (error) => {
    releaseError = error;
    context.closed = true;
    rejectConnection(error);
  };
  raw.on("error", onConnectionError);
  const operation = scope.run(context, async () => {
    previous = (await raw.query(`SELECT current_setting('lock_timeout') AS lock_timeout,
      current_setting('statement_timeout') AS statement_timeout,
      current_setting('idle_in_transaction_session_timeout') AS idle_timeout`)).rows[0];
    await client.query(`SELECT set_config('lock_timeout', $1, false),
      set_config('statement_timeout', $2, false),
      set_config('idle_in_transaction_session_timeout', $2, false)`,
      [`${lockTimeoutMs}ms`, `${transactionTimeoutMs}ms`]);
    await client.query("SELECT pg_advisory_lock(643, 1)");
    locked = true;
    await client.query("BEGIN");
    const result = await callback(client);
    if (context.closed) throw timeoutError();
    commitStarted = true;
    const completion = await client.query("COMMIT");
    if (completion.command !== "COMMIT") throw new Error("Transaction did not commit");
    committed = true;
    context.phase = "publication";
    for (const effect of context.effects) {
      if (context.closed) throw timeoutError();
      await effect.callback();
    }
    return result;
  });
  try {
    return await Promise.race([operation, connectionFailure, new Promise((_, reject) => {
      timer = setTimeout(() => { expired = true; context.closed = true; reject(timeoutError()); }, transactionTimeoutMs);
    })]);
  } catch (error) {
    context.closed = true;
    if (committed || commitStarted) {
      if (!committed) releaseError = error;
      for (const effect of context.effects) {
        try { effect.recover({ committed: committed ? true : null }); } catch { /* invalidate best-effort; never change commit outcome */ }
      }
      const failure = new AppError(503, committed ? "PUBLICATION_FAILED" : "COMMIT_OUTCOME_UNKNOWN",
        "Resynchronize before continuing", { committed: committed ? true : null, resyncRequired: true });
      failure.committed = committed ? true : null;
      throw failure;
    }
    if (!expired && !releaseError) {
      try { await cleanupQuery("ROLLBACK"); } catch (failure) { releaseError = failure; }
    }
    if (["55P03", "57014", "25P03"].includes(error.code) || expired) throw timeoutError();
    throw error;
  } finally {
    clearTimeout(timer);
    context.closed = true;
    participants.delete(client);
    if (expired) {
      // Discard the socket: any in-flight SQL is terminated and session locks
      // are released by PostgreSQL. Late callbacks cannot use the guarded client.
      releaseError = timeoutError();
    } else if (!releaseError) {
      try {
        if (locked) await cleanupQuery("SELECT pg_advisory_unlock(643, 1)");
        if (previous) await cleanupQuery(`SELECT set_config('lock_timeout', $1, false),
          set_config('statement_timeout', $2, false),
          set_config('idle_in_transaction_session_timeout', $3, false)`,
          [previous.lock_timeout, previous.statement_timeout, previous.idle_timeout]);
      } catch (failure) { releaseError = failure; }
    }
    // Discarded clients retain this listener until their socket ends, covering
    // late server termination events. Healthy pooled clients use the pool's listener.
    if (!releaseError) raw.removeListener("error", onConnectionError);
    raw.release(releaseError);
  }
};

export default withTransaction;
export { afterCommit };
