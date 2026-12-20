import type { LogProcessor } from '@holz/core';
import { createBuffer } from '@holz/core/functions';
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

  /**
   * Holds logs until they can be written: while the database opens, and
   * behind a write in flight. Once full, each new log replaces the oldest.
   * Unlimited by default.
   */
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
   *
   * Resolves once every write it started or found in flight has finished.
   * Never rejects: failures go to `onError`.
   */
  flush: () => Promise<void>;

  /**
   * Write every pending log, then disconnect from the database and discard
   * all logs from then on. Resolves like {@link IdbBackend.flush}.
   */
  close: () => Promise<void>;
}

/**
 * Create the holz backend. Holds logs until the database opens, and discards
 * them if it can't.
 *
 * A log is written as soon as the code that logged it yields, unless a write
 * is already in flight. Logs that arrive meanwhile wait, then go out together
 * in the next transaction. Quiet apps persist each log right away, and busy
 * ones group their writes by however long the database takes.
 */
export const createIdbBackend = ({
  db = defineDatabase('@holz', 'logs'),
  buffer: bufferOptions,
  retain,
  onError,
}: IdbBackendConfig): IdbBackend => {
  let connection: IDBDatabase | null = null;
  let closed = false;

  // Writes in flight. Usually one, or two after a flush.
  const writes = new Set<Promise<void>>();

  // Logs waiting on a connection or on the writes in flight.
  const { clear, processor: buffer } = createBuffer(bufferOptions);

  // Write every pending log in one transaction.
  const write = (database: IDBDatabase) => {
    const logs = clear();
    if (!logs.length) return;

    const pending = insert(database, logs, { db, retain })
      .catch(onError)
      .finally(() => {
        writes.delete(pending);
        pump(); // Whatever arrived meanwhile goes next.
      });

    writes.add(pending);
  };

  const flush = async () => {
    if (connection) write(connection);

    // Only the writes in flight right now. Later ones aren't this call's.
    await Promise.all(writes);
  };

  // One write at a time. IndexedDB would queue more, but holding back is
  // what lets the logs behind a slow write share a transaction.
  const pump = () => {
    if (connection && !writes.size) write(connection);
  };

  const processor: LogProcessor = (log) => {
    if (closed) return;

    buffer(log);

    // Not yet: logs from the same burst are likely right behind this one.
    // The first microtask writes them all and the rest find nothing to do.
    queueMicrotask(pump);
  };

  // Terminal. Happens on fatal errors or when explicitly closed.
  const discardAndYield = () => {
    closed = true; // Ignore future logs.
    clear(); // Clear unwritten logs.
  };

  const disconnect = connect({
    db,

    // May invoke multiple times. Handle is released and re-acquired if new
    // tabs/processes have new migrations, if the DB is deleted, or if the
    // browser closes it (e.g. storage was cleared).
    //
    // Losing it strands nothing: pending logs wait for the next one, and a
    // write in flight still finishes, since closing waits for transactions.
    onChange: (next) => {
      connection = next;
      pump();
    },

    // Unrecoverable error. Give up and sinkhole future logs.
    onError: (error) => {
      discardAndYield();
      onError(error);
    },
  });

  const close = () => {
    const flushed = flush();
    disconnect();
    discardAndYield();

    return flushed;
  };

  // Skips the queue: the app may stop before the write in flight reports
  // back. IndexedDB still runs the two in order.
  return { processor, flush, close };
};
