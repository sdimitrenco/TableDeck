import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { drivers } from './drivers';
import { PASSWORD_REQUIRED, type Driver, type Session } from './drivers/driver';
import type { DataSource } from './types';

const SOURCES_KEY = 'dataSources';

interface MetaSession {
  session: Promise<Session>;
  queue: Promise<unknown>;
}

function isPasswordError(error: unknown): boolean {
  return ['28P01', 'ER_ACCESS_DENIED_ERROR', PASSWORD_REQUIRED].includes((error as { code?: string }).code ?? '');
}

export class Connections {
  private changeEmitter = new vscode.EventEmitter<string | undefined>();
  readonly onDidChange = this.changeEmitter.event;
  private meta = new Map<string, MetaSession>();
  private owned = new Map<Session, string>();
  private sessionPasswords = new Map<string, string>();
  private prompts: Promise<unknown> = Promise.resolve();
  private offered = new Set<string>();

  constructor(private context: vscode.ExtensionContext) {}

  get sources(): DataSource[] {
    return this.context.globalState.get<DataSource[]>(SOURCES_KEY, []);
  }

  find(id: string): DataSource | undefined {
    return this.sources.find((s) => s.id === id);
  }

  get(id: string): DataSource {
    const source = this.find(id);
    if (!source) {
      throw new Error('The data source no longer exists');
    }
    return source;
  }

  driver(source: DataSource): Driver {
    return drivers[source.engine];
  }

  async save(source: Omit<DataSource, 'id'>, password: string | null, id: string = randomUUID()): Promise<void> {
    const saved = { ...source, id };
    const others = this.sources;
    const index = others.findIndex((s) => s.id === id);
    if (index < 0) {
      others.push(saved);
    } else {
      others[index] = saved;
    }
    await this.context.globalState.update(SOURCES_KEY, others);
    if (password !== null) {
      await this.context.secrets.store(this.secretKey(id), password);
      this.sessionPasswords.delete(id);
    }
    await this.disconnect(id);
  }

  async remove(id: string): Promise<void> {
    await this.disconnect(id);
    await this.context.globalState.update(SOURCES_KEY, this.sources.filter((s) => s.id !== id));
    await this.context.secrets.delete(this.secretKey(id));
    this.sessionPasswords.delete(id);
    this.changeEmitter.fire(undefined);
  }

  hasPassword(id: string): Promise<boolean> {
    return Promise.resolve(this.context.secrets.get(this.secretKey(id))).then((p) => p != null);
  }

  storedPassword(id: string): Promise<string> {
    return Promise.resolve(this.context.secrets.get(this.secretKey(id))).then((p) => p ?? '');
  }

  async open(source: DataSource, database = source.database): Promise<Session> {
    const stored = (await this.context.secrets.get(this.secretKey(source.id))) ?? undefined;
    let password = this.sessionPasswords.get(source.id) ?? stored ?? (await this.askPassword(source));
    let session: Session | undefined;
    while (!session) {
      try {
        session = await this.driver(source).connect(source, password, database);
      } catch (error) {
        if (!isPasswordError(error)) {
          throw error;
        }
        password = await this.askPassword(source, { password, reason: (error as Error).message });
      }
    }
    this.sessionPasswords.set(source.id, password);
    if (password !== stored) {
      this.offerToRemember(source, password);
    }
    this.owned.set(session, source.id);
    const opened = session;
    opened.onClose(() => this.owned.delete(opened));
    return opened;
  }

  withMeta<T>(source: DataSource, database: string, work: (session: Session, driver: Driver) => Promise<T>): Promise<T> {
    const key = this.metaKey(source.id, database);
    let entry = this.meta.get(key);
    if (!entry) {
      const created: MetaSession = { session: this.open(source, database), queue: Promise.resolve() };
      const forget = () => {
        if (this.meta.get(key) === created) {
          this.meta.delete(key);
        }
      };
      created.session.then((session) => session.onClose(forget), forget);
      this.meta.set(key, created);
      entry = created;
    }
    const { session } = entry;
    const result = entry.queue.then(async () => work(await session, this.driver(source)));
    entry.queue = result.catch(() => undefined);
    return result;
  }

  isConnected(id: string): boolean {
    return [...this.owned.values()].includes(id);
  }

  async disconnect(id: string): Promise<void> {
    for (const key of [...this.meta.keys()].filter((k) => k.startsWith(`${id}\n`))) {
      this.meta.delete(key);
    }
    const sessions = [...this.owned].filter(([, sourceId]) => sourceId === id).map(([session]) => session);
    sessions.forEach((session) => this.owned.delete(session));
    await Promise.allSettled(sessions.map((session) => session.close()));
    this.changeEmitter.fire(id);
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([...this.owned.keys()].map((session) => session.close()));
  }

  private askPassword(source: DataSource, rejected?: { password: string; reason: string }): Promise<string> {
    const answer = this.prompts.then(async () => {
      const known = this.sessionPasswords.get(source.id);
      if (known !== undefined && known !== rejected?.password) {
        return known;
      }
      const entered = await vscode.window.showInputBox({
        title: `Password for ${source.name}`,
        prompt: [rejected?.reason, `${source.user}@${source.host}:${source.port}`].filter(Boolean).join(' - '),
        password: true,
        ignoreFocusOut: true,
      });
      if (entered === undefined) {
        throw new Error('No password entered, click to try again');
      }
      this.sessionPasswords.set(source.id, entered);
      return entered;
    });
    this.prompts = answer.catch(() => undefined);
    return answer;
  }

  private offerToRemember(source: DataSource, password: string): void {
    if (this.offered.has(source.id)) {
      return;
    }
    this.offered.add(source.id);
    void vscode.window.showInformationMessage(`Remember the password for ${source.name}?`, 'Remember').then((answer) => {
      if (answer && this.sessionPasswords.get(source.id) === password) {
        void this.context.secrets.store(this.secretKey(source.id), password);
      }
    });
  }

  private metaKey(id: string, database: string): string {
    return `${id}\n${database}`;
  }

  private secretKey(id: string): string {
    return `password:${id}`;
  }
}
