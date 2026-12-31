// Applies the user's answers (a choices object) to a project. Every write is one of three kinds:
//   * a NEW file or folder (skipped, never replaced, when something different is already there),
//   * a marked block inside a file the user owns (instruction files, git hooks, .gitignore), see blocks.mjs,
//   * a careful key-level merge (.claude/settings.json, one package.json script) that adds and never replaces,
// or nothing at all: anything that cannot be done safely is reported as "manual" with the reason.
// Kit skills are installed as wk-<name>. Running twice changes nothing. Nothing outside the project folder
// is touched, and nothing is downloaded.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { hasBlock, removeBlock, upsertBlock } from './blocks.mjs';
import { buildPreCommitBody, buildPrePushBody, installHookBlock, userHookText } from './hooks.mjs';
import { emptyManifest, fingerprint, loadManifest, posix, rememberBlock, saveManifest } from './manifest.mjs';
import { gitignoreWithKit, packageScriptText, releaseWorkflowText } from './project-files.mjs';
import { SKILL_PREFIX, isRewritableText, rewriteSkillNames } from './rename.mjs';
import { selectSections } from './rule-sections.mjs';
import { mergeSettingsText } from './settings.mjs';
import { shippedKey } from './shipped.mjs';
import { TARGET, installedKitVersion, outdatedKitFiles } from './init.mjs';
import { targetsFor } from './tools.mjs';
import { e2eCommand } from '../templates/scripts/factory-guard.mjs';
import { loadWorkflowConfig } from '../templates/scripts/workflow-config.mjs';

/** Fingerprints of every committed version of the files the kit writes: { 'scripts/x.mjs': [fingerprint, ...] } (see shipped.mjs). */
const SHIPPED_HASHES = JSON.parse(readFileSync(new URL('./shipped-hashes.json', import.meta.url), 'utf8'));

/** LF line endings, so text from a Windows checkout (CRLF) is written as the same bytes as anywhere else. */
const toLf = (text) => text.replace(/\r\n/g, '\n');

/** True when git ignores the path. A tracked file never counts, and neither does a folder that is not a repository. */
const gitIgnores = (dir, path) => spawnSync('git', ['check-ignore', '-q', path], { cwd: dir }).status === 0;

/**
 * Last line of the rules block. The kit folder holds the whole kit, including everything turned off, so the assistant is
 * told it is storage: a rule may point at a file there (the details files), and nothing else needs to be read.
 */
const KIT_STORAGE_NOTE = `\`${TARGET.split('\\').join('/')}/\` is the kit's own storage: open a file there only when a rule points to it, and skip it when searching.`;

/** Written into the rules block for every tool other than Claude Code; see "Rules" in apply(). */
const TRANSLATION_RULE = 'adapters/tool-translation.md';

const ROOT_TEMPLATES = {
  'templates/PLAN.md': 'PLAN.md',
  'templates/BACKLOG.md': 'BACKLOG.md',
  'templates/CHANGELOG.md': 'CHANGELOG.md',
  'templates/FIGMA-SYNC.md': 'FIGMA-SYNC.md',
  'templates/REVIEW.md': 'REVIEW.md',
};

/** Where a kit file goes in the project, or why this step leaves it to someone else. */
function projectTargetFor(kitPath, toolIds) {
  if (kitPath.startsWith('templates/scripts/')) return { path: join('scripts', basename(kitPath)) };
  if (kitPath.startsWith('templates/opencode/')) return { path: join('.opencode', 'commands', basename(kitPath)) };
  // An example the user copies and edits (the driver reads only .claude/orchestrator.json): created, never replaced.
  if (kitPath === 'templates/orchestrator.opencode.example.json') return { path: join('.claude', 'orchestrator.opencode.example.json'), userOwned: true };
  // The worker file the driver reads, with Claude Code workers (claude -p): created once, then the user's own file. It does
  // not depend on the assistant the user chats with: the workers are separate processes, and the driver itself reports a
  // missing claude program before any worker starts.
  if (kitPath === 'templates/orchestrator.claude.json') return { path: join('.claude', 'orchestrator.json'), userOwned: true };
  // How the injection tests reach the app: created once, then the user's own file.
  if (kitPath === 'templates/injection-target.mjs') return { path: join('security', 'injection-target.mjs'), userOwned: true };
  // Once these exist they are the project's own data (its plan, its changelog); they are created, never replaced.
  if (ROOT_TEMPLATES[kitPath]) return { path: ROOT_TEMPLATES[kitPath], userOwned: true };
  if (/^templates\/agents\/[^/]+\.md$/.test(kitPath)) {
    const agent = basename(kitPath, '.md');
    return toolIds.includes('claude-code')
      ? { path: join('.claude', 'agents', `${agent}.md`) }
      : { manual: `the ${agent} subagent is a Claude Code feature; without it the assistant does that work itself as a separate pass (the wk-run-factory skill describes this under "Without subagents")` };
  }
  // These are written by dedicated steps below (hooks, release workflow, profile).
  if (kitPath === 'templates/workflow.json') return { handled: true };
  if (kitPath.startsWith('templates/hooks/') || kitPath.startsWith('templates/workflows/')) return { handled: true };
  if (kitPath === 'templates/AGENTS.md') return { manual: 'AGENTS.md does not exist yet: write it from the code with the wk-write-project-overview skill', onlyIfMissing: 'AGENTS.md' };
  if (kitPath === 'templates/CLAUDE.md') return { handled: true }; // the rules block creates or extends CLAUDE.md or AGENTS.md
  return { manual: 'applied by the setup prompt' };
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    // Kit development tests are never installed, even if an older kit copy left some in the kit folder.
    else if (!entry.name.endsWith('.test.mjs')) yield full;
  }
}

