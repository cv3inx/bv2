// Builds @adiwajshing/keyed-db from its TypeScript sources.
// The forked package ships src/ but no lib/, and tsc 7 needs an explicit rootDir.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const dir = join(process.cwd(), 'node_modules/@adiwajshing/keyed-db');
if (!existsSync(join(dir, 'src/KeyedDB.ts')) || existsSync(join(dir, 'lib/KeyedDB.js'))) {
  process.exit(0);
}

const tsconfig = join(dir, 'tsconfig.json');
const config = JSON.parse(readFileSync(tsconfig, 'utf8'));
config.compilerOptions.rootDir = 'src';
writeFileSync(tsconfig, JSON.stringify(config, null, 2) + '\n');

const result = spawnSync('npx', ['tsc', '-p', tsconfig], { cwd: dir, stdio: 'inherit' });
process.exit(result.status ?? 1);
