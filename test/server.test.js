import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
test('Express serves HTMX, status HTML, and JSON; failed download is reported', { timeout: 15000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-http-'));
  fs.cpSync(path.join(project, 'src'), path.join(root, 'src'), { recursive: true });
  fs.cpSync(path.join(project, 'public'), path.join(root, 'public'), { recursive: true });
  fs.copyFileSync(path.join(project, 'package.json'), path.join(root, 'package.json'));
  fs.symlinkSync(path.join(project, 'node_modules'), path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'videos.txt'), 'https://example.com/video\n');
  const fake = path.join(root, 'yt-dlp');
  fs.writeFileSync(fake, '#!/bin/sh\necho "<stdout> & output"\necho "Test download unavailable" >&2\nexit 1\n', { mode: 0o755 });
  const child = spawn(process.execPath, [path.join(root, 'src/server.js')], {
    env: { ...process.env, PORT: '0', YT_DLP: fake, IINA_SOCKET: path.join(root, 'no-socket') }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let errors = '';
  child.stderr.on('data', data => { errors += data; });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill('SIGTERM'); await exited; fs.rmSync(root, { recursive: true, force: true }); });
  const url = await new Promise((resolve, reject) => {
    child.stdout.on('data', data => { const match = String(data).match(/http:\/\/127\.0\.0\.1:\d+/); if (match) resolve(match[0]); });
    child.once('exit', () => reject(new Error(errors || 'Server exited before listening')));
  });
  const home = await fetch(url);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /hx-get="\/status"/);
  assert.equal((await fetch(url + '/htmx.min.js')).status, 200);
  let state;
  for (let i = 0; i < 30; i++) {
    state = await (await fetch(url + '/api/status')).json();
    if (state.retry) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(state.retry.retries, 1);
  assert.equal(state.current.number, 1);
  const fragment = await (await fetch(url + '/status')).text();
  assert.match(fragment, /Test download unavailable/);
  assert.match(fragment, /Failed attempts: 1/);
  assert.match(fragment, /hx-post="\/retry"/);
  const denied = await fetch(url + '/api/retry', { method: 'POST', headers: { Origin: 'https://elsewhere.example' } });
  assert.equal(denied.status, 403);
  const retried = await fetch(url + '/retry', { method: 'POST', headers: { Origin: url } });
  assert.equal(retried.status, 202);
  assert.match(await retried.text(), /Retry started for Video 1/);
  assert.equal(retried.headers.get('HX-Trigger'), 'retry-updated');
  const logs = await (await fetch(url + '/logs')).text();
  assert.match(logs, /<pre id="download-log-0"><code>/);
  assert.match(logs, /&lt;stdout&gt; &amp; output/);
  assert.match(logs, /Test download unavailable/);
  assert.match(logs, /Failed:/);
  assert.match(fs.readFileSync(path.join(root, 'data/download-logs/0.log'), 'utf8'), /<stdout> & output/);
});
