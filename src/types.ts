export type Engine = 'postgres' | 'mysql';
export type SslMode = 'disable' | 'require' | 'verify';
export type Cell = string | null;

export interface DataSource {
  id: string;
  name: string;
  engine: Engine;
  host: string;
  port: number;
  user: string;
  database: string;
  ssl: SslMode;
  readOnly: boolean;
}

export interface Field {
  name: string;
}

export interface ResultSet {
  fields: Field[];
  rows: Cell[][];
  command: string;
  affected: number | null;
  truncated: boolean;
}

export type ObjectKind = 'table' | 'view' | 'routine' | 'sequence';

export interface DbObject {
  kind: ObjectKind;
  name: string;
  detail: string;
  comment: string;
  id: string;
}

export interface Column {
  name: string;
  type: string;
  nullable: boolean;
  defaultValue: Cell;
  generated: boolean;
  binary: boolean;
  bit: boolean;
  comment: string;
  options: string[];
}

export interface Index {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
  usableAsKey: boolean;
}

export interface ForeignKey {
  name: string;
  schema: string;
  table: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
}

export interface TableInfo {
  schema: string;
  name: string;
  columns: Column[];
  indexes: Index[];
  foreignKeys: ForeignKey[];
  referencedBy: ForeignKey[];
  key: string[];
}

export interface SchemaTable {
  name: string;
  columns: { name: string; type: string }[];
}

export interface Changes {
  updates: { original: Cell[]; values: Record<number, Cell> }[];
  inserts: Record<number, Cell>[];
  deletes: Cell[][];
}

export interface GridColumn {
  name: string;
  type: string;
  key: boolean;
  nullable: boolean;
  foreign: boolean;
  options: string[];
}
