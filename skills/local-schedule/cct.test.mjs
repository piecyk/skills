// Run: node --test skills/local-schedule/cct.test.mjs
// The CLI tests use a temp HOME and CCT_HOME and a fake `claude` on PATH; nothing touches launchd.
process.env.TZ = 'Europe/Warsaw';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseCron, cronMatches, latestSlot, nextSlot, jitterMs, describeCron, VERSION } from './cct.mjs';

const CCT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cct.mjs');
const HOUR = 3_600_000;
const DAY = 86_400_000;
const at = (s) => new Date(s).getTime();
const matches = (expr, local) => cronMatches(parseCron(expr), new Date(local));

test('VERSION matches the plugin version', () => {
  const plugin = JSON.parse(fs.readFileSync(new URL('../../.claude-plugin/plugin.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, plugin.version);
});

describe('cron', () => {
  test('ranges, steps, lists and day names', () => {
    assert.equal(matches('0 8-18/2 * * 1-5', '2026-12-11T10:00'), true); // Friday
    assert.equal(matches('0 8-18/2 * * 1-5', '2026-12-11T09:00'), false);
    assert.equal(matches('0 8-18/2 * * 1-5', '2026-12-12T10:00'), false); // Saturday
    assert.equal(matches('15,45 9 * * mon-fri', '2026-12-07T09:45'), true);
    assert.equal(matches('0 9 * jan *', '2026-01-05T09:00'), true);
    assert.equal(matches('0 9 * * 7', '2026-12-13T09:00'), true); // 7 is Sunday
  });

  test('aliases', () => {
    assert.equal(matches('@daily', '2026-12-13T00:00'), true);
    assert.equal(matches('@hourly', '2026-12-13T05:00'), true);
    assert.equal(matches('@weekly', '2026-12-13T00:00'), true);
    assert.equal(matches('@monthly', '2026-12-01T00:00'), true);
  });

  test('Vixie day rule: either day field may match only when both are restricted', () => {
    assert.equal(matches('0 9 1 * mon', '2026-12-07T09:00'), true); // a Monday, not the 1st
    assert.equal(matches('0 9 1 * mon', '2026-12-01T09:00'), true); // the 1st, a Tuesday
    // A field that starts with * counts as "any", so */2 combines with AND.
    assert.equal(matches('0 9 */2 * 1', '2026-12-07T09:00'), true); // Monday on an odd day
    assert.equal(matches('0 9 */2 * 1', '2026-12-09T09:00'), false); // odd day, Wednesday
    assert.equal(matches('0 9 */2 * 1', '2026-12-14T09:00'), false); // Monday, even day
  });

  test('rejects malformed expressions', () => {
    for (const bad of ['61 * * * *', '* * *', '0 25 * * *', '0 9 * * 8', '*/0 * * * *', 'x * * * *']) {
      assert.throws(() => parseCron(bad), undefined, bad);
    }
  });

  test('latestSlot gives one catch-up slot after a gap, then nothing', () => {
    const daily = parseCron('0 9 * * *');
    const slot = latestSlot(daily, at('2026-12-08T09:00'), at('2026-12-11T10:30'));
    assert.equal(slot, at('2026-12-11T09:00'));
    assert.equal(latestSlot(daily, slot, at('2026-12-11T10:30')), null);
  });

  test('nextSlot keeps local time across DST', () => {
    const daily = parseCron('0 9 * * *');
    const next = nextSlot(daily, at('2026-03-28T09:00'), 2 * DAY); // Warsaw springs forward on 03-29
    assert.equal(next, at('2026-03-29T09:00'));
    assert.equal(new Date(next).getHours(), 9);
    assert.equal(next - at('2026-03-28T09:00'), 23 * 3_600_000);
  });

  test('jitter is stable, at most 10 min, at most half the gap, and can be off', () => {
    const daily = parseCron('0 9 * * *');
    const slot = at('2026-12-11T09:00');
    const j = jitterMs({ id: 'a' }, daily, slot);
    assert.equal(j, jitterMs({ id: 'a' }, daily, slot));
    assert.ok(j >= 0 && j <= 600_000);
    assert.ok(jitterMs({ id: 'a' }, parseCron('* * * * *'), slot) <= 30_000);
    assert.equal(jitterMs({ id: 'a', jitter: false }, daily, slot), 0);
  });

  test('describeCron uses words for common shapes and keeps the rest', () => {
    assert.equal(describeCron('0 9 * * *'), 'daily at 9:00');
    assert.equal(describeCron('0 9 * * 1-5'), 'weekdays at 9:00');
    assert.equal(describeCron('0 8-18/2 * * 1-5'), 'every 2h, 8:00–18:00 on weekdays');
    assert.equal(describeCron('7 * * * *'), 'every hour at :07');
    assert.equal(describeCron('*/5 * * * *'), '*/5 * * * *');
    assert.equal(describeCron('0 9 1 * *'), '0 9 1 * *');
  });
});

// ---------- CLI with a fake claude ----------

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs'), crypto = require('crypto');
const dir = process.env.FAKE_DIR, S = dir + '/sessions';
fs.mkdirSync(S, { recursive: true });
const a = process.argv.slice(2);
const all = () => fs.readdirSync(S).map((f) => JSON.parse(fs.readFileSync(S + '/' + f, 'utf8')));
const save = (s) => fs.writeFileSync(S + '/' + s.id + '.json', JSON.stringify(s));
if (a[0] === '--bg') {
  if (process.cwd().includes('untrusted')) { console.log('Workspace not trusted.'); process.exit(1); }
  const id = crypto.randomBytes(4).toString('hex');
  save({ id, sessionId: id + '-session', kind: 'background', state: 'working', prompt: a.at(-1), args: a });
  console.log('backgrounded · ' + id + ' · test');
} else if (a[0] === 'agents') console.log(JSON.stringify([{ kind: 'interactive' }, ...all()]));
else if (a[0] === 'rm') fs.rmSync(S + '/' + a[1] + '.json');
else if (a[0] === 'attach' || a[0] === '--resume') fs.appendFileSync(dir + '/opened.log', a.join(' ') + '\\n');
else if (a[0] === 'finish' || a[0] === 'block') for (const s of all()) if (s.state === 'working') {
  save({ ...s, state: a[0] === 'finish' ? 'done' : 'blocked' });
  const job = process.env.HOME + '/.claude/jobs/' + s.id;
  fs.mkdirSync(job, { recursive: true });
  fs.writeFileSync(job + '/state.json', JSON.stringify({ detail: a[1] ?? 'summary of ' + s.prompt }));
}
`;

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cct-test-'));
  const dirs = { bin: `${root}/bin`, home: `${root}/home`, fake: `${root}/fake`, work: `${root}/work` };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(`${dirs.bin}/claude`, FAKE_CLAUDE, { mode: 0o755 });
  const cctHome = `${dirs.home}/.claude/cct`;
  const env = {
    ...process.env,
    HOME: dirs.home,
    CCT_HOME: cctHome,
    FAKE_DIR: dirs.fake,
    NO_COLOR: '1',
    PATH: [dirs.bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
  };
  const run = (...args) => spawnSync(process.execPath, [CCT, ...args], { cwd: dirs.work, env, encoding: 'utf8', timeout: 60_000 });
  const ok = (...args) => {
    const r = run(...args);
    assert.equal(r.status, 0, `cct ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const fails = (pattern, ...args) => {
    const r = run(...args);
    assert.notEqual(r.status, 0, `cct ${args.join(' ')} should fail`);
    assert.match(r.stderr, pattern);
  };
  const tasksFile = `${cctHome}/tasks.json`;
  const editTasks = (fn) => {
    const data = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));
    data.tasks.forEach(fn);
    fs.writeFileSync(tasksFile, JSON.stringify(data));
  };
  // Pretend every task last ran 3 days ago, so its latest slot is due now.
  const backdate = () => editTasks((t) => Object.assign(t, { lastScheduledFor: Date.now() - 3 * DAY, scanFloor: 0 }));
  const fakeClaude = (...args) => spawnSync(`${dirs.bin}/claude`, args, { env, encoding: 'utf8' });
  const sessions = () => JSON.parse(fakeClaude('agents').stdout).filter((s) => s.id);
  const runsOf = (id) => fs.readdirSync(`${cctHome}/runs/${id}`).sort();
  const meta = (id, runId) => `${cctHome}/runs/${id}/${runId}/meta.json`;
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { root, dirs, cctHome, env, run, ok, fails, editTasks, backdate, fakeClaude, sessions, runsOf, meta, cleanup };
}

