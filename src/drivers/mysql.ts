import mysql, { type Connection, type ConnectionOptions, type FieldPacket } from 'mysql2';
import { quoteIdent } from '../sql/quote';
import type { Cell, Column, DataSource, DbObject, Field, ForeignKey, Index, ResultSet, SchemaTable } from '../types';
import { chooseKey, rowsOf, type Driver, type QueryOptions, type Session } from './driver';

const BINARY_CHARSET = 63;
const BIT = 16;
const GEOMETRY = 255;
const stringTypes = new Set([15, 249, 250, 251, 252, 253, 254]);

type Packet = FieldPacket & { characterSet?: number; columnType?: number };
type Header = { affectedRows: number; info?: string };

function connectionOptions(source: DataSource, password: string, database: string): ConnectionOptions {
  return {
    host: source.host,
    port: source.port,
    user: source.user,
    password,
    database: database || undefined,
    charset: 'utf8mb4',
    connectTimeout: 10_000,
    enableKeepAlive: true,
    ssl: source.ssl === 'disable' ? undefined : { rejectUnauthorized: source.ssl === 'verify' },
  };
}

function decode(value: Buffer | null, field: Packet): Cell {
  if (value === null) {
    return null;
  }
  if (field.columnType === BIT) {
    return value.length ? BigInt(`0x${value.toString('hex')}`).toString() : '0';
  }
  if (field.columnType === GEOMETRY || (field.characterSet === BINARY_CHARSET && stringTypes.has(field.columnType ?? 0))) {
    return `0x${value.toString('hex')}`;
  }
  return value.toString('utf8');
}

const decodeRow = (row: (Buffer | null)[], fields: Packet[]) => row.map((value, i) => decode(value, fields[i]));

const rawQuery = (sql: string) => ({ sql, rowsAsArray: true, typeCast: (field: { buffer(): Buffer | null }) => field.buffer() });

class MysqlSession implements Session {
  private currentLimit: number | undefined;
  private noticeListeners: ((message: string) => void)[] = [];

  constructor(
    private connection: Connection,
    private source: DataSource,
    private password: string,
  ) {
    connection.on('error', () => undefined);
  }

  async query(sql: string, { params, limit }: QueryOptions = {}): Promise<ResultSet[]> {
    if (limit !== this.currentLimit) {
      await this.run(`SET SQL_SELECT_LIMIT = ${limit === undefined ? 'DEFAULT' : limit + 1}`);
      this.currentLimit = limit;
    }
    const [payload, fields] = await this.run(sql, params);
    const multiple = Array.isArray(fields) && fields.some((f) => f === undefined || Array.isArray(f));
    const payloads = multiple ? (payload as unknown[]) : [payload];
    const fieldSets = (multiple ? fields : [fields]) as (Packet[] | undefined)[];
    return payloads.map((part, i) => this.toResult(part, fieldSets[i], sql, limit));
  }

  private toResult(payload: unknown, fields: Packet[] | undefined, sql: string, limit?: number): ResultSet {
    const command = /^\W*(\w+)/.exec(sql)?.[1].toUpperCase() ?? '';
    if (!Array.isArray(payload) || !fields) {
      const header = payload as Header;
      if (header.info) {
        this.noticeListeners.forEach((listener) => listener(header.info!));
      }
      return { fields: [], rows: [], command, affected: header.affectedRows, truncated: false };
    }
    const rows = limit === undefined ? payload : payload.slice(0, limit);
    return {
      fields: fields.map((f) => ({ name: f.name })),
      rows: rows.map((row) => decodeRow(row, fields)),
      command,
      affected: null,
      truncated: payload.length > rows.length,
    };
  }

  private run(sql: string, params?: unknown[]): Promise<[unknown, unknown]> {
    return new Promise((resolve, reject) => {
      this.connection.query({ ...rawQuery(sql), values: params } as never, (error: Error | null, rows: unknown, fields: unknown) =>
        error ? reject(error) : resolve([rows, fields]),
      );
    });
  }

  async stream(sql: string, onFields: (fields: Field[]) => void, onRows: (rows: Cell[][]) => Promise<void>): Promise<void> {
    if (this.currentLimit !== undefined) {
      await this.run('SET SQL_SELECT_LIMIT = DEFAULT');
      this.currentLimit = undefined;
    }
    let fields: Packet[] = [];
    const query = this.connection.query(rawQuery(sql) as never);
    query.on('fields', (packets: unknown) => {
      fields = packets as Packet[];
      onFields(fields.map((f) => ({ name: f.name })));
    });
    let batch: Cell[][] = [];
    for await (const row of query.stream({ highWaterMark: 1000 })) {
      batch.push(decodeRow(row, fields));
      if (batch.length === 1000) {
        await onRows(batch);
        batch = [];
      }
    }
    if (batch.length) {
      await onRows(batch);
    }
  }

  async cancel(): Promise<void> {
    const helper = await open(this.source, this.password, '');
    await new Promise<void>((resolve, reject) => helper.query(`KILL QUERY ${Number(this.connection.threadId)}`, (e) => (e ? reject(e) : resolve())));
    helper.end();
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.connection.end(() => resolve()));
  }

  onClose(listener: () => void): void {
    this.connection.on('end', listener);
    this.connection.on('error', listener);
  }

  onNotice(listener: (message: string) => void): void {
    this.noticeListeners.push(listener);
  }
}

function open(source: DataSource, password: string, database: string): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const connection = mysql.createConnection(connectionOptions(source, password, database));
    connection.connect((error) => (error ? reject(error) : resolve(connection)));
  });
}

