#!/usr/bin/env node
// cct: local scheduled Claude Code tasks, run with `claude -p` from one launchd job.
// Same model as Claude Desktop's local scheduled tasks: a tick every 60 s checks each
// enabled task's cron, catches up one missed slot (7 days back at most), adds a small
// jitter, and starts the run detached. No dependencies.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const CCT_HOME = process.env.CCT_HOME ?? path.join(HOME, '.claude', 'cct');
const TASKS_FILE = path.join(CCT_HOME, 'tasks.json');
const RUNS_DIR = path.join(CCT_HOME, 'runs');
const LOCK_DIR = path.join(CCT_HOME, 'tick.lock');
const LOG_FILE = path.join(CCT_HOME, 'cct.log');
const LAST_TICK_FILE = path.join(CCT_HOME, 'last-tick');
const INSTALLED_SCRIPT = path.join(CCT_HOME, 'cct.mjs');
const PROMPTS_DIR = path.join(HOME, '.claude', 'scheduled-tasks');
const DESKTOP_SESSIONS_DIR = path.join(HOME, 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
const LABEL = 'local.cct.scheduler';
const PLIST = path.join(HOME, 'Library', 'LaunchAgents', `${LABEL}.plist`);
const SELF = fileURLToPath(import.meta.url);

const MINUTE = 60_000;
const DAY = 86_400_000;
const LOOKBACK_MS = 7 * DAY;
const MAX_JITTER_MS = 10 * MINUTE;
const STALE_LOCK_MS = 5 * MINUTE;
const MODES = ['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan'];

// ---------- cron ----------

const ALIASES = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *' };
const NAMES = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

function parseField(src, min, max) {
  const values = new Set();
  const value = (s) => (s.toLowerCase() in NAMES ? NAMES[s.toLowerCase()] : /^\d+$/.test(s) ? Number(s) : NaN);
  for (const part of src.split(',')) {
    const [range, stepSrc] = part.split('/');
    const step = stepSrc === undefined ? 1 : Number(stepSrc);
    let lo, hi;
    if (range === '*') [lo, hi] = [min, max];
    else {
      const [a, b] = range.split('-');
      lo = value(a);
      hi = b !== undefined ? value(b) : stepSrc !== undefined ? max : lo;
    }
    if (![lo, hi, step].every(Number.isInteger) || step < 1 || lo < min || hi > max || lo > hi) {
      throw new Error(`bad cron field "${src}"`);
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
}

export function parseCron(expr) {
  const fields = (ALIASES[expr.trim()] ?? expr).trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`cron needs 5 fields: "${expr}"`);
  const dow = parseField(fields[4], 0, 7);
  if (dow.has(7)) dow.add(0);
  return {
    minute: parseField(fields[0], 0, 59),
    hour: parseField(fields[1], 0, 23),
    dom: parseField(fields[2], 1, 31),
    month: parseField(fields[3], 1, 12),
    dow,
    domAny: fields[2].startsWith('*'),
    dowAny: fields[4].startsWith('*'),
  };
}

export function cronMatches(c, date) {
  if (!c.minute.has(date.getMinutes()) || !c.hour.has(date.getHours()) || !c.month.has(date.getMonth() + 1)) return false;
  const dom = c.dom.has(date.getDate());
  const dow = c.dow.has(date.getDay());
  // Vixie cron: when both day fields are restricted, either one may match.
  if (!c.domAny && !c.dowAny) return dom || dow;
  return dom && dow;
}

const floorMinute = (ms) => ms - (ms % MINUTE);

// Latest slot in (after, until], or null.
export function latestSlot(c, after, until) {
  for (let t = floorMinute(until); t > after; t -= MINUTE) if (cronMatches(c, new Date(t))) return t;
  return null;
}

// First slot in (from, from + withinMs], or null.
export function nextSlot(c, from, withinMs) {
  const end = from + withinMs;
  for (let t = floorMinute(from) + MINUTE; t <= end; t += MINUTE) if (cronMatches(c, new Date(t))) return t;
  return null;
}

// Stable per task and slot, at most 10 min and at most half the gap to the next slot.
export function jitterMs(task, c, slot) {
  if (task.jitter === false) return 0;
  const next = nextSlot(c, slot, 2 * DAY);
  const cap = Math.min(MAX_JITTER_MS, next === null ? MAX_JITTER_MS : (next - slot) / 2);
  const hash = crypto.createHash('sha256').update(`${task.id}|${slot}`).digest().readUInt32BE(0);
  return Math.floor(((hash / 2 ** 32) * cap) / 1000) * 1000;
}

// ---------- store ----------

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
};

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

const loadTasks = () => readJson(TASKS_FILE, { tasks: [] }).tasks;
const saveTasks = (tasks) => writeJson(TASKS_FILE, { tasks });

function log(msg) {
  fs.mkdirSync(CCT_HOME, { recursive: true });
  fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`);
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Directory lock shared by the tick and every command that changes tasks.json.
function withLock(fn, { waitMs = 10_000 } = {}) {
  fs.mkdirSync(CCT_HOME, { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.mkdirSync(LOCK_DIR);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const age = Date.now() - fs.statSync(LOCK_DIR, { throwIfNoEntry: false })?.mtimeMs;
      if (age > STALE_LOCK_MS) fs.rmSync(LOCK_DIR, { recursive: true, force: true });
      else if (Date.now() > deadline) throw new Error(`busy: ${LOCK_DIR} is held`);
      else sleepSync(200);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(LOCK_DIR, { recursive: true, force: true });
  }
}

function updateTasks(fn) {
  return withLock(() => {
    const tasks = loadTasks();
    const result = fn(tasks);
    saveTasks(tasks);
    return result;
  });
}

function getTask(tasks, id) {
  const task = tasks.find((t) => t.id === id);
  if (!task) throw new Error(`no task "${id}" (see: cct list)`);
  return task;
}

// ---------- runs ----------

const taskRunsDir = (id) => path.join(RUNS_DIR, id);
const currentFile = (id) => path.join(taskRunsDir(id), 'current.json');

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function runningRun(id) {
  const current = readJson(currentFile(id), null);
  return current && isAlive(current.pid) ? current : null;
}

const runStamp = (ms) => new Date(ms).toISOString().replace(/[:.]/g, '-');

function startRun(task, slot, now) {
  const runId = runStamp(now);
  fs.mkdirSync(path.join(taskRunsDir(task.id), runId), { recursive: true });
  const child = spawn(process.execPath, [SELF, 'exec', task.id, runId, String(slot ?? '')], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  writeJson(currentFile(task.id), { pid: child.pid, runId });
  log(`start ${task.id} run=${runId} slot=${slot ? new Date(slot).toISOString() : 'manual'} pid=${child.pid}`);
  return runId;
}

function readPrompt(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
}

function notify(title, message) {
  const clean = (s) => JSON.stringify(s.replace(/[\u0000-\u001f]+/g, ' ').slice(0, 200));
  try {
    execFileSync('osascript', ['-e', `display notification ${clean(message)} with title ${clean(title)}`], { stdio: 'ignore' });
  } catch {
    // Notifications are best effort.
  }
}

function lastResultEvent(outputFile) {
  const lines = fs.existsSync(outputFile) ? fs.readFileSync(outputFile, 'utf8').trim().split('\n') : [];
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const event = JSON.parse(lines[i]);
      if (event.type === 'result') return event;
    } catch {
      // Skip a partial line.
    }
  }
  return null;
}

// Runs in the detached child: one `claude -p` session for one task run.
function execRun(id, runId, slotArg) {
  const task = getTask(loadTasks(), id);
  const dir = path.join(taskRunsDir(id), runId);
  const metaFile = path.join(dir, 'meta.json');
  const outputFile = path.join(dir, 'output.jsonl');
  const sessionId = crypto.randomUUID();
  const startedAt = Date.now();
  const meta = {
    runId,
    slot: slotArg ? new Date(Number(slotArg)).toISOString() : null,
    startedAt: new Date(startedAt).toISOString(),
    status: 'running',
    sessionId,
    cwd: task.cwd,
    pid: process.pid,
  };
  writeJson(metaFile, meta);

  let finished = false;
  const finish = (status, extra) => {
    if (finished) return;
    finished = true;
    const done = { ...meta, ...extra, status, endedAt: new Date().toISOString() };
    writeJson(metaFile, done);
    fs.rmSync(currentFile(id), { force: true });
    log(`end ${id} run=${runId} status=${status}`);
    notify(`cct: ${task.name ?? id} ${status}`, done.summary ?? done.error ?? '');
  };

  let prompt;
  try {
    prompt = readPrompt(task.promptFile);
  } catch (e) {
    finish('failed', { error: `cannot read prompt: ${e.message}` });
    return;
  }

  const args = [
    '-p',
    '--permission-mode', task.permissionMode ?? 'auto',
    '--output-format', 'stream-json',
    '--verbose',
    '--session-id', sessionId,
    '--name', `${task.name ?? id} ${meta.startedAt.slice(0, 16).replace('T', ' ')}`,
    ...(task.model ? ['--model', task.model] : []),
  ];
  const out = fs.openSync(outputFile, 'a');
  const err = fs.openSync(path.join(dir, 'stderr.log'), 'a');
  const child = spawn(task.claude ?? 'claude', args, { cwd: task.cwd, stdio: ['pipe', out, err] });
  child.on('error', (e) => finish('failed', { error: e.message }));
  child.on('close', (code) => {
    const result = lastResultEvent(outputFile);
    const ok = code === 0 && result && !result.is_error;
    finish(ok ? 'completed' : 'failed', {
      exitCode: code,
      summary: typeof result?.result === 'string' ? result.result.slice(0, 2000) : undefined,
      costUsd: result?.total_cost_usd,
      durationMs: Date.now() - startedAt,
    });
  });
  child.stdin.end(prompt);
}

// ---------- tick ----------

function tick() {
  const now = Date.now();
  withLock(
    () => {
      const tasks = loadTasks();
      let changed = false;
      for (const task of tasks.filter((t) => t.enabled)) {
        let cron;
        try {
          cron = parseCron(task.cron);
        } catch (e) {
          log(`skip ${task.id}: ${e.message}`);
          continue;
        }
        const floor = Math.max(task.lastScheduledFor ?? task.createdAt, task.scanFloor ?? 0, now - LOOKBACK_MS);
        const slot = latestSlot(cron, floor, now);
        if (slot === null || now < slot + jitterMs(task, cron, slot)) continue;
        task.lastScheduledFor = slot;
        changed = true;
        if (runningRun(task.id)) {
          log(`skip ${task.id} slot=${new Date(slot).toISOString()}: previous run still running`);
          continue;
        }
        startRun(task, slot, now);
        task.lastRunAt = now;
      }
      if (changed) saveTasks(tasks);
    },
    { waitMs: 0 },
  );
  fs.writeFileSync(LAST_TICK_FILE, `${new Date(now).toISOString()}\n`);
}

// ---------- commands ----------

function parseOptions(argv) {
  const opts = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) rest.push(arg);
    else if (['--disabled', '--no-jitter', '--jitter', '--raw'].includes(arg)) opts[arg.slice(2)] = true;
    else {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      opts[arg.slice(2)] = argv[++i];
    }
  }
  return { opts, rest };
}

function applyTaskOptions(task, opts, now) {
  if (opts.cron !== undefined) {
    parseCron(opts.cron);
    if (opts.cron !== task.cron) task.scanFloor = now;
    task.cron = opts.cron;
  }
  if (opts.cwd !== undefined) task.cwd = path.resolve(opts.cwd);
  if (opts['prompt-file'] !== undefined) task.promptFile = path.resolve(opts['prompt-file']);
  if (opts.name !== undefined) task.name = opts.name;
  if (opts.model !== undefined) task.model = opts.model || undefined;
  if (opts.mode !== undefined) {
    if (!MODES.includes(opts.mode)) throw new Error(`--mode must be one of: ${MODES.join(', ')}`);
    task.permissionMode = opts.mode;
  }
  if (opts['no-jitter']) task.jitter = false;
  if (opts.jitter) delete task.jitter;
}

function cmdAdd(id, opts) {
  if (!id || !/^[\w.-]+$/.test(id)) throw new Error('usage: cct add <id> --cron "<expr>" [options]');
  if (!opts.cron) throw new Error('--cron is required');
  const now = Date.now();
  const promptFile = path.resolve(opts['prompt-file'] ?? path.join(PROMPTS_DIR, id, 'SKILL.md'));
  if (opts.prompt !== undefined) {
    if (fs.existsSync(promptFile)) throw new Error(`${promptFile} exists; edit it, or drop --prompt`);
    fs.mkdirSync(path.dirname(promptFile), { recursive: true });
    fs.writeFileSync(promptFile, `${opts.prompt.trim()}\n`);
  }
  if (!fs.existsSync(promptFile)) throw new Error(`no prompt file ${promptFile}; pass --prompt "<text>" or --prompt-file`);
  updateTasks((tasks) => {
    if (tasks.some((t) => t.id === id)) throw new Error(`task "${id}" exists; use cct set`);
    const task = { id, cwd: process.cwd(), permissionMode: 'auto', promptFile, enabled: !opts.disabled, createdAt: now, scanFloor: now };
    applyTaskOptions(task, { ...opts, 'prompt-file': undefined }, now);
    tasks.push(task);
  });
  console.log(`added ${id} (${opts.disabled ? 'disabled' : 'enabled'}), prompt: ${promptFile}`);
}

function cmdSet(id, opts) {
  updateTasks((tasks) => applyTaskOptions(getTask(tasks, id), opts, Date.now()));
  console.log(`updated ${id}`);
}

function cmdEnable(id, enabled) {
  updateTasks((tasks) => {
    const task = getTask(tasks, id);
    // Like Desktop: switching on never back-fills slots from the time it was off.
    if (enabled && !task.enabled) task.scanFloor = Date.now();
    task.enabled = enabled;
  });
  console.log(`${id} ${enabled ? 'enabled' : 'disabled'}`);
}

function cmdRemove(id) {
  updateTasks((tasks) => tasks.splice(tasks.indexOf(getTask(tasks, id)), 1));
  console.log(`removed ${id} (prompt file and run history kept)`);
}

function cmdRun(id) {
  const task = getTask(loadTasks(), id);
  const running = runningRun(id);
  if (running) throw new Error(`${id} is running (run ${running.runId})`);
  const runId = startRun(task, null, Date.now());
  console.log(`started ${id} run ${runId}\nfollow: cct log ${id} ${runId}`);
}

const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString('sv-SE').slice(0, 16) : '-');

function listRuns(id) {
  const dir = taskRunsDir(id);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => fs.existsSync(path.join(dir, name, 'meta.json')))
    .sort()
    .reverse()
    .map((name) => {
      const meta = readJson(path.join(dir, name, 'meta.json'), {});
      // A run whose process died without writing its end state.
      if (meta.status === 'running' && !isAlive(meta.pid)) meta.status = 'lost';
      return meta;
    });
}

function cmdList() {
  const tasks = loadTasks();
  if (tasks.length === 0) return console.log('no tasks (add one with cct add, or cct import)');
  const now = Date.now();
  const rows = tasks.map((t) => {
    let next = '-';
    if (t.enabled) {
      try {
        const cron = parseCron(t.cron);
        const slot = nextSlot(cron, now, 31 * DAY);
        if (slot) next = `~${fmtTime(slot)}`;
      } catch (e) {
        next = `bad cron: ${e.message}`;
      }
    }
    const last = listRuns(t.id)[0];
    return [t.id, t.enabled ? 'on' : 'off', t.cron, next, last ? `${last.status} ${last.startedAt.slice(0, 16)}` : '-'];
  });
  const head = ['ID', 'STATE', 'CRON', 'NEXT', 'LAST RUN'];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  for (const row of [head, ...rows]) console.log(row.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd());
}

function cmdRuns(id, opts) {
  getTask(loadTasks(), id);
  const runs = listRuns(id).slice(0, Number(opts.n ?? 10));
  if (runs.length === 0) return console.log(`no runs for ${id}`);
  for (const r of runs) {
    const took = r.durationMs ? ` ${Math.round(r.durationMs / 60_000)}m` : '';
    const cost = r.costUsd !== undefined ? ` $${r.costUsd.toFixed(2)}` : '';
    const text = r.summary ?? r.error ?? (r.exitCode ? `exit code ${r.exitCode}, see cct log ${id} ${r.runId}` : '');
    const first = text.split('\n').find((l) => l.trim()) ?? '';
    console.log(`${r.runId}  ${r.status.padEnd(9)}${took}${cost}  ${first.slice(0, 100)}`);
  }
}

function cmdLog(id, runId, opts) {
  const run = runId ? readJson(path.join(taskRunsDir(id), runId, 'meta.json'), null) : listRuns(id)[0];
  if (!run) throw new Error(`no run ${runId ?? ''} for ${id}`);
  const dir = path.join(taskRunsDir(id), run.runId);
  if (opts.raw) return process.stdout.write(fs.readFileSync(path.join(dir, 'output.jsonl'), 'utf8'));
  console.log(`run:     ${run.runId} (${run.status})`);
  console.log(`started: ${run.startedAt}${run.endedAt ? `, ended: ${run.endedAt}` : ''}`);
  console.log(`resume:  cd ${JSON.stringify(run.cwd)} && claude --resume ${run.sessionId}`);
  console.log(`files:   ${dir}`);
  if (run.error) console.log(`error:   ${run.error}`);
  const stderr = path.join(dir, 'stderr.log');
  if (fs.existsSync(stderr) && fs.statSync(stderr).size > 0) console.log(`\n--- stderr ---\n${fs.readFileSync(stderr, 'utf8').trim()}`);
  const text = run.summary ?? lastResultEvent(path.join(dir, 'output.jsonl'))?.result;
  if (text) console.log(`\n${text}`);
  else if (run.status === 'running') console.log('\n(still running; cct log --raw shows the stream)');
}

// Like clicking a run in Desktop's history: continue that run's session interactively.
function cmdOpen(id, runId) {
  const run = runId ? readJson(path.join(taskRunsDir(id), runId, 'meta.json'), null) : listRuns(id)[0];
  if (!run) throw new Error(`no run ${runId ?? ''} for ${id}`);
  const result = spawnSync('claude', ['--resume', run.sessionId], { cwd: run.cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 0;
}

function findDesktopTaskFiles(dir = DESKTOP_SESSIONS_DIR, depth = 0) {
  if (depth > 3 || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return findDesktopTaskFiles(p, depth + 1);
    return e.name === 'scheduled-tasks.json' ? [p] : [];
  });
}

function cmdImport() {
  const files = findDesktopTaskFiles();
  if (files.length === 0) throw new Error(`no Claude Desktop scheduled-tasks.json under ${DESKTOP_SESSIONS_DIR}`);
  const now = Date.now();
  const report = updateTasks((tasks) =>
    files
      .flatMap((f) => readJson(f, {}).scheduledTasks ?? [])
      .map((d) => {
        if (!d.cronExpression) return `skip ${d.id}: one-off task (no cron)`;
        if (tasks.some((t) => t.id === d.id)) return `skip ${d.id}: exists`;
        tasks.push({
          id: d.id,
          name: d.displayName,
          cron: d.cronExpression,
          cwd: d.cwd ?? HOME,
          permissionMode: MODES.includes(d.permissionMode) ? d.permissionMode : 'auto',
          promptFile: d.filePath ?? path.join(PROMPTS_DIR, d.id, 'SKILL.md'),
          ...(d.model ? { model: d.model } : {}),
          enabled: false,
          createdAt: now,
          scanFloor: now,
        });
        return `added ${d.id} (disabled; Desktop has it ${d.enabled ? 'ON' : 'off'})`;
      }),
  );
  console.log(report.join('\n'));
  console.log('\nTurn a task off in Desktop before you run cct enable on it, or it runs twice.');
}

const plistEscape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function cmdInstall() {
  fs.mkdirSync(CCT_HOME, { recursive: true });
  fs.copyFileSync(SELF, INSTALLED_SCRIPT);
  fs.chmodSync(INSTALLED_SCRIPT, 0o755);
  const env = { PATH: process.env.PATH, HOME, ...(process.env.CCT_HOME ? { CCT_HOME } : {}) };
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${plistEscape(process.execPath)}</string>
    <string>${plistEscape(INSTALLED_SCRIPT)}</string>
    <string>tick</string>
  </array>
  <key>StartInterval</key><integer>60</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${k}</key><string>${plistEscape(v)}</string>`).join('\n')}
  </dict>
  <key>StandardOutPath</key><string>${plistEscape(path.join(CCT_HOME, 'launchd.log'))}</string>
  <key>StandardErrorPath</key><string>${plistEscape(path.join(CCT_HOME, 'launchd.log'))}</string>
