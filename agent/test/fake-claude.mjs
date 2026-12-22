// Stands in for `claude -p --output-format text` in tests: writes down how it was called and
// answers like Claude Code, in plain text. The request comes on stdin (commandInput of
// backends.mjs: the instructions, the conversation so far, the new message). Called as the AI
// check (the instructions name "Tegami AI check"), it answers with FAKE_CHECK: a verdict line
// ("SAFE: ok", "ASK_OWNER: why", anything), "fail" (exits with an error) or "hang" (never
// answers). Without FAKE_CHECK the check answers "SAFE: fake". An everyday reply is
// "fake: <the new message>".
import { appendFileSync, readFileSync } from 'node:fs';

const prompt = readFileSync(0, 'utf8');
const argv = process.argv.slice(2);
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ argv, prompt, cwd: process.cwd(), noClaudeMd: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS ?? '' }) + '\n');
if (process.env.FAKE_CLAUDE_OLD && argv.includes('--safe-mode')) {
  process.stderr.write("error: unknown option '--safe-mode'\n");
  process.exit(1);
}
if (process.env.FAKE_CLAUDE_DELAY) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_CLAUDE_DELAY)));
const instructions = prompt.split('\n--- ')[0];
const isCheck = instructions.includes('Tegami AI check');
const verdict = process.env.FAKE_CHECK ?? 'SAFE: fake';
if (isCheck && verdict === 'fail') {
  process.stderr.write('fake failure');
  process.exit(1);
}
if (isCheck && verdict === 'hang') await new Promise((r) => setTimeout(r, 600_000));
const marker = '--- 新しいメッセージ ---\n';
const last = prompt.includes(marker) ? prompt.split(marker).pop().split('\n\n上の指示に従い')[0] : prompt;
process.stdout.write(isCheck ? verdict : `fake: ${last}`);
