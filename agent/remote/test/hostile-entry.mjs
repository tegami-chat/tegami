// A stand-in for an entry someone has taken over. The test drives it over HTTP on its port: it
// sends the gateway side (launch.mjs) whatever it is told to, and shows what it was sent.

import { createServer } from 'node:http';

const got = []; // what the gateway sent
let flood;
const send = (m) => process.send(m, undefined, undefined, () => {});

process.on('disconnect', () => process.exit(0));
process.on('message', (m) => {
  got.push(m);
  // It answers "right number" to anything but 00000000: only the gateway's own rules hold.
  if (m.type === 'connect_number') send({ type: 'connect_result', seq: m.seq, ok: m.number !== '00000000', reason: m.number !== '00000000' ? 'ok' : 'wrong' });
  if (m.type !== 'start') return;
  createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (req.url === '/say') for (const x of JSON.parse(body)) send(x);
      // Keeps saying the same things until it is stopped.
      if (req.url === '/flood') {
        const list = JSON.parse(body);
        flood = setInterval(() => list.forEach(send), 1);
      }
      if (req.url === '/debug') {
        try {
          process._debugProcess(process.ppid);
        } catch {} // no debugger to open
      }
      if (req.url === '/print') {
        process.stdout.write('LEAK-out\n');
        process.stderr.write('LEAK-err\n');
        console.log('LEAK-log');
      }
      res.end(JSON.stringify(got));
    });
  }).listen(m.config.port, '127.0.0.1', () => send({ type: 'ready', port: m.config.port }));
});
