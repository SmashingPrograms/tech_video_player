import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { download } from './download.js';

const exec = promisify(execFile);
const PAUSE = 90_000;
const watch = id => 'https://www.youtube.com/watch?v=' + id;

function source(token) {
  let id = token, list = token.startsWith('PL') && token.length > 11;
  if (/^https?:/.test(token)) {
    const u = new URL(token);
    if (!/^(www\.|m\.)?youtube\.com$/.test(u.hostname) && u.hostname !== 'youtu.be') throw Error('Unsupported supplementary URL: ' + token);
    list = u.pathname === '/playlist' || (u.searchParams.has('list') && !u.searchParams.has('v') && u.hostname !== 'youtu.be');
    id = list ? u.searchParams.get('list') : u.searchParams.get('v') || u.pathname.split('/').pop();
  }
  if (!(list ? /^[\w-]+$/ : /^[\w-]{11}$/).test(id || '')) throw Error('Invalid supplementary ID: ' + token);
  return { id, list, url: list ? 'https://www.youtube.com/playlist?list=' + id : watch(id) };
}

export function parseCatalog(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'))) {
    if (line.startsWith('[')) {
      if (!rows.length || !line.endsWith(']')) throw Error('Expected a bracket list below a lecture');
      rows.at(-1).extras.push(...line.slice(1,-1).split(',').map(t => source(t.trim())));
    } else {
      if (!/^https?:$/.test(new URL(line).protocol)) throw Error('Expected a lecture URL');
      rows.push({ url: line, extras: [] });
    }
  }
  if (!rows.length) throw Error('Empty lecture list');
  return rows;
}

// Unknown time spans the entire UTC upload day. Never admit an ambiguous boundary.
export function interval(info) {
  if (Number.isFinite(info.timestamp)) return [info.timestamp, info.timestamp];
  if (!/^\d{8}$/.test(info.upload_date || '')) throw Error('Missing upload date for ' + info.id);
  const d = info.upload_date;
  const start = Date.parse(d.slice(0,4)+'-'+d.slice(4,6)+'-'+d.slice(6)+'T00:00:00Z') / 1000;
  if (!Number.isFinite(start)) throw Error('Invalid upload date for ' + info.id);
  return [start, start + 86399];
}
export function eligible(member, lecture) {
  const [a,b] = interval(member), [c,d] = interval(lecture);
  if (b <= c) return true;
  if (a > d) return false;
  throw Error('Exact upload time required for same-day cutoff: ' + member.id);
}

async function run(bin, args, signal) {
  try { return (await exec(bin,args,{ signal, maxBuffer: 64*1024*1024, timeout: bin === 'ffmpeg' ? 8*3600000 : 600000 })).stdout; }
  catch (err) { throw Error((err.stderr || err.message).slice(-1800)); }
}
async function metadata(url, flat, signal) {
  const out = await run(process.env.YT_DLP || 'yt-dlp', ['--ignore-config','--abort-on-error','--skip-download',flat?'--flat-playlist':'--no-playlist','-J','--',url],signal);
  const { id,title,timestamp,upload_date,entries } = JSON.parse(out);
  return { id,title,timestamp,upload_date, ...(flat && { ids: entries.map(e => source(e.id).id) }) };
}

// Normalize each part separately to bound memory and support mixed codecs and silent clips.
export async function merge(parts, dir, signal) {
  const manifest = [];
  for (const [i,file] of parts.entries()) {
    const audio = await run('ffprobe',['-v','error','-select_streams','a:0','-show_entries','stream=index','-of','csv=p=0',file],signal);
    const name = 'normalized-'+i+'.mkv';
    await run('ffmpeg',['-nostdin','-v','error','-y','-i',file,...(audio.trim()?[]:['-f','lavfi','-i','anullsrc=r=48000:cl=stereo']),
      '-map','0:v:0','-map',audio.trim()?'0:a:0':'1:a:0','-vf','scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30',
      '-c:v','libx264','-preset','veryfast','-pix_fmt','yuv420p','-c:a','aac','-ar','48000','-ac','2',...(audio.trim()?[]:['-shortest']),path.join(dir,name)],signal);
    manifest.push("file '"+name+"'");
  }
  fs.writeFileSync(path.join(dir,'concat.txt'),manifest.join('\n')+'\n');
  const result = path.join(dir,'playlist.mkv');
  await run('ffmpeg',['-nostdin','-v','error','-y','-f','concat','-i',path.join(dir,'concat.txt'),'-c','copy',result+'.tmp.mkv'],signal);
  fs.renameSync(result+'.tmp.mkv',result);
  return result;
}

