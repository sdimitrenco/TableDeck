import { Client, type QueryArrayResult } from 'pg';
import Cursor from 'pg-cursor';
import { mask } from '../sql/scan';
import { qualified, quoteIdent } from '../sql/quote';
import type { Cell, Column, DataSource, DbObject, Field, ForeignKey, Index, ObjectKind, ResultSet, SchemaTable, TableInfo } from '../types';
import { PASSWORD_REQUIRED, chooseKey, rowsOf, type Driver, type QueryOptions, type Session } from './driver';

const BOOL_OID = 16;
const rawTypes = {
  getTypeParser: (oid: number) => (value: string) => (oid === BOOL_OID ? (value === 't' ? 'true' : 'false') : value),
};

type Read = { rows: Cell[][]; result: QueryArrayResult };

function clientConfig(source: DataSource, password: string, database: string) {
  return {
    host: source.host,
    port: source.port,
    user: source.user,
    password,
    database,
    ssl: source.ssl === 'disable' ? undefined : { rejectUnauthorized: source.ssl === 'verify' },
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
    application_name: 'TableDeck',
  };
}

function toResult(result: QueryArrayResult, rows: Cell[][], truncated = false): ResultSet {
  return {
    fields: (result.fields ?? []).map((f) => ({ name: f.name })),
    rows,
    command: result.command ?? '',
    affected: result.fields?.length ? null : (result.rowCount ?? null),
    truncated,
  };
}

