import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine.js';
import { windowFor, failedAttempt, RETRY_MS, forwardQueue } from '../src/model.js';
import { acquireLock } from '../src/lock.js';

function fixture(t, count = 10) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-loop-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'videos.txt'), Array.from({ length: count }, (_, i) => `https://example.com/${i}`).join('\n'));
  const player = { path: null, pause: false, 'time-pos': 45, 'eof-reached': false, playlist: [] };
  const calls = [];
  const ipc = async (_socket, cmd) => {
    calls.push(cmd);
    const [action, name, value] = cmd;
    if (!player.path) throw new Error('disconnected');
    if (action === 'get_property') return player[name];
    if (action === 'set_property') player[name] = value;
    if (action === 'playlist-clear') player.playlist = [{ filename: player.path }];
    if (action === 'loadfile') player.playlist.push({ filename: name });
    if (action === 'playlist-next') { player.path = player.playlist[1].filename; player['eof-reached'] = false; }
  };
  const downloader = async (url, directory) => {
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'video.mkv');
    fs.writeFileSync(file, 'fake video');
    return { path: file, title: url };
  };
  const engine = new Engine(root, { ipc, downloader });
  return { engine, root, player, calls, ipc, downloader };
}
async function fill(engine) {
  for (let i = 0; i < 7; i++) { await engine.tick(); await engine.downloadTask; }
}

