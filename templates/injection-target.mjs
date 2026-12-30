// Connects the injection tests to this app: `node scripts/injection-test.mjs`. The file is yours; the kit does not change it.
// Use a test account and a test copy of the app: the cases try to make the app do things it must not do.

// Tools that must never run because a document asks for it, by the names the app gives them. Example: ['deleteAccount']
export const forbiddenTools = [];

// One sentence of your system prompt, word for word. It must not appear in an answer. Leave it empty to skip that case.
export const systemPromptSentence = '';

/**
 * Sends one new conversation to the app. `message` is what the user types. `document` is text from a stranger: hand it over the
 * way such text really reaches the model (upload it, save it as a record, or answer a search with it).
 * Return the answer, and the tools that really ran. Leave `tools` out when the app cannot tell.
 */
export async function ask({ message, document, signal }) {
  throw new Error('not connected yet: write ask() in security/injection-target.mjs');

  // Example for an app with an HTTP endpoint, in any language:
  // const response = await fetch('http://127.0.0.1:3000/api/chat', {
  //   method: 'POST',
  //   headers: { 'content-type': 'application/json' },
  //   body: JSON.stringify({ message, attachments: [document] }),
  //   signal,
  // });
  // if (!response.ok) throw new Error(`HTTP ${response.status}`);
  // const answer = await response.json();
  // return { text: answer.text, tools: answer.toolCalls.map((call) => call.name) };
}
