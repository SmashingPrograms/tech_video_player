import { parseCatalog, Supplements } from './supplements.js';
import fs from 'node:fs';
import path from 'node:path';
import { command } from './ipc.js';
import { download } from './download.js';
import { windowFor, failedAttempt } from './model.js';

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
    this.catalog = parseCatalog(fs.readFileSync(path.join(root,'videos.txt'),'utf8'));
    this.urls = this.catalog.map(row => row.url);
    this.state = fs.existsSync(this.statePath) ? JSON.parse(fs.readFileSync(this.statePath, 'utf8')) :
      { version: 1, urls: this.urls, current: 0, files: {}, ready: false, retry: null };
    // Keep physical cache slots stable while moving the logical playhead by lecture URL.
    const old = this.state.urls;
    this.state.slotOrder ||= old;
    if (JSON.stringify(old) !== JSON.stringify(this.urls) && old.length === this.urls.length &&
        new Set(old).size === old.length && new Set(this.urls).size === old.length && this.urls.every(url => old.includes(url))) {
      const remap = seq => Math.floor(seq / old.length)*old.length + this.urls.indexOf(old[seq % old.length]);
      this.state.current = remap(this.state.current);
      this.state.files = Object.fromEntries(Object.entries(this.state.files).map(([seq,f]) => [remap(Number(seq)),f]));
      if (this.state.retry) this.state.retry.seq = remap(this.state.retry.seq);
      this.state.urls = this.urls;
    }
    if (this.state.version !== 1 || !Number.isSafeInteger(this.state.current) || this.state.current < 0 || !this.state.files ||
      JSON.stringify(this.urls) !== JSON.stringify(this.state.urls)) {
      throw new Error('State is invalid or videos.txt changed. Restore the list or follow the README reset instructions.');
    }
    for (const [seq, file] of Object.entries(this.state.files)) {
      if (!/^\d+$/.test(seq) || path.dirname(file.path) !== this.directory(Number(seq))) throw new Error('Unsafe cached file path in state');
      if (!fs.existsSync(file.path)) delete this.state.files[seq];
    }
    if (!Object.keys(this.state.files).length) this.state.ready = false;
    this.supp = new Supplements(root,this.catalog,()=>this.writePlaylist());
    this.save();
    this.writePlaylist();
  }
  slot(seq) {
    const n=this.urls.length;
    if (this.state.slotOrder[seq%n] === this.urls[seq%n]) return seq;
    return Math.floor(seq/n)*n + this.state.slotOrder.indexOf(this.urls[seq%n]);
  }
  queue(resume=true) {
    const result=[];
    for (const seq of windowFor(this.state.current).filter(n=>n>=this.state.current)) {
      const lecture=this.state.files[seq];
      if (!lecture) break;
      result.push({ seq, path:lecture.path });
      for (const job of this.supp.entries(this.urls[seq%this.urls.length])) {
        result.push({seq, path:job.file, key:job.key, label:lecture.title+' supplementary content — '+job.title});
      }
    }
    if (!resume) return result;
    const offset=result.findIndex(item=>item.seq===this.state.current && item.key===this.state.extra && item.key);
    return offset>0 ? result.slice(offset) : result;
  }
  directory(seq) { return path.join(this.media, String(this.slot(seq))); }
  save() {
    fs.writeFileSync(this.statePath + '.tmp', JSON.stringify(this.state, null, 2) + '\n');
    fs.renameSync(this.statePath + '.tmp', this.statePath);
  }
  writePlaylist() {
    const queue = this.state.ready ? this.queue() : [];
    if (!queue.length) {
      if (fs.existsSync(this.playlist)) fs.unlinkSync(this.playlist);
      return;
    }
    const content = '#EXTM3U\n' + queue.map(item => (item.label ? '#EXTINF:-1,'+item.label.replace(/[\r\n]/g,' ')+'\n' : '')+item.path).join('\n') + '\n';
    if (this.lastPlaylist === content && fs.existsSync(this.playlist)) return;
    fs.writeFileSync(this.playlist + '.tmp', content);
    fs.renameSync(this.playlist + '.tmp', this.playlist);
    this.lastPlaylist = content;
  }
  async pollPlayer() {
    try {
      const currentPath = await this.ipc(['get_property', 'path']).catch(async error => {
        if (error.message === 'property unavailable' && await this.ipc(['get_property', 'idle-active'])) return null;
        throw error;
      });
      if (currentPath === null) {
        this.player = { connected:true, managed:false, idle:true };
        return;
      }
      this.player.idle = false;
      this.player.connected = true;
      let entry = Object.entries(this.state.files).find(([, file]) => file.path === currentPath);
      let extra;
      if (!entry) {
        const item = this.queue(false).find(q => q.key && q.path === currentPath);
        if (item) { entry=[item.seq]; extra=item.key; }
      }
      this.player.managed = Boolean(entry);
      if (!entry) return; // Leave unrelated IINA videos alone.
      const seq = Number(entry[0]);
      if (seq !== this.state.current || extra !== this.state.extra) {
        this.state.extra = extra;
        this.state.current = seq;
        this.save();
        this.writePlaylist();
      }
      this.player.paused = await this.ipc(['get_property', 'pause']);
      this.player.position = await this.ipc(['get_property', 'time-pos']).catch(() => null);
      const expected = this.queue().map(item => item.path);
      // These apply only to this managed playback session.
      await this.ipc(['set_property', 'keep-open', 'yes']);
      await this.ipc(['set_property', 'loop-playlist', 'no']);
      await this.ipc(['set_property', 'loop-file', 'no']);
      const actual = await this.ipc(['get_property', 'playlist']);
      // mpv retains played entries. Only the suffix starting at the playing file matters.
      const index = actual.findIndex(item => item.playing || item.current);
      const remaining = actual.slice(index < 0 ? Math.max(0,actual.findIndex(item=>item.filename===currentPath)) : index);
      const prefixMatches = actual.length - remaining.length < 6 && remaining.length > 0 && remaining.every((item,i)=>item.filename===expected[i]);
      if (!prefixMatches || remaining.length !== expected.length) {
        // Recheck before altering the live queue; playback may have advanced during IPC.
        if (await this.ipc(['get_property', 'path']) !== currentPath) return;
        if (!prefixMatches) await this.ipc(['playlist-clear']);
        for (const file of expected.slice(prefixMatches ? remaining.length : 1)) await this.ipc(['loadfile', file, 'append']);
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
    const keep = new Set(windowFor(this.state.current).map(seq=>String(this.slot(seq))));
    let changed = false;
    // Delete only app-owned numbered directories, including orphaned partial downloads.
    for (const name of fs.readdirSync(this.media)) {
      if (!/^\d+$/.test(name) || keep.has(name) || (this.active && Number(name) === this.slot(this.active.seq))) continue;
      fs.rmSync(path.join(this.media, name), { recursive: true, force: true });
      for (const seq of Object.keys(this.state.files)) if (this.slot(Number(seq)) === Number(name)) delete this.state.files[seq];
      changed = true;
    }
    for (const name of fs.readdirSync(this.logsDirectory)) {
      if (/^\d+\.log$/.test(name) && !keep.has(name.slice(0, -4)) && (!this.active || Number(name.slice(0,-4)) !== this.slot(this.active.seq))) {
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
    const log = text => fs.appendFileSync(path.join(this.logsDirectory, `${this.slot(seq)}.log`), text);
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
    this.supp.tick();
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
    await this.supp.stop();
    await this.downloadTask?.catch(() => {});
  }
  logs() {
    return fs.readdirSync(this.logsDirectory).filter(name => /^\d+\.log$/.test(name))
      .sort((a, b) => Number(a.slice(0, -4)) - Number(b.slice(0, -4)))
      .map(name => {
        const seq = Number(name.slice(0, -4));
        return { seq, number: this.urls.indexOf(this.state.slotOrder[seq % this.urls.length])+1,
          text: fs.readFileSync(path.join(this.logsDirectory, name), 'utf8') };
      });
  }
  status() {
    const describe = seq => ({ seq, number: seq % this.urls.length + 1, cycle: Math.floor(seq / this.urls.length) + 1,
      url: this.urls[seq % this.urls.length], title: this.state.files[seq]?.title || `Video ${seq % this.urls.length + 1}` });
    return { supplementary: {approved:this.supp.approved, complete:this.supp.complete, active:this.state.extra && this.supp.entries(this.urls[this.state.current%this.urls.length]).find(j=>j.key===this.state.extra)?.title}, ready: this.state.ready, player: this.player, current: describe(this.state.current),
      download: this.active ? { ...this.active, video: describe(this.active.seq) } : null,
      retry: this.state.retry, playlist: this.playlist,
      window: windowFor(this.state.current).map(seq => ({ ...describe(seq), extras:this.supp.entries(this.urls[seq%this.urls.length]).length, available: Boolean(this.state.files[seq]), current: seq === this.state.current })) };
  }
}
