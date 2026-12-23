import fs from 'node:fs';
import path from 'node:path';
import { command } from './ipc.js';
import { download } from './download.js';
import { windowFor, forwardQueue, failedAttempt } from './model.js';

export class Engine {
  constructor(root, { ipc = command, downloader = download, socket = process.env.IINA_SOCKET || '/tmp/tech-video-player.sock' } = {}) {
    this.root = root;
    this.ipc = (...args) => ipc(socket, ...args);
    this.downloader = downloader;
    this.media = path.join(root, 'videos', 'managed');
    this.statePath = path.join(root, 'data', 'state.json');
    this.logsDirectory = path.join(root, 'data', 'download-logs');
    fs.mkdirSync(this.logsDirectory, { recursive: true });
    this.playlist = path.join(root, 'playlist.m3u8');
    this.player = { connected: false, managed: false, paused: false };
    this.stopping = false;
    fs.mkdirSync(this.media, { recursive: true });
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    this.urls = fs.readFileSync(path.join(root, 'videos.txt'), 'utf8').split(/\r?\n/)
      .map(s => s.trim()).filter(s => s && !s.startsWith('#'));
    if (!this.urls.length || this.urls.some(s => { try { return !['https:', 'http:'].includes(new URL(s).protocol); } catch { return true; } })) {
      throw new Error('videos.txt must contain one HTTP(S) video URL per line');
    }
    this.state = fs.existsSync(this.statePath) ? JSON.parse(fs.readFileSync(this.statePath, 'utf8')) :
      { version: 1, urls: this.urls, current: 0, files: {}, ready: false, retry: null };
    if (this.state.version !== 1 || !Number.isSafeInteger(this.state.current) || this.state.current < 0 || !this.state.files ||
      JSON.stringify(this.urls) !== JSON.stringify(this.state.urls)) {
      throw new Error('State is invalid or videos.txt changed. Restore the list or follow the README reset instructions.');
    }
    for (const [seq, file] of Object.entries(this.state.files)) {
      if (!/^\d+$/.test(seq) || path.dirname(file.path) !== this.directory(Number(seq))) throw new Error('Unsafe cached file path in state');
      if (!fs.existsSync(file.path)) delete this.state.files[seq];
    }
    if (!Object.keys(this.state.files).length) this.state.ready = false;
    this.save();
    this.writePlaylist();
  }
  directory(seq) { return path.join(this.media, String(seq)); }
  save() {
    fs.writeFileSync(this.statePath + '.tmp', JSON.stringify(this.state, null, 2) + '\n');
    fs.renameSync(this.statePath + '.tmp', this.statePath);
  }
  writePlaylist() {
    const queue = this.state.ready ? forwardQueue(this.state) : [];
    if (!queue.length) {
      if (fs.existsSync(this.playlist)) fs.unlinkSync(this.playlist);
      return;
    }
    const content = '#EXTM3U\n' + queue.join('\n') + '\n';
    if (this.lastPlaylist === content && fs.existsSync(this.playlist)) return;
    fs.writeFileSync(this.playlist + '.tmp', content);
    fs.renameSync(this.playlist + '.tmp', this.playlist);
    this.lastPlaylist = content;
  }
  async pollPlayer() {
    try {
      const currentPath = await this.ipc(['get_property', 'path']);
      this.player.connected = true;
      const entry = Object.entries(this.state.files).find(([, file]) => file.path === currentPath);
      this.player.managed = Boolean(entry);
      if (!entry) return; // Leave unrelated IINA videos alone.
      const seq = Number(entry[0]);
      if (seq !== this.state.current) {
        this.state.current = seq;
        this.save();
        this.writePlaylist();
      }
      this.player.paused = await this.ipc(['get_property', 'pause']);
      this.player.position = await this.ipc(['get_property', 'time-pos']).catch(() => null);
      const expected = forwardQueue(this.state);
      // These apply only to this managed playback session.
      await this.ipc(['set_property', 'keep-open', 'yes']);
      await this.ipc(['set_property', 'loop-playlist', 'no']);
      await this.ipc(['set_property', 'loop-file', 'no']);
      const actual = await this.ipc(['get_property', 'playlist']);
      if (JSON.stringify(actual.map(item => item.filename)) !== JSON.stringify(expected)) {
        // Recheck before altering the live queue; playback may have advanced during IPC.
        if (await this.ipc(['get_property', 'path']) !== currentPath) return;
        await this.ipc(['playlist-clear']); // Keeps current video and playback position.
        for (const file of expected.slice(1)) await this.ipc(['loadfile', file, 'append']);
      }
      if (expected.length > 1 && await this.ipc(['get_property', 'eof-reached'])) {
        // keep-open paused at EOF waiting for a download, so continue once ready.
        if (await this.ipc(['get_property', 'path']) !== currentPath) return;
        await this.ipc(['playlist-next', 'weak']);
        await this.ipc(['set_property', 'pause', false]);
      }
      this.player.error = null;
    } catch (error) {
      this.player = { connected: false, managed: false, error: error.message };
    }
  }
  prune() {
    const keep = new Set(windowFor(this.state.current).map(String));
    let changed = false;
    // Delete only app-owned numbered directories, including orphaned partial downloads.
    for (const name of fs.readdirSync(this.media)) {
      if (!/^\d+$/.test(name) || keep.has(name) || Number(name) === this.active?.seq) continue;
      fs.rmSync(path.join(this.media, name), { recursive: true, force: true });
      delete this.state.files[name];
      changed = true;
    }
    for (const name of fs.readdirSync(this.logsDirectory)) {
      if (/^\d+\.log$/.test(name) && !keep.has(name.slice(0, -4)) && Number(name.slice(0, -4)) !== this.active?.seq) {
        fs.unlinkSync(path.join(this.logsDirectory, name));
      }
    }
    if (changed) this.save();
  }
  startDownload() {
    if (this.active || this.stopping) return;
    const seq = windowFor(this.state.current).find(n => !this.state.files[n]);
    if (seq === undefined) {
      if (!this.state.ready) { this.state.ready = true; this.save(); this.writePlaylist(); }
      return;
    }
    if (this.state.retry?.seq === seq && Date.now() < this.state.retry.nextAttempt) return;
    this.abort = new AbortController();
    this.active = { seq, progress: 'Starting yt-dlp…' };
    const log = text => fs.appendFileSync(path.join(this.logsDirectory, `${seq}.log`), text);
    log(`\n--- ${new Date().toISOString()} · Video ${seq % this.urls.length + 1} · Starting yt-dlp ---\n`);
    this.downloadTask = this.downloader(this.urls[seq % this.urls.length], this.directory(seq), {
      signal: this.abort.signal,
      onLog: log,
      onProgress: progress => { if (this.active?.seq === seq) this.active.progress = progress; }
    }).then(file => {
      log(`\n--- ${new Date().toISOString()} · Download completed ---\n`);
      this.state.files[seq] = file;
      this.state.retry = null;
      this.save();
      this.writePlaylist();
    }).catch(error => {
      log(`\n--- ${new Date().toISOString()} · ${this.stopping ? 'Interrupted' : 'Failed'}: ${error.message} ---\n`);
      if (this.stopping) return;
      this.state.retry = failedAttempt(this.state.retry, seq, error.message);
      this.save();
      // Failed fragments must not accumulate between attempts.
      fs.rmSync(this.directory(seq), { recursive: true, force: true });
    }).finally(() => { this.active = null; });
    // Save/cleanup errors are fatal, allowing the supervisor to restart safely.
    this.downloadTask.catch(error => { this.fatal = error; });
  }
  retryNow() {
    if (this.stopping || this.fatal) return { ok: false, status: 503, message: 'The app is stopping or unavailable.' };
    if (this.active) return { ok: false, status: 409, message: `Video ${this.active.seq % this.urls.length + 1} is already downloading.` };
    const seq = windowFor(this.state.current).find(n => !this.state.files[n]);
    if (seq === undefined || this.state.retry?.seq !== seq) {
      return { ok: false, status: 409, message: 'There is no failed download waiting to retry.' };
    }
    this.state.retry.nextAttempt = 0;
    this.save();
    this.startDownload();
    return { ok: true, status: 202, message: `Retry started for Video ${seq % this.urls.length + 1}. Watch the logs for the result.`, seq };
  }
  async tick() {
    if (this.fatal) throw this.fatal;
    await this.pollPlayer();
    this.prune();
    this.startDownload();
  }
  async run() {
    while (!this.stopping) {
      await this.tick();
      await new Promise(resolve => { this.wake = resolve; this.timer = setTimeout(resolve, 1000); });
    }
  }
  async stop() {
    this.stopping = true;
    clearTimeout(this.timer);
    this.wake?.();
    this.abort?.abort();
    await this.downloadTask?.catch(() => {});
  }
  logs() {
    return fs.readdirSync(this.logsDirectory).filter(name => /^\d+\.log$/.test(name))
      .sort((a, b) => Number(a.slice(0, -4)) - Number(b.slice(0, -4)))
      .map(name => {
        const seq = Number(name.slice(0, -4));
        return { seq, number: seq % this.urls.length + 1,
          text: fs.readFileSync(path.join(this.logsDirectory, name), 'utf8') };
      });
  }
  status() {
    const describe = seq => ({ seq, number: seq % this.urls.length + 1, cycle: Math.floor(seq / this.urls.length) + 1,
      url: this.urls[seq % this.urls.length], title: this.state.files[seq]?.title || `Video ${seq % this.urls.length + 1}` });
    return { ready: this.state.ready, player: this.player, current: describe(this.state.current),
      download: this.active ? { ...this.active, video: describe(this.active.seq) } : null,
      retry: this.state.retry, playlist: this.playlist,
      window: windowFor(this.state.current).map(seq => ({ ...describe(seq), available: Boolean(this.state.files[seq]), current: seq === this.state.current })) };
  }
}
