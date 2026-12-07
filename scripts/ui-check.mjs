// Headless UI check: logs in with the admin token, opens a hash route, reports JS errors
// and the rendered text, optionally saves a screenshot.
// Usage: node scripts/ui-check.mjs <token> [#route] [screenshot.png]
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [token, route = '', shot, actions = ''] = process.argv.slice(2);
const BASE = process.env.HUB_URL ?? 'http://localhost:8787';
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(join(tmpdir(), 'ui-check-'));
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let targets;
for (let i = 0; i < 50; i++) {
  try {
    targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    if (targets.some((t) => t.type === 'page')) break;
  } catch {}
  await sleep(200);
}
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
const errors = [];
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) pending.get(m.id)(m.result ?? m.error), pending.delete(m.id);
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  if (m.method === 'Runtime.consoleAPICalled' && ['error','warning'].includes(m.params.type)) errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
};
const send = (method, params = {}) => new Promise((r) => (pending.set(++id, r), ws.send(JSON.stringify({ id, method, params }))));

await send('Runtime.enable');
await send('Page.enable');
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `window.__errs = []; addEventListener('error', (e) => __errs.push(String(e.error?.stack || e.message))); addEventListener('unhandledrejection', (e) => __errs.push('rejection: ' + String(e.reason?.stack || e.reason)));`,
});
await send('Page.navigate', { url: BASE });
await sleep(1500);
await send('Runtime.evaluate', { expression: `localStorage.setItem('agent-hub.auth', JSON.stringify({ hubUrl: '', token: ${JSON.stringify(token)} }))` });
await send('Runtime.evaluate', { expression: `location.hash = ${JSON.stringify(route)}` });
await send('Page.reload', { ignoreCache: true });
await sleep(3500);
for (const step of actions.split(';;').filter(Boolean)) {
  const r = await send('Runtime.evaluate', { expression: step, awaitPromise: true });
  if (r.exceptionDetails) errors.push('step failed: ' + step + ' :: ' + r.exceptionDetails.exception?.description);
  await sleep(1200);
}
const pageErrs = await send('Runtime.evaluate', { expression: 'window.__errs', returnByValue: true });
errors.push(...(pageErrs.result?.value ?? []));
const text = await send('Runtime.evaluate', { expression: 'location.href + " | " + document.readyState + " | " + document.getElementById("root")?.innerHTML.length + " | " + document.body.innerText', returnByValue: true });
console.log('ERRORS:', errors.length ? errors.join('\n---\n') : 'none');
console.log('TEXT:', String(text.result?.value ?? '').slice(0, 1500));
if (shot) {
  const img = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(shot, Buffer.from(img.data, 'base64'));
  console.log('screenshot:', shot);
}
ws.close();
chrome.kill();
process.exit(0);
