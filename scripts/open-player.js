import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { command } from '../src/ipc.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const playlist = path.join(root,'playlist.m3u8');
const socket = path.join(root,'data','lecture-player.sock');
if (!fs.existsSync(playlist)) throw Error('The next lecture is still downloading. Open the lecture player once the playlist is ready.');
// Reuse the dedicated player if it is still running.
let pid;
try { pid = await command(socket,['get_property','pid']); }
catch (error) { if (!['ENOENT','ECONNREFUSED'].includes(error.code)) throw error; }
if (pid) {
  execFileSync('osascript',['-l','JavaScript','-e',
    'ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationWithProcessIdentifier('+Number(pid)+').activateWithOptions(2)']);
  if (await command(socket,['get_property','idle-active'])) await command(socket,['loadlist',playlist,'replace']);
} else {
  execFileSync('open',['-na','IINA','--args','--mpv-input-ipc-server='+socket,'--mpv-keep-open=yes',playlist]);
}
