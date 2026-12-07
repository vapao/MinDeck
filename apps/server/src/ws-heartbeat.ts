import type { WebSocket } from '@fastify/websocket';

// 浏览器网络层自动回 pong，合盖或断网时连续三次未回就释放连接。
export function startHeartbeat(socket: WebSocket) {
  let missed = 0;
  socket.on('pong', () => { missed = 0; });
  const timer = setInterval(() => {
    if (missed++ >= 3) socket.terminate();
    else if (socket.readyState === socket.OPEN) socket.ping();
  }, 15_000);
  socket.once('close', () => clearInterval(timer));
  timer.unref();
}
