import { formatRows, formats, type Format } from '../sql/format';
import type { Engine, ResultSet } from '../types';
import { button, el, vscode } from './dom';
import { Grid } from './grid';
import { ValuePane } from './valuePane';

interface Tab {
  title: string;
  result: ResultSet;
  engine: Engine;
}

let tabs: Tab[] = [];
let active = -1;

const strip = el('div', { className: 'tabs' });
const output = el('div', { className: 'output' });
const format = el('select', { title: 'Format for copy and export' }, ...formats.map((f) => el('option', { value: f }, f)));
const note = el('span', { className: 'note' });
const main = el('main');
const toolbar = el(
  'div',
  { className: 'toolbar' },
  format,
  button('Copy', 'Copy selection with header', () => copy(true)),
  button('Export…', 'Export this result', () => vscode.postMessage({ type: 'export', index: active, format: format.value })),
  button('Value', 'Toggle value and record view', () => pane.toggle()),
  note,
);
const grid = new Grid(main, { onCopy: () => copy(false), onFocusCell: () => pane.update() });
const pane = new ValuePane(main, grid);
document.body.append(strip, toolbar, main, output);

function copy(header: boolean): void {
  const tab = tabs[active];
  if (!tab) {
    return;
  }
  const { columns, rows } = grid.selection();
  const context = { columns: columns.map((i) => tab.result.fields[i].name), target: 'result', engine: tab.engine };
  vscode.postMessage({ type: 'copy', text: formatRows(format.value as Format, rows, context, header) });
}

function show(index: number): void {
  active = index;
  const tab = tabs[index];
  strip.replaceChildren(
    ...[{ title: 'Output' }, ...tabs].map(({ title }, i) => button(title, title, () => show(i - 1), i - 1 === active ? 'active' : '')),
  );
  output.hidden = !!tab;
  main.hidden = toolbar.hidden = !tab;
  if (tab) {
    note.textContent = `${tab.result.rows.length} row${tab.result.rows.length === 1 ? '' : 's'}${tab.result.truncated ? ' (limit reached, more rows exist)' : ''}`;
    grid.setData(
      tab.result.fields.map((f) => ({ name: f.name, type: '', key: false, nullable: true, foreign: false, options: [] })),
      tab.result.rows,
    );
  } else {
    output.scrollTop = output.scrollHeight;
  }
}

window.addEventListener('message', ({ data: message }) => {
  switch (message.type) {
    case 'start':
      tabs = [];
      show(-1);
      break;
    case 'result':
      tabs.push({ title: message.title, result: message.result, engine: message.engine });
      show(active < 0 ? 0 : active);
      break;
    case 'log':
      output.append(el('div', { className: `line ${message.level}` }, el('span', { className: 'time' }, message.time), message.text));
      while (output.childElementCount > 1000) {
        output.firstElementChild!.remove();
      }
      if (message.level === 'error') {
        show(-1);
      }
      output.scrollTop = output.scrollHeight;
      break;
  }
});

show(-1);
vscode.postMessage({ type: 'ready' });
