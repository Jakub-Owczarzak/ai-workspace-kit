// The diagnoser of the factory driver: when review findings survive two fix rounds, a worker that only reads finds out why
// and writes an exact instruction for the third round. What it is given depends on the project: evidence about screens is
// named only where it exists.

export const DIAGNOSER_RULES = [
  'You are the diagnoser of a factory run. Findings of a review are still open after two fix rounds. Find out why the earlier fixes missed, and write what the next fixer must do.',
  '',
  '- Read only: change no files, and do not change git state.',
  '- Check each open finding against the code yourself. A finding may be wrong, or point at the wrong place: say so, with the evidence.',
  '- Find the cause, not the symptom: the place that decides the behaviour or the value.',
  '- For each finding write: the file and place, what to change (the exact value or logic), and why the earlier attempts did not work.',
  '- Your last message is the instruction itself, and nothing else: the fixer reads it as it stands.',
].join('\n');

const list = (title, files) => (files?.length ? [`${title}:`, ...files.map((file) => `- ${file}`), ''] : []);

export function diagnoserTask({ id, name, reviewText, handoff, shots, references, styles }) {
  return [
    `Find out why the review findings of bucket ${id} (${name}) survived two fix rounds.`,
    '',
    `The staged change: \`git diff --cached\`. What the last fixer reported, with what it ran: ${handoff}.`,
    '',
    ...list('Screenshots of this build', shots),
    ...list('Design images it is compared with', references),
    ...(styles ? [`Styles the browser really applied, measured by the crawl of this build, are in ${styles} (it measures only buttons, links, tabs and column headers).`, ''] : []),
    'The open findings, from the last review:',
    '',
    String(reviewText).trim(),
  ].join('\n');
}

const CAP_USD = 1.5;

/** The worker set for the role, as it is; else the reviewer, which also only reads, with room for a longer look. */
export function diagnoserWorker(workers) {
  if (workers.diagnoser) return workers.diagnoser;
  const reviewer = workers.reviewer;
  if (!reviewer) return null;
  const command = reviewer.command.map((part, index) => (reviewer.command[index - 1] === '--max-budget-usd' ? String(CAP_USD) : part));
  return { ...reviewer, command };
}

export const withDiagnosis = (problem, diagnosis) => (diagnosis
  ? `A diagnosis was made after two fix rounds did not settle the findings. Follow it where it matches what you find in the files; where it does not, say so in the handoff.\n\n## The diagnosis\n\n${diagnosis.trim()}\n\n## The review\n\n${problem}`
  : problem);
