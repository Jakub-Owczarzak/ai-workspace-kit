// Names a kit-written project file the same way in every install, for lib/shipped-hashes.json: a script is
// `scripts/<name>` whatever the path separator, a skill file `skills/wk-<name>/...` whichever tool folder it is in
// (.claude/skills, .agents/skills, ...), an agent `agents/<name>.md`.
import { posix } from './manifest.mjs';

export function shippedKey(projectPath) {
  const path = posix(projectPath);
  const skill = /(?:^|\/)skills\/(wk-[^/]+\/.+)$/.exec(path);
  if (skill) return `skills/${skill[1]}`;
  const agent = /^\.claude\/(agents\/[^/]+\.md)$/.exec(path);
  return agent ? agent[1] : path;
}
