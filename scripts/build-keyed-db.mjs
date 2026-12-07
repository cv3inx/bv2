// Builds @adiwajshing/keyed-db from its TypeScript sources.
// The forked package ships src/ but no lib/, and tsc 7 needs an explicit rootDir.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);

// Resolve from this package, not process.cwd(): package managers may hoist
// @adiwajshing/keyed-db to the consumer's top-level node_modules.
let dir;
try {
    dir = dirname(require.resolve('@adiwajshing/keyed-db/package.json'));
}
catch {
    process.exit(0);
}

if (!existsSync(join(dir, 'src/KeyedDB.ts')) || existsSync(join(dir, 'lib/KeyedDB.js'))) {
    process.exit(0);
}

const tsconfig = join(dir, 'tsconfig.json');
const config = JSON.parse(readFileSync(tsconfig, 'utf8'));
config.compilerOptions.rootDir = 'src';
writeFileSync(tsconfig, JSON.stringify(config, null, 2) + '\n');

let tsc;
try {
    tsc = join(dirname(require.resolve('typescript')), '..', 'bin', 'tsc');
}
catch {
    // typescript is a devDependency; consumers may not have it installed.
}

// npx's bare `tsc` package is not TypeScript, so ask for the right package.
const result = tsc && existsSync(tsc)
    ? spawnSync(process.execPath, [tsc, '-p', tsconfig], { cwd: dir, stdio: 'inherit' })
    : spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['--yes', '--package', 'typescript', 'tsc', '-p', tsconfig], { cwd: dir, stdio: 'inherit' });
process.exit(result.status ?? 1);
