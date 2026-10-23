import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

// BB skips symlinked skills. Publish one generated file; edit only the Git source.
const source = new URL('../skills/express-cli/SKILL.md', import.meta.url);
const { values } = parseArgs({ options: { dir: { type: 'string' } } });
const root = values.dir ?? join(process.env.BB_DATA_DIR ?? join(homedir(), '.bb'), 'skills');
if (!root.trim()) throw new Error('--dir must not be empty');
const directory = join(root, 'express-cli');
const destination = join(directory, 'SKILL.md');
const temporary = join(directory, `.SKILL.${randomUUID()}.tmp`);
const content = await readFile(source);
await mkdir(directory, { recursive: true, mode: 0o700 });
try {
  await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
  await rename(temporary, destination);
} finally {
  await unlink(temporary).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
}
console.log(
  JSON.stringify({
    installed: destination,
    sha256: createHash('sha256').update(content).digest('hex'),
  }),
);