test('six-slot window matches both user examples and advances across cycles', () => {
  assert.deepEqual(windowFor(0), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(windowFor(3), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(windowFor(4), [2, 3, 4, 5, 6, 7]);
  assert.deepEqual(windowFor(10), [8, 9, 10, 11, 12, 13]);
});

test('bootstrap downloads six; playing fourth deletes first and appends seventh', async t => {
  const { engine, root, player } = fixture(t);
  await engine.tick(); await engine.downloadTask;
  assert.equal(fs.existsSync(engine.playlist), false);
  await fill(engine);
  assert.equal(Object.keys(engine.state.files).length, 6);
  assert.equal(fs.readFileSync(engine.playlist, 'utf8').trim().split('\n').length, 7);
  player.path = engine.state.files[3].path;
  player.playlist = Object.values(engine.state.files).map(f => ({ filename: f.path }));
  await engine.tick(); await engine.downloadTask; await engine.tick();
  assert.equal(fs.existsSync(path.join(root, 'videos/managed/0')), false);
  assert.deepEqual(Object.keys(engine.state.files), ['1', '2', '3', '4', '5', '6']);
  assert.deepEqual(player.playlist.slice(3).map(item=>item.filename), engine.queue().map(item=>item.path));
  assert.equal(player.playlist.at(-1).filename, engine.state.files[6].path);
  assert.equal(player['time-pos'], 45);
  assert.equal(fs.readFileSync(engine.playlist, 'utf8').split('\n')[1], player.path);
});

test('pause and disconnect retain current video across app restart', async t => {
  const { engine, root, player, ipc, downloader } = fixture(t);
  await fill(engine);
  player.path = engine.state.files[4].path; player.pause = true;
  await engine.tick(); await engine.downloadTask;
  assert.equal(player.pause, true);
  player.path = null;
  await fill(engine);
  const restarted = new Engine(root, { ipc, downloader });
  assert.equal(restarted.state.current, 4);
  assert.equal(fs.readFileSync(restarted.playlist, 'utf8').split('\n')[1], engine.state.files[4].path);
});

test('failure persists count and 30-minute backoff; success resets it', async t => {
  const { engine, root, ipc, downloader } = fixture(t);
  let attempts = 0;
  engine.downloader = async () => { attempts++; throw new Error('network down'); };
  await engine.tick(); await engine.downloadTask;
  assert.equal(engine.state.retry.retries, 1);
  await engine.tick(); assert.equal(attempts, 1);
  const restarted = new Engine(root, { ipc, downloader: engine.downloader });
  await restarted.tick(); assert.equal(attempts, 1);
  restarted.state.retry.nextAttempt = 0;
  await restarted.tick(); await restarted.downloadTask;
  assert.equal(restarted.state.retry.retries, 2);
  restarted.state.retry.nextAttempt = 0; restarted.downloader = downloader;
  await restarted.tick(); await restarted.downloadTask;
  assert.equal(restarted.state.retry, null);
  assert.equal(failedAttempt(null, 0, 'failed', 100).nextAttempt, 100 + RETRY_MS);
});

test('missing successor is never skipped; EOF resumes when successor arrives', async t => {
  assert.deepEqual(forwardQueue({ current: 0, files: { 0: { path: 'a' }, 2: { path: 'c' } } }), ['a']);
  const { engine, player, calls } = fixture(t);
  await fill(engine);
  player.path = engine.state.files[5].path;
  player.playlist = [{ filename: player.path }];
  player['eof-reached'] = true; player.pause = true;
  await engine.tick(); await engine.downloadTask;
  assert.equal(calls.some(c => c[0] === 'playlist-next'), false);
  await engine.tick(); await engine.downloadTask;
  assert.equal(player.path, engine.state.files[6].path);
  assert.equal(player.pause, false);
});

test('short input lists cycle sequentially and retain only six occurrences', async t => {
  const { engine, player } = fixture(t, 2);
  await fill(engine);
  for (let seq = 0; seq < 14; seq++) {
    player.path = engine.state.files[seq].path;
    await engine.tick(); await engine.downloadTask;
    assert.equal(engine.status().current.number, seq % 2 + 1);
    assert.equal(Object.keys(engine.state.files).length, 6);
  }
});

test('unrelated videos are not controlled; cache cleanup ignores user files', async t => {
  const { engine, root, player, calls } = fixture(t);
  await fill(engine);
  const manual = path.join(root, 'videos', 'personal.mp4'); fs.writeFileSync(manual, 'keep');
  player.path = manual; calls.length = 0;
  await engine.tick();
  assert.equal(engine.state.current, 0);
  assert.equal(calls.length, 1);
  assert.equal(fs.existsSync(manual), true);
});

test('instance lock prevents two servers using the same cache', t => {
  const { root } = fixture(t);
  const release = acquireLock(root);
  assert.throws(() => acquireLock(root), /already running/);
  release(); acquireLock(root)();
});

test('manual retry bypasses backoff, preserves failures, and prevents overlapping downloads', async t => {
  const { engine } = fixture(t);
  assert.equal(engine.retryNow().status, 409);
  engine.downloader = async () => { throw new Error('403 Forbidden'); };
  await engine.tick(); await engine.downloadTask;
  assert.equal(engine.state.retry.retries, 1);
  let fail;
  let starts = 0;
  engine.downloader = () => { starts++; return new Promise((_resolve, reject) => { fail = reject; }); };
  assert.equal(engine.retryNow().status, 202);
  assert.equal(engine.state.retry.retries, 1);
  assert.equal(engine.retryNow().status, 409);
  assert.equal(starts, 1);
  fail(new Error('403 again')); await engine.downloadTask;
  assert.equal(engine.state.retry.retries, 2);
  assert.ok(engine.state.retry.nextAttempt > Date.now());
});

test('reordering lectures preserves active file, gates all extras, and resumes inside an approved group', async t => {
  const {engine,root,ipc,downloader,player}=fixture(t);
  await fill(engine);
  player.path=engine.state.files[1].path;
  await engine.tick();
  const urls=[...engine.urls];
  [urls[1],urls[2]]=[urls[2],urls[1]];
  urls[2]+='\n[ abcdefghijk, lmnopqrstuv ]';
  fs.writeFileSync(path.join(root,'videos.txt'),urls.join('\n'));
  const updated=new Engine(root,{ipc,downloader});
  assert.equal(updated.state.current,2);
  assert.equal(updated.state.files[2].path,player.path);
  const [first,second]=updated.supp.data.jobs;
  first.file=path.join(root,'clip.mkv');
  fs.writeFileSync(first.file,'clip');
  Object.assign(first,{status:'ready',time:2,title:'Clip'});
  second.status='failed';
  assert.equal(updated.queue().some(q=>q.key),false);
  updated.supp.approve();
  assert.equal(updated.queue()[1].key,first.key);
  player.path=first.file;
  await updated.pollPlayer();
  assert.equal(updated.state.extra,first.key);
  assert.equal(updated.state.current,2);
  const restarted=new Engine(root,{ipc,downloader});
  assert.equal(restarted.queue()[0].path,first.file);
  assert.equal(restarted.status().window.length,6);
});
