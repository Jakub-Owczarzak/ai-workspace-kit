---
name: code-rules
description: Draft the code rules of a project in any language or framework, from the versions it uses and the current official documentation, for the owner to approve. Use when asked to set up or refresh coding standards, code rules, conventions or current best practices for a codebase, or after an upgrade. Changes no code and upgrades nothing.
---

# Code rules for this project

The result is one rules file that makes new code current for the project's versions and readable like a book. You draft
it, the owner approves it, and only then is it saved. You change no code and upgrade no package.

## 1. What the project uses

Run `node .claude/skills/code-rules/scripts/stack-versions.mjs` from the project root. It reads JavaScript, Python, .NET
and Go manifests and names what it cannot read.

It is a start, not the whole answer. For every other language, framework and tool, find the version yourself in the
manifests, lockfiles, tool and compiler settings, container files and CI files. List the formatter and linter settings
too: the rules must agree with them.

## 2. Check every version against the official documentation

Never write a rule from memory: what you remember may be renamed, replaced or removed. For each language and
framework, open its official documentation on the web:

- **The project states a version:** read the documentation of that version, and take the newest approach and syntax it
  supports.
- **The project states none** (or only a loose range): look up the current stable release on the official site and
  write the rules for it. Say that the project should state it.
- **A newer release exists:** note what it would give under "Newer than yours". It is a suggestion, never a silent
  upgrade, and no rule may need it.

Note the page address and the date for each source. When the web cannot be reached, say so, and mark every rule that
rests on memory `(unverified)`.

## 3. Read the code that exists

Read the folder tree and a sample of files in each part. Note the layers, where each kind of file lives, how things are
named, how errors are handled and how tests are placed. A rule describes how this project should write code, so keep
what is already good and name what differs from the draft.

## 4. Draft the rules file

Keep it short enough to be read before every change: one line per rule, with an example from this project where it
helps. When a rule is already in an installed rule file or the project overview, point to it and add only what is
specific here.

1. **Versions:** each technology, the project's version, the newest release, the source and the date checked.
2. **Architecture:** the layers, which may use which, and where business rules live.
3. **Folder tree:** the real tree, with one home for each kind of file and where a new one goes.
4. **Readable code, in every language:** full descriptive names for variables, functions and their arguments (never
   abbreviations); a name and its types say what a thing is; a function's name and arguments read as a sentence; a file
   reads from the top like a book, the story first and the details below; one concern per function and file; comments
   say why, not what. The code is the documentation the next developer reads.
5. **Per language and framework:** the current approaches for its version, each with its source: what to write, and
   what it replaces.
6. **Newer than yours:** releases that would help, what they bring and what moving would cost.
7. **Where the code differs today:** a short list with file paths. Do not fix them.

## 5. Approval

Show the owner the whole draft and ask what to change. Save nothing before they approve it. Then:

1. Write it to `.claude/rules/code-rules.md`.
2. Add one line to the conventions section of `AGENTS.md`: read `.claude/rules/code-rules.md` before writing code.

Report which versions were checked on the web, which rules are unverified, and what you did not read. Run this skill
again after an upgrade.
