import { build } from 'esbuild';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const node = { bundle: true, platform: 'node', format: 'cjs', target: 'node20', external: ['vscode', 'pg-native'], logLevel: 'warning' };

if (process.argv.includes('--test')) {
  rmSync('dist-test', { recursive: true, force: true });
  await build({ ...node, entryPoints: readdirSync('test').filter((f) => f.endsWith('.test.ts')).map((f) => `test/${f}`), outdir: 'dist-test' });
} else {
  rmSync('dist', { recursive: true, force: true });
  const { metafile } = await build({ ...node, entryPoints: ['src/extension.ts'], outdir: 'dist', minify: true, metafile: true });
  writeNotices(metafile);
  await build({ entryPoints: ['src/webview/table.ts', 'src/webview/results.ts', 'src/webview/form.ts'], outdir: 'dist/webview', bundle: true, platform: 'browser', format: 'iife', target: 'es2022', minify: true, logLevel: 'warning' });
}

function writeNotices({ inputs }) {
  const folders = new Set(Object.keys(inputs).flatMap((path) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(path) ?? []));
  const sections = [...folders].sort().map((folder) => {
    const { name, version, license } = JSON.parse(readFileSync(`${folder}/package.json`, 'utf8'));
    const file = readdirSync(folder).find((entry) => /^licen[cs]e/i.test(entry));
    if (!file && !license) {
      throw new Error(`No license information for ${name}`);
    }
    const text = file && existsSync(`${folder}/${file}`) ? readFileSync(`${folder}/${file}`, 'utf8').trim() : `Licensed under ${license}.`;
    return `## ${name} ${version} (${license})\n\n\`\`\`text\n${text}\n\`\`\`\n`;
  });
  writeFileSync('THIRD_PARTY_NOTICES.md', `# Third-party notices\n\nTableDeck bundles the following packages.\n\n${sections.join('\n')}`);
}