/** Adds the options that the chosen ones need, and reports which were added. */
export function expandRequires(options, enabledIds) {
  const byId = new Map(options.map((option) => [option.id, option]));
  const wanted = new Set(enabledIds);
  const added = [];
  const queue = [...wanted];
  while (queue.length) {
    const option = byId.get(queue.pop());
    for (const requiredId of option?.requires ?? []) {
      if (byId.has(requiredId) && !wanted.has(requiredId)) {
        wanted.add(requiredId);
        added.push(requiredId);
        queue.push(requiredId);
      }
    }
  }
  return { enabled: [...wanted], added };
}

const defaultOnFor = (option, profile) => option.default === true || (typeof option.default === 'object' && option.default !== null && option.default[profile] === true);

/**
 * The options this kit offers by default for `profile` that an existing install has not been offered before
 * (`previous.offered`), has not enabled, and whose requirements are enabled or in the same list. A fresh install
 * (`previous` is null) was just asked, so nothing is new. Controls are settings, not options. A record written before the
 * `offered` list existed cannot tell a declined option from a new one, so it hears only about options that carry a `since`
 * (the release that added them): everything older was offered to it already.
 */
export function newDefaultOptions(options, profile, enabled, previous) {
  if (!previous) return [];
  const have = new Set(enabled);
  const hasList = Array.isArray(previous.offered);
  const offered = new Set(hasList ? previous.offered : []);
  let fresh = options.filter(
    (option) =>
      option.kind !== 'control' &&
      (hasList || Boolean(option.since)) &&
      defaultOnFor(option, profile) &&
      !have.has(option.id) &&
      !offered.has(option.id)
  );
  // Leaving one out can leave out another that needs it, so repeat until nothing changes.
  for (let before = -1; before !== fresh.length; ) {
    before = fresh.length;
    const reachable = new Set([...have, ...fresh.map((option) => option.id)]);
    fresh = fresh.filter((option) => (option.requires ?? []).every((id) => reachable.has(id)));
  }
  return fresh;
}

