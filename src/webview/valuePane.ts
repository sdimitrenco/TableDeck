import { button, el } from './dom';
import type { Grid } from './grid';

export class ValuePane {
  private element = el('aside', { className: 'value-pane', hidden: true });
  private title = el('strong');
  private text = el('textarea', { spellcheck: false });
  private record = el('div', { className: 'record' });
  private apply = button('Apply', 'Write the text to the selected cell', () => this.grid.setCurrent(this.text.value));

  constructor(
    container: HTMLElement,
    private grid: Grid,
  ) {
    const format = button('Format JSON', 'Pretty-print the value', () => {
      try {
        this.text.value = JSON.stringify(JSON.parse(this.text.value), null, 2);
      } catch {
        this.title.textContent = 'Not valid JSON';
      }
    });
    this.element.append(el('div', { className: 'pane-bar' }, this.title, format, this.apply), this.text, el('div', { className: 'pane-bar' }, el('strong', {}, 'Record')), this.record);
    container.append(this.element);
  }

  toggle(): void {
    this.element.hidden = !this.element.hidden;
    this.update();
  }

  update(): void {
    if (this.element.hidden) {
      return;
    }
    const current = this.grid.current;
    this.title.textContent = current ? `${current.column.name}: ${current.column.type || 'value'}` : '';
    this.text.value = current?.value ?? '';
    this.text.placeholder = current?.value === null ? '<null>' : '';
    this.text.readOnly = !this.grid.editable;
    this.apply.disabled = !this.grid.editable || !current;
    this.record.replaceChildren(
      ...(current?.row ?? []).flatMap((value, i) => [
        el('span', { className: 'name' }, this.grid.columns[i].name),
        el('span', { className: value == null ? 'placeholder' : '' }, value === null ? '<null>' : value === undefined ? '<default>' : value.slice(0, 1000)),
      ]),
    );
  }
}
