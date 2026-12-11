---
description: Start, check or stop the factory run of this project (/wk-factory, /wk-factory status, /wk-factory stop)
---

The user typed `/wk-factory $ARGUMENTS`. Work only in this project folder.

- **Nothing after the command, or `start`:** the user is asking you to run the script-driven factory on a local model.
  Read the `wk-run-factory-driver-local` skill (`.agents/skills/` or `.claude/skills/`, file `SKILL.md`) and follow it.
- **`status`:** run `node scripts/factory-guard.mjs status`, read the last 15 lines of `.claude/factory/run-log.txt`, and
  say in a few plain lines what is running or why it stopped. Change nothing.
- **`stop`:** read the process id in this folder's `.claude/factory/run.lock`. If the file is not there, say that no run is
  going. Otherwise stop that one process and its child processes (Windows: `taskkill /PID <id> /T /F`), and say that
  starting again continues where it stopped. Never stop any other process.
