# Design sources: the exact numbers of a design, saved before the run

A design's numbers (sizes, positions, font sizes, letter spacing, colours) must reach the builders exactly as the design tool
holds them. Numbers that pass through a person's or a model's words drift: a letter spacing that Figma stores as a percent was
read as pixels, and the width of a column was read as the width of the phone inside it. So the script-driven factory
(`scripts/factory-run.mjs`) reads the numbers itself, before the first bucket, saves them unchanged, and tells every worker to
take its numbers from the saved files.

A project that declares no source is not affected.

## Two ways to declare a source

### 1. A Figma file, read with a token (`scripts/figma-spec.mjs`)

A `Figma:` link in a bucket is enough. To name the nodes yourself, add one line to the plan's Intent Anchor:

```
- Sources: figma <fileKey> nodes 89:23016, 0:1
```

The script reads those nodes from the Figma REST API with the `FIGMA_TOKEN` environment variable (a personal access token that
can read the file: Figma, Settings, Security, Personal access tokens, scope `file_content:read`). It never prints or stores the
token. No model is involved. The result is `design/figma-spec.json`: every node's size and position (relative to its parent),
fill, radius and auto layout, and every text style with its font, size, line height and letter spacing **in pixels as Figma
renders it** (the variables API and the Figma UI show letter spacing as a percent of the font size).
Every node also carries its own values where it has them: `fill` (the first visible solid colour, with alpha), `fillOther`
(a gradient with its stops, or `{ "type": "IMAGE" }`: only that the fill is an image, not the image), `stroke` (colour, weight,
`align` of INSIDE, CENTER or OUTSIDE, and `weights` per side when they differ), `effects` (visible shadows with colour, x, y,
blur and spread, and layer or background blurs), `cornerRadius`, and `cornerRadii` (top-left, top-right, bottom-right,
bottom-left) when the corners differ. Hidden fills, strokes and effects are left out. Not saved: constraints, blend modes,
variable bindings and the pixels of an image.
The raw answer is kept in `.claude/factory/figma-raw.json`.

### 2. Any MCP server, through a short worker (`scripts/mcp-capture.mjs`)

List the server and the exact calls in `.claude/sources.json` (commit it):

```json
{ "sources": [ {
  "name": "figma",
  "url": "https://mcp.figma.com/mcp",
  "instructions": "Call create_session first and pass its sessionId to every file tool.",
  "calls": [
    { "tool": "get_metadata", "args": { "fileKey": "...", "nodeId": "72:19984" }, "file": "mobile-360-light.txt" }
  ]
} ] }
```

For each call the script starts one short worker (the `sources` worker, which falls back to the `builder` in
`.claude/orchestrator.json`) in a fresh process. The worker only makes the call. The script reads what the server returned from
the worker's own output, checks it (not empty, not an error, and for Figma metadata the frames are all closed), saves it, and
tries a call at most twice. When every call is done the captures are published unchanged under `design/sources/<name>/`
with an `index.json` that says what was asked and what came back (size and SHA-256).

**A node the server calls too large.** For a big frame `get_design_context` answers with an outline only (positions and sizes, no
fills, no text styles) and ends with a sentence that the design was too large. The script does not save that as the values of the
node. It keeps the outline exactly as returned, marks it `sparse` in `index.json`, and asks for each direct part of the node with
its own call (saved as `<file>--<node id>.txt`, with its `parent` in the index). A part that is an outline too is split the same
way, down to 6 levels and at most 100 extra calls per source (the first real run needed more than 3 levels: a phone mockup inside the
hero whose screen holds a large table; and more than 60 calls). A component instance with no parts of its own that is named like one
already asked for (the rows of a table, the pills of a tab bar) is asked for once: the first stands for its twins, and the others are
listed as `skippedParts` in the index, because their structure and values are the same and their text is in the reference images. Two things stay missing and the run says so: the own fill, padding,
radius and border of an outline node (the server returns them only with the whole node; the index says `ownValuesSaved: false`).
Builders are told not to guess those. To get them, add the node as its own, smaller call in `.claude/sources.json`.
**Or let the REST spec carry them (opt-in).** With `FIGMA_TOKEN` set and `"sourcesVia": "rest"` in `.claude/orchestrator.json`,
an outline whose node is in `design/figma-spec.json` is not split into part-by-part calls: the REST spec holds that node with every
part and its own values (fill, stroke, effects, radius, padding). The index then says `ownValuesSaved: true` and
`ownValuesFrom: "design/figma-spec.json"`, and `children` is empty. A node the spec does not hold is asked for part by part as
before. The default is `"mcp"`: nothing changes. Not measured on a real run: the saving is the follow-up calls that are no longer
made (126 calls, about $7.4, in one earlier run).

