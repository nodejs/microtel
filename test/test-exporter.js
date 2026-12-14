'use strict';

const assert = require('node:assert');
const http = require('node:http');
const { describe, it } = require('node:test');
const { flush } = require('../lib/flush');
const {
  fixture,
  httpGet,
  startHTTPServer,
  startOTelCollector,
  spawnMicrotel,
} = require('./common/otel');

// This test verifies exporter error handling and process lifecycle behavior.
// Tracing is activated in the child processes through the public init() API;
// the children run fixtures from test/fixtures with JSON init options on
// argv.

describe('otel exporter behavior', () => {
  it('warns when the collector responds non-2xx', async () => {
    // An in-process collector that rejects every export with a 500. The
    // spans are dropped, and a throttled OTelExportWarning reports it.
    const collector = http.createServer((req, res) => {
      res.writeHead(500);
      res.end();
    });
    await new Promise((resolve) => collector.listen(0, '127.0.0.1', resolve));

    const warningPromise = new Promise((resolve) => {
      process.on('warning', function onWarning(w) {
        if (w.name === 'OTelExportWarning') {
          process.removeListener('warning', onWarning);
          resolve(w);
        }
      });
    });

    const { start } = require('../lib/core');
    start({ endpoint: `http://127.0.0.1:${collector.address().port}` });

    const target = await startHTTPServer();
    await httpGet(target.port, '/x');
    flush();

    const warning = await warningPromise;

    await collector.close();
    await target.close();

    assert.match(warning.message, /HTTP 500/);
  });

  for (const { status, retryAfter, expectedAttempts } of [
    { status: 503, retryAfter: '0', expectedAttempts: 2 },
    { status: 502, expectedAttempts: 2 },
    { status: 429, retryAfter: '0', expectedAttempts: 2 },
    {
      status: 504,
      retryAfter: 'Sun, 06 Nov 1994 08:49:37 GMT',
      expectedAttempts: 2,
    },
    { status: 503, retryAfter: '60', expectedAttempts: 1 },
    { status: 400, retryAfter: '0', expectedAttempts: 1 },
  ]) {
    it(`makes ${expectedAttempts} export attempt(s) after HTTP ${status} with Retry-After ${retryAfter ?? 'absent'}`, async () => {
      const bodies = [];
      const collector = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          bodies.push(body);
          if (bodies.length === 1) {
            res.writeHead(
              status,
              retryAfter === undefined ? {} : { 'Retry-After': retryAfter },
            );
          }
          res.end();
        });
      });
      await new Promise((resolve) => collector.listen(0, '127.0.0.1', resolve));

      try {
        const { code, stderr } = await spawnMicrotel(
          [
            fixture('traced-request-child.js'),
            JSON.stringify({
              endpoint: `http://127.0.0.1:${collector.address().port}`,
              exportTimeout: 2500,
            }),
          ],
          {},
          { timeout: 5000 },
        );

        assert.strictEqual(code, 0);
        assert.strictEqual(bodies.length, expectedAttempts);
        assert.ok(JSON.parse(bodies[0]).resourceSpans.length);
        if (expectedAttempts === 2) {
          assert.strictEqual(bodies[0], bodies[1]);
          assert.doesNotMatch(stderr, /OTelExportWarning/);
        } else {
          assert.match(
            stderr,
            new RegExp(`OTelExportWarning: .*HTTP ${status}`),
          );
        }
      } finally {
        await new Promise((resolve) => collector.close(resolve));
      }
    });
  }

  it('does not crash when collector is unreachable', async () => {
    // The child traces a request against its own server and flushes to a
    // dead endpoint. The export fails, but the child exits normally.
    const { code, stdout } = await spawnMicrotel([
      fixture('traced-request-child.js'),
      JSON.stringify({ endpoint: 'http://127.0.0.1:1' }),
    ]);

    assert.strictEqual(code, 0);
    assert.match(stdout, /done/);
  });

  it('gives up on an unresponsive collector and still exits', async () => {
    // A collector that accepts the connection but never responds. The
    // exporter request must time out, and the child must still exit. A
    // short exportTimeout keeps the test fast.
    const collector = http.createServer(() => {});
    await new Promise((resolve) => collector.listen(0, '127.0.0.1', resolve));

    try {
      const { code, stderr } = await spawnMicrotel(
        [
          fixture('export-timeout-child.js'),
          JSON.stringify({
            endpoint: `http://127.0.0.1:${collector.address().port}`,
            exportTimeout: 250,
          }),
        ],
        {},
        { timeout: 5_000 },
      );

      assert.strictEqual(code, 0);
      assert.match(stderr, /OTelExportWarning/);
    } finally {
      collector.close();
    }
  });

  it('enforces the export deadline against a trickling collector', async () => {
    // A collector that writes a response byte every 50ms resets any idle
    // timeout forever; only an absolute deadline can end the export.
    const collector = http.createServer((req, res) => {
      res.writeHead(200);
      const interval = setInterval(() => res.write('x'), 50);
      req.on('close', () => clearInterval(interval));
    });
    await new Promise((resolve) => collector.listen(0, '127.0.0.1', resolve));

    try {
      const { code, stderr } = await spawnMicrotel(
        [
          fixture('export-timeout-child.js'),
          JSON.stringify({
            endpoint: `http://127.0.0.1:${collector.address().port}`,
            exportTimeout: 250,
          }),
        ],
        {},
        { timeout: 5_000 },
      );

      assert.strictEqual(
        code,
        0,
        'the child must exit when the export deadline hits',
      );
      assert.match(stderr, /OTelExportWarning/);
    } finally {
      collector.close();
    }
  });

  it('sends the configured headers to the collector', async () => {
    // The child mutates its headers object after init(), so the collector
    // seeing the init-time values proves both the delivery and the copy.
    const collector = await startOTelCollector();

    const { code, stdout } = await spawnMicrotel([
      fixture('traced-request-child.js'),
      JSON.stringify({
        endpoint: `http://127.0.0.1:${collector.port}`,
        headers: { 'x-api-key': 'secret', 'x-tenant': 'bengl' },
      }),
    ]);

    assert.strictEqual(code, 0);
    assert.match(stdout, /done/);

    await collector.next();
    const { headers } = collector.requests[0];
    assert.strictEqual(headers['x-api-key'], 'secret');
    assert.strictEqual(headers['x-tenant'], 'bengl');
    assert.strictEqual(headers['x-extra'], undefined);
    assert.strictEqual(headers['content-type'], 'application/json');

    await collector.close();
  });

  it('flush timer does not keep process alive', async () => {
    // No spans are buffered, so no flush timer exists: the child must exit
    // as soon as its script ends.
    const { code, stdout } = await spawnMicrotel(
      [
        '-e',
        `
      const { init } = require(process.env.MICROTEL_PATH);
      init({ endpoint: 'http://127.0.0.1:1' });
      console.log('exiting');
    `,
      ],
      {},
      { timeout: 10_000 },
    );

    assert.strictEqual(code, 0);
    assert.match(stdout, /exiting/);
  });
});
