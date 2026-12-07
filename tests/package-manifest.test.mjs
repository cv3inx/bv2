import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

test('every install lifecycle script shipped by the manifest exists', () => {
    for (const name of ['preinstall', 'install', 'postinstall', 'prepare']) {
        const command = pkg.scripts[name];
        if (!command) continue;
        for (const match of command.matchAll(/\bnode\s+([^\s]+)/g)) {
            const script = match[1].replace(/^\.\//, '');
            assert.ok(existsSync(join(root, script)), `${name} references missing ${script}`);
            assert.ok(pkg.files.includes(script), `${script} is not included in the published files`);
        }
    }
});

test('keyed-db build finds a hoisted dependency from the installed package', (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'bv2-keyed-db-'));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const packageDir = join(temp, 'node_modules/@violetix/baileys');
    const keyedDbDir = join(temp, 'node_modules/@adiwajshing/keyed-db');
    mkdirSync(join(packageDir, 'scripts'), { recursive: true });
    mkdirSync(join(keyedDbDir, 'src'), { recursive: true });
    cpSync(join(root, 'scripts/build-keyed-db.mjs'), join(packageDir, 'scripts/build-keyed-db.mjs'));
    writeFileSync(join(keyedDbDir, 'package.json'), JSON.stringify({ name: '@adiwajshing/keyed-db', version: '0.0.0' }));
    writeFileSync(join(keyedDbDir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
            target: 'es2018',
            module: 'commonjs',
            outDir: 'lib',
            rootDir: 'src',
            declaration: true
        },
        include: ['src/*.ts']
    }));
    writeFileSync(join(keyedDbDir, 'src/KeyedDB.ts'), 'export class KeyedDB<T> { value?: T; }\n');
    // The test environment has TypeScript as a devDependency; a consumer may not.
    symlinkSync(join(root, 'node_modules/typescript'), join(temp, 'node_modules/typescript'), process.platform === 'win32' ? 'junction' : 'dir');
    const result = spawnSync(process.execPath, [join(packageDir, 'scripts/build-keyed-db.mjs')], {
        cwd: packageDir,
        encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(existsSync(join(keyedDbDir, 'lib/KeyedDB.js')));
});