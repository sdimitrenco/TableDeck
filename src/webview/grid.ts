import type { Cell, Changes, GridColumn } from '../types';
import { el } from './dom';

const ROW_HEIGHT = 24;
const OVERSCAN = 12;
const MAX_CELL_TEXT = 300;

type RowState = 'clean' | 'new' | 'deleted';

interface Row {
  original: Cell[] | null;
  values: (Cell | undefined)[];
  state: RowState;
}

export interface GridOptions {
  onChange?: () => void;
  onFocusCell?: () => void;
  onSort?: (column: string, additive: boolean) => void;
  onOpenForeign?: (column: number, row: Cell[]) => void;
  onCopy: () => void;
}

export class Grid {
  columns: GridColumn[] = [];
  editable = false;
  sort: { column: string; descending: boolean }[] = [];
  private rows: Row[] = [];
  private widths: number[] = [];
  private offset = 0;
  private focus = { row: 0, column: 0 };
  private anchor = { row: 0, column: 0 };
  private editor: HTMLElement | null = null;
  private dragging = false;
  private scroller = el('div', { className: 'grid', tabIndex: 0 });
  private header = el('div', { className: 'grid-header' });
  private body = el('div', { className: 'grid-body' });

  constructor(
    container: HTMLElement,
    private options: GridOptions,
  ) {
    this.scroller.append(this.header, this.body);
    container.append(this.scroller);
    this.scroller.addEventListener('scroll', () => this.render());
    this.scroller.addEventListener('keydown', (event) => this.onKey(event));
    this.scroller.addEventListener('paste', (event) => this.onPaste(event));
    this.body.addEventListener('mousedown', (event) => this.onMouseDown(event));
    this.body.addEventListener('mouseover', (event) => this.onMouseOver(event));
    window.addEventListener('mouseup', () => (this.dragging = false));
    new ResizeObserver(() => this.render()).observe(this.scroller);
  }

  setData(columns: GridColumn[], rows: Cell[][], offset = 0): void {
    const sameShape = columns.length === this.columns.length && columns.every((c, i) => c.name === this.columns[i].name);
    this.closeEditor();
    this.columns = columns;
    this.offset = offset;
    this.rows = rows.map((values) => ({ original: values, values: [...values], state: 'clean' }));
    if (!sameShape) {
      this.widths = columns.map((c, i) => this.initialWidth(c, i));
      this.scroller.scrollLeft = 0;
      this.focus = { row: 0, column: 0 };
    }
    this.scroller.scrollTop = 0;
    this.select(Math.min(this.focus.row, Math.max(0, rows.length - 1)), this.focus.column);
  }

  private initialWidth(column: GridColumn, index: number): number {
    const longest = this.rows.slice(0, 100).reduce((max, row) => Math.max(max, (row.values[index] ?? '').length), column.name.length + 6);
    return Math.min(360, Math.max(60, longest * 7.5 + 18));
  }

  get current(): { value: Cell | undefined; column: GridColumn; row: (Cell | undefined)[]; index: number } | null {
    const row = this.rows[this.focus.row];
    const column = this.columns[this.focus.column];
    return row && column ? { value: row.values[this.focus.column], column, row: row.values, index: this.focus.column } : null;
  }

  focusGrid(): void {
    this.scroller.focus();
  }

  changes(): Changes {
    const changes: Changes = { updates: [], inserts: [], deletes: [] };
    for (const row of this.rows) {
      if (row.state === 'new') {
        changes.inserts.push(this.touched(row));
      } else if (row.state === 'deleted') {
        changes.deletes.push(row.original!);
      } else {
        const values = this.touched(row);
        if (Object.keys(values).length) {
          changes.updates.push({ original: row.original!, values });
        }
      }
    }
    return changes;
  }

  private touched(row: Row): Record<number, Cell> {
    const values: Record<number, Cell> = {};
    row.values.forEach((value, i) => {
      if (value !== undefined && (!row.original || value !== row.original[i])) {
        values[i] = value;
      }
    });
    return values;
  }

