// The kit's own rules for dangerous JavaScript and TypeScript, for Opengrep. They are few on purpose: each one names a pattern
// that is rarely right, so that a finding is worth a look. They are written here and not taken from a public rule set,
// because the licences of those do not allow it. `node --test security-code-rules.test.mjs` tries each on bad and good code.

/** Text put together from parts: `...${x}...` or '...' + x. */
const builtText = (call) => [{ pattern: call('`...${$X}...`') }, { pattern: call('"..." + $X') }, { pattern: call('$A + "..."') }];

const named = (metavariable, regex) => ({ 'metavariable-regex': { metavariable, regex } });

const REQUEST_DATA = ['query', 'body', 'params', 'headers'].flatMap((part) => [`req.${part}.$X`, `request.${part}.$X`, `req.${part}[$X]`]);

const rule = (id, message, match) => ({ id, message, severity: 'ERROR', languages: ['js', 'ts'], ...match });

export const CODE_RULES = [
  rule('code-from-data', 'Runs text as code. Do it without eval or new Function.', {
    patterns: [
      { 'pattern-either': [{ pattern: 'eval($X)' }, { pattern: 'new Function(..., $X)' }] },
      { 'pattern-not': 'eval("...")' },
      { 'pattern-not': 'new Function(..., "...")' },
    ],
  }),
  rule('shell-command-from-text', 'Builds a shell command from text. Use execFile or spawn with a list of arguments and no shell.', {
    'pattern-either': [
      { patterns: [{ 'pattern-either': builtText((text) => `$F(${text}, ...)`) }, named('$F', '^(exec|execSync)$')] },
      { patterns: [{ 'pattern-either': builtText((text) => `$M.$F(${text}, ...)`) }, named('$F', '^(exec|execSync)$'), named('$M', '(?i)^(child_?process|cp)$')] },
      { patterns: [{ 'pattern-either': builtText((text) => `$F(${text}, ..., {..., shell: true, ...})`) }, named('$F', '^(spawn|spawnSync|execFile|execFileSync)$')] },
    ],
  }),
  rule('sql-from-text', 'Builds SQL from text. Pass the values as query parameters.', {
    patterns: [
      { 'pattern-either': builtText((text) => `$D.$F(${text}, ...)`) },
      named('$F', '^(query|execute|raw|unsafe|\\$queryRawUnsafe|\\$executeRawUnsafe)$'),
    ],
  }),
  rule('unsafe-html', 'Puts unescaped HTML into a page. Use text, or clean the HTML with a sanitizer first.', {
    'pattern-either': [
      { patterns: [{ pattern: '<$T ... dangerouslySetInnerHTML={{__html: $X}} ... />' }, { 'pattern-not': '<$T ... dangerouslySetInnerHTML={{__html: "..."}} ... />' }] },
      { patterns: [{ pattern: '$E.innerHTML = $X' }, { 'pattern-not': '$E.innerHTML = "..."' }] },
      { patterns: [{ pattern: 'document.write($X)' }, { 'pattern-not': 'document.write("...")' }] },
    ],
  }),
  rule('certificate-check-off', 'Turns the certificate check off, so anyone on the network can read and change the traffic.', {
    'pattern-either': [
      { pattern: '({..., rejectUnauthorized: false, ...})' },
      { pattern: 'process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"' },
      { pattern: 'process.env.NODE_TLS_REJECT_UNAUTHORIZED = 0' },
    ],
  }),
  rule('guessable-token', 'Math.random() can be guessed. Use crypto.randomUUID() or crypto.randomBytes().', {
    patterns: [
      { 'pattern-either': [{ pattern: '$N = <... Math.random() ...>' }, { pattern: '({..., $N: <... Math.random() ...>, ...})' }] },
      named('$N', '(?i).*(token|secret|password|sessionid|nonce|otp|apikey).*'),
    ],
  }),
  rule('fast-password-hash', 'A fast hash does not protect a password. Use Argon2id, scrypt or bcrypt.', {
    patterns: [{ pattern: '$C.update($P, ...)' }, named('$C', '(?s).*createHash\\(.*'), named('$P', '(?i).*(password|passphrase).*')],
  }),
  rule('unsigned-login-token', 'Accepts a login token without a signature. Name the signing algorithm you use.', {
    patterns: [{ pattern: '({..., algorithms: [..., $A, ...], ...})' }, named('$A', '(?i)^[\'"`]none[\'"`]$')],
  }),
  rule('any-site-with-login', 'Lets every website call this with the user\'s login. List the allowed sites.', {
    'pattern-either': [{ pattern: '({..., origin: true, ..., credentials: true, ...})' }, { pattern: '({..., origin: "*", ..., credentials: true, ...})' }],
  }),
  rule('request-data-as-target', 'Uses an address or path straight from a request. Compare it with a list of allowed ones first.', {
    patterns: [
      { 'pattern-either': REQUEST_DATA.flatMap((data) => [{ pattern: `$O.$F(${data}, ...)` }, { pattern: `$F(${data}, ...)` }]) },
      named('$F', '^(redirect|sendFile|download|readFile|readFileSync|createReadStream|fetch)$'),
    ],
  }),
  rule('secret-in-public-variable', 'A variable with this prefix is built into the app, so everyone can read it. Keep the secret on the server.', {
    patterns: [
      { 'pattern-either': [{ pattern: 'process.env.$N' }, { pattern: 'import.meta.env.$N' }] },
      named('$N', '^(NEXT_PUBLIC|EXPO_PUBLIC|VITE|REACT_APP|PUBLIC)_.*(SECRET|SERVICE_ROLE|PRIVATE_KEY|PASSWORD).*'),
    ],
  }),
];
