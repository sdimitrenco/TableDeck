import { formatRows, formats, type Format, type FormatContext } from '../sql/format';
import type { Cell, Column, Engine, GridColumn } from '../types';
import { button, el, separator, vscode } from './dom';
import { Grid } from './grid';
import { ValuePane } from './valuePane';

interface DataMessage {
  type: 'data';
  columns: GridColumn[];
  metadata: Column[];
  rows: Cell[][];
  offset: number;
  hasMore: boolean;
  editable: boolean;
  target: string;
  engine: Engine;
  where: string;
  orderBy: string;
  sort: { column: string; descending: boolean }[];
  pageSize: number;
  note: string;
}

let data: DataMessage | null = null;
let total: number | null = null;
let busy = false;
let dirty = false;

const status = el('div', { className: 'status' });
const where = el('input', { type: 'text', placeholder: 'WHERE  e.g. id > 100 AND status = \'new\'', spellcheck: false });
const orderBy = el('input', { type: 'text', placeholder: 'ORDER BY', spellcheck: false });
const pageSize = el('select', { title: 'Page size' }, ...[10, 100, 500, 1000, 5000].map((n) => el('option', { value: String(n) }, String(n))));
const format = el('select', { title: 'Format for copy and export' }, ...formats.map((f) => el('option', { value: f }, f)));
const search = el('input', { type: 'text', placeholder: 'Find in page', className: 'search', spellcheck: false });

const main = el('main');

const grid = new Grid(main, {
  onChange: () => refresh(true),
  onFocusCell: () => pane.update(),
  onSort: (column, additive) => vscode.postMessage({ type: 'sort', column, additive, where: where.value, dirty }),
  onOpenForeign: (column, row) => vscode.postMessage({ type: 'foreign', column, row }),
  onCopy: () => copy(false),
});
const pane = new ValuePane(main, grid);

function load(offset: number): void {
  grid.commitEditor();
  vscode.postMessage({ type: 'load', where: where.value, orderBy: orderBy.value, offset: Math.max(0, offset), pageSize: Number(pageSize.value), dirty });
}

function submit(): void {
  grid.commitEditor();
  if (dirty && !busy) {
    vscode.postMessage({ type: 'submit', changes: grid.changes() });
  }
}

function copy(header: boolean): void {
  if (!data) {
    return;
  }
  const { columns, rows } = grid.selection();
  const context: FormatContext = { columns: columns.map((i) => data!.columns[i].name), metadata: columns.map((i) => data!.metadata[i]), target: data.target, engine: data.engine };
  vscode.postMessage({ type: 'copy', text: formatRows(format.value as Format, rows, context, header) });
}

const first = button('«', 'First page', () => load(0));
const previous = button('‹', 'Previous page', () => load(data!.offset - Number(pageSize.value)));
const range = button('', 'Count all rows', () => vscode.postMessage({ type: 'count' }), 'range');
const next = button('›', 'Next page', () => load(data!.offset + data!.rows.length));
const last = button('»', 'Last page', () => vscode.postMessage({ type: 'last', dirty }));
const reload = button('Reload', 'Reload page (F5)', () => load(data?.offset ?? 0));
const stop = button('Stop', 'Cancel query', () => vscode.postMessage({ type: 'cancel' }), 'danger');
const add = button('+', 'Add row (Alt+Insert)', () => grid.addRow());
const remove = button('−', 'Delete selected rows (Ctrl+Y)', () => grid.deleteRows());
const revert = button('Revert', 'Revert selected (Ctrl+Alt+Z)', () => grid.revertSelection());
const setNull = button('NULL', 'Set NULL (Ctrl+Alt+N)', () => grid.setSelected(null));
const preview = button('Preview DML', 'Show the pending SQL', () => {
  grid.commitEditor();
  vscode.postMessage({ type: 'preview', changes: grid.changes() });
});
const submitButton = button('Submit', 'Submit changes (Ctrl+Enter)', submit, 'primary');