  selection(): { columns: number[]; rows: Cell[][] } {
    const { top, bottom, left, right } = this.range();
    const columns = this.columns.map((_, i) => i).slice(left, right + 1);
    return { columns, rows: this.rows.slice(top, bottom + 1).map((row) => columns.map((i) => row.values[i] ?? null)) };
  }

  addRow(): void {
    if (!this.editable) {
      return;
    }
    const position = this.rows.length ? this.focus.row + 1 : 0;
    this.rows.splice(position, 0, { original: null, values: this.columns.map(() => undefined), state: 'new' });
    this.select(position, 0);
    this.changed();
  }

  deleteRows(): void {
    if (!this.editable) {
      return;
    }
    const { top, bottom } = this.range();
    for (let i = bottom; i >= top; i--) {
      const row = this.rows[i];
      if (row?.state === 'new') {
        this.rows.splice(i, 1);
      } else if (row) {
        row.state = 'deleted';
      }
    }
    this.select(Math.max(0, Math.min(top, this.rows.length - 1)), this.focus.column);
    this.changed();
  }

  revertSelection(): void {
    const { top, bottom, left, right } = this.range();
    for (let i = bottom; i >= top; i--) {
      const row = this.rows[i];
      if (!row) {
        continue;
      }
      if (row.state === 'deleted') {
        row.state = 'clean';
        continue;
      }
      for (let c = left; c <= right; c++) {
        row.values[c] = row.original ? row.original[c] : undefined;
      }
    }
    this.changed();
  }

  setSelected(value: Cell): void {
    if (!this.editable) {
      return;
    }
    const { top, bottom, left, right } = this.range();
    for (let r = top; r <= bottom; r++) {
      for (let c = left; c <= right; c++) {
        this.assign(r, c, value);
      }
    }
    this.changed();
  }

  setCurrent(value: Cell): void {
    this.assign(this.focus.row, this.focus.column, value);
    this.changed();
  }

  find(text: string, backwards = false): boolean {
    const needle = text.toLowerCase();
    const total = this.rows.length * this.columns.length;
    const start = this.focus.row * this.columns.length + this.focus.column;
    for (let step = 1; step <= total; step++) {
      const position = (start + (backwards ? total - step : step)) % total;
      const row = Math.floor(position / this.columns.length);
      const column = position % this.columns.length;
      if (this.rows[row].values[column]?.toLowerCase().includes(needle)) {
        this.select(row, column);
        return true;
      }
    }
    return false;
  }

  private assign(rowIndex: number, column: number, value: Cell): void {
    const row = this.rows[rowIndex];
    if (this.editable && row && row.state !== 'deleted' && column < this.columns.length) {
      row.values[column] = value;
    }
  }

  private changed(): void {
    this.render();
    this.options.onChange?.();
    this.options.onFocusCell?.();
  }

  private range() {
    return {
      top: Math.min(this.focus.row, this.anchor.row),
      bottom: Math.max(this.focus.row, this.anchor.row),
      left: Math.min(this.focus.column, this.anchor.column),
      right: Math.max(this.focus.column, this.anchor.column),
    };
  }

  private select(row: number, column: number, extend = false): void {
    this.focus = {
      row: Math.max(0, Math.min(row, this.rows.length - 1)),
      column: Math.max(0, Math.min(column, this.columns.length - 1)),
    };
    if (!extend) {
      this.anchor = { ...this.focus };
    }
    this.reveal();
    this.render();
    this.options.onFocusCell?.();
  }

  private gutter(): number {
    return Math.max(44, String(this.offset + this.rows.length).length * 8 + 20);
  }

