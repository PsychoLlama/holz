import type { Log, LogProcessor } from '@holz/core';
import { createBuffer, createRouter } from '@holz/core/functions';
import type { LogBufferOptions } from '@holz/core/functions';

import { connect, defineDatabase, insert } from './database/internal';
import type { DatabaseDefinition } from './database/internal';

/** Options for {@link createIdbBackend}. */
export interface IdbBackendConfig {
  /**
   * Where logs are persisted, from {@link defineDatabase}. Defaults to the
   * `logs` table in the `@holz` database.
   */
  db?: DatabaseDefinition;

  /** Holds logs while the database opens. Unlimited by default. */
  buffer?: LogBufferOptions;

  /**
   * Max number of logs to retain. Discards the earliest written first, which
   * may not be the earliest timestamp.
   */
  retain: number;

  /**
   * Receives errors from the backend, such as a database that fails to open.
   * Report them however suits your app. For example, pass `console.error`.
   */
  onError: (error: unknown) => void;
}

/** A backend created by {@link createIdbBackend}. */
export interface IdbBackend {
  /** Install this in your logging pipeline. */
  processor: LogProcessor;

  /**
   * Write every pending log now, without waiting for the write in flight.
   * Call this when the app may stop soon, such as when the page is hidden.
   * Logs still waiting on the database to open aren't written.
   */
  flush: () => void;

  /**
   * Write every pending log, then disconnect from the database and discard
   * all logs from then on.
   */
  close: () => void;
}

/**
 * Create the holz backend. Holds logs until the database opens, and discards
 * them if it can't.
 *
 * A log is written as soon as it arrives, unless a write is already in
 * flight. Logs that arrive meanwhile wait, then go out together in the next
 * transaction. Quiet apps persist each log right away, and busy ones group
 * their writes by however long the database takes.
 */
export const createIdbBackend = ({
  db = defineDatabase('@holz', 'logs'),
  buffer: bufferOptions,
  retain,
  onError,
}: IdbBackendConfig): IdbBackend => {
  let connection: IDBDatabase | null = null;

  // Logs waiting on the writes in flight. Only fills while connected.
  let pending: Log[] = [];
  let inFlight = 0;

  // Write every pending log in one transaction.
  const commit = () => {
    if (!connection || !pending.length) return;

    const logs = pending;
    pending = [];
    inFlight += 1;

    void insert(connection, logs, { db, retain })
      .catch(onError)
      .finally(() => {
        inFlight -= 1;
        pump(); // Whatever arrived meanwhile goes next.
      });
  };

  // One write at a time. IndexedDB would queue more, but holding back is
  // what lets the logs behind a slow write share a transaction.
  const pump = () => {
    if (!inFlight) commit();
  };

  const enqueue: LogProcessor = (log) => {
    pending.push(log);
    pump();
  };

  const { clear, processor: buffer } = createBuffer(bufferOptions);
  const { select, processor: router } = createRouter('buffer', {
    buffer, // Queue while connecting.
    db: enqueue, // Persist to IndexedDB.
    noop: () => {}, // Terminal state. Drops logs.
  });

  const discardAndYield = () => {
    select('noop'); // Ignore future logs.
    pending = []; // Clear logs waiting on a write.
    clear(); // Clear queued logs.
  };

  const disconnect = connect({
    db,

    // May invoke multiple times. Handle is released and re-acquired if new
    // tabs/processes have new migrations, if the DB is deleted, or if the
    // browser closes it (e.g. storage was cleared).
    onChange: (next) => {
      connection = next;
      select(connection ? 'db' : 'buffer');

      if (connection) {
        pending = clear();
        pump();
      } else {
        // Move unwritten logs to the buffer. A write in flight still
        // finishes: closing a connection waits for its transactions.
        pending.forEach(buffer);
        pending = [];
      }
    },

    // Unrecoverable error. Give up and sinkhole future logs.
    onError: (error) => {
      discardAndYield();
      onError(error);
    },
  });

  const close = () => {
    commit();
    disconnect();
    discardAndYield();
  };

  // Skips the queue: the app may stop before the write in flight reports
  // back. IndexedDB still runs the two in order.
  return { processor: router, flush: commit, close };
};
