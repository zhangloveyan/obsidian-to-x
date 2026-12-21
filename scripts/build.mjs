import { context } from 'esbuild';
import { builtinModules } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateNotices } from './notices.mjs';
import { mcpNodeTimers } from './mcp-timers.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const watch = process.argv.includes('--watch');
const buildMarker = 'MXP_BUILD_ID_PLACEHOLDER';
const build = await context({
  absWorkingDir: root,
  entryPoints: ['src/main.ts'], outfile: 'main.js', bundle: true,
  format: 'cjs', platform: 'node', target: 'es2022', treeShaking: true,
  external: ['obsidian', 'electron', '@electron/remote', ...builtinModules, ...builtinModules.map(name => `node:${name}`)],
  minify: false, sourcemap: watch ? 'inline' : false, legalComments: 'inline', metafile: true,
  loader: { '.css': 'text' }, write: false,
  define: { __MXP_BUILD_ID__: JSON.stringify(buildMarker) },
  banner: { js: '/* Markdown X Publisher — Copyright 2026 Ancle. AGPL-3.0-only. See LICENSE and THIRD_PARTY_NOTICES.md. */' },
  plugins: [mcpNodeTimers(), {
    name: 'release-licenses',
    setup(builder) {
      builder.onEnd(async result => {
        if (result.errors.length || !result.metafile) return;
        await mkdir(join(root, 'work'), { recursive: true });
        await writeFile(join(root, 'work', 'build-meta.json'), `${JSON.stringify(result.metafile, null, 2)}\n`, 'utf8');
        const { text } = await generateNotices({ root });
        const license = await readFile(join(root, 'LICENSE'), 'utf8');
        // Community installation downloads main.js without adjacent license files.
        const comment = value => value.trimEnd().split(/\r?\n/).map(line => `// ${line}`).join('\n');
        const code = result.outputFiles[0].text;
        if (!code.includes(buildMarker)) throw new Error('Missing runtime build marker');
        // The loaded module keeps its own identity even if main.js is replaced on disk.
        const id = createHash('sha256').update(code).digest('hex').slice(0, 12);
        const notices = `\n// Application license\n${comment(license)}\n\n// Bundled dependency licenses\n${comment(text)}\n`;
        await writeFile(join(root, 'main.js'), code.replaceAll(buildMarker, id) + notices, 'utf8');
        console.log(`Markdown X Publisher build ${id}`);
      });
    },
  }],
});
await build.rebuild();
if (watch) await build.watch(); else await build.dispose();
