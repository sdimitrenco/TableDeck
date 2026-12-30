import type { Cell, DataSource, DbObject, Engine, Field, ResultSet, SchemaTable, TableInfo } from '../types';

export const PASSWORD_REQUIRED = 'PASSWORD_REQUIRED';

export interface QueryOptions {
  params?: unknown[];
  limit?: number;
}

export interface Session {
  query(sql: string, options?: QueryOptions): Promise<ResultSet[]>;
  stream(sql: string, onFields: (fields: Field[]) => void, onRows: (rows: Cell[][]) => Promise<void>): Promise<void>;
  cancel(): Promise<void>;
  close(): Promise<void>;
  onClose(listener: () => void): void;
  onNotice(listener: (message: string) => void): void;
}

export interface Driver {
  engine: Engine;
  connect(source: DataSource, password: string, database: string): Promise<Session>;
  databases(session: Session): Promise<string[]>;
  schemas(session: Session): Promise<string[]>;
  objects(session: Session, schema: string): Promise<DbObject[]>;
  table(session: Session, schema: string, name: string): Promise<TableInfo>;
  schemaTables(session: Session, schema: string): Promise<SchemaTable[]>;
  ddl(session: Session, schema: string, object: DbObject): Promise<string>;
}

export async function rowsOf(session: Session, sql: string, params: unknown[] = []): Promise<Cell[][]> {
  return (await session.query(sql, { params }))[0].rows;
}

export function chooseKey(table: Pick<TableInfo, 'columns' | 'indexes'>): string[] {
  const required = new Set(table.columns.filter((c) => !c.nullable).map((c) => c.name));
  const primary = table.indexes.find((i) => i.primary);
  const unique = table.indexes.find((i) => i.unique && i.usableAsKey && i.columns.every((c) => required.has(c)));
  return (primary ?? unique)?.columns ?? [];
}