const foreignKeySql = (side: 'k.TABLE' | 'k.REFERENCED_TABLE') => `
  SELECT k.CONSTRAINT_NAME, k.TABLE_SCHEMA, k.TABLE_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.COLUMN_NAME, k.REFERENCED_COLUMN_NAME
  FROM information_schema.KEY_COLUMN_USAGE k
  WHERE ${side}_SCHEMA = ? AND ${side}_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
  ORDER BY k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`;

function toForeignKeys(rows: Cell[][]): ForeignKey[] {
  const keys = new Map<string, ForeignKey>();
  for (const [name, schema, table, refSchema, refTable, column, refColumn] of rows as string[][]) {
    const id = JSON.stringify([schema, table, name]);
    const key = keys.get(id) ?? { name, schema, table, refSchema, refTable, columns: [], refColumns: [] };
    key.columns.push(column);
    key.refColumns.push(refColumn);
    keys.set(id, key);
  }
  return [...keys.values()];
}

function enumOptions(type: string): string[] {
  return type.startsWith('enum(') ? [...type.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replaceAll("''", "'")) : [];
}

export const mysqlDriver: Driver = {
  engine: 'mysql',

  async connect(source, password, database) {
    const session = new MysqlSession(await open(source, password, database), source, password);
    if (source.readOnly) {
      await session.query('SET SESSION TRANSACTION READ ONLY');
    }
    return session;
  },

  async databases() {
    return [];
  },

  async schemas(session) {
    const rows = await rowsOf(
      session,
      `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA
       ORDER BY SCHEMA_NAME IN ('information_schema','mysql','performance_schema','sys'), SCHEMA_NAME`,
    );
    return rows.map((r) => r[0]!);
  },

  async objects(session, schema) {
    const tables = await rowsOf(session, 'SELECT TABLE_NAME, TABLE_TYPE, TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME', [schema]);
    const routines = await rowsOf(
      session,
      'SELECT ROUTINE_NAME, ROUTINE_TYPE, ROUTINE_COMMENT FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME',
      [schema],
    );
    return [
      ...tables.map(([name, type, comment]): DbObject => {
        const view = type!.includes('VIEW');
        return { kind: view ? 'view' : 'table', name: name!, detail: '', comment: view ? '' : (comment ?? ''), id: name! };
      }),
      ...routines.map(([name, type, comment]): DbObject => ({ kind: 'routine', name: name!, detail: type!.toLowerCase(), comment: comment ?? '', id: `${type}:${name}` })),
    ];
  },

  async table(session, schema, name) {
    const columnRows = await rowsOf(
      session,
      `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT, DATA_TYPE
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [schema, name],
    );
    if (!columnRows.length) {
      throw new Error(`${schema}.${name} does not exist`);
    }
    const columns = columnRows.map(
      (r): Column => ({
        name: r[0]!,
        type: r[1]!,
        nullable: r[2] === 'YES',
        defaultValue: /auto_increment/i.test(r[4] ?? '') ? 'AUTO_INCREMENT' : r[3],
        generated: /(virtual|stored|persistent) generated|^(virtual|persistent|stored)$/i.test(r[4] ?? ''),
        binary: /binary|blob|geometry|point|linestring|polygon/i.test(r[6]!),
        bit: r[6]!.toLowerCase() === 'bit',
        comment: r[5] ?? '',
        options: enumOptions(r[1]!),
      }),
    );
    const indexRows = await rowsOf(
      session,
      'SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SUB_PART FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX',
      [schema, name],
    );
    const indexes = new Map<string, Index>();
    for (const [indexName, nonUnique, column, prefix] of indexRows) {
      const index = indexes.get(indexName!) ?? { name: indexName!, unique: nonUnique === '0', primary: indexName === 'PRIMARY', usableAsKey: true, columns: [] };
      index.columns.push(column ?? '(expression)');
      index.usableAsKey &&= column !== null && prefix === null;
      indexes.set(indexName!, index);
    }
    const list = [...indexes.values()].sort((a, b) => Number(b.primary) - Number(a.primary));
    return {
      schema,
      name,
      columns,
      indexes: list,
      foreignKeys: toForeignKeys(await rowsOf(session, foreignKeySql('k.TABLE'), [schema, name])),
      referencedBy: toForeignKeys(await rowsOf(session, foreignKeySql('k.REFERENCED_TABLE'), [schema, name])),
      key: chooseKey({ columns, indexes: list }),
    };
  },

  async schemaTables(session, schema) {
    const rows = await rowsOf(
      session,
      'SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION',
      [schema],
    );
    const tables = new Map<string, SchemaTable>();
    for (const [table, name, type] of rows as string[][]) {
      const entry = tables.get(table) ?? { name: table, columns: [] };
      entry.columns.push({ name, type });
      tables.set(table, entry);
    }
    return [...tables.values()];
  },

  async ddl(session, schema, object) {
    const type = object.kind === 'routine' ? object.detail.toUpperCase() : object.kind.toUpperCase();
    const [{ fields, rows }] = await session.query(`SHOW CREATE ${type} ${quoteIdent(schema, 'mysql')}.${quoteIdent(object.name, 'mysql')}`);
    const definition = rows[0][fields.findIndex((f) => /^create /i.test(f.name))];
    if (!definition) {
      throw new Error(`No privilege to read the definition of ${object.name}`);
    }
    return object.kind === 'routine' ? `DELIMITER $$\n${definition}$$\nDELIMITER ;\n` : `${definition};\n`;
  },
};
