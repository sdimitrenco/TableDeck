import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseIdea } from '../src/idea';
import { completionContext, tableReferences } from '../src/sql/context';
import { matchesFilter } from '../src/sql/filter';
import { formatRows } from '../src/sql/format';
import { literal } from '../src/sql/quote';
import { splitStatements, statementAt, unsafeReason } from '../src/sql/scan';

const texts = (sql: string, engine: 'postgres' | 'mysql' = 'postgres') => splitStatements(sql, engine).map((s) => s.text);

test('splits around quotes, comments and dollar quoting', () => {
  assert.deepEqual(texts(`select ';', "a;b"; -- x;\nselect 2 /* ; /* ; */ ; */;`), [`select ';', "a;b"`, 'select 2 /* ; /* ; */ ; */']);
  assert.deepEqual(texts('do $x$ begin; end $x$; select $1; select 1'), ['do $x$ begin; end $x$', 'select $1', 'select 1']);
  assert.deepEqual(texts(`select E'\\';'; select '\\'; select 3`), [`select E'\\';'`, `select '\\'`, 'select 3']);
  assert.deepEqual(texts(`select '\\';' # ;\n; select \`a;b\``, 'mysql'), [`select '\\';' # ;`, 'select `a;b`']);
  assert.deepEqual(texts('DELIMITER $$\ncreate procedure p() begin select 1; end$$\nDELIMITER ;\nselect 2;', 'mysql'), ['create procedure p() begin select 1; end', 'select 2']);
  assert.deepEqual(texts('-- only a comment\n;;'), []);
});

test('finds the statement at the caret', () => {
  const sql = 'select 1;\n\nselect 2; ';
  const list = splitStatements(sql, 'postgres');
  assert.equal(statementAt(list, 3, sql)?.text, 'select 1');
  assert.equal(statementAt(list, 9, sql)?.text, 'select 1');
  assert.equal(statementAt(list, 10, sql)?.text, 'select 2');
  assert.equal(statementAt(list, sql.length, sql)?.text, 'select 2');
});

test('flags unsafe statements', () => {
  assert.equal(unsafeReason('delete from a -- where', 'postgres'), 'DELETE without WHERE');
  assert.equal(unsafeReason('update a set b = 1 where c = 2', 'postgres'), null);
  assert.equal(unsafeReason(`update a set b = 'where'`, 'mysql'), 'UPDATE without WHERE');
  assert.equal(unsafeReason('/* x */ drop table a', 'mysql'), 'DROP statement');
  assert.equal(unsafeReason('select * from a for update', 'postgres'), null);
});

test('escapes literals', () => {
  assert.equal(literal(`a'\\`, 'postgres'), `E'a''\\\\'`);
  assert.equal(literal(`a'\\`, 'mysql'), `'a''\\\\'`);
  assert.equal(literal(null, 'mysql'), 'NULL');
});

test('formats rows', () => {
  const context = { columns: ['a', 'b'], target: 't', engine: 'postgres' as const };
  assert.equal(formatRows('CSV', [['x,"y"', null], ['', '1']], context, true), 'a,b\n"x,""y""",\n"",1\n');
  assert.deepEqual(JSON.parse(formatRows('JSON', [['1', null], ['2', 'q"']], context, true)), [{ a: '1', b: null }, { a: '2', b: 'q"' }]);
  assert.equal(formatRows('SQL Inserts', [['1', null]], context, false), `INSERT INTO t ("a", "b") VALUES ('1', NULL);\n`);
});

test('resolves tables and aliases', () => {
  assert.deepEqual(tableReferences('select * from public.orders o join "Items" as i on true where x', 'postgres'), [
    { schema: 'public', table: 'orders', alias: 'o' },
    { schema: null, table: 'Items', alias: 'i' },
  ]);
  assert.deepEqual(tableReferences('select * from a, b x where 1', 'mysql').map((t) => t.alias), ['a', 'x']);
});

test('detects completion context', () => {
  const at = (sql: string) => completionContext(sql.replace('|', ''), sql.indexOf('|'), 'postgres');
  assert.equal(at('select * from or|')?.kind, 'table');
  assert.equal(at('select o.| from orders o')?.kind, 'member');
  assert.equal(at('select | from orders o')?.kind, 'expression');
  assert.equal(at('select * from orders o join items i on |')?.kind, 'join');
  assert.equal(at(`select 'from |`), null);
  assert.equal(at('select 1 -- from |'), null);
  const join = at('select * from orders o join items i on |');
  assert.deepEqual(join?.kind === 'join' && join.tables.map((t) => t.alias), ['o', 'i']);
});

test('imports PhpStorm data sources', () => {
  const block = (name: string, uuid: string, url: string) => `<data-source source="LOCAL" name="${name}" uuid="${uuid}"><jdbc-url>${url}</jdbc-url></data-source>`;
  const shared = block('a &amp; b', '1', 'jdbc:postgresql://db.host:5433/app?sslmode=require') + block('m', '2', 'jdbc:mariadb://localhost/shop') + block('s', '3', 'jdbc:sqlite:x.db');
  const local = '<data-source name="a" uuid="1"><user-name>bob</user-name></data-source>';
  const { sources, skipped } = parseIdea(shared, local);
  assert.deepEqual(sources[0], { name: 'a & b', engine: 'postgres', host: 'db.host', port: 5433, user: 'bob', database: 'app', ssl: 'require', readOnly: false });
  assert.equal(sources[1].port, 3306);
  assert.deepEqual(skipped, ['s (unsupported driver)']);
});

test('filters names by every word', () => {
  assert.ok(matchesFilter('am_accounts_preferences', 'ACC pref '));
  assert.ok(!matchesFilter('am_accounts', 'acc pref'));
});
