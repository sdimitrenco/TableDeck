import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { extensions, formatFooter, formatHeader, formatRow, type Format, type FormatContext } from './sql/format';
import type { Cell } from './types';

type Source = (start: (columns: string[]) => void, write: (rows: Cell[][]) => Promise<void>) => Promise<void>;

export async function exportToFile(name: string, format: Format, context: Omit<FormatContext, 'columns'>, source: Source): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
  const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(folder, `${name}.${extensions[format]}`)) });
  if (!uri) {
    return;
  }
  const file = createWriteStream(uri.fsPath);
  const closed = finished(file);
  closed.catch(() => undefined);
  let full: FormatContext = { ...context, columns: [] };
  let count = 0;
  try {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Exporting ${name}` }, async (progress) => {
      await source(
        (columns) => {
          full = { ...context, columns };
          file.write(formatHeader(format, full));
        },
        async (rows) => {
          const text = rows.map((row, i) => formatRow(format, row, count + i === 0, full)).join('');
          count += rows.length;
          if (!file.write(text)) {
            await Promise.race([once(file, 'drain'), closed]);
          }
          progress.report({ message: `${count} rows` });
        },
      );
      file.end(formatFooter(format));
      await closed;
    });
  } catch (error) {
    file.destroy();
    throw new Error(`Export stopped after ${count} rows, the file is incomplete: ${(error as Error).message}`);
  }
  const answer = await vscode.window.showInformationMessage(`Exported ${count} rows to ${path.basename(uri.fsPath)}`, 'Open');
  if (answer) {
    await vscode.window.showTextDocument(uri);
  }
}
