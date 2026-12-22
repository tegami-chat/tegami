// Runs every test file at once (their ports do not overlap) and adds up the lines. Run from the
// agent folder: node remote/test/all.mjs

import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const t0 = Date.now();
const run = async (file) => {
  // The gateway side refuses to start a gateway whose debugger can be opened.
  const child = spawn(process.execPath, ['--disable-sigusr1', join(import.meta.dirname, file)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let errors = '';
  child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
  child.stderr.setEncoding('utf8').on('data', (d) => (errors += d));
  const timer = setTimeout(() => child.kill(), 90_000);
  const code = await new Promise((r) => child.on('close', r));
  clearTimeout(timer);
  return { file, out, errors, code };
};
const files = readdirSync(import.meta.dirname).filter((f) => f.endsWith('.test.mjs')).sort();
let passed = 0;
let failed = 0;
for (const { file, out, errors, code } of await Promise.all(files.map(run))) {
  console.log(`---------- ${file}`);
  process.stdout.write(out + errors);
  const total = out.match(/^TOTAL (\d+) passed, (\d+) failed$/m);
  passed += Number(total?.[1] ?? 0);
  failed += Number(total?.[2] ?? 0);
  // A file that died before its total counts as a failure of its own.
  if (!total || (code !== 0 && total[2] === '0')) {
    console.log(`FAIL ${file} did not finish (exit ${code})`);
    failed++;
  }
}
console.log(`========== ${passed} passed, ${failed} failed, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
process.exitCode = failed ? 1 : 0;
