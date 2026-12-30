import * as vscode from 'vscode';
import type { Connections } from './connections';
import { drivers } from './drivers';
import { rowsOf } from './drivers/driver';
import type { DataSource } from './types';
import { webviewHtml, webviewOptions } from './webviewHtml';

type Message = { type: 'ready' } | { type: 'test' | 'save'; source: Omit<DataSource, 'id'>; password: string | null };

export function openForm(extensionUri: vscode.Uri, connections: Connections, existing?: DataSource): void {
  const panel = vscode.window.createWebviewPanel('tabledeck.form', existing ? `${existing.name}: Properties` : 'New Data Source', vscode.ViewColumn.Active, webviewOptions(extensionUri));
  const status = (text: string, error = false) => panel.webview.postMessage({ type: 'status', text, error });

  panel.webview.onDidReceiveMessage(async (message: Message) => {
    if (message.type === 'ready') {
      if (existing) {
        void panel.webview.postMessage({ type: 'source', source: existing, hasPassword: await connections.hasPassword(existing.id) });
      }
      return;
    }
    try {
      if (message.type === 'save') {
        await connections.save(message.source, message.password, existing?.id);
        panel.dispose();
        return;
      }
      const password = message.password ?? (existing ? await connections.storedPassword(existing.id) : '');
      const session = await drivers[message.source.engine].connect({ ...message.source, id: '' }, password, message.source.database);
      try {
        const [[version]] = await rowsOf(session, 'SELECT version()');
        void status(`Connected: ${version}`);
      } finally {
        await session.close();
      }
    } catch (error) {
      void status((error as Error).message || String(error), true);
    }
  });
  panel.webview.html = webviewHtml(panel.webview, extensionUri, 'form');
}