**Reusing saved sources in a fresh worktree (on by default; `"reuseSources": false` in `.claude/orchestrator.json` turns it
off).** A worktree that has no saved sources copies `design/sources/<name>/` from another worktree of the same repository instead of asking the
design server again. It does so only when all of this holds: the REST answer gave the file's `version` (so `FIGMA_TOKEN` and the
plan's `Sources:` line are needed; without them nothing proves the file is unchanged and nothing is reused), the saved
`index.json` records the same `figma.fileKey` and `figma.version`, it holds every call `.claude/sources.json` declares, and every
saved file still matches its recorded `sha256`. The index stamp (`figma`: file key, version, last modified) is written for every
capture when the REST answer had a version and every call of the source asks for that file. When reuse is on and does not happen,
the run says why. `design/figma-spec.json` is not copied: the REST read that gives the version also gives a fresh spec at no model
cost. Not measured on a real run.

**Only the design a bucket uses (`Design nodes:`).** By default every worker prompt of every bucket lists all of
`design/figma-spec.json` (every text style) and every saved file. A bucket block can say which parts of the design it builds:
`- Design nodes: <id>, <id>` (ids from the plan's `Sources:` line or Figma links, or below them; written by hand, the planner does not
write it). That bucket's prompts then carry only the text styles used under those nodes (counted under them) and the saved files of
those nodes, with the parts of a listed outline and the calls that name no node (variables). They also name the files left out and
say they are on disk. Nothing is deleted, so `verify`, other buckets and reuse are not affected. A bucket without the line, or
with `all`, gets everything, as before. A listed id the saved design does not hold is reported in the run output once per bucket;
when none of them is saved, the bucket gets everything. List a node that two buckets share in both. Not measured on a real run.

**Reference images from Figma (`Design images:`).** A bucket that implements a design needs reference images in its `Design:`
folder, and the plan no longer has to bring them. A bucket line `- Design images: 28:11 = mobile-360-dark, 30:275 = mobile-360-light`
makes the driver, before the bucket starts, export each node as a PNG (Figma's REST image export at scale 1, so the size of the
frame; no model is involved) into the `Design:` folder under that name. It needs `FIGMA_TOKEN` and the file key of the plan's `Sources:`
line or Figma links. An image that is already in the folder is never overwritten, and only the missing ones are requested. Names follow the
design guard's rule (`<device>-<width>-<theme>`, device one of web, desktop, phone, mobile or tablet, with an optional prefix such
as `sort-`); another name is refused, because the guard would silently ignore it. A node Figma cannot render, a missing token, a
file key or a folder outside the project stops the run with the fix; the images that worked are saved. The exported files are build
inputs, like `design/sources/`: each one is added to `.git/info/exclude`, so no bucket commits it (`"commitDesignSources": true` turns
that off). Checked against the real Figma API for the
frame sizes (360x844, 740x360, 1440x1000); not yet used in a full run. A manager that does not run the driver's bucket loop (the
`/wk-run-factory` skill) runs the same export with `node scripts/figma-spec.mjs design-images --bucket <id>`; the skill says to
do that before it treats an empty `Design:` folder as a stop.

**A source saved under another name than its server (`server`).** An MCP server's login is kept under the name the server is known
by, and a headless worker cannot log in on its own. A source in `.claude/sources.json` is saved in `design/sources/<name>/`, and
until now `name` was also the server's name, so a new source for the same Figma server was a server with no login and every call
failed with "needs-auth". The optional `"server": "figma"` field names the server the worker uses (in its config and in its
prompt), while `name` stays the folder: `{ "name": "figma-main-view", "server": "figma", "url": "https://mcp.figma.com/mcp", ... }`
saves into `design/sources/figma-main-view/` and uses the server already logged in as `figma`. Without the field nothing changes.

How the server reaches the worker, and where the raw result is read:

