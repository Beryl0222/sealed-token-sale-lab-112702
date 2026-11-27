import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directories = ['tools', 'src', 'test'];
const files = [];
for (const dir of directories) {
  const abs = path.join(root, dir);
  for (const name of readdirSync(abs)) {
    if (name.endsWith('.mjs')) files.push(path.join(dir, name));
  }
}

let failed = false;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'inherit' });
  if (result.status !== 0) failed = true;
}
if (failed) process.exit(1);
console.log(`资料工具语法检查通过（src/tools/test 共 ${files.length} 个 ESM 文件）`);
