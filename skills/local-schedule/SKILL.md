---
name: local-schedule
description: Schedule Claude Code tasks that run on this Mac from the CLI, like Claude Desktop's local scheduled tasks, with the cct tool (launchd + claude --bg). Use when the user wants a recurring or daily task to run locally (needs local files, Docker, VPN, or local logins), asks to list, add, change, enable, disable, run, or check runs of local scheduled tasks, or to move tasks from Claude Desktop to the CLI. For cloud tasks, use /schedule instead.
---

# Local scheduled tasks (cct)

`cct` runs Claude Code tasks on a schedule on this Mac. It works like Claude Desktop's local scheduled tasks, but it needs no app:

- One launchd job runs `cct tick` every 60 seconds.
- The tick checks the cron of each enabled task (5 fields, local time). A due task starts a background session (`claude --bg`) in the task's folder. The run shows in `claude agents` with the other sessions, under the name `<task name> <date time>`.
- A missed slot (the Mac was asleep or off) gets one catch-up run. Slots older than 7 days are skipped.
- A slot is skipped while the task's previous run is still active, but only for 6 hours after that run started. A session that got stuck, for example because the Mac slept, does not block the next day.
- Each slot gets a stable random delay of up to 10 minutes, like Desktop's "~9:00".
- When a run ends, a macOS notification shows its summary. `claude agents` keeps the last 5 runs of each task; older runs are removed from the list, and their conversations stay in `claude --resume`.

The script is `cct.mjs` in this skill's folder. Node 18 or later, no dependencies. After `cct install`, the copy at `~/.claude/cct/cct.mjs` is the one launchd runs. Use it in the commands below:

```bash
node ~/.claude/cct/cct.mjs <command>
```

Before the first install, use the copy in this skill's folder.

## Commands

| Command | What it does |
| --- | --- |
| (no command) | Dashboard: scheduler state, each task's schedule in words and next run, the last run of each task that is on (status, summary), and the tasks that are off. Use it to answer "how are my scheduled tasks doing". |
| `version` | Print the cct version. Compare it with the plugin version to see if the installed copy is current; if not, run `install` again. |
| `install` | Copy cct to `~/.claude/cct/`, load the launchd tick. Run it again after a Node, Claude, or PATH change, and after a plugin update. |
| `uninstall` | Unload the tick. Tasks and runs stay. |
| `status` | Is the tick loaded, last tick time, running tasks. |
| `list` | Tasks with cron, next run, and last run. |
| `add <id> --cron "<expr>" [--prompt "<text>" \| --prompt-file <f>] [--cwd <dir>] [--mode auto] [--model <m>] [--name "<n>"] [--no-jitter] [--disabled]` | Add a task. The default prompt file is `~/.claude/scheduled-tasks/<id>/SKILL.md`, the same place Desktop uses. |
| `set <id> [options of add]` | Change a task. A new cron does not back-fill old slots. Not `--prompt` (edit the prompt file) or `--disabled` (use `disable`). |
| `enable <id>`, `disable <id>` | Switch a task on or off. Switching on does not back-fill slots. |
| `rm <id>` | Remove a task. The prompt file and run history stay. |
| `run <id>` | Run now as a background session. |
| `runs <id> [--n 10]` | Run history: time, session id, status, summary. |
| `log <id> [run]` | Summary and result of a run (default: the latest), or `claude logs` while it runs. `[run]` is a session id from `runs`. |
| `open <id> [run]` | Open the run's session in this terminal (`claude attach`), like clicking a run in Desktop's history. It is interactive: give the user the command, or tell them to pick the run in `claude agents`. |
| `import` | Copy the Claude Desktop local tasks. All come in disabled. |

## Rules

- To change what a task does, edit its prompt file. To change when it runs, use `set`.
- Each run is a separate background session with the task's permission mode (default `auto`). Nobody answers questions during a run, so the prompt must say what to do when something is unclear.
- The task folder must be trusted in Claude Code: `claude --bg` refuses other folders. If a run fails with "Workspace not trusted", tell the user to run `claude` in that folder once and accept the prompt.
- Before you enable an imported task, tell the user to turn the same task off in Claude Desktop. If both are on, it runs twice.
- Tasks run only when the Mac is on and the user is logged in. Do not promise a run at an exact minute.
- Never edit Claude Desktop's own files. `import` only reads them.
- After `install` or a big change, check the result: `status` must show "loaded" and a last tick less than 2 minutes old. For a new task, offer `cct run <id>`, then show `cct log <id>`.

## Files

`~/.claude/cct/`: `tasks.json` (tasks), `runs/<id>/<runId>/meta.json` (session id, status, summary), `cct.log` (starts, ends, skips), `launchd.log`. The launchd job is `~/Library/LaunchAgents/local.cct.scheduler.plist`.