</dict>
</plist>
`;
  fs.mkdirSync(path.dirname(PLIST), { recursive: true });
  fs.writeFileSync(PLIST, plist);
  const domain = `gui/${process.getuid()}`;
  try {
    execFileSync('launchctl', ['bootout', `${domain}/${LABEL}`], { stdio: 'ignore' });
  } catch {
    // Not loaded yet.
  }
  execFileSync('launchctl', ['bootstrap', domain, PLIST]);
  console.log(`installed ${INSTALLED_SCRIPT}\nloaded ${PLIST} (tick every 60 s)`);
  console.log(`node: ${process.execPath}\nRun cct install again after you change node or claude versions, or your PATH.`);
}

function cmdUninstall() {
  try {
    execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`], { stdio: 'ignore' });
  } catch {
    // Not loaded.
  }
  fs.rmSync(PLIST, { force: true });
  console.log(`unloaded and removed ${PLIST}; tasks and runs stay in ${CCT_HOME}`);
}

function cmdStatus() {
  let loaded = false;
  try {
    execFileSync('launchctl', ['print', `gui/${process.getuid()}/${LABEL}`], { stdio: 'ignore' });
    loaded = true;
  } catch {
    // Not loaded.
  }
  const lastTick = fs.existsSync(LAST_TICK_FILE) ? fs.readFileSync(LAST_TICK_FILE, 'utf8').trim() : 'never';
  console.log(`scheduler: ${loaded ? 'loaded' : 'NOT loaded (run cct install)'}`);
  console.log(`last tick: ${lastTick}`);
  console.log(`data:      ${CCT_HOME}`);
  const running = loadTasks().flatMap((t) => (runningRun(t.id) ? [t.id] : []));
  console.log(`running:   ${running.join(', ') || '-'}`);
}

