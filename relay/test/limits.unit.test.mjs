// Unit tests for the in-memory limits (src/limits.ts): what sweep() forgets, with a clock that can be moved.
// Usage: node --experimental-transform-types test/limits.unit.test.mjs
import { Buckets, DayCounter, IpBuckets, IpDayCounter } from '../src/limits.ts';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const DAY = 86_400_000;
let clock = 20_000 * DAY + 1000;
Date.now = () => clock;

const count = new DayCounter();
count.take('a>b', 2);
count.take('a>b', 2);
count.sweep();
check("today's count is kept, and still limits", count.size === 1 && !count.take('a>b', 2));
clock += DAY;
count.take('c>d', 2);
count.sweep();
check("yesterday's count is forgotten, today's is not", count.size === 1 && count.peek('c>d') === 1 && count.peek('a>b') === 0);
clock += DAY;
count.sweep();
check('after a day nothing is left', count.size === 0);

const days = new IpDayCounter();
days.take('2001:db8:1:1', 1);
days.sweep();
check('an address count of today is kept at every level', days.size === 3 && !days.take('2001:db8:1:1', 1));
clock += DAY;
days.sweep();
check('...and forgotten the next day', days.size === 0);

const b = new Buckets(5, 1);
for (let i = 0; i < 5; i++) b.take('a');
clock += 2000;
b.sweep();
check('a bucket that is not full again is kept', b.size === 1);
check('...with what it had', b.take('a') && b.take('a') && !b.take('a'));
clock += 5000;
b.sweep();
check('a full bucket is forgotten', b.size === 0);
check('...and limits as a full one would', [1, 2, 3, 4, 5, 6].filter(() => b.take('a')).length === 5);

const own = new Buckets(1, 100);
const slow = { burst: 10, perSecond: 0.001 };
own.take('a', 5, slow);
clock += 60_000;
own.sweep();
check("a bucket is judged by the rate it was used with, not the table's own", own.size === 1);

const debt = new Buckets(10, 1);
debt.charge('a', 100);
clock += 8000;
debt.sweep();
check('a bucket in debt is kept', debt.size === 1 && !debt.hasSome('a'));
clock += 15_000;
debt.sweep();
check('...until it has filled up', debt.size === 0);

const ips = new IpBuckets(2, 1);
ips.take('2001:db8:1:1', 2);
ips.sweep();
check('a used-up address is kept', ips.size > 0 && !ips.take('2001:db8:1:1'));
clock += 3000;
ips.sweep();
check('...and every level is forgotten once full', ips.size === 0);

console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
