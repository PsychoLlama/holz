import { level } from '@holz/core';
import type { Log } from '@holz/core';

import { defineDatabase } from '../database/internal';
import type { DatabaseDefinition } from '../database/internal';
import { openCurrent } from '../database/open';
import { promisifyRequest } from '../database/promise';
import { deleteDatabase } from '../database/delete-database';
import { createSchemaContext } from '../database/__tests__/fixtures';
import { createIdbBackend } from '../idb-backend';
import type { IdbBackendConfig } from '../idb-backend';

const createLog = (message: string, overrides: Partial<Log> = {}): Log => ({
  timestamp: 0,
  level: level.info,
  origin: [],
  message,
  context: {},
  ...overrides,
});

/** Declare after the schema context, so it stops before the database goes. */
const startBackend = (
  schema: DatabaseDefinition,
  overrides: Partial<IdbBackendConfig> = {},
) => {
  const onError = vi.fn<(error: unknown) => void>();
  const backend = createIdbBackend({
    db: schema,
    retain: Infinity,
    onError,
    ...overrides,
  });

  return { ...backend, onError, [Symbol.asyncDispose]: backend.close };
};

const openDatabase = (schema: DatabaseDefinition) => openCurrent(schema);

const readLogs = async (schema: DatabaseDefinition): Promise<Log[]> => {
  const database = await openDatabase(schema);

  try {
    return await promisifyRequest(
      database
        .transaction(schema.table)
        .objectStore(schema.table)
        .getAll() as IDBRequest<Log[]>,
    );
  } finally {
    database.close();
  }
};

const waitForLogs = (schema: DatabaseDefinition, logs: Log[]) =>
  vi.waitFor(async () => {
    await expect(readLogs(schema)).resolves.toEqual(logs);
  });

/**
 * Stall every write to the database. Writes started meanwhile stay in flight.
 * Returns a function that lets them through. Deleting the database does too,
 * so a test's cleanup never hangs on it.
 */
const holdWrites = async (schema: DatabaseDefinition) => {
  const database = await openDatabase(schema);
  const store = database
    .transaction(schema.table, 'readwrite')
    .objectStore(schema.table);

  let held = true;

  // A transaction commits once it runs out of requests, so keep one going.
  const spin = () => {
    if (held) store.count().onsuccess = spin;
  };

  const release = () => {
    held = false;
    database.close();
  };

  database.onversionchange = release;
  spin();

  return release;
};

const isWrite = ([, mode]: Parameters<IDBDatabase['transaction']>) =>
  mode === 'readwrite';

/**
 * Write a log and wait for it to land, which takes a connection. Returns it,
 * since it's in the database now.
 */
const waitForConnection = async (
  backend: ReturnType<typeof startBackend>,
  schema: DatabaseDefinition,
): Promise<Log> => {
  const ready = createLog('ready');

  backend.processor(ready);
  await waitForLogs(schema, [ready]);

  return ready;
};

