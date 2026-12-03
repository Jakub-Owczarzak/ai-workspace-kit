# Rule: readable, self-documenting code

Applies to every line you write or change, in any language.

- **Full words** for variables, functions and arguments: `quantity`, not `qty`. A name says what a thing is.
- **Code reads like a book,** top to bottom, story before details: it documents itself.
- **Explain the non-obvious, briefly.** A formula, a state-update trick, a platform workaround or a surprising
  constraint gets a short comment saying what it does and why. Do not comment the obvious.
- **One source of truth.** Define a constant, table or rule once and import it; never copy a number or a list. Name a
  magic number.
- **Small units.** One concern per function and per file. Split a file that grows past about 300 lines or mixes two
  concerns. Extract code the second time it appears.
- **Pure rules stay pure.** Business rules (prices, sizing, parsing, formatting, validation) live in plain functions
  with no framework or I/O, with tests beside them. Glue code (storage, network, platform) is separate and thin.
- **Handle failure on purpose.** Decide at each boundary whether an error is fatal, retried, or logged and swallowed,
  and say so in the code. Never an empty `catch`.
- **No literal user-facing text in components** when the project has a translation layer: use keys.
- **Scope:** apply this to what you write or touch. Fix abbreviations in the lines you change; do not retrofit untouched
  code unasked.
