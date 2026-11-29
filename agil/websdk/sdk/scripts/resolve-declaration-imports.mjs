// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { access, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// tsc emits declarations for the bundled workspace sources but preserves their
// import names. Point those imports at the declarations shipped in the SDK.
const root = process.argv[2]
  ? path.resolve(process.argv[2])
  : fileURLToPath(new URL('../dist/types/', import.meta.url));
const targets = new Map([
  ['@agil/protocol', 'core/packages/protocol/src/index'],
  ['@agil/calls-widget', 'websdk/widget/src/index'],
]);

async function rewriteDirectory(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await rewriteDirectory(file);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.d.ts')) continue;

    const source = await readFile(file, 'utf8');
    const { importedFiles } = ts.preProcessFile(source, true, true);
    let updated = source;
    for (const { fileName, pos } of importedFiles.reverse()) {
      const target = targets.get(fileName);
      if (!target) continue;
      const relative = path.relative(directory, path.join(root, target)).split(path.sep).join('/');
      const specifier = `${relative.startsWith('.') ? '' : './'}${relative}.js`;
      const start = pos + 1;
      if (source.slice(start, start + fileName.length) !== fileName) {
        throw new Error(`Could not locate declaration import ${fileName} in ${file}`);
      }
      updated = updated.slice(0, start) + specifier + updated.slice(start + fileName.length);
    }
    if (updated !== source) await writeFile(file, updated);
  }
}

await Promise.all([...targets.values()].map((target) => access(path.join(root, `${target}.d.ts`))));
await rewriteDirectory(root);
