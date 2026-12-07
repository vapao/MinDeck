import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ListTerminalsResponse } from '@mindeck/shared';
import { startHeartbeat } from './ws-heartbeat';
import { createTerminals } from './terminals';

const dimension = z.number().int().min(1).max(1000);
const input = z.discriminatedUnion('type', [
  z.object({ type: z.literal('input'), data: z.string().max(65536) }),
  z.object({ type: z.literal('resize'), cols: dimension, rows: dimension }),
  z.object({ type: z.enum(['restart', 'close', 'clear']) }),
]);

export function registerTerminalRoute(app: FastifyInstance, workspaceCwd: (id: string) => string) {
  const terminals = createTerminals(workspaceCwd);
  app.get<{ Reply: ListTerminalsResponse }>('/api/terminals', async () => ({ workspaceIds: terminals.runningWorkspaceIds() }));
  app.get<{ Querystring: { workspaceId: string } }>('/ws/terminal', {
    websocket: true,
    schema: { querystring: { type: 'object', required: ['workspaceId'], properties: { workspaceId: { type: 'string', minLength: 1 } } } },
    preValidation: async (req, reply) => {
      const { origin, host } = req.headers;
      if (origin !== undefined && origin !== 'https://' + host && origin !== 'http://' + host) {
        return reply.code(403).send({ message: 'Origin mismatch' });
      }
      workspaceCwd(req.query.workspaceId);
    },
  }, (socket, req) => {
    try {
      const client = terminals.attach(req.query.workspaceId, event => {
        if (socket.readyState !== socket.OPEN) return;
        if (socket.bufferedAmount > 1024 * 1024) return socket.terminate();
        socket.send(JSON.stringify(event));
        if (event.type === 'exit') socket.close(1000);
      });
      startHeartbeat(socket);
      socket.on('close', client.detach);
      socket.on('message', async (raw: { toString(): string }) => {
        try {
          const text = raw.toString();
          if (text.length > 400000) return socket.close(1009, 'Terminal message too large');
          const msg = input.safeParse(JSON.parse(text));
          if (!msg.success) return socket.close(1008, 'Invalid terminal message');
          await client.receive(msg.data);
        } catch (error) {
          socket.send(JSON.stringify({ type: 'error', message: (error as Error).message }));
        }
      });
    } catch (error) {
      socket.send(JSON.stringify({ type: 'error', message: (error as Error).message }));
      socket.close(1011, 'Shell unavailable');
    }
  });
  return terminals;
}