export function apply({ dir, choices, dryRun = false, force = false, noteReEnabled = true, sourceRoot }) {
  const kitDir = join(dir, TARGET);
  const catalogPath = join(kitDir, 'catalog', 'options.json');
  if (!existsSync(catalogPath) || installedKitVersion(dir) === null) {
    throw new Error(
      `the kit folder ${kitDir} is missing or incomplete (an older copy, or an interrupted install); ` +
        'run "ai-workspace-kit init" first, with --force if it lists files that differ'
    );
  }
  const { options, profiles } = JSON.parse(readFileSync(catalogPath, 'utf8'));
  const optionsById = new Map(options.map((option) => [option.id, option]));

  const profile = choices.profile ?? 'solo';
  if (!profiles.some((entry) => entry.id === profile)) throw new Error(`unknown profile "${profile}"`);
  const toolIds = choices.tools?.length ? choices.tools : ['claude-code'];
  const { skillsDirs, rulesFile, claudeImportsAgents } = targetsFor(toolIds);
  const unknownIds = (choices.enabled ?? []).filter((id) => !optionsById.has(id));
  if (unknownIds.length) throw new Error(`unknown option id(s): ${unknownIds.join(', ')}`);

  // The record an earlier run left (null on a fresh install), read before this run replaces it.
  let previousRecord = null;
  try {
    previousRecord = JSON.parse(readFileSync(join(kitDir, 'choices.json'), 'utf8'));
  } catch {
    // No record, or not JSON: treat the install as fresh.
  }
  const { enabled, added } = expandRequires(options, choices.enabled ?? []);
  const has = (id) => enabled.includes(id);
  const enabledOptions = enabled.map((id) => optionsById.get(id));
  const skillNames = options.filter((o) => o.kind === 'skill' && o.installAs).map((o) => o.source.split('/')[1]);
  const rewrite = (text) => rewriteSkillNames(text, skillNames);
  /** Text read from the kit, with LF line endings, so a Windows checkout (CRLF) writes the same bytes as any other. */
  const readKitText = (...parts) => toLf(readFileSync(join(kitDir, ...parts), 'utf8'));
  const project = choices.project ?? {};

  // `wanted` is what a run with these choices keeps beyond the files it lists: marked blocks, the settings keys and the
  // package script. `config` compares it with the manifest to see what an option that was turned off still leaves behind.
  const wanted = { blocks: [], settings: { defaultMode: false, guardHook: false, reviewerGuard: false, secretGuard: false }, packageScript: false };
  const report = { created: [], updated: [], unchanged: [], skipped: [], manual: [], notices: [], warnings: [], addedRequirements: added, wanted };

  // The record of what this run (and earlier runs) did, for `uninstall`. Saved after every recorded action, so a run
  // that fails halfway still leaves an accurate record.
  const manifest = loadManifest(dir) ?? emptyManifest();
  const persist = () => {
    if (!dryRun) saveManifest(dir, manifest);
  };

  /**
   * Writes a new file. An existing file that differs is left alone, unless it is still exactly what the kit wrote
   * (its recorded fingerprint): then it is an older version and is updated. `--force` replaces only files the kit owns
   * (installed skills, scripts);a file that becomes the project's own data once it exists (PLAN.md, CHANGELOG.md,
   * REVIEW.md, workflow.json, the release workflow) is `userOwned` and is never replaced, force or not.
   * A file the kit CREATES is recorded with a fingerprint of what it wrote; a file that was already there is not.
   */
  const writeNew = (relativePath, content, { userOwned = false, note } = {}) => {
    const target = join(dir, relativePath);
    const existedBefore = existsSync(target);
    let adopted = false; // an older shipped copy that the manifest did not know: recorded once it is replaced
    if (existedBefore) {
      const found = readFileSync(target);
      // The same text with other line endings (a Windows checkout) is not a change either: leave the file as it is.
      if (found.equals(content) || fingerprint(found) === fingerprint(content)) return report.unchanged.push(relativePath);
      if (userOwned) return report.skipped.push({ path: relativePath, reason: note ?? 'already exists; yours is kept' });
      // Still what the kit wrote, so an older version and not an edit: an upgrade replaces it without --force. The
      // fingerprint ignores CRLF, so a checkout that changed the line endings is not an edit either.
      // A file the manifest never recorded, or recorded at another version, is also not an edit when it is exactly a
      // version the kit once had (lib/shipped-hashes.json, made by scripts/build-shipped-hashes.mjs).
      const print = fingerprint(found);
      const shippedBefore = (SHIPPED_HASHES[shippedKey(relativePath)] ?? []).includes(print);
      const untouched = manifest.files[posix(relativePath)] === print || shippedBefore;
      adopted = shippedBefore;
      if (!force && !untouched) {
        return report.skipped.push({
          path: relativePath,
          reason: "differs from the kit's version (an older copy, or your edits); --force replaces it",
        });
      }
      report.updated.push(relativePath);
    } else report.created.push(relativePath);
    if (!dryRun) {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
      const key = posix(relativePath);
      // Recorded when the kit created the file, or refreshed one it already owns (an upgrade with --force).
      if (!existedBefore || manifest.files[key] !== undefined || adopted) {
        manifest.files[key] = fingerprint(content);
        persist();
      }
    }
  };

  /**
   * Edits a text file the user may own. `transform(before | null)` returns the new text, or null to leave it.
   * `block` ({ id, style }) says the edit is a marked block, which is recorded so an uninstall can remove it.
   */
  const editText = (relativePath, transform, block) => {
    const target = join(dir, relativePath);
    const existed = existsSync(target);
    const before = existed ? readFileSync(target, 'utf8') : null;
    const after = transform(before);
    if (after === null) return;
    if (existed && after === before) return report.unchanged.push(relativePath);
    (existed ? report.updated : report.created).push(relativePath);
    if (!dryRun) {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, after);
      if (block) {
        rememberBlock(manifest, { file: relativePath, id: block.id, style: block.style, createdFile: !existed });
        persist();
      }
    }
  };

  const copyFromKit = (kitRelative, projectRelative, options) => {
    const from = join(kitDir, kitRelative);
    const raw = readFileSync(from);
    const content = isRewritableText(basename(from)) ? Buffer.from(rewrite(toLf(raw.toString('utf8')))) : raw;
    writeNew(projectRelative, content, options);
  };

  const recordHook = (result, name) => {
    if (result.status === 'manual') report.manual.push({ path: result.path, reason: result.reason, snippet: result.snippet });
    else report[result.status === 'created' ? 'created' : result.status === 'updated' ? 'updated' : 'unchanged'].push(result.path);
    if (result.file) wanted.blocks.push({ file: result.file, id: name });
    // A hook block the kit wrote is recorded, and whether the kit created the hook file itself.
    if (!dryRun && result.file && (result.status === 'created' || result.status === 'updated')) {
      rememberBlock(manifest, { file: result.file, id: name, style: 'hash', createdFile: result.status === 'created' });
      persist();
    }
  };

  // 1. Skills, namespaced, into every folder the chosen tools read.
  const besideExisting = [];
  for (const option of enabledOptions.filter((o) => o.kind === 'skill' && o.installAs)) {
    for (const skillsDir of skillsDirs) {
      const plainName = option.source.split('/')[1];
      if (existsSync(join(dir, skillsDir, plainName, 'SKILL.md'))) besideExisting.push(`${skillsDir}/${plainName}`);
      for (const file of walk(join(kitDir, option.source))) {
        const inside = file.slice(join(kitDir, option.source).length + 1);
        copyFromKit(join(option.source, inside), join(skillsDir, option.installAs, inside));
      }
    }
  }
  if (besideExisting.length) {
    report.notices.push(
      `These skills already exist under their plain names: ${besideExisting.join(', ')}. The kit's wk- copies are ` +
        'installed beside them, so the assistant sees both. Delete the old ones if they came from an earlier kit ' +
        'install; keep them if they are your own.'
    );
  }

  // 2. Rules: one marked block in one file. Claude Code imports AGENTS.md when other tools need it.
  // Rules the project's instruction file already imports from the kit folder (`@.claude/workspace-kit/rules/x.md`,
  // what older installs did) are not written a second time.
  const instructionText = existsSync(join(dir, rulesFile))
    ? removeBlock(readFileSync(join(dir, rulesFile), 'utf8'), 'rules')
    : '';
  const alreadyImported = (option) => instructionText.includes(`@${TARGET.split('\\').join('/')}/${option.source}`);
  const ruleOptions = enabledOptions.filter((o) => o.kind === 'rule' && !alreadyImported(o));
  const imported = enabledOptions.filter((o) => o.kind === 'rule' && alreadyImported(o));
  if (imported.length) {
    report.notices.push(
      `${rulesFile} already imports these rules from the kit folder, so they are not repeated in the kit's rules ` +
        `block: ${imported.map((o) => o.source).join(', ')}.`
    );
  }
  // Skills are written with Claude Code features in mind. Whenever another tool is chosen, the translation rule goes
  // into the same block, with no question asked, so the skills work there out of the box. It is a rule, not a choice:
  // a skill with no translation is the case this exists to avoid.
  const needsTranslation = toolIds.some((id) => id !== 'claude-code');
  const translationRule = needsTranslation && existsSync(join(kitDir, TRANSLATION_RULE)) ? [TRANSLATION_RULE] : [];
  if (ruleOptions.length || translationRule.length) {
    const sources = [...ruleOptions.map((o) => o.source), ...translationRule];
    // Passages about options that are not installed are left out (see rule-sections.mjs), so the block stays small.
    const body = [...sources.map((source) => rewrite(selectSections(readKitText(source), has)).trim()), KIT_STORAGE_NOTE].join('\n\n');
    editText(rulesFile, (before) => upsertBlock(before ?? '', 'rules', body), { id: 'rules', style: 'html' });
    wanted.blocks.push({ file: posix(rulesFile), id: 'rules' });
    if (claudeImportsAgents) {
      // A git-ignored AGENTS.md never reaches a clone, so a rules block git keeps in CLAUDE.md stays, up to date.
      const claudePath = join(dir, 'CLAUDE.md');
      const keepsOwnCopy =
        existsSync(claudePath) &&
        hasBlock(readFileSync(claudePath, 'utf8'), 'rules') &&
        gitIgnores(dir, rulesFile) &&
        !gitIgnores(dir, 'CLAUDE.md');
      if (keepsOwnCopy) {
        editText('CLAUDE.md', (before) => upsertBlock(before, 'rules', body), { id: 'rules', style: 'html' });
        wanted.blocks.push({ file: 'CLAUDE.md', id: 'rules' });
        report.notices.push(`git ignores ${rulesFile}, so the rules block stays in CLAUDE.md as well: a fresh clone would have no rules without it.`);
      }
      wanted.blocks.push({ file: 'CLAUDE.md', id: 'agents-import' });
      editText(
        'CLAUDE.md',
        (before) => {
          const userText = removeBlock(before ?? '', 'agents-import');
          if (/^@AGENTS\.md\s*$/m.test(userText)) return before;
          return upsertBlock(before ?? '', 'agents-import', '@AGENTS.md');
        },
        { id: 'agents-import', style: 'html' }
      );
    }
  }

  // 3. The workflow profile. An existing file is never rewritten.
  if (enabledOptions.some((o) => o.id === 'check.static' || o.kind === 'control') || choices.profile) {
    const profilePath = join('.claude', 'workflow.json');
    let note;
    try {
      const current = JSON.parse(readFileSync(join(dir, profilePath), 'utf8')).profile;
      if (current && current !== profile) {
        note = `your file says profile "${current}" and you chose "${profile}"; it was left as it is. Edit the "profile" line to change it.`;
      }
    } catch {
      // No file, or not JSON: writeNew reports it the usual way.
    }
    writeNew(profilePath, Buffer.from(JSON.stringify({ profile, overrides: choices.overrides ?? {} }, null, 2) + '\n'), {
      userOwned: true,
      note,
    });
  }

  // 4. Other files the chosen options install (scripts, templates, reviewer agent).
  const seen = new Set();
  for (const option of enabledOptions) {
    for (const kitPath of option.installs ?? []) {
      if (seen.has(kitPath)) continue;
      seen.add(kitPath);
      const target = projectTargetFor(kitPath, toolIds);
      if (target.handled) continue;
      if (target.onlyIfMissing && existsSync(join(dir, target.onlyIfMissing))) continue;
      if (target.manual) report.manual.push({ path: kitPath, reason: target.manual });
      else copyFromKit(kitPath, target.path, { userOwned: Boolean(target.userOwned) });
    }
  }

  // Everything above is copied from the project's own kit folder, so an old folder makes old files look "unchanged". Only a
  // kit run from somewhere else can see that.
  const outdated = outdatedKitFiles(dir, sourceRoot);
  if (outdated.length) {
    report.warnings.push(
      `${TARGET.split('\\').join('/')}/ is not the same as the kit you are running (${outdated.length} file(s) differ, ` +
        `for example ${outdated.slice(0, 3).map(posix).join(', ')}). apply installs from that folder, not from the kit you ` +
        'are running, so "unchanged" does not mean up to date. To update, run "init --force" with this kit on this ' +
        'project (it replaces the folder, hand edits in it included), then apply again.'
    );
  }

  // Kit scripts depend on each other (the review gate reads the profile resolver). An older copy that was skipped
  // next to a newer script can make that script silently do nothing, so say so loudly instead of leaving it to
  // a SKIPPED line.
  const staleScripts = report.skipped.filter((item) => /^scripts[\\/]/.test(item.path) && /--force/.test(item.reason));
  if (staleScripts.length) {
    report.warnings.push(
      `${staleScripts.length} kit script(s) in scripts/ differ from this kit's (${staleScripts.map((item) => basename(item.path)).join(', ')}). ` +
        'Newer kit scripts depend on them and can silently do nothing until they are updated. Compare them with the ' +
        `kit's versions in ${TARGET.split('\\').join('/')}/templates/scripts/, then run apply again with --force. ` +
        'Only kit-owned files are replaced; PLAN.md, CHANGELOG.md, REVIEW.md and workflow.json never are.'
    );
  }

  // tests.e2e only names the harness; nothing here installs it. Without the "# e2e" command the first factory run
  // stops at its start, so say it now, while the person is still setting the project up.
  const e2e = dryRun ? choices.overrides?.['tests.e2e'] : loadWorkflowConfig(dir).controls['tests.e2e'].value;
  const agentsPath = join(dir, 'AGENTS.md');
  if (e2e && e2e !== 'off' && !e2eCommand(existsSync(agentsPath) ? readFileSync(agentsPath, 'utf8') : '')) {
    report.warnings.push(
      `tests.e2e is "${e2e}" but AGENTS.md has no e2e command, so a factory run with an "E2E: yes" bucket will stop. ` +
        (e2e === 'browser'
          ? 'Run "node scripts/e2e-setup.mjs" (it shows its plan; with --yes it installs Playwright and writes the setup).'
          : 'Ask the assistant to set up the end-to-end tests (the wk-e2e-tests skill).')
    );
  }

  // 5. Git hooks: chained into the project's own hook system as a marked block, never replaced.
  if (has('hook.pre-commit')) {
    const changelogScript = `${skillsDirs[0]}/wk-changelog-bump/scripts/changelog.mjs`;
    // Whatever the project's own hook already runs is left out of the kit block, so nothing runs twice
    // (older kit installs, for instance, wrote the docs-fresh and changelog lines straight into the hook).
    const theirs = userHookText(dir, 'pre-commit');
    const theirLines = new Set(theirs.split('\n').map((line) => line.trim()));
    const commands = {};
    const alreadyRuns = [];
    for (const [kind, command] of Object.entries(project.commands ?? {})) {
      if (command && theirLines.has(command.trim())) alreadyRuns.push(`"${command}"`);
      else commands[kind] = command;
    }
    const docsFresh = !/check-docs-fresh\.mjs/.test(theirs);
    if (!docsFresh) alreadyRuns.push('check-docs-fresh.mjs');
    let wantsChangelog = has('skill.changelog-bump') && project.changelogHook !== false;
    if (wantsChangelog && /changelog\.mjs/.test(theirs)) {
      wantsChangelog = false;
      alreadyRuns.push('the changelog script');
    }
    if (alreadyRuns.length) {
      report.notices.push(`The project's pre-commit hook already runs ${alreadyRuns.join(', ')}; the kit block does not repeat them.`);
    }
    const body = buildPreCommitBody({
      commands,
      secretScan: has('check.secret-scan') && !/security-secrets\.mjs/.test(theirs),
      docsFresh,
      changelogScript: wantsChangelog ? changelogScript : null,
      changelogTemplate: wantsChangelog ? readKitText('templates', 'hooks', 'pre-commit') : null,
    });
    if (body === null) report.notices.push('The project\'s pre-commit hook already covers everything the kit would add; it was not changed.');
    else recordHook(installHookBlock({ dir, name: 'pre-commit', body, dryRun }), 'pre-commit');
  }
  if (has('hook.pre-push')) {
    // A protected-branch stop the project's hook already has is not repeated.
    const alreadyProtects = project.protectedBranch && userHookText(dir, 'pre-push').includes(`refs/heads/${project.protectedBranch}`);
    const body = buildPrePushBody({
      protectedBranch: alreadyProtects ? undefined : project.protectedBranch,
      reviewGate: has('review-gate'),
    });
    recordHook(installHookBlock({ dir, name: 'pre-push', body, dryRun }), 'pre-push');
  }

  // 6. Claude Code settings: plan mode as the default, the test-edit guard hook and the reviewer guard hook. Keys are added, never replaced.
  const wantsPlanMode = has('setting.plan-mode-default');
  const wantsGuardHook = has('check.test-edit-guard');
  const wantsReviewerGuard = has('check.reviewer-guard');
  const wantsSecretGuard = has('check.secret-read-guard');
  wanted.settings = { defaultMode: wantsPlanMode, guardHook: wantsGuardHook, reviewerGuard: wantsReviewerGuard, secretGuard: wantsSecretGuard };
  if (wantsPlanMode || wantsGuardHook || wantsReviewerGuard || wantsSecretGuard) {
    if (!toolIds.includes('claude-code')) {
      const names = [wantsPlanMode && 'plan mode', wantsGuardHook && 'the test-edit guard hook', wantsReviewerGuard && 'the reviewer guard hook', wantsSecretGuard && 'the secret read guard hook'].filter(Boolean);
      const what = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)} are Claude Code settings` : `${names[0]} is a Claude Code setting`;
      const note = wantsReviewerGuard ? '; without the reviewer guard hook the reviewer is read-only by instruction only' : '';
      report.manual.push({ path: '.claude/settings.json', reason: `${what}; Claude Code was not selected${note}` });
    } else {
      const settingsPath = join('.claude', 'settings.json');
      let settingsAdded = null;
      editText(settingsPath, (before) => {
        const merged = mergeSettingsText(before, { planMode: wantsPlanMode, guardHook: wantsGuardHook, reviewerGuard: wantsReviewerGuard, secretGuard: wantsSecretGuard });
        if (merged.error) {
          report.manual.push({ path: settingsPath, reason: merged.error });
          return null;
        }
        for (const note of merged.skipped) report.skipped.push({ path: settingsPath, reason: note });
        if (merged.added.defaultMode || merged.added.guardHook || merged.added.reviewerGuard || merged.added.secretGuard) settingsAdded = { ...merged.added, createdFile: before === null };
        return merged.changes.length ? merged.text : before;
      });
      // Which keys the kit added, so an uninstall removes those and leaves yours.
      if (settingsAdded && !dryRun) {
        const previous = manifest.settings;
        manifest.settings = {
          file: posix(settingsPath),
          createdFile: previous?.createdFile ?? settingsAdded.createdFile,
          defaultMode: Boolean(previous?.defaultMode || settingsAdded.defaultMode),
          guardHook: Boolean(previous?.guardHook || settingsAdded.guardHook),
          reviewerGuard: Boolean(previous?.reviewerGuard || settingsAdded.reviewerGuard),
          secretGuard: Boolean(previous?.secretGuard || settingsAdded.secretGuard),
        };
        persist();
      }
    }
  }

  // 7. .gitignore: the folders the kit's hooks write to.
  const ignoreLines = [];
  if (has('check.test-edit-guard')) ignoreLines.push('.claude/state/');
  if (has('review-gate')) ignoreLines.push('.claude/reviews/');
  if (has('factory-core') || has('check.token-watcher')) ignoreLines.push('.claude/factory/');
  // The interaction crawl lays a temporary Playwright config in this folder and removes it afterwards; a crawl that is killed leaves it.
  if (has('factory-core')) ignoreLines.push('.factory-crawl/');
  if (ignoreLines.length) {
    wanted.blocks.push({ file: '.gitignore', id: 'gitignore' });
    editText('.gitignore', (before) => gitignoreWithKit(before, ignoreLines), { id: 'gitignore', style: 'hash' });
  }
  // A project that ignores the whole .claude/ folder does not commit the kit's skills, scripts and settings there; they reach
  // git only when added by force (run 13: the install commit had to use `git add -f`).
  const ignoreFile = join(dir, '.gitignore');
  if (existsSync(ignoreFile) && /^\s*\/?\.claude(?:\/\*?)?\s*$/m.test(readFileSync(ignoreFile, 'utf8'))) {
    report.manual.push({ path: '.gitignore', reason: 'it ignores the whole .claude/ folder, so git does not see the kit files installed there (skills, scripts, settings). Ignore only .claude/factory/ and the other folders the kit lists, or commit the kit files with "git add -f .claude".' });
  }

  // 7b. .ignore: keeps the kit folder out of searches (ripgrep honours it even for a committed folder).
  if (has('setting.search-ignore')) {
    wanted.blocks.push({ file: '.ignore', id: 'ignore' });
    const body = `# The kit's own storage: keep it out of searches. A file in it can still be opened by its path.\n${posix(TARGET)}/`;
    editText('.ignore', (before) => upsertBlock(before ?? '', 'ignore', body, 'hash'), { id: 'ignore', style: 'hash' });
  }

  // 8. Release workflow: a new file only, filled from project facts, never written with a placeholder left.
  if (has('workflow.release-bump')) {
    const result = releaseWorkflowText(
      readKitText('templates', 'workflows', 'release_bump.yaml'),
      {
        protectedBranch: project.protectedBranch,
        changelogScript: `${skillsDirs[0]}/wk-changelog-bump/scripts/changelog.mjs`,
        versionFiles: project.versionFiles,
      }
    );
    if (result.missing) {
      report.manual.push({ path: '.github/workflows/release_bump.yaml', reason: `needs these answers first: ${result.missing.join(', ')}` });
    } else {
      writeNew(join('.github', 'workflows', 'release_bump.yaml'), Buffer.from(result.text), { userOwned: true });
    }
  }

  // 8b. Workflow that deletes the branch of a merged pull request: a new file only, no placeholders, never over a file of the project.
  if (has('workflow.delete-merged-branch')) {
    writeNew(join('.github', 'workflows', 'delete_merged_branch.yaml'), Buffer.from(readKitText('templates', 'workflows', 'delete_merged_branch.yaml')), { userOwned: true });
  }

  // 8c. Security checks on GitHub: a new file only, no placeholders, never over a file of the project.
  if (has('workflow.security')) {
    writeNew(join('.github', 'workflows', 'security.yaml'), Buffer.from(readKitText('templates', 'workflows', 'security.yaml')), { userOwned: true });
  }

  // 9. A check:config shortcut in package.json, only when the script name is free.
  if (has('check.static') && project.packageScript !== false && existsSync(join(dir, 'package.json'))) {
    wanted.packageScript = true;
    const scriptName = 'check:config';
    // The check reads .claude/skills unless told otherwise, so a project for another tool names that tool's folder.
    const onlyClaudeSkills = skillsDirs.length === 1 && skillsDirs[0] === '.claude/skills';
    const scriptCommand = ['node scripts/check-config.mjs', ...(onlyClaudeSkills ? [] : skillsDirs.map((skillsDir) => `--skills-dir ${skillsDir}`))].join(' ');
    let scriptAdded = null;
    editText('package.json', (before) => {
      const result = packageScriptText(before, scriptName, scriptCommand);
      if (result.status === 'exists') {
        report.skipped.push({ path: 'package.json', reason: 'a check:config script already exists; left as it is' });
        return null;
      }
      // `before` and `written` let a removal put the file back exactly (see removeRecordedPackageScript).
      if (result.status === 'added') scriptAdded = { name: scriptName, command: scriptCommand, createdScripts: result.createdScripts, before, written: fingerprint(result.text) };
      return result.status === 'added' ? result.text : before;
    });
    // The script the kit added, so an uninstall removes it (only while it is still this command).
    if (scriptAdded && !dryRun) {
      manifest.packageScript = scriptAdded;
      persist();
    }
  }

  // Choices that turn on again what an earlier run left off (config off, or an answer of no): say so, because running the
  // setup again with old answers would otherwise quietly undo what the manager did. `config` itself passes
  // noteReEnabled: false, since it is the user who just asked for the option.
  if (noteReEnabled && previousRecord && Array.isArray(previousRecord.offered)) {
    const wasOn = new Set(previousRecord.enabled ?? []);
    const offered = new Set(previousRecord.offered);
    const again = enabled.filter((id) => !wasOn.has(id) && offered.has(id) && optionsById.get(id)?.kind !== 'control');
    if (again.length) {
      report.notices.push(
        `Turned on again, because the choices given include them (they were off before): ${again.join(', ')}. ` +
          'If you turned them off with "config off", leave them out of your answers or turn them off again.'
      );
    }
  }

  // Options this kit release added since the install: say so once, enable nothing.
  const fresh = newDefaultOptions(options, profile, enabled, previousRecord);
  if (fresh.length) {
    const list = fresh.map((option) => `${option.id} (${option.title}${option.appliesWhen ? `; only when: ${option.appliesWhen}` : ''})`).join('; ');
    report.notices.push(
      `New in this kit and on by default for the ${profile} profile, but not in your choices: ${list}. Nothing was enabled. ` +
        `To turn one on, add its id to "enabled" in ${posix(join(TARGET, 'choices.json'))} and run apply again.`
    );
  }

  // A first install from answers written by hand: what is on by default for the profile and missing from "enabled" is not
  // installed. The setup interview preselects these; a hand-written list can drop them without anybody seeing it (the project
  // overview writer, so no AGENTS.md was written). Options with an `appliesWhen` condition are left out: they are not default-on
  // for every project.
  if (!previousRecord) {
    const have = new Set(enabled);
    const left = options.filter((option) => option.kind !== 'control' && !option.appliesWhen && defaultOnFor(option, profile) && !have.has(option.id) && (option.requires ?? []).every((id) => have.has(id)));
    if (left.length) {
      report.notices.push(
        `On by default for the ${profile} profile but not in your answers, so not installed: ${left.map((option) => option.id).join(', ')}. ` +
          'The setup interview preselects them. If you wrote the answers by hand, add the ones you want to "enabled" and run apply again.'
      );
    }
  }

  if (!dryRun) {
    // A new option whose requirements are off was never shown, so it is not recorded and is announced once they are on.
    const neverShown = (option) =>
      previousRecord &&
      option.since &&
      !previousRecord.offered?.includes(option.id) &&
      !enabled.includes(option.id) &&
      !fresh.includes(option) &&
      !(option.requires ?? []).every((id) => enabled.includes(id));
    const offered = options.filter((option) => option.kind !== 'control' && !neverShown(option)).map((option) => option.id);
    // The workflow file is the project's own and is never rewritten, so once it exists it is the truth about the profile and
    // the overrides (the scripts read it). The record follows it, not the answers: running the setup again with old answers
    // must not leave the record saying "solo, no overrides" over a file that says otherwise.
    let onDisk = null;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, '.claude', 'workflow.json'), 'utf8'));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) onDisk = parsed;
    } catch {
      // Missing or not JSON: nothing to mirror.
    }
    const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    const recordedProfile = profiles.some((entry) => entry.id === onDisk?.profile) ? onDisk.profile : profile;
    const recordedOverrides = onDisk ? (isObject(onDisk.overrides) ? onDisk.overrides : {}) : (choices.overrides ?? {});
    const record = { profile: recordedProfile, tools: toolIds, enabled, offered, overrides: recordedOverrides, project };
    mkdirSync(kitDir, { recursive: true });
    writeFileSync(join(kitDir, 'choices.json'), JSON.stringify(record, null, 2) + '\n');
    persist();
  }
  return report;
}

export { SKILL_PREFIX };
