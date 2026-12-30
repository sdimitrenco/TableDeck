import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { drivers } from '../src/drivers';
import type { Session } from '../src/drivers/driver';
import { buildDml } from '../src/sql/dml';
import type { Changes, DataSource, Engine } from '../src/types';

const targets: { engine: Engine; port?: string; schema: string; user: string; setup: string[] }[] = [
  {
    engine: 'postgres',
    port: process.env.TEST_PG_PORT,
    schema: 'public',
    user: 'postgres',
    setup: [
      'DROP TABLE IF EXISTS items, orders, loose',
      `DO $$ BEGIN CREATE TYPE mood AS ENUM ('ok','bad'); EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
      `CREATE TABLE orders (id bigserial PRIMARY KEY, title text NOT NULL DEFAULT 'x', total numeric(20,4), paid boolean DEFAULT false, state mood, payload jsonb, raw bytea, at timestamptz, tags text[], double_total numeric GENERATED ALWAYS AS (total * 2) STORED)`,
      'CREATE TABLE items (id int PRIMARY KEY, order_id bigint REFERENCES orders(id) DEFERRABLE INITIALLY DEFERRED)',
      'CREATE TABLE loose (a int, b text, c boolean, d jsonb)',
      `COMMENT ON TABLE orders IS 'it''s orders'`,
    ],
  },
  {
    engine: 'mysql',
    port: process.env.TEST_MYSQL_PORT,
    schema: 'app',
    user: 'root',
    setup: [
      'DROP TABLE IF EXISTS items, orders, loose',
      'DROP PROCEDURE IF EXISTS p',
      `CREATE TABLE orders (id bigint unsigned AUTO_INCREMENT PRIMARY KEY, title varchar(100) NOT NULL DEFAULT 'x', total decimal(20,4), paid bit(1) DEFAULT 0, state enum('ok','it''s'), payload json, raw blob, at datetime(6), double_total decimal(20,4) AS (total * 2) STORED)`,
      'CREATE TABLE items (id int PRIMARY KEY, order_id bigint unsigned, FOREIGN KEY (order_id) REFERENCES orders(id))',
      'CREATE TABLE loose (a int, b text, c bit(1), d date)',
      'CREATE PROCEDURE p() BEGIN SELECT 1 AS a; SELECT 2 AS b; END',
    ],
  },
];

for (const { engine, port, schema, user, setup } of targets) {
  describe(engine, { skip: !port }, () => {
    const driver = drivers[engine];
    const source: DataSource = { id: '', name: '', engine, host: '127.0.0.1', port: Number(port), user, database: engine === 'mysql' ? 'app' : 'postgres', ssl: 'disable', readOnly: false };
    let session: Session;

    before(async () => {
      session = await driver.connect(source, 'secret', source.database);
      for (const sql of setup) {
        await session.query(sql);
      }
    });
    after(() => session.close());

    const submit = async (table: string, changes: Partial<Changes>) => {
      const info = await driver.table(session, schema, table);
      const statements = buildDml(info, { updates: [], inserts: [], deletes: [], ...changes }, engine);
      const affected = [];
      for (const { sql, params } of statements) {
        affected.push((await session.query(sql, { params }))[0].affected);
      }
      return affected;
    };
    const rows = async (sql: string) => (await session.query(sql))[0].rows;

    test('round-trips edits without losing precision', async () => {
      const info = await driver.table(session, schema, 'orders');
      const at = (name: string) => info.columns.findIndex((c) => c.name === name);
      assert.deepEqual(info.key, ['id']);
      const text = `O'Reilly \\ "ü" 🎉\n2`;
      const binary = engine === 'postgres' ? '\\x00ff' : '0x00ff';
      const bool = engine === 'postgres' ? 'true' : '1';
      assert.deepEqual(
        await submit('orders', {
          inserts: [{ [at('id')]: '9007199254740993', [at('title')]: text, [at('total')]: '1234567890123456.7891', [at('paid')]: bool, [at('state')]: 'ok', [at('payload')]: '{"a": 1}', [at('raw')]: binary, [at('at')]: '2026-01-02 03:04:05.123456' }, {}],
        }),
        [1, 1],
      );
      const [row] = await rows('SELECT * FROM orders WHERE id = 9007199254740993');
      assert.equal(row[at('id')], '9007199254740993');
      assert.equal(row[at('title')], text);
      assert.equal(row[at('total')], '1234567890123456.7891');
      assert.equal(row[at('double_total')], '2469135780246913.5782');
      assert.equal(row[at('paid')], bool);
      assert.equal(row[at('raw')], binary);
      assert.match(row[at('at')]!, /^2026-01-02 03:04:05\.123456/);
      assert.deepEqual(await submit('orders', { updates: [{ original: row, values: { [at('title')]: 'new', [at('state')]: null } }] }), [1]);
      assert.deepEqual(await rows('SELECT title, state FROM orders WHERE id = 9007199254740993'), [['new', null]]);
      assert.deepEqual(await submit('orders', { deletes: [row] }), [1]);
      assert.deepEqual(await submit('orders', { deletes: [row] }), [0]);
    });

    test('preview SQL is executable and equivalent', async () => {
      const info = await driver.table(session, schema, 'orders');
      const [{ preview }] = buildDml(info, { updates: [], deletes: [], inserts: [{ 0: '77', 1: `q'\\u` }] }, engine);
      await session.query(preview);
      assert.deepEqual(await rows('SELECT title FROM orders WHERE id = 77'), [[`q'\\u`]]);
    });

    test('edits rows of a table without a key', async () => {
      await session.query(engine === 'postgres' ? `INSERT INTO loose VALUES (1, NULL, true, '{"x":1}'), (2, 'b', NULL, NULL)` : `INSERT INTO loose VALUES (1, NULL, 1, '2026-01-01'), (2, 'b', NULL, NULL)`);
      const [first] = await rows('SELECT * FROM loose ORDER BY a');
      assert.deepEqual(await submit('loose', { updates: [{ original: first, values: { 1: 'set' } }] }), [1]);
      assert.deepEqual(await rows('SELECT a, b FROM loose ORDER BY a'), [['1', 'set'], ['2', 'b']]);
    });

    test('introspects foreign keys, objects and DDL', async () => {
      const items = await driver.table(session, schema, 'items');
      assert.deepEqual([items.foreignKeys[0].refTable, items.foreignKeys[0].columns, items.foreignKeys[0].refColumns], ['orders', ['order_id'], ['id']]);
      const orders = await driver.table(session, schema, 'orders');
      assert.equal(orders.referencedBy[0].table, 'items');
      assert.equal(orders.columns.find((c) => c.name === 'double_total')?.generated, true);
      assert.ok(orders.columns.find((c) => c.name === 'state')!.options.length === 2);
      assert.ok((await driver.schemas(session)).includes(schema));
      assert.ok((await driver.schemaTables(session, schema)).find((t) => t.name === 'orders')!.columns.length > 5);
      const objects = await driver.objects(session, schema);
      for (const object of objects) {
        assert.match(await driver.ddl(session, schema, object), /^(DELIMITER|CREATE)/);
      }
      const ddl = await driver.ddl(session, schema, objects.find((o) => o.name === 'loose')!);
      await session.query('DROP TABLE loose');
      await session.query(ddl);
    });

    test('limits results without affecting later queries', async () => {
      const series = engine === 'postgres' ? 'SELECT n FROM generate_series(1, 5000) n' : 'WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 1000) SELECT n FROM s';
      const [limited] = await session.query(series, { limit: 10 });
      assert.deepEqual([limited.rows.length, limited.truncated], [10, true]);
      const [exact] = await session.query('SELECT 1 AS a', { limit: 1 });
      assert.deepEqual([exact.rows, exact.truncated, exact.fields], [[['1']], false, [{ name: 'a' }]]);
      assert.ok((await session.query(series))[0].rows.length >= 1000);
    });

    test('streams every row', async () => {
      const series = engine === 'postgres' ? 'SELECT n FROM generate_series(1, 2500) n' : 'SELECT a.ordinal_position FROM information_schema.columns a CROSS JOIN (SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3) b LIMIT 2500';
      let count = 0;
      let fields = 0;
      await session.stream(series, (f) => (fields = f.length), async (batch) => void (count += batch.length));
      assert.deepEqual([fields, count], [1, 2500]);
      await assert.rejects(session.stream('SELECT * FROM missing', () => undefined, async () => undefined));
      assert.deepEqual(await rows('SELECT 1'), [['1']]);
    });

    test('recovers from errors and cancellation', async () => {
      await assert.rejects(session.query('SELECT * FROM missing', { limit: 5 }));
      await assert.rejects(session.query('SELEC 1', { limit: 5 }));
      const slow = session.query(engine === 'postgres' ? 'SELECT pg_sleep(20)' : 'SELECT SLEEP(20) FROM orders', { limit: 5 }).catch(() => 'cancelled');
      const started = Date.now();
      setTimeout(() => void session.cancel(), 300);
      await slow;
      assert.ok(Date.now() - started < 5000);
      assert.deepEqual(await rows('SELECT 1'), [['1']]);
    });

    test('identifies rejected passwords', async () => {
      const code = (password: string) => driver.connect(source, password, source.database).then(() => 'connected', (error) => error.code);
      assert.equal(await code('wrong'), engine === 'postgres' ? '28P01' : 'ER_ACCESS_DENIED_ERROR');
      assert.equal(await code(''), engine === 'postgres' ? 'PASSWORD_REQUIRED' : 'ER_ACCESS_DENIED_ERROR');
    });

    test('enforces read-only data sources', async () => {
      const readOnly = await driver.connect({ ...source, readOnly: true }, 'secret', source.database);
      await assert.rejects(readOnly.query('DELETE FROM items', { limit: 5 }), /read.only/i);
      await readOnly.close();
    });

    test('reports deferred constraint failures', { skip: engine !== 'postgres' }, async () => {
      await assert.rejects(session.query('INSERT INTO items VALUES (1, 424242) RETURNING id', { limit: 5 }), /foreign key/);
      await assert.rejects(session.query('WITH x AS (INSERT INTO items VALUES (1, 424242) RETURNING id) SELECT * FROM x', { limit: 5 }), /foreign key/);
    });

    test('returns every result set of a procedure', { skip: engine !== 'mysql' }, async () => {
      const sets = await session.query('CALL p()', { limit: 5 });
      assert.deepEqual(sets.filter((s) => s.fields.length).map((s) => s.rows), [[['1']], [['2']]]);
    });
  });
}