const HELP = `cct: local scheduled Claude Code tasks (claude -p from launchd)

  cct install                      copy cct to ${CCT_HOME} and load the launchd tick
  cct uninstall                    unload the tick (tasks and runs stay)
  cct status                       is the tick loaded, last tick, running tasks
  cct list                         tasks, next run, last run
  cct add <id> --cron "<expr>" [--prompt "<text>" | --prompt-file <f>] [--cwd <dir>]
          [--mode auto] [--model <m>] [--name "<n>"] [--no-jitter] [--disabled]
                                   prompt file default: ~/.claude/scheduled-tasks/<id>/SKILL.md
  cct set <id> [same options as add]
  cct enable|disable <id>
  cct rm <id>
  cct run <id>                     run now, detached
  cct runs <id> [--n 10]           run history
  cct log <id> [runId] [--raw]     result of a run (default: latest), resume command
  cct open <id> [runId]            open the run's session (claude --resume) to continue it
  cct import                       copy Claude Desktop local tasks, all disabled
  cct tick                         one scheduler check (launchd runs this)

Cron: 5 fields in local time (* , - / names), or @hourly @daily @weekly @monthly.
Missed slots: one catch-up run, at most 7 days back. Jitter: up to 10 min.`;

function main(argv) {
  const [cmd, ...args] = argv;
  const { opts, rest } = parseOptions(args);
  const need = (n) => {
    if (!rest[n - 1]) throw new Error(`cct ${cmd} needs a task id`);
  };
  switch (cmd) {
    case 'tick': return tick();
    case 'exec': return execRun(rest[0], rest[1], rest[2]);
    case 'install': return cmdInstall();
    case 'uninstall': return cmdUninstall();
    case 'status': return cmdStatus();
    case 'list': case 'ls': return cmdList();
    case 'add': return cmdAdd(rest[0], opts);
    case 'set': need(1); return cmdSet(rest[0], opts);
    case 'enable': need(1); return cmdEnable(rest[0], true);
    case 'disable': need(1); return cmdEnable(rest[0], false);
    case 'rm': need(1); return cmdRemove(rest[0]);
    case 'run': need(1); return cmdRun(rest[0]);
    case 'runs': need(1); return cmdRuns(rest[0], opts);
    case 'log': need(1); return cmdLog(rest[0], rest[1], opts);
    case 'open': need(1); return cmdOpen(rest[0], rest[1]);
    case 'import': return cmdImport();
    case undefined: case 'help': case '--help': case '-h': return console.log(HELP);
    default: throw new Error(`unknown command "${cmd}" (see: cct help)`);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === SELF) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    if (process.argv[2] === 'tick' && e.message.startsWith('busy')) process.exit(0);
    if (process.argv[2] === 'tick' || process.argv[2] === 'exec') log(`error in ${process.argv[2]}: ${e.message}`);
    console.error(`cct: ${e.message}`);
    process.exit(1);
  }
}