document.body.append(
  el(
    'div',
    { className: 'toolbar' },
    first, previous, range, next, last, pageSize, separator(),
    reload, stop, separator(),
    add, remove, revert, setNull, preview, submitButton, separator(),
    format,
    button('Copy', 'Copy selection with header', () => copy(true)),
    button('Export…', 'Export all rows matching the filter', () => vscode.postMessage({ type: 'export', format: format.value })),
    separator(),
    button('Related…', 'Open referenced or referencing rows', () => {
      const current = grid.current;
      if (current && !current.row.includes(undefined)) {
        vscode.postMessage({ type: 'related', row: current.row });
      }
    }),
    button('DDL', 'Show table DDL', () => vscode.postMessage({ type: 'ddl' })),
    button('Value', 'Toggle value and record view', () => pane.toggle()),
    search,
  ),
  el('div', { className: 'filters' }, where, orderBy),
  main,
  status,
);

function refresh(edited = false): void {
  if (edited) {
    const { updates, inserts, deletes } = grid.changes();
    const pending = updates.length + inserts.length + deletes.length;
    dirty = pending > 0;
    status.className = 'status';
    status.textContent = dirty ? `${pending} pending: ${updates.length} updated, ${inserts.length} added, ${deletes.length} deleted` : (data?.note ?? '');
    vscode.postMessage({ type: 'pending', changes: dirty ? grid.changes() : null });
  }
  const editable = !!data?.editable && !busy;
  for (const control of [add, remove, revert, setNull]) {
    control.disabled = !editable;
  }
  preview.disabled = submitButton.disabled = !dirty || busy;
  stop.disabled = !busy;
  reload.disabled = busy;
  const count = data?.rows.length ?? 0;
  const known = total ?? (data && !data.hasMore ? data.offset + count : null);
  range.textContent = data ? `${count ? data.offset + 1 : 0}–${data.offset + count} of ${known ?? `${data.offset + count}+`}` : '…';
  first.disabled = previous.disabled = busy || !data?.offset;
  next.disabled = last.disabled = busy || !data?.hasMore;
}

window.addEventListener('message', ({ data: message }) => {
  switch (message.type) {
    case 'busy':
      busy = message.busy;
      grid.editable = !!data?.editable && !busy;
      document.body.classList.toggle('busy', busy);
      if (busy) {
        status.className = 'status';
        status.textContent = 'Running…';
      }
      break;
    case 'data': {
      const filterChanged = !data || data.where !== message.where;
      data = message as DataMessage;
      total = filterChanged ? null : total;
      dirty = false;
      where.value = data.where;
      orderBy.value = data.orderBy;
      if (![...pageSize.options].some((o) => o.value === String(data!.pageSize))) {
        pageSize.append(el('option', { value: String(data.pageSize) }, String(data.pageSize)));
      }
      pageSize.value = String(data.pageSize);
      grid.editable = data.editable;
      grid.sort = data.sort;
      grid.setData(data.columns, data.rows, data.offset);
      status.className = 'status';
      status.textContent = data.note;
      if (document.activeElement === document.body) {
        grid.focusGrid();
      }
      break;
    }
    case 'count':
      total = message.total;
      status.textContent = data?.note ?? '';
      break;
    case 'status':
      status.className = message.error ? 'status error' : 'status';
      status.textContent = message.text;
      break;
  }
  refresh();
});

for (const input of [where, orderBy]) {
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.stopPropagation();
      load(0);
    }
  });
}
pageSize.onchange = () => load(data?.offset ?? 0);
search.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.stopPropagation();
    search.classList.toggle('missing', !!search.value && !grid.find(search.value, event.shiftKey));
  }
});
window.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    submit();
  } else if (event.key === 'F5') {
    load(data?.offset ?? 0);
  } else if ((event.ctrlKey || event.metaKey) && event.code === 'KeyF') {
    search.focus();
    search.select();
  } else {
    return;
  }
  event.preventDefault();
});

refresh();
vscode.postMessage({ type: 'ready' });
