#!/usr/bin/env node
// Bundles tools/videomatch/test-metrics.ts with the repo's own esbuild (dev dependency of vite) and runs it.
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'vm-unit-'));
const out = join(dir, 'test.mjs');
await build({ entryPoints: [join(here, 'test-metrics.ts')], bundle: true, platform: 'node', format: 'esm', outfile: out, logLevel: 'error' });
const r = spawnSync(process.execPath, [out], { stdio: 'inherit' });
rmSync(dir, { recursive: true, force: true });
process.exit(r.status ?? 1);
