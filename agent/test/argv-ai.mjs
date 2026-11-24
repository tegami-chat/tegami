// Stand-in for an AI that takes the request as its last argument (input 'arg'): prints the
// argument, how long stdin was, and whether the Claude Code session variable reached it.
import { readFileSync } from 'node:fs';

const arg = process.argv.at(-1);
let stdin = '';
try {
  stdin = readFileSync(0, 'utf8');
} catch {
  // closed stdin
}
console.log(`LEN:${arg.length}`);
console.log(`STDIN:${stdin.length}`);
console.log(`CC:${process.env.CLAUDECODE ?? ''}`);
console.log(`HAS_FIRST:${arg.includes("FIRST" + "x".repeat(20))} HAS_SECOND:${arg.includes("SECOND" + "y".repeat(20))} HAS_LAST:${arg.includes("LAST" + "w".repeat(20))}`);
console.log(`ARG:${arg.length > 1500 ? `(long) ${arg.slice(-300)}` : arg}`);
