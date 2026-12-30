declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

export const vscode = acquireVsCodeApi();

type Child = Node | string;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children);
  return element;
}

export function button(label: string, title: string, onclick: () => void, className = ''): HTMLButtonElement {
  return el('button', { title, onclick, className, type: 'button' }, label);
}

export function separator(): HTMLElement {
  return el('span', { className: 'separator' });
}
