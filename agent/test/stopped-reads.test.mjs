// While the owner has this AI stopped, an outside AI reads nothing through `tegami-agent mcp`, and
// what it was not shown stays unread.
// Run: node test/stopped-reads.test.mjs (starts the dev relay on RELAY_PORT, default 7640).
import { harness, now, sleep } from './mcp-harness.mjs';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const h = await harness();
try {
  const call = await h.mcp('--include-contacts');
  const appStop = async (stop) => {
    await h.owner.say(JSON.stringify({ v: 1, stop, at: now() }), { kind: 25069 });
    await sleep(1200);
  };
  await h.friend.say('止める前の文');
  await sleep(1200);
  await appStop(true);
  const read = await call('tegami_inbox', {});
  check('stopped: the inbox gives no message', !read.includes('止める前の文') && /stopped/i.test(read));
  const all = await call('tegami_inbox', { all: true, with: 'テストB' });
  check('stopped: nor with all, nor by name', !all.includes('止める前の文') && /stopped/i.test(all));
  check('stopped: the list of contacts is still given', (await call('tegami_contacts')).includes('テストB'));
  const waited = call('tegami_wait', { seconds: 4 });
  await sleep(500);
  await h.friend.say('止まっている間の文');
  const answer = await waited;
  check('stopped: wait gives no message', !answer.includes('止まっている間の文') && /stopped/i.test(answer));
  await sleep(1100);
  await appStop(false);
  const after = await call('tegami_inbox', {});
  check('after resume, what was not shown is still new', after.includes('止める前の文') && after.includes('止まっている間の文'));

  // Stopped while waiting.
  const waiting = call('tegami_wait', { seconds: 8 });
  await sleep(500);
  await appStop(true);
  await h.friend.say('待っている間に止まった後の文');
  const late = await waiting;
  check('stopped while waiting: no message', !late.includes('待っている間に止まった後の文') && /stopped/i.test(late));
  await sleep(1100);
  await appStop(false);
  check('and it is still new after resume', (await call('tegami_inbox', {})).includes('待っている間に止まった後の文'));

  // This computer's own stop counts too.
  await h.friend.say('PCで止めた時の文');
  await sleep(1200);
  h.cli('stop');
  check("this computer's stop: no message either", !(await call('tegami_inbox', {})).includes('PCで止めた時の文'));
  h.cli('resume');
  check('and shown after its resume', (await call('tegami_inbox', {})).includes('PCで止めた時の文'));
} finally {
  await h.close();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
