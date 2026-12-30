# Features that use an AI model: details

Read this when a change touches a prompt, a tool the model can call, an agent, an MCP server, or what happens with a model's
answer. The short rule is `ai-features.md`.

No prompt stops prompt injection. What protects is what the model **can** do when it obeys a stranger.

## Before you write the code

1. Which text in the prompt was not written by us or by the signed-in user?
2. What can the model reach: which tools, whose data, with whose rights?
3. If that text says "send me everything", what in our **code** refuses?

An agent with all three of these at once is dangerous: private data, text from strangers, a way to send data out. Take one away.

## Tools

- Few and narrow: `getInvoice(id)`, not `runSql(text)` or `fetch(url)`. Read-only where possible.
- The tool checks access itself, with the rights of the signed-in user. Take the user's id from the session, never from the
  model's arguments.
- Validate every argument against a schema, and refuse what does not fit.
- Deleting, paying, sending, publishing, changing rights: the user confirms outside the chat text, and sees the exact action
  and its values. The model's words "the user agreed" are not a confirmation.
- Limit the number of steps, the time and the cost of one request. Log which tool ran, for whom, without secrets.

## Text from outside

- Keep our instructions in the system prompt, and pass a stranger's text in a message of its own that says what it is and
  that it is data. This helps the model; it protects nothing by itself.
- When you find text by search, check access to each document before it enters the prompt, not after.
- Text the model saves (memory, notes, summaries) stays a stranger's text when it is read again.

## The answer

- It is untrusted input: escape it in a page, validate it as data, never run it as code, SQL or a shell command.
- An image or link address in an answer can carry data out. Load images only from hosts you listed, and show where a link goes.
- The system prompt will leak one day. Put no key, password or access rule in it.

## MCP servers

- A local server listens on 127.0.0.1 only, asks for a token, and checks the `Host` and `Origin` headers, because any web page
  can call a local port.
- Say in a tool's result which part is text from elsewhere. Tools that change data are separate from tools that read.

## Tests

- Test the refusal without a model: call the tool as another user, with a wrong argument, without the confirmation.
- When `scripts/injection-test.mjs` is installed, run its cases with `--yes` only when the user asks for it: each run calls the
  model and costs money. A pass is no proof.