function isPlainRead(sql: string): boolean {
  const code = mask(sql, 'postgres').trim();
  return /^\(*\s*(select|with|values|table)\b/i.test(code) && !/\b(insert|update|delete|merge|into)\b/i.test(code);
}

class PostgresSession implements Session {
  private closeListeners: (() => void)[] = [];

  constructor(
    private client: Client,
    private source: DataSource,
    private password: string,
    private database: string,
  ) {
    client.on('error', () => undefined);
    client.on('end', () => this.closeListeners.forEach((listener) => listener()));
  }

  async query(sql: string, { params, limit }: QueryOptions = {}): Promise<ResultSet[]> {
    if (limit !== undefined && isPlainRead(sql)) {
      const cursor = this.client.query(new Cursor(sql, params ?? [], { rowMode: 'array', types: rawTypes as never }));
      const { rows, result } = await this.read(cursor, limit + 1);
      await cursor.close();
      return [toResult(result, rows.slice(0, limit), rows.length > limit)];
    }
    const response = (await this.client.query({ text: sql, values: params, rowMode: 'array', types: rawTypes })) as unknown;
    const results = (Array.isArray(response) ? response : [response]) as QueryArrayResult[];
    return results.map((result) => toResult(result, result.rows as Cell[][]));
  }

  async stream(sql: string, onFields: (fields: Field[]) => void, onRows: (rows: Cell[][]) => Promise<void>): Promise<void> {
    const cursor = this.client.query(new Cursor(sql, [], { rowMode: 'array', types: rawTypes as never }));
    try {
      let first = true;
      for (;;) {
        const { rows, result } = await this.read(cursor, 1000);
        if (first) {
          onFields(result.fields.map((f) => ({ name: f.name })));
          first = false;
        }
        if (rows.length === 0) {
          return;
        }
        await onRows(rows);
      }
    } finally {
      await cursor.close();
    }
  }

  private read(cursor: Cursor, count: number): Promise<Read> {
    return new Promise((resolve, reject) => {
      cursor.read(count, (error: Error | undefined, rows: Cell[][], result: unknown) =>
        error ? reject(error) : resolve({ rows, result: (result ?? { fields: [] }) as QueryArrayResult }),
      );
    });
  }

  async cancel(): Promise<void> {
    const pid = (this.client as unknown as { processID: number }).processID;
    const helper = new Client(clientConfig(this.source, this.password, this.database));
    helper.on('error', () => undefined);
    await helper.connect();
    try {
      await helper.query('SELECT pg_cancel_backend($1)', [pid]);
    } finally {
      await helper.end();
    }
  }

  async close(): Promise<void> {
    await this.client.end();
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  onNotice(listener: (message: string) => void): void {
    this.client.on('notice', (notice) => listener(`${notice.severity ?? 'NOTICE'}: ${notice.message ?? ''}`));
  }
}

const kinds: Record<string, [ObjectKind, string]> = {
  r: ['table', ''],
  p: ['table', 'partitioned'],
  f: ['table', 'foreign'],
  v: ['view', ''],
  m: ['view', 'materialized'],
  S: ['sequence', ''],
};

const foreignKeySql = (condition: string) => `
  SELECT c.conname, sn.nspname, s.relname, tn.nspname, t.relname,
    (SELECT json_agg(a.attname ORDER BY k.n) FROM unnest(c.conkey) WITH ORDINALITY k(num, n)
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.num),
    (SELECT json_agg(a.attname ORDER BY k.n) FROM unnest(c.confkey) WITH ORDINALITY k(num, n)
      JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.num)
  FROM pg_constraint c
  JOIN pg_class s ON s.oid = c.conrelid JOIN pg_namespace sn ON sn.oid = s.relnamespace
  JOIN pg_class t ON t.oid = c.confrelid JOIN pg_namespace tn ON tn.oid = t.relnamespace
  WHERE c.contype = 'f' AND ${condition} = $1::oid ORDER BY c.conname`;

function toForeignKey(row: Cell[]): ForeignKey {
  return {
    name: row[0]!,
    schema: row[1]!,
    table: row[2]!,
    refSchema: row[3]!,
    refTable: row[4]!,
    columns: JSON.parse(row[5]!),
    refColumns: JSON.parse(row[6]!),
  };
}

async function relationId(session: Session, schema: string, name: string): Promise<string> {
  const rows = await rowsOf(
    session,
    'SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2',
    [schema, name],
  );
  if (!rows.length) {
    throw new Error(`${schema}.${name} does not exist`);
  }
  return rows[0][0]!;
}

async function columnsOf(session: Session, oid: string): Promise<Column[]> {
  const rows = await rowsOf(
    session,
    `SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), a.attidentity,
       a.attgenerated, col_description(a.attrelid, a.attnum),
       (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = a.atttypid), a.atttypid
     FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    [oid],
  );
  return rows.map((r) => ({
    name: r[0]!,
    type: r[1]!,
    nullable: r[2] === 'false',
    defaultValue: r[4] ? `GENERATED ${r[4] === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY` : r[3],
    generated: r[5] === 's' || r[5] === 'v',
    binary: false,
    bit: false,
    comment: r[6] ?? '',
    options: r[7] ? JSON.parse(r[7]) : Number(r[8]) === BOOL_OID ? ['true', 'false'] : [],
  }));
}

async function tableDdl(session: Session, schema: string, object: DbObject): Promise<string> {
  const oid = await relationId(session, schema, object.name);
  const name = qualified(schema, object.name, 'postgres');
  const columns = await columnsOf(session, oid);
  const constraints = await rowsOf(
    session,
    `SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = $1::oid AND contype IN ('p','u','f','c','x')
     ORDER BY array_position(ARRAY['p','u','f','c','x']::"char"[], contype), conname`,
    [oid],
  );
  const indexes = await rowsOf(
    session,
    `SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i WHERE i.indrelid = $1::oid
     AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid AND c.conrelid = i.indrelid) ORDER BY 1`,
    [oid],
  );
  const triggers = await rowsOf(session, 'SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = $1::oid AND NOT tgisinternal ORDER BY tgname', [oid]);
  const [[comment, partition]] = await rowsOf(
    session,
    `SELECT obj_description(c.oid, 'pg_class'), CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END FROM pg_class c WHERE c.oid = $1::oid`,
    [oid],
  );
  const lines = columns.map((c) => {
    const value = c.generated
      ? ` GENERATED ALWAYS AS (${c.defaultValue}) STORED`
      : c.defaultValue?.startsWith('GENERATED ')
        ? ` ${c.defaultValue}`
        : c.defaultValue
          ? ` DEFAULT ${c.defaultValue}`
          : '';
    return `    ${quoteIdent(c.name, 'postgres')} ${c.type}${value}${c.nullable ? '' : ' NOT NULL'}`;
  });
  lines.push(...constraints.map(([n, definition]) => `    CONSTRAINT ${quoteIdent(n!, 'postgres')} ${definition}`));
  const text = (value: string) => `'${value.replaceAll("'", "''")}'`;
  return [
    `CREATE TABLE ${name}\n(\n${lines.join(',\n')}\n)${partition ? ` PARTITION BY ${partition}` : ''};`,
    comment ? `COMMENT ON TABLE ${name} IS ${text(comment)};` : '',
    columns.filter((c) => c.comment).map((c) => `COMMENT ON COLUMN ${name}.${quoteIdent(c.name, 'postgres')} IS ${text(c.comment)};`).join('\n'),
    [...indexes, ...triggers].map(([definition]) => `${definition};`).join('\n\n'),
  ]
    .filter(Boolean)
    .join('\n\n')
    .concat('\n');
}

export const postgres: Driver = {
  engine: 'postgres',

  async connect(source, password, database) {
    const client = new Client(clientConfig(source, password, database));
    try {
      await client.connect();
    } catch (error) {
      if (!password && /password must be a/.test((error as Error).message)) {
        throw Object.assign(new Error('The server requires a password'), { code: PASSWORD_REQUIRED });
      }
      throw error;
    }
    const session = new PostgresSession(client, source, password, database);
    if (source.readOnly) {
      await session.query('SET default_transaction_read_only = on');
    }
    return session;
  },

  async databases(session) {
    return (await rowsOf(session, 'SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname')).map((r) => r[0]!);
  },

  async schemas(session) {
    const rows = await rowsOf(
      session,
      `SELECT nspname FROM pg_namespace WHERE nspname !~ '^pg_(toast|temp)' ORDER BY nspname IN ('pg_catalog','information_schema'), nspname <> 'public', nspname`,
    );
    return rows.map((r) => r[0]!);
  },

  async objects(session, schema) {
    const relations = await rowsOf(
      session,
      `SELECT c.relkind, c.relname, obj_description(c.oid, 'pg_class'), c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind IN ('r','p','f','v','m','S') ORDER BY c.relname`,
      [schema],
    );
    const routines = await rowsOf(
      session,
      `SELECT p.proname, pg_get_function_identity_arguments(p.oid), obj_description(p.oid, 'pg_proc'), p.oid
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = $1 AND p.prokind <> 'a' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.deptype = 'e')
       ORDER BY p.proname`,
      [schema],
    );
    return [
      ...relations.map((r): DbObject => ({ kind: kinds[r[0]!][0], detail: kinds[r[0]!][1], name: r[1]!, comment: r[2] ?? '', id: r[3]! })),
      ...routines.map((r): DbObject => ({ kind: 'routine', name: r[0]!, detail: `(${r[1]})`, comment: r[2] ?? '', id: r[3]! })),
    ];
  },

  async table(session, schema, name) {
    const oid = await relationId(session, schema, name);
    const columns = await columnsOf(session, oid);
    const indexRows = await rowsOf(
      session,
      `SELECT c.relname, i.indisunique, i.indisprimary, i.indpred IS NULL AND i.indexprs IS NULL AND i.indisvalid,
         (SELECT json_agg(pg_get_indexdef(i.indexrelid, n, true) ORDER BY n) FROM generate_series(1, i.indnkeyatts) n),
         (SELECT json_agg(a.attname ORDER BY k.n) FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(num, n)
            JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.num WHERE k.n <= i.indnkeyatts)
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = $1::oid ORDER BY i.indisprimary DESC, c.relname`,
      [oid],
    );
    const indexes = indexRows.map((r): Index => {
      const usableAsKey = r[3] === 'true';
      return { name: r[0]!, unique: r[1] === 'true', primary: r[2] === 'true', usableAsKey, columns: JSON.parse((usableAsKey ? r[5] : r[4]) ?? '[]') };
    });
    return {
      schema,
      name,
      columns,
      indexes,
      foreignKeys: (await rowsOf(session, foreignKeySql('c.conrelid'), [oid])).map(toForeignKey),
      referencedBy: (await rowsOf(session, foreignKeySql('c.confrelid'), [oid])).map(toForeignKey),
      key: chooseKey({ columns, indexes }),
    } satisfies TableInfo;
  },

  async schemaTables(session, schema) {
    const rows = await rowsOf(
      session,
      `SELECT c.relname, json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod)) ORDER BY a.attnum)
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
       WHERE n.nspname = $1 AND c.relkind IN ('r','p','f','v','m') AND a.attnum > 0 AND NOT a.attisdropped GROUP BY c.relname ORDER BY c.relname`,
      [schema],
    );
    return rows.map((r): SchemaTable => ({ name: r[0]!, columns: JSON.parse(r[1]!) }));
  },

  async ddl(session, schema, object) {
    if (object.kind === 'table') {
      return tableDdl(session, schema, object);
    }
    const name = qualified(schema, object.name, 'postgres');
    if (object.kind === 'view') {
      const [[definition]] = await rowsOf(session, 'SELECT pg_get_viewdef($1::oid, true)', [object.id]);
      return `CREATE ${object.detail === 'materialized' ? 'MATERIALIZED VIEW' : 'OR REPLACE VIEW'} ${name} AS\n${definition}\n`;
    }
    if (object.kind === 'routine') {
      const [[definition]] = await rowsOf(session, 'SELECT pg_get_functiondef($1::oid)', [object.id]);
      return `${definition!.trimEnd()};\n`;
    }
    const [[type, start, increment, min, max, cache, cycle]] = await rowsOf(
      session,
      `SELECT format_type(seqtypid, NULL), seqstart, seqincrement, seqmin, seqmax, seqcache, seqcycle FROM pg_sequence WHERE seqrelid = $1::oid`,
      [object.id],
    );
    return `CREATE SEQUENCE ${name}\n    AS ${type}\n    START WITH ${start}\n    INCREMENT BY ${increment}\n    MINVALUE ${min}\n    MAXVALUE ${max}\n    CACHE ${cache}${cycle === 'true' ? '\n    CYCLE' : ''};\n`;
  },
};
