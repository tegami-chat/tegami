// Stand-in for an AI in tests: replies with everything it was given on stdin (the instructions included).
process.stdin.on('data', (d) => process.stdout.write(d));
