import net from 'node:net';

// One short-lived connection per command; reconnecting IINA needs no special reset.
export function command(socketPath, command, timeout = 2500) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = '', settled = false;
    const finish = (error, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      error ? reject(error) : resolve(data);
    };
    const timer = setTimeout(() => finish(new Error('IINA IPC timed out')), timeout);
    socket.on('error', error => finish(error));
    socket.on('close', () => finish(new Error('IINA disconnected')));
    socket.on('connect', () => socket.write(JSON.stringify({ command, request_id: 1 }) + '\n'));
    socket.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        let reply;
        try { reply = JSON.parse(line); } catch { continue; }
        if (reply.request_id === 1) finish(reply.error === 'success' ? null : new Error(reply.error), reply.data);
      }
    });
  });
}