| Worker | The server is given through | The raw result is read from |
|---|---|---|
| Claude Code (`-p --output-format stream-json`) | the clean-start MCP file (`.claude/factory/clean/mcp-sources.json`) and `--allowedTools mcp__<name>` | the `tool_result` blocks of the stream |
| OpenCode (`run --format json`) | `OPENCODE_CONFIG_CONTENT` (`mcp.servers.<name>`), which Unsloth's own settings leave alone | the first output line of the `execute` call: the return value, as JSON |
| Any other | nothing: put the server in the worker's own command | either shape above |

## Where the saved files live: on disk, not in the repository

Nothing here is how an agent normally works with a design: with the Figma MCP connected, an agent calls the tool and reads the result
into its conversation, and nothing is written to disk (assets such as icons and images are downloaded into the project, because their
links expire). The factory saves the raw results because its workers are fresh processes without access to the design tool, and a
worker that retypes numbers from memory drops digits or reads a percent as pixels: the script saves each result once, unchanged, and
every worker searches the same files.

They are inputs of the run, not part of the product, so they stay **out of git**: when the files are saved the script adds
`design/sources/` and `design/figma-spec.json` to the repository's `.git/info/exclude` (local to the clone and shared by its
worktrees), so nothing tracked changes and no commit carries them. Put `"commitDesignSources": true` in `.claude/orchestrator.json` if
you want them committed (for example to review the numbers in a pull request). A first complete run committed them: 75 raw files, almost
a megabyte, in the main branch of a product; with the project's own reference pictures its design folder was 154 files and 5 MB, about
60% of that repository.

When a run in `pr` mode finishes (every bucket done, pull requests open, CI green), the files are also deleted from disk: the
exported reference images, the saved sources and the run's screenshots, which are on the pull requests by then, and the raw Figma
export, check evidence and plan backups in `.claude/factory/` (`handoff/`, `driver-state.json` and the pull request texts stay for a
resume or a re-run). The driver does it itself and `/wk-run-factory` runs `node scripts/factory-guard.mjs finish`, which also removes a dead run
lock and lists what is still uncommitted. Only files git does not track are deleted. A run that
stops keeps everything for the resume, and so does a run in `local` mode.

`node scripts/factory-guard.mjs design-files` lists the design inputs git tracks (the saved sources, the folders of the plan's
`Design:` lines) with their sizes, and says how to take them out of the repository; it changes nothing. Pictures you put in a
`Design:` folder yourself are yours: the kit neither excludes nor removes them. The one exception is an untracked picture named like an
exported one (`<device>-<width>-<theme>.png`, for example `mobile-360-dark.png`): the finish deletes it even when it is not in the
exporter's list, because a run that did not use the exporter (an interactive run) leaves such pictures behind. With
`"commitDesignSources": true` it keeps them. Files that were committed before (by an older kit,
for example) stay tracked until you delete or untrack them.

## What the workers are told

Every worker prompt (except the PR text writer) gets a section "Exact design values": the saved files, every text style with its
numbers, and the rule: take every number from these files, never from the plan, a README or memory; the order when sources
disagree is saved values, then the reference images, then written text; a written number that differs from a saved value is a
note in the handoff, not a reason to stop. The reviewer checks the code's numbers against the saved values and reports a
difference as a blocking finding.

## The one stop before the first bucket

A run stops once, before any bucket, when a declared source cannot be read: no `FIGMA_TOKEN`, a token Figma rejects, a server
that is not logged in or returns nothing twice, or an outline whose parts cannot be asked for (too deep, no part to ask for, more
than 60 extra calls). The report says what to do. Calls already captured are kept.

- **Logins need a person once per machine.** Create the token, or log in to the server for the worker tool: Claude Code: run
  `claude`, `/mcp`, Authenticate (the claude.ai connectors are off in a clean start, so the server needs its own login);
  OpenCode: `opencode mcp add <name> --url <url>` then `opencode mcp auth <name>`. After that every run is automatic.
- **Cost of tools in a small window.** A Figma server's tool list alone is large (about 45 tools). A short retrieval worker
  per call keeps that out of the builders' context.

## What it does not do

- It does not decide what the numbers mean. `get_metadata` gives sizes and positions only; fonts and letter spacing come from
  `get_design_context` (computed pixels, per node) or from the REST reader. A variable's unit can differ from the unit it
  renders in, so list the calls that return what is rendered.
- It does not repair a design whose own numbers are inconsistent.
