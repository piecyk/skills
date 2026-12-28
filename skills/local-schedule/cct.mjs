#!/usr/bin/env node
// cct: local scheduled Claude Code tasks, started as `claude --bg` sessions from one launchd job.
// Same model as Claude Desktop's local scheduled tasks: a tick every 60 s checks each
// enabled task's cron, catches up one missed slot (7 days back at most), adds a small
// jitter, and starts the run. Runs show in `claude agents`. No dependencies.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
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
// Keep in step with .claude-plugin/plugin.json (a test checks it).
export const VERSION = '0.3.3';

const MINUTE = 60_000;
const DAY = 86_400_000;
const LOOKBACK_MS = 7 * DAY;
const MAX_JITTER_MS = 10 * MINUTE;
const MAX_BLOCKING_MS = 6 * 60 * MINUTE;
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
// Each run is a Claude Code background session (`claude --bg`), so it shows in `claude agents`
// next to the other sessions and opens with `claude attach`. cct keeps one meta.json per run.

const JOBS_DIR = path.join(HOME, '.claude', 'jobs');
const KEEP_IN_AGENTS = 5;
const FINAL = new Set(['completed', 'failed', 'gone']);

const taskRunsDir = (id) => path.join(RUNS_DIR, id);
const runStamp = (ms) => new Date(ms).toISOString().replace(/[:.]/g, '-');
const metaFile = (id, runId) => path.join(taskRunsDir(id), runId, 'meta.json');

function listRuns(id) {
  const dir = taskRunsDir(id);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .sort()
    .reverse()
    .flatMap((runId) => {
      try {
        const meta = readJson(metaFile(id, runId), null);
        return meta ? [meta] : [];
      } catch (e) {
        // One broken file must not stop the scheduler.
        log(`skip run ${id}/${runId}: ${e.message}`);
        return [];
      }
    });
}

// Background sessions by short id, or null when `claude agents` cannot be read.
function agentSessions() {
  try {
    const out = execFileSync('claude', ['agents', '--json', '--all'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30_000,
    });
    return new Map(JSON.parse(out).flatMap((a) => (a.id ? [[a.id, a]] : [])));
  } catch {
    return null;
  }
}

// The summary line the agents view shows. Best effort: the file belongs to Claude Code.
function jobSummary(bgId) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(JOBS_DIR, bgId, 'state.json'), 'utf8'));
    return { summary: state.detail, result: typeof state.output?.result === 'string' ? state.output.result : undefined };
  } catch {
    return {};
  }
}

// Current status of a run, from the agents list. A final status never changes.
function resolveRun(meta, agents) {
  if (FINAL.has(meta.status) || !meta.bgId || agents === null) return meta;
  const session = agents.get(meta.bgId);
  if (!session) return { ...meta, status: 'gone' };
  const sessionId = session.sessionId ?? meta.sessionId;
  if (session.state === 'working') return { ...meta, sessionId, status: 'running' };
  if (session.state === 'done') return { ...meta, sessionId, status: 'completed', endedAt: new Date().toISOString(), ...jobSummary(meta.bgId) };
  if (['failed', 'error', 'stopped', 'killed'].includes(session.state)) {
    return { ...meta, sessionId, status: 'failed', endedAt: new Date().toISOString(), ...jobSummary(meta.bgId) };
  }
  // A session that stopped on an API error stays "blocked" and never retries; without this it
  // would count as running forever and every later slot would be skipped.
  if (session.state === 'blocked') {
    const job = jobSummary(meta.bgId);
    if (job.summary?.startsWith('API Error')) return { ...meta, sessionId, status: 'failed', endedAt: new Date().toISOString(), ...job };
  }
  // For example a session that waits for an answer: still open, so not final.
  return { ...meta, sessionId, status: session.state ?? session.status ?? 'unknown' };
}

const isActive = (meta) => !FINAL.has(meta.status);
// A session can stay "working" for days when the Mac sleeps in the middle of a run, so an old run
// no longer blocks new ones. It stays active until its session ends, so its result is still saved.
const blocksNewRun = (meta, now) => isActive(meta) && now - Date.parse(meta.startedAt) < MAX_BLOCKING_MS;

