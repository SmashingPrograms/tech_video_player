import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { command } from '../src/ipc.js';

async function endpoint(t, handler) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-'));
  const socket = path.join(root, 's');
  const server = net.createServer(handler);
  await new Promise(resolve => server.listen(socket, resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return socket;
}

test('IPC handles events and split responses', async t => {
  const socket = await endpoint(t, client => client.once('data', data => {
    assert.deepEqual(JSON.parse(data).command, ['get_property', 'path']);
    client.write('{"event":"file-loaded"}\n{"request_id":1,"error":"success",');
    setTimeout(() => client.write('"data":"/video.mkv"}\n'), 5);
  }));
  assert.equal(await command(socket, ['get_property', 'path']), '/video.mkv');
});

test('IPC errors, disconnects, and timeouts reject instead of hanging', async t => {
  const errorSocket = await endpoint(t, client => client.once('data', () => client.end('{"request_id":1,"error":"property unavailable"}\n')));
  await assert.rejects(command(errorSocket, ['get_property', 'path']), /property unavailable/);
  const closedSocket = await endpoint(t, client => client.destroy());
  await assert.rejects(command(closedSocket, ['get_property', 'path']));
  const slowSocket = await endpoint(t, client => client.on('data', () => {}));
  await assert.rejects(command(slowSocket, ['get_property', 'path'], 20), /timed out/);
});