const withSandbox = (fn) => async () => {
  const sb = sandbox();
  try {
    await fn(sb);
  } finally {
    sb.cleanup();
  }
};

describe('cli', () => {
  test('add checks options before it writes the prompt file', withSandbox((sb) => {
    sb.fails(/--mode must be one of/, 'add', 't', '--cron', '0 9 * * *', '--prompt', 'hi', '--mode', 'nope');
    assert.equal(fs.existsSync(`${sb.dirs.home}/.claude/scheduled-tasks/t`), false);
    sb.fails(/bad cron field/, 'add', 't', '--cron', '61 9 * * *', '--prompt', 'hi');
    assert.equal(fs.existsSync(`${sb.dirs.home}/.claude/scheduled-tasks/t`), false);
    sb.ok('add', 't', '--cron', '0 9 * * *', '--prompt', 'hi');
    sb.fails(/exists; use cct set/, 'add', 't', '--cron', '0 9 * * *', '--prompt-file', `${sb.dirs.home}/.claude/scheduled-tasks/t/SKILL.md`);
  }));

  test('add rejects . and .. ids', withSandbox((sb) => {
    sb.fails(/usage/, 'add', '..', '--cron', '0 9 * * *', '--prompt', 'x');
    sb.fails(/usage/, 'add', '.', '--cron', '0 9 * * *', '--prompt', 'x');
  }));

  test('set refuses --prompt and --disabled, and changes the rest', withSandbox((sb) => {
    sb.ok('add', 't', '--cron', '0 9 * * *', '--prompt', 'hi');
    sb.fails(/edit the prompt file/, 'set', 't', '--prompt', 'x');
    sb.fails(/cct disable t/, 'set', 't', '--disabled');
    sb.ok('set', 't', '--cron', '0 10 * * *');
    assert.match(sb.ok('list'), /0 10 \* \* \*/);
  }));

  test('the prompt is sent without frontmatter, also with a BOM and CRLF', withSandbox((sb) => {
    fs.writeFileSync(`${sb.root}/p.md`, '﻿---\r\nname: x\r\n---\r\nDo the work\r\n');
    sb.ok('add', 't', '--cron', '0 9 * * *', '--prompt-file', `${sb.root}/p.md`);
    sb.ok('run', 't');
    const [session] = sb.sessions();
    assert.equal(session.prompt, 'Do the work');
    assert.deepEqual(session.args.slice(0, 5), ['--bg', '--name', session.args[2], '--permission-mode', 'auto']);
    assert.equal(session.args.at(-2), '--');
  }));

  test('tick: catch-up run, overlap skip, completion, and pruning to 5', withSandbox((sb) => {
    sb.ok('add', 't', '--cron', '0 9 * * *', '--prompt', 'check', '--no-jitter');
    sb.ok('tick');
    assert.equal(fs.existsSync(`${sb.cctHome}/runs/t`), false, 'a new task does not back-fill');

    sb.backdate();
    sb.ok('tick');
    assert.equal(sb.runsOf('t').length, 1);
    assert.match(sb.ok('runs', 't'), /running/);

    sb.backdate();
    sb.ok('tick');
    assert.equal(sb.runsOf('t').length, 1);
    assert.match(fs.readFileSync(`${sb.cctHome}/cct.log`, 'utf8'), /previous run still running/);

    sb.fakeClaude('finish');
    sb.ok('tick');
    assert.match(sb.ok('runs', 't'), /✓ today \d+:\d\d\s+summary of check/);

    for (let i = 0; i < 6; i++) {
      sb.backdate();
      sb.ok('tick');
      sb.fakeClaude('finish');
      sb.ok('tick');
      spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 1100)']); // run ids are per second
    }
    assert.equal(sb.runsOf('t').length, 7);
    assert.equal(sb.sessions().length, 5);
  }));

  test('a session blocked by an API error fails, so the next slot can run', withSandbox((sb) => {
    sb.ok('add', 't', '--cron', '0 9 * * *', '--prompt', 'check', '--no-jitter');
    sb.backdate();
    sb.ok('tick');
    sb.fakeClaude('block', 'API Error: 502 Upstream service error.');
    sb.ok('tick');
    assert.match(sb.ok('runs', 't'), /✗ today \d+:\d\d\s+failed: API Error: 502 Upstream service error\./);
    sb.backdate();
    sb.ok('tick');
    assert.equal(sb.runsOf('t').length, 2);
  }));

  test('a session blocked on a question stays active', withSandbox((sb) => {
    sb.ok('add', 't', '--cron', '0 9 * * *', '--prompt', 'check', '--no-jitter');
    sb.ok('run', 't');
    sb.fakeClaude('block', 'Waiting for permission to run git push');
    assert.match(sb.ok('runs', 't'), /blocked · cct open t/);
    sb.fails(/t is running/, 'run', 't');
  }));

  test('a run stops blocking new runs 6 hours after its start, and still completes', withSandbox((sb) => {
    sb.ok('add', 't', '--cron', '0 9 * * *', '--prompt', 'check', '--no-jitter');
    sb.ok('run', 't');
    const [runId] = sb.runsOf('t');
    const startedAgo = (ms) => {
      const m = JSON.parse(fs.readFileSync(sb.meta('t', runId), 'utf8'));
      fs.writeFileSync(sb.meta('t', runId), JSON.stringify({ ...m, startedAt: new Date(Date.now() - ms).toISOString() }));
    };
    const status = () => JSON.parse(fs.readFileSync(sb.meta('t', runId), 'utf8')).status;
    spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 1100)']); // run ids are per second

    startedAgo(5.9 * HOUR);
    sb.backdate();
    sb.ok('tick');
    sb.fails(/t is running/, 'run', 't');
    assert.equal(sb.runsOf('t').length, 1);

    startedAgo(6.1 * HOUR);
    sb.backdate();
    sb.ok('tick');
    assert.equal(sb.runsOf('t').length, 2);
    assert.equal(status(), 'running');

    sb.fakeClaude('finish');
    sb.ok('tick');
    assert.equal(status(), 'completed');
  }));

  test('a run in an untrusted folder fails to start with the reason', withSandbox((sb) => {
    fs.mkdirSync(`${sb.root}/untrusted`);
    sb.ok('add', 't', '--cron', '0 9 * * *', '--prompt', 'x', '--cwd', `${sb.root}/untrusted`);
    sb.fails(/Workspace not trusted/, 'run', 't');
    assert.match(sb.ok('runs', 't'), /failed: Workspace not trusted/);
  }));

  test('a corrupt meta.json is skipped, not fatal', withSandbox((sb) => {
    sb.ok('add', 't', '--cron', '0 9 * * *', '--prompt', 'x');
    fs.mkdirSync(`${sb.cctHome}/runs/t/broken`, { recursive: true });
    fs.writeFileSync(`${sb.cctHome}/runs/t/broken/meta.json`, '{broken');
    sb.ok('list');
    sb.ok('tick');
    assert.match(fs.readFileSync(`${sb.cctHome}/cct.log`, 'utf8'), /skip run t\/broken/);
  }));

  test('open attaches a live run and resumes a gone one', withSandbox((sb) => {
    sb.ok('add', 't', '--cron', '0 9 * * *', '--prompt', 'x');
    sb.ok('run', 't');
    const [session] = sb.sessions();
    sb.ok('open', 't');
    const [runId] = sb.runsOf('t');
    const m = JSON.parse(fs.readFileSync(sb.meta('t', runId), 'utf8'));
    fs.writeFileSync(sb.meta('t', runId), JSON.stringify({ ...m, status: 'gone', sessionId: session.sessionId }));
    sb.ok('open', 't');
    const opened = fs.readFileSync(`${sb.dirs.fake}/opened.log`, 'utf8').trim().split('\n');
    assert.deepEqual(opened, [`attach ${session.id}`, `--resume ${session.sessionId}`]);
  }));

  test('run waits for the tick lock', withSandbox(async (sb) => {
    sb.ok('add', 't', '--cron', '0 9 * * *', '--prompt', 'x');
    const lock = `${sb.cctHome}/tick.lock`;
    fs.mkdirSync(lock);
    const child = spawn(process.execPath, [CCT, 'run', 't'], { cwd: sb.dirs.work, env: sb.env });
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(sb.sessions().length, 0, 'no start while the lock is held');
    fs.rmSync(lock, { recursive: true });
    const code = await new Promise((r) => child.on('close', r));
    assert.equal(code, 0);
    assert.equal(sb.sessions().length, 1);
  }));

  test('dashboard shows schedules, last runs and off tasks', withSandbox((sb) => {
    sb.ok('add', 'done-task', '--cron', '0 9 * * *', '--prompt', 'x');
    sb.ok('add', 'busy-task', '--cron', '0 8-18/2 * * 1-5', '--prompt', 'x');
    sb.ok('add', 'failed-task', '--cron', '0 9 * * *', '--prompt', 'x');
    sb.ok('add', 'new-task', '--cron', '0 7 * * *', '--prompt', 'x');
    sb.ok('add', 'off-task', '--cron', '0 8 * * *', '--prompt', 'x', '--disabled');
    const write = (id, run) => {
      fs.mkdirSync(path.dirname(sb.meta(id, 'r1')), { recursive: true });
      fs.writeFileSync(sb.meta(id, 'r1'), JSON.stringify({ runId: 'r1', startedAt: new Date().toISOString(), ...run }));
    };
    write('done-task', { bgId: 'aaaa0001', status: 'completed', summary: 'all good' });
    write('failed-task', { status: 'failed', error: 'Workspace not trusted' });
    sb.fakeClaude('--bg', '--', 'x'); // one working session for busy-task
    write('busy-task', { bgId: sb.sessions()[0].id, status: 'running' });

    const out = sb.ok();
    assert.match(out, new RegExp(`^Scheduled tasks cct ${VERSION} · `));
    assert.equal(sb.ok('version').trim(), `cct ${VERSION}`);
    assert.equal(sb.ok('--version').trim(), `cct ${VERSION}`);
    assert.match(out, /done-task\s+daily at 9:00\s+(today|tomorrow) ~9:00/);
    assert.match(out, /✓ today \d+:\d\d\s+all good\s+aaaa0001/);
    assert.match(out, /● today \d+:\d\d\s+running · cct open busy-task/);
    assert.match(out, /✗ today \d+:\d\d\s+failed: Workspace not trusted/);
    assert.match(out, /new-task\s+daily at 7:00\s+(today|tomorrow) ~7:00\n/);
    assert.match(out, /OFF\noff-task\s+daily at 8:00/);
  }));
});