  private reveal(): void {
    const top = this.focus.row * ROW_HEIGHT;
    const viewHeight = this.scroller.clientHeight - ROW_HEIGHT;
    if (top < this.scroller.scrollTop) {
      this.scroller.scrollTop = top;
    } else if (top + ROW_HEIGHT > this.scroller.scrollTop + viewHeight) {
      this.scroller.scrollTop = top + ROW_HEIGHT - viewHeight;
    }
    const left = this.widths.slice(0, this.focus.column).reduce((a, b) => a + b, 0);
    const right = left + (this.widths[this.focus.column] ?? 0);
    const viewWidth = this.scroller.clientWidth - this.gutter();
    if (left < this.scroller.scrollLeft) {
      this.scroller.scrollLeft = left;
    } else if (right > this.scroller.scrollLeft + viewWidth) {
      this.scroller.scrollLeft = Math.min(left, right - viewWidth);
    }
  }

  render(): void {
    if (this.editor) {
      return;
    }
    const gutter = this.gutter();
    const width = gutter + this.widths.reduce((a, b) => a + b, 0);
    this.renderHeader(gutter, width);
    this.body.style.height = `${this.rows.length * ROW_HEIGHT}px`;
    this.body.style.width = `${width}px`;
    const first = Math.max(0, Math.floor(this.scroller.scrollTop / ROW_HEIGHT) - OVERSCAN);
    const last = Math.min(this.rows.length, first + Math.ceil(this.scroller.clientHeight / ROW_HEIGHT) + OVERSCAN * 2);
    const visible: HTMLElement[] = [];
    for (let i = first; i < last; i++) {
      visible.push(this.renderRow(i, gutter));
    }
    this.body.replaceChildren(...visible);
  }

  private renderHeader(gutter: number, width: number): void {
    const corner = el('div', { className: 'cell gutter' });
    corner.style.width = `${gutter}px`;
    const cells = this.columns.map((column, i) => {
      const order = this.sort.find((s) => s.column === column.name);
      const label = el('span', { className: 'label' }, ...(column.key || column.foreign ? [el('span', { className: 'badge' }, column.key ? 'KEY' : 'FK')] : []), column.name);
      const cell = el('div', { className: 'cell', title: `${column.name}\n${column.type}` }, label, el('span', { className: 'sort' }, order ? (order.descending ? '▼' : '▲') : ''));
      const handle = el('span', { className: 'resize' });
      handle.onpointerdown = (event) => this.startResize(event, i);
      handle.onclick = (event) => event.stopPropagation();
      cell.append(handle);
      cell.style.width = `${this.widths[i]}px`;
      cell.onclick = (event) => this.options.onSort?.(column.name, event.altKey || event.shiftKey);
      return cell;
    });
    this.header.style.width = `${width}px`;
    this.header.replaceChildren(corner, ...cells);
  }

