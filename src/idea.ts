import type { DataSource, Engine } from './types';

export interface IdeaImport {
  sources: Omit<DataSource, 'id'>[];
  skipped: string[];
}

const engines: Record<string, Engine> = { postgresql: 'postgres', mysql: 'mysql', mariadb: 'mysql' };

function unescape(text: string): string {
  return text.replace(/&(lt|gt|quot|apos|amp);/g, (_, name: string) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[name]!);
}

function dataSources(xml: string): { name: string; uuid: string; body: string }[] {
  return [...xml.matchAll(/<data-source\b([^>]*)>([\s\S]*?)<\/data-source>/g)].map(([, attributes, body]) => ({
    name: unescape(/\bname="([^"]*)"/.exec(attributes)?.[1] ?? ''),
    uuid: /\buuid="([^"]*)"/.exec(attributes)?.[1] ?? '',
    body,
  }));
}

const tag = (body: string, name: string) => {
  const value = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body)?.[1];
  return value === undefined ? undefined : unescape(value.trim());
};

export function parseIdea(shared: string, local: string): IdeaImport {
  const localBodies = new Map(dataSources(local).map((s) => [s.uuid, s.body]));
  const result: IdeaImport = { sources: [], skipped: [] };
  for (const { name, uuid, body } of dataSources(shared)) {
    const localBody = localBodies.get(uuid) ?? '';
    const url = /^jdbc:(\w+):\/\/(\[[^\]]+\]|[^:/?]+)(?::(\d+))?(?:\/([^?]*))?(?:\?(.*))?$/.exec(tag(body, 'jdbc-url') ?? '');
    const engine = url && engines[url[1]];
    if (!url || !engine) {
      result.skipped.push(`${name} (unsupported driver)`);
      continue;
    }
    if (/<ssh-properties>[\s\S]*?<enabled>true/.test(localBody + body)) {
      result.skipped.push(`${name} (SSH tunnel)`);
      continue;
    }
    const query = new URLSearchParams(url[5] ?? '');
    const sslMode = (query.get('sslmode') ?? query.get('sslMode') ?? '').toLowerCase();
    result.sources.push({
      name,
      engine,
      host: url[2].replace(/^\[|\]$/g, ''),
      port: Number(url[3] ?? (engine === 'postgres' ? 5432 : 3306)),
      user: tag(localBody, 'user-name') ?? tag(body, 'user-name') ?? '',
      database: decodeURIComponent(url[4] ?? ''),
      ssl: /^verify/.test(sslMode) ? 'verify' : sslMode === 'require' || sslMode === 'required' ? 'require' : 'disable',
      readOnly: /<read-only>true/.test(body + localBody),
    });
  }
  return result;
}