describe('createIdbBackend', () => {
  it('persists logs received before the database opens', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);
    const logs = [createLog('first'), createLog('second')];

    logs.forEach((log) => backend.processor(log));

    await waitForLogs(context.schema, logs);
    expect(backend.onError).not.toHaveBeenCalled();
  });

  it('writes logs received before the database opens in one transaction', async () => {
    await using context = createSchemaContext();
    using transaction = vi.spyOn(IDBDatabase.prototype, 'transaction');
    await using backend = startBackend(context.schema);
    const logs = [createLog('first'), createLog('second'), createLog('third')];

    logs.forEach((log) => backend.processor(log));
    await waitForLogs(context.schema, logs);

    expect(transaction.mock.calls.filter(isWrite)).toHaveLength(1);
  });

  it('persists logs received after the database opens', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);
    const first = createLog('first');
    const second = createLog('second');

    backend.processor(first);
    await waitForLogs(context.schema, [first]);

    backend.processor(second);
    await waitForLogs(context.schema, [first, second]);
  });

  it('writes logs received together in one transaction', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);
    const ready = await waitForConnection(backend, context.schema);
    await backend.flush(); // Nothing in flight from here.
    using transaction = vi.spyOn(IDBDatabase.prototype, 'transaction');
    const logs = [createLog('first'), createLog('second'), createLog('third')];

    logs.forEach((log) => backend.processor(log));
    await waitForLogs(context.schema, [ready, ...logs]);

    expect(transaction.mock.calls.filter(isWrite)).toHaveLength(1);
  });

  it('groups logs received during a write into one transaction', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);
    const ready = await waitForConnection(backend, context.schema);
    await backend.flush(); // Nothing in flight from here.
    using transaction = vi.spyOn(IDBDatabase.prototype, 'transaction');
    using add = vi.spyOn(IDBObjectStore.prototype, 'add');
    const release = await holdWrites(context.schema);
    const stalled = createLog('stalled');
    const logs = [createLog('first'), createLog('second'), createLog('third')];

    backend.processor(stalled);
    await vi.waitFor(() => expect(add).toHaveBeenCalledWith(stalled));

    // Apart, so only the write in flight can be what groups them.
    for (const log of logs) {
      backend.processor(log);
      await Promise.resolve();
    }

    release();
    await waitForLogs(context.schema, [ready, stalled, ...logs]);

    // `holdWrites` took one of its own before the spy's two.
    expect(transaction.mock.calls.filter(isWrite)).toHaveLength(3);
  });

  it('shares the database with another backend', async () => {
    await using context = createSchemaContext();
    await using first = startBackend(context.schema);
    await using second = startBackend(context.schema);
    const fromFirst = [createLog('first-a'), createLog('first-b')];
    const fromSecond = [createLog('second-a'), createLog('second-b')];

    // Interleaved while both race to create the database.
    fromFirst.forEach((log, index) => {
      first.processor(log);
      second.processor(fromSecond[index]);
    });

    const saved = await vi.waitFor(async () => {
      const logs = await readLogs(context.schema);
      expect(logs).toHaveLength(4);

      return logs;
    });

    // Which backend writes first is up to the browser, but each one's logs
    // land in the order it received them.
    const messages = saved.map(({ message }) => message);
    expect(messages.filter((message) => message.startsWith('first'))).toEqual([
      'first-a',
      'first-b',
    ]);
    expect(messages.filter((message) => message.startsWith('second'))).toEqual([
      'second-a',
      'second-b',
    ]);

    expect(first.onError).not.toHaveBeenCalled();
    expect(second.onError).not.toHaveBeenCalled();
  });

  it('drops the oldest pending logs beyond the buffer capacity', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema, {
      buffer: { capacity: 2 },
    });
    const ready = await waitForConnection(backend, context.schema);
    using add = vi.spyOn(IDBObjectStore.prototype, 'add');
    const release = await holdWrites(context.schema);
    const stalled = createLog('stalled');
    const [dropped, ...kept] = ['first', 'second', 'third'].map((message) =>
      createLog(message),
    );

    // Out of the buffer and in flight, so it no longer counts.
    backend.processor(stalled);
    await vi.waitFor(() => expect(add).toHaveBeenCalledWith(stalled));

    [dropped, ...kept].forEach((log) => backend.processor(log));
    release();

    await waitForLogs(context.schema, [ready, stalled, ...kept]);
  });

  it('keeps persisting after the database is deleted', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);
    const first = createLog('first');
    const second = createLog('second');

    backend.processor(first);
    await waitForLogs(context.schema, [first]);

    await deleteDatabase(context.schema.name);
    backend.processor(second);

    await waitForLogs(context.schema, [second]);
    expect(backend.onError).not.toHaveBeenCalled();
  });

  it('keeps pending logs in order across a reconnect', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);
    await waitForConnection(backend, context.schema);
    using add = vi.spyOn(IDBObjectStore.prototype, 'add');
    await holdWrites(context.schema);
    const stalled = createLog('stalled');
    const pending = createLog('pending');
    const later = [createLog('second'), createLog('third')];

    // Get one write in flight, so the next log has to wait behind it.
    backend.processor(stalled);
    await vi.waitFor(() => expect(add).toHaveBeenCalledWith(stalled));
    backend.processor(pending);

    await deleteDatabase(context.schema.name);

    // Whether these arrive before or after reconnecting, they belong after
    // the pending log.
    later.forEach((log) => backend.processor(log));

    // The stalled log was already on its way to the database that's gone.
    await waitForLogs(context.schema, [pending, ...later]);
    expect(backend.onError).not.toHaveBeenCalled();
  });

  it('runs custom migrations after the defaults', async () => {
    await using context = createSchemaContext();
    const { name, table } = context.schema;
    const schema = defineDatabase(name, table, (defaults) => [
      ...defaults,
      {
        name: 'by-level',
        run: (transaction) =>
          void transaction.objectStore(table).createIndex('by-level', 'level'),
      },
    ]);
    await using backend = startBackend(schema);
    const log = createLog('first');

    backend.processor(log);
    await waitForLogs(schema, [log]);

    const database = await openDatabase(schema);
    const { indexNames } = database.transaction(table).objectStore(table);
    database.close();

    expect(database.version).toBe(2);
    expect([...indexNames]).toContain('by-level');
  });

  it('discards logs received after closing', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);
    const first = createLog('first');

    backend.processor(first);
    await waitForLogs(context.schema, [first]);

    await backend.close();
    backend.processor(createLog('late'));

    await expect(readLogs(context.schema)).resolves.toEqual([first]);
  });

  it('writes pending logs when flushed, despite a write in flight', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);
    const ready = await waitForConnection(backend, context.schema);
    using add = vi.spyOn(IDBObjectStore.prototype, 'add');
    const release = await holdWrites(context.schema);
    const stalled = createLog('in flight');
    const pending = createLog('pending');
    const logs = [stalled, pending];

    backend.processor(stalled);
    await vi.waitFor(() => expect(add).toHaveBeenCalledWith(stalled));

    backend.processor(pending);
    const flushed = backend.flush();

    // With the database already, though no write could have finished.
    expect(add).toHaveBeenLastCalledWith(pending);

    release();
    await flushed;
    await expect(readLogs(context.schema)).resolves.toEqual([ready, ...logs]);
  });

  it('resolves a flush once its logs are written', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);
    const ready = await waitForConnection(backend, context.schema);
    const logs = [createLog('in flight'), createLog('pending')];

    logs.forEach((log) => backend.processor(log));
    await backend.flush();

    await expect(readLogs(context.schema)).resolves.toEqual([ready, ...logs]);
  });

  it('resolves a flush with nothing to write', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);

    await expect(backend.flush()).resolves.toBeUndefined(); // Not open yet.
    await waitForConnection(backend, context.schema);
    await expect(backend.flush()).resolves.toBeUndefined();
  });

  it('resolves a flush whose write fails', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);
    await waitForConnection(backend, context.schema);

    backend.processor(
      createLog('uncloneable', {
        context: { uncloneable: () => {} } as unknown as Log['context'],
      }),
    );

    await expect(backend.flush()).resolves.toBeUndefined();
    expect(backend.onError).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'DataCloneError' }),
    );
  });

  it('resolves a close once its logs are written', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);
    const ready = await waitForConnection(backend, context.schema);
    const logs = [createLog('in flight'), createLog('pending')];

    logs.forEach((log) => backend.processor(log));
    await backend.close();

    await expect(readLogs(context.schema)).resolves.toEqual([ready, ...logs]);
  });

  it('keeps persisting after a flush', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);
    const first = createLog('first');
    const second = createLog('second');

    await backend.flush(); // Before the database opens.
    backend.processor(first);
    await waitForLogs(context.schema, [first]);

    await backend.flush();
    backend.processor(second);
    await waitForLogs(context.schema, [first, second]);
    expect(backend.onError).not.toHaveBeenCalled();
  });

  it('reports a batch that fails to write', async () => {
    await using context = createSchemaContext();
    await using backend = startBackend(context.schema);

    backend.processor(
      createLog('uncloneable', {
        context: { uncloneable: () => {} } as unknown as Log['context'],
      }),
    );

    await vi.waitFor(() =>
      expect(backend.onError).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'DataCloneError' }),
      ),
    );
  });
});