  private startResize(event: PointerEvent, column: number): void {
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = this.widths[column];
    const move = (e: PointerEvent) => {
      this.widths[column] = Math.max(30, startWidth + e.clientX - startX);
      this.render();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', () => window.removeEventListener('pointermove', move), { once: true });
  }

  private renderRow(index: number, gutter: number): HTMLElement {
    const row = this.rows[index];
    const { top, bottom, left, right } = this.range();
    const number = el('div', { className: 'cell gutter' }, row.state === 'new' ? '+' : row.state === 'deleted' ? '−' : String(this.offset + index + 1));
    number.dataset.row = String(index);
    number.style.width = `${gutter}px`;
    const element = el('div', { className: `row ${row.state}` }, number);
    element.style.top = `${index * ROW_HEIGHT}px`;
    row.values.forEach((value, column) => {
      const cell = el('div', { className: 'cell' });
      if (value === null || value === undefined) {
        cell.textContent = value === null ? '<null>' : '<default>';
        cell.classList.add('placeholder');
      } else {
        cell.textContent = value.slice(0, MAX_CELL_TEXT).replace(/\r?\n/g, '↵');
      }
      if (/^(small|big)?(int|serial)|numeric|decimal|double|real|float/i.test(this.columns[column].type)) {
        cell.classList.add('number');
      }
      if (row.original && value !== row.original[column]) {
        cell.classList.add('modified');
      }
      if (index >= top && index <= bottom && column >= left && column <= right) {
        cell.classList.add('selected');
      }
      if (index === this.focus.row && column === this.focus.column) {
        cell.classList.add('focused');
      }
      cell.dataset.row = String(index);
      cell.dataset.column = String(column);
      cell.style.width = `${this.widths[column]}px`;
      element.append(cell);
    });
    return element;
  }

  private position(event: Event): { row: number; column: number | null } | null {
    const cell = (event.target as HTMLElement).closest<HTMLElement>('.cell');
    if (!cell?.dataset.row) {
      return null;
    }
    return { row: Number(cell.dataset.row), column: cell.dataset.column === undefined ? null : Number(cell.dataset.column) };
  }

  private onMouseDown(event: MouseEvent): void {
    if ((event.target as HTMLElement).closest('.cell-editor')) {
      return;
    }
    this.commitEditor();
    const position = this.position(event);
    if (!position) {
      return;
    }
    event.preventDefault();
    this.scroller.focus();
    if (position.column === null) {
      const anchorRow = event.shiftKey ? this.anchor.row : position.row;
      this.anchor = { row: anchorRow, column: 0 };
      this.select(position.row, this.columns.length - 1, true);
      return;
    }
    const inRange = this.range();
    const keep =
      event.button === 2 &&
      position.row >= inRange.top && position.row <= inRange.bottom &&
      position.column >= inRange.left && position.column <= inRange.right;
    if (!keep) {
      this.select(position.row, position.column, event.shiftKey);
    }
    if (event.button === 0 && event.detail === 2) {
      this.edit();
      return;
    }
    this.dragging = event.button === 0;
    if (event.ctrlKey || event.metaKey) {
      this.dragging = false;
      this.openForeign();
    }
  }

  private onMouseOver(event: MouseEvent): void {
    const position = this.dragging ? this.position(event) : null;
    if (position && position.column !== null && (position.row !== this.focus.row || position.column !== this.focus.column)) {
      this.select(position.row, position.column, true);
    }
  }

  openForeign(): void {
    const row = this.rows[this.focus.row];
    if (row?.original) {
      this.options.onOpenForeign?.(this.focus.column, row.original);
    }
  }

  private onKey(event: KeyboardEvent): void {
    if (this.editor) {
      return;
    }
    const control = event.ctrlKey || event.metaKey;
    const page = Math.max(1, Math.floor(this.scroller.clientHeight / ROW_HEIGHT) - 2);
    const move = (row: number, column: number) => this.select(this.focus.row + row, this.focus.column + column, event.shiftKey && event.key !== 'Tab');
    const actions: Record<string, () => void> = {
      ArrowUp: () => move(control ? -this.rows.length : -1, 0),
      ArrowDown: () => move(control ? this.rows.length : 1, 0),
      ArrowLeft: () => move(0, control ? -this.columns.length : -1),
      ArrowRight: () => move(0, control ? this.columns.length : 1),
      PageUp: () => move(-page, 0),
      PageDown: () => move(page, 0),
      Home: () => move(control ? -this.rows.length : 0, -this.columns.length),
      End: () => move(control ? this.rows.length : 0, this.columns.length),
      Tab: () => move(0, event.shiftKey ? -1 : 1),
      F2: () => this.edit(),
    };
    if (event.altKey && control && event.code === 'KeyN') {
      this.setSelected(null);
    } else if (event.altKey && control && event.code === 'KeyZ') {
      this.revertSelection();
    } else if (event.altKey && event.key === 'Insert') {
      this.addRow();
    } else if (control && event.code === 'KeyY') {
      this.deleteRows();
    } else if (control && event.code === 'KeyB') {
      this.openForeign();
    } else if (control && event.code === 'KeyC') {
      this.options.onCopy();
    } else if (control && event.code === 'KeyA') {
      this.anchor = { row: 0, column: 0 };
      this.focus = { row: this.rows.length - 1, column: this.columns.length - 1 };
      this.render();
    } else if (event.key === 'Enter' && !control) {
      this.edit();
    } else if (actions[event.key]) {
      actions[event.key]();
    } else if (event.key.length === 1 && !control && !event.altKey) {
      this.edit(event.key);
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  private onPaste(event: ClipboardEvent): void {
    const text = event.clipboardData?.getData('text/plain');
    if (this.editor || !this.editable || !text) {
      return;
    }
    event.preventDefault();
    const lines = text.replace(/\r?\n$/, '').split(/\r?\n/).map((line) => line.split('\t'));
    const { top, left } = this.range();
    if (lines.length === 1 && lines[0].length === 1) {
      this.setSelected(lines[0][0]);
      return;
    }
    lines.forEach((cells, r) => {
      if (top + r >= this.rows.length) {
        this.rows.push({ original: null, values: this.columns.map(() => undefined), state: 'new' });
      }
      cells.forEach((value, c) => this.assign(top + r, left + c, value));
    });
    this.changed();
  }

  private edit(initial?: string): void {
    const current = this.current;
    const row = this.rows[this.focus.row];
    if (!this.editable || !current || row.state === 'deleted' || this.editor) {
      return;
    }
    this.reveal();
    this.render();
    const cell = this.body.querySelector<HTMLElement>(`.cell[data-row="${this.focus.row}"][data-column="${this.focus.column}"]`);
    if (!cell) {
      return;
    }
    const value = initial ?? current.value ?? '';
    const input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement = current.column.options.length
      ? el('select', {}, ...(current.column.nullable ? [el('option', { value: '\0' }, '<null>')] : []), ...current.column.options.map((o) => el('option', { value: o }, o)))
      : value.includes('\n')
        ? el('textarea')
        : el('input', { type: 'text' });
    input.className = 'cell-editor';
    input.value = initial === undefined && current.value === null && input instanceof HTMLSelectElement ? '\0' : value;
    if (input instanceof HTMLSelectElement && input.selectedIndex < 0) {
      input.selectedIndex = 0;
    }
    const before = input.value;
    this.editor = input;
    this.commit = (save) => {
      this.closeEditor();
      if (save && (input.value !== before || initial !== undefined)) {
        this.setCurrent(input.value === '\0' ? null : input.value);
      } else {
        this.render();
      }
    };
    input.addEventListener('keydown', (event) => {
      const key = (event as KeyboardEvent).key;
      const modified = (event as KeyboardEvent).shiftKey || (event as KeyboardEvent).altKey;
      if (key === 'Escape') {
        this.commit?.(false);
      } else if (key === 'Tab' || (key === 'Enter' && !(modified && input instanceof HTMLTextAreaElement))) {
        const submit = (event as KeyboardEvent).ctrlKey || (event as KeyboardEvent).metaKey;
        this.commit?.(true);
        if (submit) {
          this.scroller.focus();
          return;
        }
        this.select(this.focus.row + (key === 'Enter' ? 1 : 0), this.focus.column + (key === 'Tab' ? ((event as KeyboardEvent).shiftKey ? -1 : 1) : 0));
      } else {
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      this.scroller.focus();
    });
    input.addEventListener('blur', () => this.commitEditor());
    cell.classList.add('editing');
    cell.replaceChildren(input);
    input.focus();
    if (initial === undefined && !(input instanceof HTMLSelectElement)) {
      input.select();
    }
  }

  private commit: ((save: boolean) => void) | null = null;

  commitEditor(): void {
    if (this.editor) {
      this.commit?.(true);
    }
  }

  private closeEditor(): void {
    this.editor = null;
    this.commit = null;
  }
}
