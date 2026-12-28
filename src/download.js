import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';

export async function download(url, directory, { signal, format = 'bv*[height<=1080]+ba/b[height<=1080]', onProgress = () => {}, onLog = () => {} } = {}) {
  await fs.mkdir(directory, { recursive: true });
  return new Promise((resolve, reject) => {
    let output = '', errors = '';
    const child = spawn(process.env.YT_DLP || 'yt-dlp', [
      '--ignore-config', '--no-playlist', '--no-simulate', '--no-quiet', '--newline', '--progress',
      '--retries', '0', '--fragment-retries', '0', '--extractor-retries', '0',
      '--socket-timeout', '30', '--no-keep-fragments',
      '-f', format, '--merge-output-format', 'mkv',
      '--print', 'after_move:{"filepath":%(filepath)j,"title":%(title)j}', '-o', path.join(directory, 'video.%(ext)s'), '--', url
    ], { signal, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 4 * 60 * 60 * 1000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      onLog(chunk);
      output = (output + chunk).slice(-2_000_000);
    });
    child.stderr.on('data', chunk => {
      onLog(chunk);
      errors = (errors + chunk).slice(-4000);
      onProgress(errors.trim().split('\n').at(-1));
    });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', async code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(errors || `yt-dlp exited ${code}`));
      try {
        const info = output.trim().split('\n').map(line => {
          try { return JSON.parse(line); } catch { return null; }
        }).filter(item => item?.filepath).at(-1);
        if (!info || path.dirname(path.resolve(info.filepath)) !== path.resolve(directory)) throw new Error('Invalid download output path');
        const stat = await fs.stat(info.filepath);
        if (!stat.isFile() || !stat.size) throw new Error('Downloaded file is empty');
        resolve({ path: path.resolve(info.filepath), title: info.title || url });
      } catch (error) { reject(error); }
    });
  });
}