function readPrompt(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text.replace(/^﻿/, '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
}

function notify(title, message) {
  const clean = (s) => JSON.stringify(s.replace(/[\u0000-\u001f]+/g, ' ').slice(0, 200));
  try {
    execFileSync('osascript', ['-e', `display notification ${clean(message)} with title ${clean(title)}`], { stdio: 'ignore' });
  } catch {
    // Notifications are best effort.
  }
}

function startRun(task, slot, now) {
  const runId = runStamp(now);
  const name = `${task.name ?? task.id} ${fmtTime(now)}`;
  const meta = {
    runId,
    slot: slot ? new Date(slot).toISOString() : null,
    startedAt: new Date(now).toISOString(),
    name,
    cwd: task.cwd,
  };
  let output = '';
  try {
    const args = [
      '--bg',
      '--name', name,
      '--permission-mode', task.permissionMode ?? 'auto',
      ...(task.model ? ['--model', task.model] : []),
      '--',
      readPrompt(task.promptFile),
    ];
    const r = spawnSync(task.claude ?? 'claude', args, { cwd: task.cwd, encoding: 'utf8', timeout: 60_000 });
    output = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}`.trim();
  } catch (e) {
    output = e.message;
  }
  const bgId = /backgrounded\s+\S+\s+([0-9a-f]{6,})/.exec(output)?.[1];
  const run = bgId ? { ...meta, bgId, status: 'running' } : { ...meta, status: 'failed', endedAt: meta.startedAt, error: output || 'claude --bg printed no session id' };
  writeJson(metaFile(task.id, runId), run);
  log(`start ${task.id} run=${runId} slot=${run.slot ?? 'manual'} ${bgId ? `bg=${bgId}` : `FAILED: ${run.error.split('\n')[0]}`}`);
  if (!bgId) notify(`cct: ${task.name ?? task.id} failed to start`, run.error);
  return run;
}

// Saves new run states, tells the user about finished runs, and keeps the agents list short.
function refreshRuns(task, agents) {
  const runs = listRuns(task.id).map((meta) => {
    const now = resolveRun(meta, agents);
    if (now.status !== meta.status || now.sessionId !== meta.sessionId) {
      writeJson(metaFile(task.id, meta.runId), now);
      if (FINAL.has(now.status)) {
        log(`end ${task.id} run=${now.runId} status=${now.status}`);
        notify(`cct: ${task.name ?? task.id} ${now.status}`, now.summary ?? now.result ?? '');
      }
    }
    return now;
  });
  for (const run of runs.slice(KEEP_IN_AGENTS)) {
    if (!run.bgId || run.removedFromAgents || isActive(run)) continue;
    try {
      execFileSync('claude', ['rm', run.bgId], { stdio: 'ignore', timeout: 30_000 });
    } catch {
      // Already gone, or Claude Code says it is not safe yet; try again next tick.
      if (agents?.has(run.bgId)) continue;
    }
    writeJson(metaFile(task.id, run.runId), { ...run, removedFromAgents: true });
  }
  return runs;
}

// ---------- tick ----------

function tick() {
  const now = Date.now();
  withLock(
    () => {
      const tasks = loadTasks();
      const due = [];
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
        if (slot !== null && now >= slot + jitterMs(task, cron, slot)) due.push([task, slot]);
      }
      const needsAgents = due.length > 0 || tasks.some((t) => listRuns(t.id).some(isActive));
      if (!needsAgents) return;
      const agents = agentSessions();
      const busy = new Set(tasks.filter((t) => refreshRuns(t, agents).some((r) => blocksNewRun(r, now))).map((t) => t.id));
      for (const [task, slot] of due) {
        task.lastScheduledFor = slot;
        if (busy.has(task.id)) {
          log(`skip ${task.id} slot=${new Date(slot).toISOString()}: previous run still running`);
          continue;
        }
        startRun(task, slot, now);
        task.lastRunAt = now;
      }
      if (due.length > 0) saveTasks(tasks);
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
    else if (['--disabled', '--no-jitter', '--jitter'].includes(arg)) opts[arg.slice(2)] = true;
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
  if (!id || !/^[\w.-]+$/.test(id) || id === '.' || id === '..') throw new Error('usage: cct add <id> --cron "<expr>" [options]');
  if (!opts.cron) throw new Error('--cron is required');
  const now = Date.now();
  const promptFile = path.resolve(opts['prompt-file'] ?? path.join(PROMPTS_DIR, id, 'SKILL.md'));
  // Check everything before writing the prompt file, so a bad option leaves no file behind.
  if (loadTasks().some((t) => t.id === id)) throw new Error(`task "${id}" exists; use cct set`);
  applyTaskOptions({}, { ...opts, 'prompt-file': undefined }, now);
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
  if (opts.prompt !== undefined) throw new Error('set cannot change the prompt; edit the prompt file');
  if (opts.disabled) throw new Error(`use cct disable ${id}`);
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
  // Under the tick's lock, so a tick and a manual run cannot both start this task.
  const run = withLock(() => {
    const task = getTask(loadTasks(), id);
    const agents = agentSessions();
    const active = listRuns(id).map((r) => resolveRun(r, agents)).find((r) => blocksNewRun(r, Date.now()));
    if (active) throw new Error(`${id} is running (run ${active.runId}, claude attach ${active.bgId})`);
    return startRun(task, null, Date.now());
  });
  if (run.status === 'failed') throw new Error(`could not start: ${run.error}`);
  console.log(`started ${id} as background session ${run.bgId}\nopen: claude attach ${run.bgId}   (or cct open ${id})`);
}

const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString('sv-SE').slice(0, 16) : '-');

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const [bold, gray, green, red, yellow] = [paint(1), paint(90), paint(32), paint(31), paint(33)];

const pad2 = (n) => String(n).padStart(2, '0');
const clock = (h, m) => `${h}:${pad2(m)}`;

// Plain words for the common shapes ("daily at 9:00", "every 2h, 8:00–18:00 on weekdays"); other cron stays as is.
export function describeCron(expr) {
  let c;
  try {
    c = parseCron(expr);
  } catch {
    return expr;
  }
  const f = (ALIASES[expr.trim()] ?? expr).trim().split(/\s+/);
  if (f[2] !== '*' || f[3] !== '*') return expr;
  const weekdays = ['1-5', 'mon-fri'].includes(f[4].toLowerCase());
  if (f[4] !== '*' && !weekdays) return expr;
  const minutes = [...c.minute].sort((a, b) => a - b);
  const hours = [...c.hour].sort((a, b) => a - b);
  if (minutes.length !== 1) return expr;
  const m = minutes[0];
  if (hours.length === 1) return `${weekdays ? 'weekdays' : 'daily'} at ${clock(hours[0], m)}`;
  const on = weekdays ? ' on weekdays' : '';
  if (hours.length === 24) return `every hour at :${pad2(m)}${on}`;
  const step = hours[1] - hours[0];
  if (!hours.every((h, i) => i === 0 || h - hours[i - 1] === step)) return expr;
  return `${step === 1 ? 'every hour' : `every ${step}h`}, ${clock(hours[0], m)}–${clock(hours.at(-1), m)}${on}`;
}

// "today 9:04", "tomorrow ~9:00", "yesterday 9:04", else "12 Dec 9:04".
function fmtWhen(ms, now, approx = false) {
  const d = new Date(ms);
  const time = `${approx ? '~' : ''}${clock(d.getHours(), d.getMinutes())}`;
  const days = Math.round((new Date(ms).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / DAY);
  if (days === 0) return `today ${time}`;
  if (days === 1) return `tomorrow ${time}`;
  if (days === -1) return `yesterday ${time}`;
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`;
}

function nextRunText(task, now) {
  try {
    const slot = nextSlot(parseCron(task.cron), now, 31 * DAY);
    return slot ? fmtWhen(slot, now, true) : '-';
  } catch (e) {
    return `bad cron: ${e.message}`;
  }
}

const MARKS = { completed: green('✓'), failed: red('✗'), gone: gray('?') };

function runLine(run, taskId, now) {
  const firstLine = (s) => (s ?? '').split('\n').find((l) => l.trim()) ?? '';
  let text;
  if (isActive(run)) text = `${run.status} · cct open ${taskId}`;
  else if (run.status === 'completed') text = firstLine(run.summary) || 'completed';
  else text = `${run.status}: ${firstLine(run.error ?? run.summary) || 'no details'}`;
  if (text.length > 80) text = `${text.slice(0, 79)}…`;
  const mark = MARKS[run.status] ?? yellow('●');
  return `${mark} ${fmtWhen(Date.parse(run.startedAt), now).padEnd(15)}  ${text}  ${gray(run.bgId ?? '')}`.trimEnd();
}

function schedulerLoaded() {
  try {
    execFileSync('launchctl', ['print', `gui/${process.getuid()}/${LABEL}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const lastTickMs = () => (fs.existsSync(LAST_TICK_FILE) ? Date.parse(fs.readFileSync(LAST_TICK_FILE, 'utf8').trim()) : null);
const lastTickText = () => {
  const ms = lastTickMs();
  return ms ? fmtWhen(ms, Date.now()) : 'never';
};

// Plain `cct`: every task with its schedule and next run, and the last run of the tasks that are on.
function cmdDashboard() {
  const tasks = loadTasks();
  if (tasks.length === 0) return console.log(`no tasks (add one with cct add, or cct import)\n\n${HELP}`);
  const now = Date.now();
  const agents = tasks.some((t) => listRuns(t.id).some(isActive)) ? agentSessions() : null;

  const tick = lastTickMs();
  let state;
  if (!schedulerLoaded()) state = red('scheduler NOT running (run cct install)');
  else if (!tick || now - tick > 3 * MINUTE) state = yellow(`scheduler loaded, but last check ${tick ? fmtWhen(tick, now) : 'never'}`);
  else state = `scheduler running ${gray(`(checked ${clock(new Date(tick).getHours(), new Date(tick).getMinutes())})`)}`;
  console.log(`${bold('Scheduled tasks')} ${gray(`cct ${VERSION}`)} · ${state}\n`);

  const on = tasks.filter((t) => t.enabled);
  const off = tasks.filter((t) => !t.enabled);
  const idWidth = Math.max(3, ...tasks.map((t) => t.id.length)) + 3;
  const schedWidth = Math.max(8, ...tasks.map((t) => describeCron(t.cron).length)) + 3;

  if (on.length > 0) {
    console.log(bold(gray(`${'ON'.padEnd(idWidth)}${'SCHEDULE'.padEnd(schedWidth)}NEXT`)));
    for (const task of on) {
      console.log(`${task.id.padEnd(idWidth)}${describeCron(task.cron).padEnd(schedWidth)}${nextRunText(task, now)}`);
      const last = listRuns(task.id)[0];
      if (last) console.log(`    ${runLine(resolveRun(last, agents), task.id, now)}`);
    }
    console.log('');
  }
  if (off.length > 0) {
    console.log(bold(gray('OFF')));
    for (const task of off) console.log(gray(`${task.id.padEnd(idWidth)}${describeCron(task.cron)}`));
    console.log('');
  }
  console.log(gray(['cct run <id>     run now', 'cct open <id>    open the last run', 'cct help         all commands'].join('\n')));
}

function cmdList() {
  const tasks = loadTasks();
  if (tasks.length === 0) return console.log('no tasks (add one with cct add, or cct import)');
  const now = Date.now();
  const agents = tasks.some((t) => listRuns(t.id).some(isActive)) ? agentSessions() : null;
  const rows = tasks.map((t) => {
    const next = t.enabled ? nextRunText(t, now) : '-';
    const last = listRuns(t.id)[0];
    const lastRun = last ? resolveRun(last, agents) : null;
    return [t.id, t.enabled ? 'on' : 'off', t.cron, next, lastRun ? `${lastRun.status} ${fmtTime(Date.parse(lastRun.startedAt))}` : '-'];
  });
  const head = ['ID', 'STATE', 'CRON', 'NEXT', 'LAST RUN'];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  for (const row of [head, ...rows]) console.log(row.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd());
}

function cmdRuns(id, opts) {
  getTask(loadTasks(), id);
  const runs = listRuns(id).slice(0, Number(opts.n ?? 10));
  if (runs.length === 0) return console.log(`no runs for ${id}`);
  const agents = runs.some(isActive) ? agentSessions() : null;
  const now = Date.now();
  for (const r of runs.map((run) => resolveRun(run, agents))) console.log(runLine(r, id, now));
}

function findRun(id, ref) {
  const runs = listRuns(id);
  const run = ref ? runs.find((r) => r.runId === ref || r.bgId === ref) : runs[0];
  if (!run) throw new Error(`no run ${ref ?? ''} for ${id}`);
  return resolveRun(run, isActive(run) ? agentSessions() : null);
}

function cmdLog(id, ref) {
  const run = findRun(id, ref);
  console.log(`run:     ${run.name ?? run.runId} (${run.status})`);
  console.log(`started: ${run.startedAt}${run.endedAt ? `, ended: ${run.endedAt}` : ''}`);
  if (run.bgId) console.log(`session: ${run.bgId}${run.sessionId ? ` (${run.sessionId})` : ''}`);
  if (run.error) console.log(`error:   ${run.error}`);
  if (run.summary) console.log(`summary: ${run.summary}`);
  if (run.result) console.log(`\n${run.result}`);
  else if (run.bgId && !run.removedFromAgents) {
    console.log('');
    spawnSync('claude', ['logs', run.bgId], { stdio: 'inherit' });
  }
}

// Like clicking a run in Desktop's history: open that run's session in this terminal.
function cmdOpen(id, ref) {
  const run = findRun(id, ref);
  if (!run.bgId) throw new Error(`run ${run.runId} did not start: ${run.error}`);
  // A removed or gone session cannot be attached, but its conversation can be resumed.
  const args = (run.removedFromAgents || run.status === 'gone') && run.sessionId ? ['--resume', run.sessionId] : ['attach', run.bgId];
  const result = spawnSync('claude', args, { cwd: run.cwd, stdio: 'inherit' });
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
  console.log(`scheduler: ${schedulerLoaded() ? 'loaded' : 'NOT loaded (run cct install)'}`);
  console.log(`last tick: ${lastTickText()}`);
  console.log(`data:      ${CCT_HOME}`);
  const tasks = loadTasks();
  const agents = tasks.some((t) => listRuns(t.id).some(isActive)) ? agentSessions() : null;
  const running = tasks.flatMap((t) => (listRuns(t.id).some((r) => isActive(resolveRun(r, agents))) ? [t.id] : []));
  console.log(`running:   ${running.join(', ') || '-'}`);
}

const HELP = `cct: local scheduled Claude Code tasks (claude --bg from launchd)

  cct                              dashboard: schedules, next run, last run
  cct version                      print the cct version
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
  cct run <id>                     run now as a background session
  cct runs <id> [--n 10]           run history (runs also show in claude agents)
  cct log <id> [run]               summary and output of a run (default: latest)
  cct open <id> [run]              open the run's session in this terminal (claude attach)
  cct import                       copy Claude Desktop local tasks, all disabled
  cct tick                         one scheduler check (launchd runs this)

Cron: 5 fields in local time (* , - / names), or @hourly @daily @weekly @monthly.
Missed slots: one catch-up run, at most 7 days back. Jitter: up to 10 min.
The task folder must be trusted in Claude Code (claude --bg refuses other folders).
[run] is a background session id from cct runs. claude agents keeps the last 5 runs of a task.`;

function main(argv) {
  const [cmd, ...args] = argv;
  const { opts, rest } = parseOptions(args);
  const need = (n) => {
    if (!rest[n - 1]) throw new Error(`cct ${cmd} needs a task id`);
  };
  switch (cmd) {
    case 'tick': return tick();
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
    case 'log': need(1); return cmdLog(rest[0], rest[1]);
    case 'open': need(1); return cmdOpen(rest[0], rest[1]);
    case 'import': return cmdImport();
    case undefined: return cmdDashboard();
    case 'version': case '--version': case '-v': return console.log(`cct ${VERSION}`);
    case 'help': case '--help': case '-h': return console.log(HELP);
    default: throw new Error(`unknown command "${cmd}" (see: cct help)`);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === SELF) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    if (process.argv[2] === 'tick' && e.message.startsWith('busy')) process.exit(0);
    if (process.argv[2] === 'tick') log(`error in ${process.argv[2]}: ${e.message}`);
    console.error(`cct: ${e.message}`);
    process.exit(1);
  }
}
