import fs from 'node:fs';
import path from 'node:path';

export function acquireLock(root) {
  const dir = path.join(root, 'data', 'instance.lock');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  try { fs.mkdirSync(dir); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let pid;
    try { pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8')); }
    catch { throw new Error(`Incomplete instance lock: check no app is running, then remove ${dir}`); }
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid instance lock');
    try { process.kill(pid, 0); throw new Error(`App is already running (PID ${pid})`); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
    fs.rmSync(dir, { recursive: true });
    fs.mkdirSync(dir);
  }
  fs.writeFileSync(path.join(dir, 'pid'), String(process.pid));
  return () => fs.rmSync(dir, { recursive: true, force: true });
}
