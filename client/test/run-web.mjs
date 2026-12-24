// Runs test/web.test.mjs in parallel groups: builds once, runs the wide and the narrow window,
// then runs what failed again, one at a time, to tell "sometimes fails" from "really fails".
//
// Run in client/ (not an npm script: the scripts in package.json are part of the native fingerprint,
// so changing them would keep updates from reaching the iPhone build already out):
//       node test/run-web.mjs [--wide] [--narrow] [--skip-build] [--workers=N]
//       ONLY=<part of a name>|<…> node test/run-web.mjs
// Exit code 0: nothing failed, or everything that failed is in known-failures.json with the same kind.

import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { freemem, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist-test');
const GB = 1024 ** 3;
const KEEP_FREE = 3 * GB;
const PER_GROUP = 1.2 * GB;
const MIN_FREE_TO_START = 2 * GB;
const MAX_WORKERS = 4;
const STAGGER_MS = 5000;

const args = process.argv.slice(2);
const unknown = args.filter((a) => !/^--(wide|narrow|skip-build|workers=[1-9]\d*)$/.test(a));
if (unknown.length) {
  console.error(`unknown argument: ${unknown.join(' ')} (--wide, --narrow, --skip-build, --workers=N)`);
  process.exit(1);
}
const widths = ['wide', 'narrow'].filter((w) => args.includes(`--${w}`));
if (!widths.length) widths.push('wide', 'narrow');
const skipBuild = args.includes('--skip-build') || !!process.env.SKIP_BUILD;
const asked = args.find((a) => a.startsWith('--workers='))?.split('=')[1];
const workers = asked ? Number(asked) : Math.max(1, Math.min(MAX_WORKERS, Math.floor((freemem() - KEEP_FREE) / PER_GROUP)));

const logs = mkdtempSync(join(tmpdir(), 'tegami-web-run-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = (seconds) => `${Math.floor(seconds / 60)}m${String(Math.round(seconds % 60)).padStart(2, '0')}s`;

// ---------- children (only the ones started here are ever stopped) ----------

const children = new Set();
function stopChildren() {
  for (const c of children) {
    // On Windows kill() leaves the child's own relay and Chrome behind, so its whole tree is stopped by id.
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
    else c.kill();
  }
}
process.on('exit', stopChildren);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(130));

/** Ports the OS says are free now (held together so they differ). */
async function freePorts(n) {
  const servers = await Promise.all(
    Array.from({ length: n }, () => new Promise((ok, fail) => {
      const s = createServer().on('error', fail);
      s.listen(0, () => ok(s));
    })),
  );
  const ports = servers.map((s) => s.address().port);
  await Promise.all(servers.map((s) => new Promise((ok) => s.close(ok))));
  return ports;
}

/** One run of web.test.mjs. Its output goes to <logs>/<label>.log. */
async function webTest(label, argv, env) {
  const [relay, web, noai] = await freePorts(3);
  const log = join(logs, `${label}.log`);
  const fd = openSync(log, 'w');
  // SHARD and the like are set per run here, not taken from the caller. SHOTS (screenshots for
  // wording reviews) forces the narrow window, so it is not passed on either. ONLY is passed on.
  const childEnv = { ...process.env, SHOTS: undefined, SHARD: undefined, ONLY_EXACT: undefined, RESULTS_FILE: undefined, SKIP_BUILD: undefined, ...env };
  Object.assign(childEnv, { RELAY_PORT: String(relay), WEB_PORT: String(web), NOAI_PORT: String(noai) });
  const child = spawn(process.execPath, ['test/web.test.mjs', ...argv], { cwd: ROOT, env: childEnv, stdio: ['ignore', fd, fd] });
  children.add(child);
  const code = await new Promise((ok) => {
    child.on('error', () => ok(-1));
    child.on('exit', (c) => ok(c ?? -1));
  });
  children.delete(child);
  closeSync(fd);
  return { code, log };
}

const widthArgs = (width) => (width === 'narrow' ? ['--narrow'] : []);
const readResults = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
};

// ---------- run ----------

async function main() {
  const known = JSON.parse(readFileSync(join(ROOT, 'test', 'known-failures.json'), 'utf8'));
  const started = Date.now();

  // What has to run: the runner compares the results with these lists.
  const expected = {};
  for (const width of widths) {
    const { code, log } = await webTest(`list-${width}`, ['--list', ...widthArgs(width)], {});
    if (code !== 0) throw new Error(`could not list the tests, see ${log}`);
    expected[width] = JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1));
    if (new Set(expected[width]).size !== expected[width].length) throw new Error(`two tests have the same name (${width})`);
  }
  if (widths.every((w) => !expected[w].length)) throw new Error('no test matches ONLY');

  if (!skipBuild) {
    console.log('building…');
    const { code, log } = await webTest('build', ['--build-only'], {});
    if (code !== 0) throw new Error(`the build failed, see ${log}`);
  }
  for (const file of ['build.json', 'messaging-only/index.html']) {
    if (!existsSync(join(DIST, file))) throw new Error(`dist-test/${file} is missing: run without --skip-build`);
  }

  // Groups: as many per width as run at once (no more than there are tests).
  const jobs = widths.flatMap((width) => {
    const n = Math.min(workers, expected[width].length);
    return Array.from({ length: n }, (_, i) => ({ width, i: i + 1, n }));
  });
  console.log(`${jobs.length} groups, at most ${workers} at once; logs: ${logs}`);

  const outcomes = {}; // width -> Map(name -> record)
  for (const width of widths) outcomes[width] = new Map();
  const running = new Set();
  const badExits = []; // groups that ended badly although every test in them passed
  for (const job of jobs) {
    while (running.size >= workers || (running.size > 0 && freemem() < MIN_FREE_TO_START)) await Promise.race([...running, sleep(STAGGER_MS)]);
    const label = `${job.width}-${job.i}of${job.n}`;
    const file = join(logs, `${label}.json`);
    const begun = Date.now();
    const p = webTest(label, ['--skip-build', ...widthArgs(job.width)], { SHARD: `${job.i}/${job.n}`, RESULTS_FILE: file }).then(({ code }) => {
      running.delete(p);
      const got = readResults(file);
      for (const r of got) outcomes[job.width].set(r.name, r);
      const share = expected[job.width].filter((_, index) => index % job.n === job.i - 1).length;
      if (code !== 0 && got.length === share && got.every((r) => r.ok)) badExits.push(`${label}: exit ${code} after every test passed (${label}.log)`);
      console.log(`  ${label}: ${got.filter((r) => r.ok).length} passed, ${got.filter((r) => !r.ok).length} failed, exit ${code}, ${clock((Date.now() - begun) / 1000)}`);
    });
    running.add(p);
    if (running.size < workers) await sleep(STAGGER_MS);
  }
  await Promise.all(running);

  // What failed runs again, alone, twice. What has no result (its group stopped) is a failure as it is.
  const failures = [];
  let retries = 0;
  for (const width of widths) {
    for (const name of expected[width]) {
      const first = outcomes[width].get(name);
      if (!first) {
        failures.push({ width, name, kind: 'broken', missing: true, error: 'no result: its group stopped before or during this test' });
        continue;
      }
      if (first.ok) continue;
      const errors = [first.error];
      let passed = 0;
      for (const attempt of [1, 2]) {
        const label = `retry-${++retries}-${width}-${attempt}`;
        console.log(`  again (${attempt}/2, ${width}): ${name.slice(0, 80)}`);
        const file = join(logs, `${label}.json`);
        await webTest(label, ['--skip-build', ...widthArgs(width)], { ONLY: undefined, ONLY_EXACT: JSON.stringify([name]), RESULTS_FILE: file });
        const r = readResults(file).find((x) => x.name === name);
        if (r?.ok) passed++;
        else errors.push(r?.error ?? 'no result');
      }
      failures.push({ width, name, kind: passed === 2 ? 'flaky' : 'broken', passedAgain: passed, error: errors.at(-1), errors });
    }
  }

  // ---------- report (30 lines at most) ----------

  const listedAs = (f) => known.find((k) => k.name === f.name && (k.width === 'both' || k.width === f.width));
  for (const f of failures) f.known = !f.missing && listedAs(f)?.kind === f.kind;
  const removable = known.filter((k) => k.kind === 'broken' && widths.some((w) => (k.width === 'both' || k.width === w) && outcomes[w].get(k.name)?.ok));
  const all = widths.flatMap((width) => [...outcomes[width].values()].map((r) => ({ ...r, width })));
  const short = (s, n = 90) => {
    const line = String(s).split('\n')[0];
    return line.length > n ? `${line.slice(0, n - 1)}…` : line;
  };
  const seconds = (Date.now() - started) / 1000;
  const ok = failures.every((f) => f.known) && !badExits.length;
  writeFileSync(join(logs, 'summary.json'), JSON.stringify({ ok, seconds, workers, groups: jobs.length, expected, failures, badExits, results: all }, null, 1));

  const out = [''];
  for (const width of widths) {
    const failed = failures.filter((f) => f.width === width).length;
    out.push(`${width.padEnd(6)} ${expected[width].length - failed} passed, ${failed} failed (of ${expected[width].length})`);
  }
  const MAX_SHOWN = 6;
  // What needs attention comes first.
  const shown = [...failures].sort((a, b) => a.known - b.known);
  for (const f of shown.slice(0, MAX_SHOWN)) {
    const kind = f.missing ? 'REAL FAILURE (no result)' : f.kind === 'flaky' ? 'sometimes fails' : 'REAL FAILURE';
    out.push(`  [${kind}${f.known ? ', known' : ''}] ${f.width}: ${short(f.name)}`);
    if (!f.known) out.push(`      ${short(f.error, 120)}`);
  }
  if (shown.length > MAX_SHOWN) out.push(`  … and ${shown.length - MAX_SHOWN} more (summary.json)`);
  if (failures.some((f) => !f.known && f.kind === 'flaky')) out.push('A test that sometimes fails is not in known-failures.json: fix it, or decide to add it.');
  for (const k of removable.slice(0, 3)) out.push(`can be removed from known-failures.json (passed): ${short(k.name, 70)}`);
  out.push(...badExits.slice(0, 2));
  out.push('slowest:');
  for (const r of all.sort((a, b) => b.seconds - a.seconds).slice(0, 5)) out.push(`  ${String(Math.round(r.seconds)).padStart(4)}s ${r.width}: ${short(r.name, 80)}`);
  out.push(`time ${clock(seconds)}, ${jobs.length} groups, at most ${workers} at once`);
  out.push(`logs: ${logs}`);
  out.push(ok ? 'OK' : 'FAILED');
  console.log(out.join('\n'));
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e.message);
  console.error(`logs: ${logs}`);
  process.exit(1);
});
