import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { describe, it } from 'node:test';
import { probeLocalEndpoints } from './local-probe.js';

describe('probeLocalEndpoints', () => {
  it('discovers OpenAI-compatible models from a local loopback /v1/models endpoint', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/models' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'qwen2.5-coder:7b', object: 'model' },
              { id: 'llama3.2:3b', object: 'model' },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');

    try {
      const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
      const candidates = await probeLocalEndpoints([{ name: 'ollama', baseUrl }], 800);
      assert.deepEqual(candidates, [
        {
          name: 'ollama',
          baseUrl,
          modelId: 'qwen2.5-coder:7b',
          providerId: 'ollama',
        },
        {
          name: 'ollama',
          baseUrl,
          modelId: 'llama3.2:3b',
          providerId: 'ollama',
        },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects non-loopback endpoint URLs without making network requests', async () => {
    const disallowed = [
      'https://api.openai.com/v1',
      'http://192.168.1.10:11434/v1',
      'http://127.0.0.2:11434/v1',
      'http://169.254.169.254/latest',
      'http://localhost.evil.com:11434/v1',
      'ftp://127.0.0.1:11434/v1',
    ];

    for (const baseUrl of disallowed) {
      await assert.rejects(
        () => probeLocalEndpoints([{ name: 'remote', baseUrl }], 200),
        (err: unknown) =>
          err instanceof Error &&
          (err as Error & { code?: string }).code === 'NON_LOOPBACK_ENDPOINT',
      );
    }
  });

  it('times out cleanly in <1000ms against an unresponsive local port without throwing', async () => {
    const openSockets = new Set<net.Socket>();
    const hangingServer = net.createServer((socket) => {
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
      // Intentionally never respond or close to simulate an unresponsive server
    });

    await new Promise<void>((resolve) => hangingServer.listen(0, '127.0.0.1', resolve));
    const addr = hangingServer.address();
    assert.ok(addr && typeof addr !== 'string');

    try {
      const started = performance.now();
      const candidates = await probeLocalEndpoints(
        [{ name: 'hanging-llama', baseUrl: `http://127.0.0.1:${addr.port}/v1` }],
        250,
      );
      const elapsedMs = performance.now() - started;

      assert.deepEqual(candidates, []);
      assert.ok(elapsedMs < 1000, `Expected probe timeout <1000ms, got ${elapsedMs.toFixed(1)}ms`);
    } finally {
      for (const socket of openSockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
    }
  });

  it('handles unreachable loopback ports and invalid JSON responses gracefully without throwing', async () => {
    const badJsonServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not valid json');
    });
    await new Promise<void>((resolve) => badJsonServer.listen(0, '127.0.0.1', resolve));
    const badAddr = badJsonServer.address();
    assert.ok(badAddr && typeof badAddr !== 'string');

    // Reserve and close a port so nothing is listening there
    const unusedServer = net.createServer();
    await new Promise<void>((resolve) => unusedServer.listen(0, '127.0.0.1', resolve));
    const unusedAddr = unusedServer.address();
    assert.ok(unusedAddr && typeof unusedAddr !== 'string');
    await new Promise<void>((resolve) => unusedServer.close(() => resolve()));

    try {
      const candidates = await probeLocalEndpoints(
        [
          { name: 'bad-json', baseUrl: `http://localhost:${badAddr.port}/v1` },
          { name: 'closed-port', baseUrl: `http://127.0.0.1:${unusedAddr.port}/v1` },
        ],
        400,
      );
      assert.deepEqual(candidates, []);
    } finally {
      await new Promise<void>((resolve) => badJsonServer.close(() => resolve()));
    }
  });

  it('probes endpoints concurrently without /v1 suffix and accepts [::1] loopback validation', async () => {
    const healthyServer = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'mistral-7b' }] }));
        return;
      }
      res.writeHead(404).end();
    });
    const hangingSockets = new Set<net.Socket>();
    const hangingServer = net.createServer((socket) => {
      hangingSockets.add(socket);
      socket.on('close', () => hangingSockets.delete(socket));
    });

    await new Promise<void>((resolve) => healthyServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => hangingServer.listen(0, '127.0.0.1', resolve));
    const healthyAddr = healthyServer.address();
    const hangingAddr = hangingServer.address();
    assert.ok(healthyAddr && typeof healthyAddr !== 'string');
    assert.ok(hangingAddr && typeof hangingAddr !== 'string');

    try {
      const started = performance.now();
      const candidates = await probeLocalEndpoints(
        [
          { name: 'llamacpp', baseUrl: `http://127.0.0.1:${healthyAddr.port}` },
          { name: 'hanging', baseUrl: `http://127.0.0.1:${hangingAddr.port}/v1` },
          { name: 'ipv6-loopback', baseUrl: 'http://[::1]:1/v1' },
        ],
        250,
      );
      const elapsedMs = performance.now() - started;

      assert.ok(elapsedMs < 1000, `Expected concurrent probe <1000ms, got ${elapsedMs.toFixed(1)}ms`);
      assert.deepEqual(candidates, [
        {
          name: 'llamacpp',
          baseUrl: `http://127.0.0.1:${healthyAddr.port}/v1`,
          modelId: 'mistral-7b',
          providerId: 'llamacpp',
        },
      ]);

      await assert.rejects(() => probeLocalEndpoints([], 0), RangeError);
    } finally {
      for (const socket of hangingSockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
      await new Promise<void>((resolve) => healthyServer.close(() => resolve()));
    }
  });

  it('rejects HTTP 3xx redirects off loopback cleanly without following the redirect', async () => {
    let targetHits = 0;
    const redirectTarget = http.createServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'should-not-follow' }] }));
    });
    await new Promise<void>((resolve) => redirectTarget.listen(0, '127.0.0.1', resolve));
    const targetAddr = redirectTarget.address();
    assert.ok(targetAddr && typeof targetAddr !== 'string');

    const redirectorExternal = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'https://example.com/v1/models' });
      res.end();
    });
    const redirectorLocal = http.createServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${targetAddr.port}/v1/models` });
      res.end();
    });

    await new Promise<void>((resolve) => redirectorExternal.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => redirectorLocal.listen(0, '127.0.0.1', resolve));
    const extAddr = redirectorExternal.address();
    const locAddr = redirectorLocal.address();
    assert.ok(extAddr && typeof extAddr !== 'string');
    assert.ok(locAddr && typeof locAddr !== 'string');

    try {
      const candidates = await probeLocalEndpoints(
        [
          { name: 'ext-redirect', baseUrl: `http://127.0.0.1:${extAddr.port}/v1` },
          { name: 'loc-redirect', baseUrl: `http://127.0.0.1:${locAddr.port}/v1` },
        ],
        500,
      );
      assert.deepEqual(candidates, []);
      assert.equal(targetHits, 0);
    } finally {
      await new Promise<void>((resolve) => redirectorExternal.close(() => resolve()));
      await new Promise<void>((resolve) => redirectorLocal.close(() => resolve()));
      await new Promise<void>((resolve) => redirectTarget.close(() => resolve()));
    }
  });
});
