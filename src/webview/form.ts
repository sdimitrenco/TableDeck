import type { DataSource, Engine } from '../types';
import { button, el, vscode } from './dom';

const ports: Record<Engine, string> = { postgres: '5432', mysql: '3306' };
const option = (value: string, label: string) => el('option', { value }, label);

const name = el('input', { type: 'text', required: true });
const engine = el('select', {}, option('postgres', 'PostgreSQL'), option('mysql', 'MySQL / MariaDB'));
const host = el('input', { type: 'text', value: 'localhost', required: true });
const port = el('input', { type: 'number', value: '5432', min: '1', max: '65535', required: true });
const user = el('input', { type: 'text', required: true });
const password = el('input', { type: 'password', autocomplete: 'off' });
const database = el('input', { type: 'text' });
const ssl = el('select', {}, option('disable', 'Off'), option('require', 'Required, certificate not verified'), option('verify', 'Required, certificate verified'));
const readOnly = el('input', { type: 'checkbox' });
const status = el('div', { className: 'status' });

let changedPassword = false;
password.oninput = () => (changedPassword = true);
engine.onchange = () => {
  if (Object.values(ports).includes(port.value)) {
    port.value = ports[engine.value as Engine];
  }
};

const field = (label: string, input: HTMLElement) => [el('label', {}, label), input];

const form = el(
  'form',
  {},
  ...field('Name', name),
  ...field('Driver', engine),
  ...field('Host', host),
  ...field('Port', port),
  ...field('User', user),
  ...field('Password', password),
  ...field('Database', database),
  ...field('SSL', ssl),
  ...field('Read-only', readOnly),
  el('span'),
  el('div', { className: 'actions' }, button('Test Connection', 'Connect without saving', () => send('test')), el('button', { type: 'submit', className: 'primary' }, 'Save')),
);
form.onsubmit = (event) => {
  event.preventDefault();
  send('save');
};
document.body.classList.add('form');
document.body.append(form, status);

function send(type: 'test' | 'save'): void {
  if (!form.reportValidity()) {
    return;
  }
  status.className = 'status';
  status.textContent = type === 'test' ? 'Connecting…' : '';
  vscode.postMessage({
    type,
    password: changedPassword ? password.value : null,
    source: {
      name: name.value.trim(),
      engine: engine.value,
      host: host.value.trim(),
      port: Number(port.value),
      user: user.value,
      database: database.value.trim(),
      ssl: ssl.value,
      readOnly: readOnly.checked,
    },
  });
}

window.addEventListener('message', ({ data: message }) => {
  if (message.type === 'source') {
    const source = message.source as DataSource;
    name.value = source.name;
    engine.value = source.engine;
    host.value = source.host;
    port.value = String(source.port);
    user.value = source.user;
    database.value = source.database;
    ssl.value = source.ssl;
    readOnly.checked = source.readOnly;
    password.placeholder = message.hasPassword ? 'Stored, leave empty to keep' : '';
  } else if (message.type === 'status') {
    status.className = message.error ? 'status error' : 'status';
    status.textContent = message.text;
  }
});
vscode.postMessage({ type: 'ready' });
