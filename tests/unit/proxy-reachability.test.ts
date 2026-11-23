// When the desktop says "Stem can't reach its server", and what goes up the wire
// to a server on a slow link.
//
// The banner used to go up on any single /rpc that failed in transport. On a
// ~20 KB/s uplink a mirrored folder's 12 MB manifest never finished inside the
// ten-minute RPC deadline, so the banner appeared every ten minutes while every
// other call was answering. Now a failed call only starts a small probe, and
// the banner follows the probe. The manifest itself now goes up gzipped.
//
// A hand-rolled server rather than the real transport: what matters here is a
// server that answers some requests and drops others, which the real one does
// not do on demand.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { createServerProxy, type ServerProxy } from '../../src/desktop/proxy';
import { RPC_FEATURE_GZIP_BODY } from '../../src/shared/rpc-features';

let server: Server;
let url: string;
/** Everything refuses, as a server that is really gone. */
let down = false;
let advertiseGzip = true;
const bodies: { encoding: string | undefined; bytes: number }[] = [];

function readAll(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

beforeAll(async () => {
  server = createServer((req, res) => {
    if (down) {
      req.socket.destroy();
      return;
    }
    if (req.url === '/channels') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: ['echo:size', 'drop:me'], ...(advertiseGzip ? { features: [RPC_FEATURE_GZIP_BODY] } : {}) }));
      return;
    }
    if (req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': hello\n\n');
      return;
    }
    void readAll(req).then((raw) => {
      const encoding = req.headers['content-encoding'];
      const text = (encoding === 'gzip' ? gunzipSync(raw) : raw).toString('utf8');
      const { channel, args } = JSON.parse(text) as { channel: string; args: unknown[] };
      bodies.push({ encoding, bytes: raw.length });
      // A call that dies in transport while the server is fine: the shape of a
      // mirror upload cut by its deadline, or a reset mid-body.
      if (channel === 'drop:me') {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: JSON.stringify(args).length }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

let proxy: ServerProxy | null = null;
afterEach(() => {
  proxy?.close();
  proxy = null;
  down = false;
  advertiseGzip = true;
  bodies.length = 0;
});

async function connect(): Promise<boolean[]> {
  const transitions: boolean[] = [];
  proxy = createServerProxy({
    url,
    token: 'test-token',
    remote: false,
    sendToMain: () => undefined,
    sendToOverlay: () => undefined,
    revealIfOwns: () => undefined,
    routeBackendEvent: () => undefined,
    revealMainWindow: () => undefined,
    requestAttention: () => undefined,
    oauthCourier: { expectSignIn: () => undefined, offer: () => undefined, close: () => undefined },
    mcpHost: { onRequest: () => undefined, onAssignmentsChanged: () => undefined },
    execHost: { onRequest: () => undefined },
    harnessHost: { onRequest: () => undefined, onCancel: () => undefined },
    computerHost: { onRequest: () => undefined, onEnd: () => undefined },
    threadOpened: async () => undefined,
    applyQuickChatSettings: () => undefined,
    resync: () => undefined,
    liveTurns: () => undefined,
    connection: (reachable) => transitions.push(reachable)
  });
  await proxy.start();
  return transitions;
}

async function settle(ms = 300): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe('the offline banner', () => {
  it('stays down when one call dies but the server still answers', async () => {
    const transitions = await connect();
    await expect(proxy!.invoke('drop:me', [])).rejects.toThrow(/unreachable/);
    await settle();
    expect(transitions).toEqual([]);
    // And the next call goes through as normal.
    await expect(proxy!.invoke('echo:size', ['x'])).resolves.toBe(5);
  });

  it('goes up when the server really is gone, and comes down when it is back', async () => {
    const transitions = await connect();
    down = true;
    server.closeAllConnections();
    await expect(proxy!.invoke('echo:size', [])).rejects.toThrow(/unreachable/);
    await settle();
    expect(transitions[0]).toBe(false);
    down = false;
    await expect(proxy!.invoke('echo:size', [])).resolves.toBe(2);
    expect(transitions.at(-1)).toBe(true);
  });
});

describe('a big body', () => {
  // The shape of a mirrored folder's manifest: many near-identical entries.
  const manifest = Array.from({ length: 20_000 }, (_, i) => ({ rel: `recall-bench/train2/sample-${i}.json`, size: 1200 + (i % 50), mtimeMs: 1795430000000 + i }));

  it('goes up gzipped to a server that reads that, and lands whole', async () => {
    await connect();
    const size = JSON.stringify([manifest]).length;
    await expect(proxy!.invoke('echo:size', [manifest])).resolves.toBe(size);
    const sent = bodies.at(-1)!;
    expect(sent.encoding).toBe('gzip');
    expect(sent.bytes).toBeLessThan(size / 5);
  });

  it('goes up plain to a server that never said it reads gzip', async () => {
    advertiseGzip = false;
    await connect();
    await proxy!.invoke('echo:size', [manifest]);
    expect(bodies.at(-1)!.encoding).toBeUndefined();
  });

  it('stays plain when it is small', async () => {
    await connect();
    await proxy!.invoke('echo:size', ['hi']);
    expect(bodies.at(-1)!.encoding).toBeUndefined();
  });
});