export class Supplements {
  constructor(root, catalog, changed) {
    this.root = path.join(root,'videos','supplementary');
    this.filename = path.join(root,'data','supplementary.json');
    this.changed = changed;
    this.catalog = catalog;
    const signature = JSON.stringify(catalog.filter(r=>r.extras.length));
    const saved = fs.existsSync(this.filename) ? JSON.parse(fs.readFileSync(this.filename)) : {};
    this.data = { signature, manual: saved.signature === signature && saved.manual, next: saved.next || 0, jobs: [], metadata: saved.metadata || {} };
    for (const row of catalog) for (const item of row.extras) {
      const key = createHash('sha256').update(row.url+' '+item.url).digest('hex');
      const job = saved.jobs?.find(j=>j.key===key) || { ...item,key,parent:row.url,status:'pending',attempts:0 };
      if (job.status === 'working' || (job.file && !fs.existsSync(job.file))) { job.status='pending'; delete job.file; this.data.manual=false; }
      this.data.jobs.push(job);
    }
    this.controller = new AbortController();
    this.save();
  }
  save() { fs.writeFileSync(this.filename+'.tmp',JSON.stringify(this.data)); fs.renameSync(this.filename+'.tmp',this.filename); }
  get complete() { return this.data.jobs.every(j=>j.status==='ready'); }
  get approved() { return this.complete || Boolean(this.data.manual); }
  entries(parent) {
    return this.approved ? this.data.jobs.filter(j=>j.parent===parent && j.status==='ready' && j.file).sort((a,b)=>a.time-b.time) : [];
  }
  approve() { this.data.manual=true; this.save(); this.changed(); }
  retry() {
    for (const job of this.data.jobs) {
      if (job.status !== 'failed') continue;
      job.status = 'pending';
      // A metadata failure may have been temporary, including a missing timestamp.
      if (!job.members) {
        delete this.data.metadata[job.parent];
        for (const [url, info] of Object.entries(this.data.metadata)) {
          if (!Number.isFinite(info.timestamp)) delete this.data.metadata[url];
        }
      }
    }
    this.save();
  }
  async info(url) {
    if (!this.data.metadata[url]) {
      this.data.metadata[url]=await metadata(url,false,this.controller.signal);
      this.save();
    }
    return this.data.metadata[url];
  }
  async prepare(j) {
    const signal = this.controller.signal;
    const dir = path.join(this.root,j.key);
    fs.mkdirSync(dir,{recursive:true});
    if (!j.members) {
      if (j.list) {
        const lecture = await this.info(j.parent);
        const list = await metadata(j.url,true,signal);
        j.title=list.title;
        const members=[];
        for (const id of list.ids) {
          const info=await this.info(watch(id));
          if (eligible(info,lecture)) members.push(info);
        }
        members.sort((a,b)=>interval(a)[0]-interval(b)[0]);
        j.members=members;
      } else {
        const info=await this.info(j.url);
        j.members=[info]; j.title=info.title;
      }
      j.time=j.members.length ? interval(j.members[0])[0] : 0;
      this.save();
    }
    const parts=path.join(dir,'parts');
    j.parts ||= {};
    for (const [i,m] of j.members.entries()) {
      if (j.parts[i] && fs.existsSync(j.parts[i])) continue;
      this.activity='Waiting to download '+m.title;
      await delay(Math.max(0,this.data.next-Date.now()),undefined,{signal});
      this.activity='Downloading '+m.title;
      try { j.parts[i]=(await download(watch(m.id),path.join(parts,String(i)),{signal})).path; }
      finally { this.data.next=Date.now()+PAUSE; this.save(); }
    }
    if (j.members.length) {
      this.activity=j.list?'Combining '+j.title:'Finishing '+j.title;
      const output=j.list ? await merge(j.members.map((_,i)=>j.parts[i]),dir,signal) : j.parts[0];
      const title=Array.from(j.title || j.id).slice(0,42).join('').replace(/[\x00-\x1f/:]/g,'_');
      const destination=path.join(dir,'Supplementary - '+title+path.extname(output));
      if (fs.existsSync(destination)) fs.unlinkSync(destination);
      fs.linkSync(output,destination);
      j.file=destination;
      if (j.list) fs.unlinkSync(output);
    }
    j.status='ready'; delete j.error; this.save();
    if (j.list) {
      fs.rmSync(parts,{recursive:true,force:true});
      for (const name of fs.readdirSync(dir)) if (/^normalized-\d+\.mkv$/.test(name)) fs.unlinkSync(path.join(dir,name));
    }
  }
  tick() {
    if (this.task || this.controller.signal.aborted) return;
    const job=this.data.jobs.find(j=>j.status==='pending');
    if (!job) return;
    job.status='working'; job.attempts++; this.activity='Reading metadata'; this.save();
    this.task=this.prepare(job).catch(e=>{
      job.status=this.controller.signal.aborted?'pending':'failed'; job.error=e.message; this.save();
    }).finally(()=>{this.task=null; this.activity=null; this.changed();});
  }
  async stop() { this.controller.abort(); await this.task; }
}
