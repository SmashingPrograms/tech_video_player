import fs from 'node:fs';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from './engine.js';
import { acquireLock } from './lock.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = express();
let engine, releaseLock;
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
app.disable('x-powered-by');
app.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.get('/htmx.min.js', (_req, res) => res.sendFile(path.join(root, 'node_modules/htmx.org/dist/htmx.min.js')));
app.get('/', (_req, res) => res.sendFile(path.join(root, 'public/index.html')));
app.get('/api/status', (_req, res) => engine ? res.json(engine.status()) : res.status(503).json({ status: 'Starting' }));
app.post(['/retry', '/api/retry'], (req, res) => {
  const origin = req.get('origin');
  let result;
  if (origin && origin !== `${req.protocol}://${req.get('host')}`) {
    result = { ok: false, status: 403, message: 'Retry requests must come from this dashboard.' };
  } else {
    result = engine ? engine.retryNow() : { ok: false, status: 503, message: 'The app is still starting.' };
  }
  res.status(result.status);
  if (req.path === '/api/retry') return res.json(result);
  res.set('HX-Trigger', 'retry-updated');
  res.send(`<p class="${result.ok ? 'success' : 'error'}">${escape(result.message)}</p>`);
});
app.get('/supplementary', (_req,res)=>res.sendFile(path.join(root,'public/supplementary.html')));
app.get('/supplementary/log/:key', (req,res)=>{
  const job=engine.supp.data.jobs.find(j=>j.key===req.params.key);
  if (!job) return res.sendStatus(404);
  const file=path.join(engine.supp.logsDir,job.key+'.log');
  if (!fs.existsSync(file)) return res.status(204).end();
  const offset=Number(req.query.offset || 0);
  if (!Number.isSafeInteger(offset) || offset<0) return res.sendStatus(400);
  const end=Math.min(fs.statSync(file).size,offset+128*1024);
  if (offset>=end) return res.status(204).end();
  res.type('application/octet-stream');
  fs.createReadStream(file,{start:offset,end:end-1}).on('error',()=>res.destroy()).pipe(res);
});
app.get('/supplementary/status', (_req,res)=>{
  const supp=engine.supp;
  const jobs=supp.data.jobs;
  const controls=(action,label)=>`<button hx-post="/supplementary/${action}" hx-target="#result">${label}</button>`;
  const ready=jobs.filter(j=>j.status==='ready').length;
  res.send(`<p><strong>${supp.approved?'APPROVED':'Awaiting approval'}</strong> · ${ready} of ${jobs.length} sources ready.</p>
    <p>${escape(supp.activity || 'Preparation idle')}</p>
    ${jobs.some(j=>j.status==='failed')?controls('retry','Retry failed sources'):''}
    ${!supp.approved?controls('approve','Approve available content'):''}
    ${engine.catalog.map((row,i)=>{
      const group=jobs.filter(j=>j.parent===row.url);
      if (!group.length) return '';
      return `<section><h2>Lecture ${i+1}</h2><ol>${group.map(j=>`<li>${escape(j.title || j.id)}<small>${j.list?'Playlist':'Video'} · ${j.status} · Attempts: ${j.attempts}${j.members?' · '+Object.keys(j.parts || {}).length+'/'+j.members.length+' files downloaded':''}</small><button type="button" data-log-key="${escape(j.key)}" data-log-title="${escape(j.title || j.id)}" ${j.status==='working'?'data-active':''}>View terminal log</button>${j.error?'<pre>'+escape(j.error)+'</pre>':''}</li>`).join('')}</ol></section>`;
    }).join('')}`);
});
app.post(['/supplementary/retry','/supplementary/approve'],(req,res)=>{
  if (req.get('origin') && req.get('origin')!==`${req.protocol}://${req.get('host')}`) return res.sendStatus(403);
  const approve=req.path.endsWith('/approve');
  if (approve) engine.supp.approve(); else engine.supp.retry();
  res.set('HX-Trigger','refresh-supp').send(approve?'Available supplementary content approved.':'Failed sources queued for preparation.');
});
app.get('/logs', (_req, res) => {
  const logs = engine?.logs() || [];
  res.send(logs.length ? logs.map(log => `<article><h3>Video ${log.number}</h3><pre id="download-log-${log.seq}"><code>${escape(log.text)}</code></pre></article>`).join('') : '<p>No captured output yet. Logs appear when the next download starts.</p>');
});
app.get('/status', (_req, res) => {
  if (!engine) return res.send('<p>Starting…</p>');
  const s = engine.status();
  const player = !s.player.connected ? 'IINA disconnected — saved current video retained' : s.player.idle ? 'IINA is open · no video loaded' : !s.player.managed ? 'IINA is playing an unrelated file' : s.player.paused ? 'Paused' : 'Playing';
  const next = s.download ? `${s.download.video.title}: ${s.download.progress}` : s.retry ? `Waiting to retry video ${s.retry.seq % engine.urls.length + 1} at ${new Date(s.retry.nextAttempt).toLocaleString()}` : 'Buffer is ready';
  res.send(`<section><h2>${escape(player)}</h2><p class="title">${escape(s.current.title)}</p>${s.supplementary.active?'<p>Supplementary · '+escape(s.supplementary.active)+'</p>':''}<p>Video ${s.current.number} · Cycle ${s.current.cycle}</p></section>
    <section><h2>Next download</h2><p>${escape(next)}</p><p>Failed attempts: ${s.retry?.retries || 0} · retry delay: 30 minutes</p>${s.retry ? `<p class="error">${escape(s.retry.error)}</p><button type="button" hx-post="/retry" hx-target="#retry-result" hx-swap="innerHTML" hx-disabled-elt="this" ${s.download ? 'disabled' : ''}>${s.download ? 'Retry in progress…' : 'Retry now'}</button>` : ''}</section>
    <section><h2>${s.ready ? 'Rolling buffer' : 'Preparing the first six videos…'}</h2><ol>${s.window.map(v => `<li${v.current ? ' class="current"' : ''}>${escape(v.title)} <small>${v.current ? 'CURRENT · ' : ''}${v.available ? 'Downloaded' : 'Pending'}</small>${v.extras?'<ul><li>'+escape(v.title)+' supplementary content</li></ul>':''}</li>`).join('')}</ol></section>
    <p><a href="/supplementary">Supplementary downloads</a> · ${s.supplementary.complete?'All ready':'Incomplete'} · ${s.supplementary.approved?'APPROVED':'Skipped until approved'}</p><p>Open in IINA: <code>${escape(s.playlist)}</code></p><small>Updated ${escape(new Date().toLocaleTimeString())}. Refreshes every 2 seconds.</small>`);
});
// Bind before creating the engine so another instance cannot touch this cache.
const server = app.listen(Number(process.env.PORT || 3000), '127.0.0.1', async () => {
  try {
    releaseLock = acquireLock(root);
    engine = new Engine(root);
    console.log(`Status: http://127.0.0.1:${server.address().port}`);
    await engine.run();
  } catch (error) {
    console.error(error);
    await shutdown(1);
  }
});
server.on('error', error => { console.error(error.message); process.exitCode = 1; });
let closing = false;
async function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  await engine?.stop();
  releaseLock?.();
  server.close(() => process.exit(code));
}
process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());
