// Run: node --test templates/scripts/security-code-rules.test.mjs
// Tries every rule with the real Opengrep on dangerous and on safe code. It is a large download, so without a cached copy the
// test is skipped; WK_REAL_SCANNERS=1 downloads it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { CODE_RULES } from './security-code-rules.mjs';
import { checkNewCode } from './security-code.mjs';
import { cacheRoot, TOOLS } from './security-tools.mjs';

const CASES = {
  'code-from-data': {
    bad: ['eval(input);', 'new Function("a", body);', 'eval(input); // nosemgrep'],
    good: ['eval("1 + 1");', 'evaluate(input);'],
  },
  'shell-command-from-text': {
    bad: ['exec(`ls ${dir}`);', 'execSync("ls " + dir, { cwd });', 'child_process.exec(`ls ${dir}`, done);', 'spawn(`ls ${dir}`, [], { shell: true });', 'execSync(command + " --force");'],
    good: ['execFile("ls", [dir]);', 'execSync("ls -la");', '/a/.exec(`a ${b}`);', 'pattern.exec(`a ${b}`);', 'spawn(`${dir}/tool`, [name]);'],
  },
  'sql-from-text': {
    bad: ['db.query(`select * from t where id = ${id}`);', 'db.query("select * from t where id = " + id);', 'prisma.$queryRawUnsafe(`select ${x}`);'],
    good: ['db.query("select * from t where id = $1", [id]);', 'sql`select * from t where id = ${id}`;', 'prisma.$queryRaw`select ${x}`;'],
  },
  'unsafe-html': {
    bad: ['const a = <div dangerouslySetInnerHTML={{ __html: html }} />;', 'const a = <div className="x" dangerouslySetInnerHTML={{ __html: html }}></div>;', 'element.innerHTML = html;', 'document.write(html);'],
    good: ['const a = <div>{html}</div>;', 'element.innerHTML = "";', 'element.textContent = html;', 'const a = <style dangerouslySetInnerHTML={{ __html: "body{}" }} />;'],
  },
  'certificate-check-off': {
    bad: ['new Agent({ keepAlive: true, rejectUnauthorized: false });', 'process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";'],
    good: ['new Agent({ rejectUnauthorized: true });'],
  },
  'guessable-token': {
    bad: ['const resetToken = Math.random().toString(36);', 'session.nonce = `${Math.random()}`;', 'const user = { password: Math.random().toString(36) };'],
    good: ['const jitter = Math.random();', 'const resetToken = crypto.randomUUID();'],
  },
  'fast-password-hash': {
    bad: ['const h = createHash("sha256").update(password).digest("hex");', 'const h = crypto.createHash("md5").update(user.password).digest();'],
    good: ['const h = createHash("sha256").update(fileContent).digest("hex");'],
  },
  'unsigned-login-token': {
    bad: ['jwt.verify(token, key, { algorithms: ["HS256", "none"] });'],
    good: ['jwt.verify(token, key, { algorithms: ["RS256"] });'],
  },
  'any-site-with-login': {
    bad: ['app.use(cors({ origin: true, credentials: true }));', 'app.use(cors({ credentials: true, origin: "*" }));'],
    good: ['app.use(cors({ origin: "https://example.com", credentials: true }));', 'app.use(cors({ origin: "*" }));'],
  },
  'request-data-as-target': {
    bad: ['res.redirect(req.query.next);', 'res.sendFile(req.params.name);', 'await fetch(request.body.url);', 'res.redirect(302, "/"); res.redirect(req.query["next"]);'],
    good: ['res.redirect("/home");', 'await fetch(`https://api.example.com/items`);', 'find(req.query.id);'],
  },
  'secret-in-public-variable': {
    bad: ['const k = process.env.NEXT_PUBLIC_SERVICE_ROLE_KEY;', 'const k = import.meta.env.VITE_API_SECRET;'],
    good: ['const k = process.env.SERVICE_ROLE_KEY;', 'const k = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;'],
  },
};

const asset = TOOLS.opengrep.assets[`${process.platform}-${process.arch}`];
const cached = asset && existsSync(join(cacheRoot(), 'opengrep', TOOLS.opengrep.version, asset.program ? `${process.platform}-${process.arch}-${asset.program.name}` : asset.file));
const skip = cached || (asset && process.env.WK_REAL_SCANNERS === '1') ? false : 'Opengrep is not in the cache';

test('every rule has a case', () => assert.deepEqual(Object.keys(CASES).sort(), CODE_RULES.map((rule) => rule.id).sort()));

test('every rule finds its dangerous code and leaves the safe code alone', { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wk-rules-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const wanted = [];
    for (const [id, { bad, good }] of Object.entries(CASES)) {
      bad.forEach((code, index) => {
        writeFileSync(join(root, `${id}-bad${index}.tsx`), `${code}\n`);
        wanted.push(`${id} in ${id}-bad${index}.tsx`);
      });
      good.forEach((code, index) => writeFileSync(join(root, `${id}-good${index}.tsx`), `${code}\n`));
    }
    // Each kind of file is read.
    for (const ending of ['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts']) {
      writeFileSync(join(root, `kind.${ending}`), 'eval(input);\n');
      wanted.push(`code-from-data in kind.${ending}`);
    }
    const result = await checkNewCode({ root });
    assert.deepEqual(result.notChecked, []);
    assert.deepEqual([...new Set(result.findings.map(({ file, rule }) => `${rule} in ${file}`))].sort(), wanted.sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
