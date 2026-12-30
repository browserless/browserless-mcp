import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';

export interface UpgradeServerHandle {
  url: string;
  close: () => Promise<void>;
}

export interface RejectingServerHandle extends UpgradeServerHandle {
  hits: () => number;
}

export interface RespondingServerHandle extends RejectingServerHandle {
  upgradeUrls: () => string[];
}

export class AgentErrorFrame {
  constructor(
    public readonly error: {
      code?: string;
      message: string;
      retryable?: boolean;
      suggestion?: string;
    },
  ) {}
}

// Write a non-101 HTTP response on a raw socket, mirroring the wire shape a
// production server emits when a WS upgrade is refused. Header order/values
// match what `writeResponse` in the backend produces: no Content-Length, a
// keep-alive header followed by an immediate .end(), so the body length is
// delimited by socket close.
const writeRejection = (
  socket: { write: (s: string) => unknown; end: () => unknown },
  status: number,
  body: string,
): void => {
  const statusLine = `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ''}`;
  const response = [
    statusLine,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Encoding: UTF-8',
    'Accept-Ranges: bytes',
    'Connection: keep-alive',
    '\r\n',
    body,
  ].join('\r\n');
  socket.write(response);
  socket.end();
};

/**
 * Spin up an HTTP server that rejects every /chromium/agent WS upgrade with
 * the given status and body. Returns the live URL plus an upgrade-hit counter
 * — tests use it to verify the retry-guard's "don't retry on 4xx" behavior.
 */
export const makeRejectingServer = async (
  status: number,
  body: string,
): Promise<RejectingServerHandle> => {
  let hits = 0;
  const server = http.createServer();
  server.on('upgrade', (_req, socket) => {
    hits += 1;
    // Suppress EPIPE when the client truncates the response (legitimate when
    // the body-size cap kicks in mid-write).
    socket.on('error', () => {});
    writeRejection(socket, status, body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits: () => hits,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
};

/**
 * Spin up an HTTP server that sends non-101 headers (with a Content-Length
 * that will never be reached) and then stalls — never writes the body, never
 * closes the socket. Used to verify the upgrade body-read timeout in
 * readUpgradeError.
 */
export const makeStallingServer = async (
  status: number,
): Promise<UpgradeServerHandle> => {
  const server = http.createServer();
  const openSockets: { destroy: () => void }[] = [];
  server.on('upgrade', (_req, socket) => {
    socket.on('error', () => {});
    openSockets.push(socket);
    const statusLine = `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ''}`;
    // Promise a body of 999 bytes we will never deliver.
    const headers = [
      statusLine,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Length: 999',
      'Connection: keep-alive',
      '\r\n',
    ].join('\r\n');
    socket.write(headers);
    // Deliberately no body, no .end().
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((r) => {
        openSockets.forEach((s) => s.destroy());
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
};

// for tests only
export const makeRespondingServer = async (
  responder: (
    method: string,
    params: unknown,
    ws: WebSocket,
  ) => unknown | Promise<unknown>,
  onUpgrade?: (
    attempt: number,
  ) => false | { status: number; body: string } | void,
) => {
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer();
  let upgrades = 0;
  let closedConnections = 0;
  const upgradeUrls: string[] = [];
  const pending = new Set<{ destroy: () => void }>();
  server.on('upgrade', (req, socket, head) => {
    upgrades++;
    upgradeUrls.push(req.url ?? '');
    socket.on('error', () => {});
    const outcome = onUpgrade?.(upgrades);
    if (outcome === false) {
      pending.add(socket);
      socket.once('close', () => pending.delete(socket));
      return;
    }
    if (outcome) {
      writeRejection(socket, outcome.status, outcome.body);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('close', () => closedConnections++);
      ws.on('message', async (data: Buffer) => {
        const msg = JSON.parse(data.toString('utf8')) as {
          id: string;
          method: string;
          params: unknown;
        };
        const out = await responder(msg.method, msg.params, ws);
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(
          JSON.stringify(
            out instanceof AgentErrorFrame
              ? { id: msg.id, error: out.error }
              : { id: msg.id, result: out },
          ),
        );
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits: () => upgrades,
    upgradeUrls: () => [...upgradeUrls],
    closedConnections: () => closedConnections,
    close: () =>
      new Promise<void>((r) => {
        pending.forEach((socket) => socket.destroy());
        wss.clients.forEach((c) => c.terminate());
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
};

/**
 * Spin up an HTTP server that completes the WS upgrade successfully. Used by
 * tests that need a live session — the server holds connections open until
 * `close()` terminates them.
 */
export const makeAcceptingServer = async (
  upgradeDelayMs = 0,
): Promise<RespondingServerHandle> => {
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer();
  const upgradeUrls: string[] = [];
  server.on('upgrade', (req, socket, head) => {
    upgradeUrls.push(req.url ?? '');
    socket.on('error', () => {});
    setTimeout(
      () =>
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.on('close', () => {});
        }),
      upgradeDelayMs,
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits: () => upgradeUrls.length,
    upgradeUrls: () => [...upgradeUrls],
    close: () =>
      new Promise<void>((r) => {
        wss.clients.forEach((c) => c.terminate());
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
};
