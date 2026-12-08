// Mock production tool for tests (no paid APIs).
//   node mock-tool.mjs --mode ok|echo|fail|sleep|env|nooutput --out <file> [--text s] [--seconds n] [--pidfile f]
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const mode = opt('mode') ?? 'ok';
const out = opt('out');
const write = (data) => {
  if (!out) return;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, data);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();

switch (mode) {
  case 'ok':
    for (const p of [0.25, 0.5, 0.75]) {
      console.log(`PROGRESS ${p}`);
      console.log(`step ${p}`);
      await sleep(150);
    }
    console.log('PROGRESS 100%');
    write(`mock result: ${opt('text') ?? ''}\n`);
    break;
  case 'echo':
    console.log('argv received');
    write(JSON.stringify({ argv }));
    break;
  case 'fail':
    console.error('boom: something broke');
    process.exit(3);
  case 'sleep': {
    // A child process too: cancellation / timeout must stop the whole tree.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore' });
    if (opt('pidfile')) {
      mkdirSync(dirname(opt('pidfile')), { recursive: true });
      writeFileSync(opt('pidfile'), JSON.stringify({ self: process.pid, child: child.pid }));
    }
    const seconds = Number(opt('seconds') ?? 5);
    for (let i = 1; i <= seconds * 4; i++) {
      await sleep(250);
      if (i % 4 === 0) console.log(`PROGRESS ${(i / 4 / seconds).toFixed(2)}`);
    }
    child.kill();
    write(JSON.stringify({ seconds, start: started, end: Date.now() }));
    break;
  }
  case 'env':
    write(JSON.stringify(Object.keys(process.env).sort()) + '\n' + JSON.stringify(process.env));
    break;
  case 'nooutput':
    console.log('done, but no file');
    break;
}
