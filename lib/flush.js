'use strict';

const { Buffer } = require('node:buffer');
const http = require('node:http');
const https = require('node:https');
const { addAbortListener } = require('node:events');
const { clearTimeout, setImmediate, setTimeout } = require('node:timers');

const { guard } = require('./guard');

const { getEndpoint, getExportHeaders, getExportUrl } = require('./core');
const { resetSerializeCaches, serializeSpans } = require('./serialize');
const { validateAbortSignal, validateObject } = require('./validate');

// The batching processor's maxExportBatchSize and scheduledDelayMillis
// defaults.
// https://opentelemetry.io/docs/specs/otel/trace/sdk/#batching-processor
const kDefaultMaxBufferSize = 512;
const kDefaultFlushIntervalMs = 5000;
// exportTimeout bounds one batch, including retries, and uses the OTLP exporter's
// timeout default rather than the batching processor's exportTimeoutMillis.
// https://opentelemetry.io/docs/specs/otel/protocol/exporter/#configuration-options
const kDefaultExportTimeoutMs = 10_000;
const kWarningThrottleMs = 30_000;
const kInitialRetryDelayMs = 1_000;
const kMaxRetryDelayMs = 30_000;
const kRetryableStatusCodes = new Set([429, 502, 503, 504]);

// One keep-alive socket per protocol: batches queue behind it, bounding
// in-flight exports to a slow collector.
const kExportAgents = {
  __proto__: null,
  'http:': new http.Agent({ keepAlive: true, maxSockets: 1 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 1 }),
};

let spanBuffer = [];
let flushTimer = null; // One-shot timer; only set while spans are buffered.
let flushScheduled = false; // A deferred flush is already scheduled.
let flushIntervalMs = kDefaultFlushIntervalMs;
let maxBufferSize = kDefaultMaxBufferSize;
let exportTimeoutMs = kDefaultExportTimeoutMs;
let exportFailureCount = 0;
let lastExportWarningTime = 0;
// Track each batch through retries so a later flush also waits for
// exports an earlier flush started.
const inFlightExports = new Set();

function addSpan(span) {
  spanBuffer.push(span);
  if (spanBuffer.length >= maxBufferSize) {
    // Deferred so serialization does not run inside the request that
    // filled the buffer.
    if (!flushScheduled) {
      flushScheduled = true;
      setImmediate(guardedDeferredFlush);
    }
  } else if (flushTimer == null) {
    flushTimer = setTimeout(guardedTimerFlush, flushIntervalMs);
    flushTimer.unref();
  }
}

// Resolves once every export in the list has settled. It resolves
// rather than rejects even for export failures: they warn through
// warnExportFailure, and a rejection would surface as an unhandled
// rejection in every caller that ignores the return value.
function settleAll(pending) {
  if (pending.length === 0) return Promise.resolve();
  return Promise.all(pending).then(() => {});
}

// Node core builds its AbortError from an internal class this package
// cannot import, so flush() builds the same shape itself.
function abortError(signal) {
  const err = new Error('The operation was aborted', {
    cause: signal.reason,
  });
  err.code = 'ABORT_ERR';
  err.name = 'AbortError';
  return err;
}

// Starts an export of every buffered span and resolves once it and every
// export already in flight have settled.
function exportBuffered() {
  if (flushTimer != null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  // The returned promise covers exactly the spans buffered and the
  // exports in flight when flush() runs: spans ending later belong to a
  // later flush.
  const pending = [...inFlightExports];

  if (spanBuffer.length === 0 || getEndpoint() == null)
    return settleAll(pending);

  const spans = spanBuffer;
  spanBuffer = [];

  const payload = serializeSpans(spans, warnExportFailure);
  if (payload === undefined) return settleAll(pending);

  pending.push(sendToCollector(payload));
  return settleAll(pending);
}

function flush(options = { __proto__: null }) {
  validateObject(options, 'options');
  const { signal } = options;
  validateAbortSignal(signal, 'options.signal');

  // With a signal that has already aborted, the promise rejects before any
  // export starts, the way core's APIs check signal.aborted first. The
  // spans stay buffered for a later flush.
  if (signal?.aborted) return Promise.reject(abortError(signal));

  const settled = exportBuffered();
  if (signal === undefined) return settled;

  return new Promise((resolve, reject) => {
    // addAbortListener's listener runs even when an earlier listener stops
    // the event's propagation, as core's own abort listeners do.
    const listener = addAbortListener(signal, () => reject(abortError(signal)));
    // Aborting stops the waiting, not the export: the export it took
    // keeps running in the background, bounded by exportTimeout, and its
    // spans still reach the collector if it succeeds.
    settled.then(() => {
      listener[Symbol.dispose]();
      resolve();
    });
  });
}

function deferredFlush() {
  flushScheduled = false;
  flush();
}

const guardedDeferredFlush = guard('deferred flush', deferredFlush);
const guardedTimerFlush = guard('flush timer', flush);
// Node passes the exit code to beforeExit listeners, which flush() would
// reject as its options.
const guardedBeforeExitFlush = guard('beforeExit flush', () => flush());

// Counts failures and emits an OTelExportWarning, throttled to at most one
// per kWarningThrottleMs.
function warnExportFailure(message) {
  exportFailureCount++;
  const now = Date.now();
  if (now - lastExportWarningTime >= kWarningThrottleMs) {
    lastExportWarningTime = now;
    const suffix =
      exportFailureCount > 1 ? ` (${exportFailureCount} total failures)` : '';
    process.emitWarning(`${message}${suffix}`, 'OTelExportWarning');
  }
}

function retryAfterMs(value) {
  if (typeof value !== 'string') return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;

  // HTTP-date starts with a weekday. Avoid Date.parse treating invalid
  // delay-seconds such as "+1" or "1.5" as a calendar date.
  if (!/^[A-Za-z]{3}/.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : Math.max(0, time - Date.now());
}

function sendToCollector(body) {
  const endpoint = getEndpoint();
  if (endpoint == null) return;

  // Keep one completion promise and one deadline for the entire batch.
  const timeoutMs = exportTimeoutMs;
  const expiresAt = performance.now() + timeoutMs;
  let activeRequest;
  let retryTimer;
  let backoffMs = kInitialRetryDelayMs;
  let finished = false;
  let settle;
  const exportDone = new Promise((resolve) => {
    settle = resolve;
  });
  inFlightExports.add(exportDone);

  const finish = () => {
    if (finished) return false;
    finished = true;
    clearTimeout(deadline);
    clearTimeout(retryTimer);
    inFlightExports.delete(exportDone);
    settle();
    return true;
  };

  const fail = (message) => {
    if (finish()) warnExportFailure(message);
  };

  const deadline = setTimeout(
    guard('export timeout', () => {
      if (!finish()) return;
      activeRequest?.destroy();
      warnExportFailure(
        `Failed to export spans to ${endpoint}: exceeded the ${timeoutMs}ms export timeout`,
      );
    }),
    timeoutMs,
  );

  function attempt(transport, options, encoded) {
    // The timer may have been delayed past the deadline by the event loop.
    if (finished || performance.now() >= expiresAt) return;

    let request;
    try {
      request = activeRequest = transport.request(
        options,
        guard('export response', (res) => {
          res.on(
            'end',
            guard('export response end', () => {
              if (finished || request !== activeRequest) return;
              activeRequest = undefined;

              const status = res.statusCode;
              if (status >= 200 && status < 300) {
                finish();
                return;
              }

              if (kRetryableStatusCodes.has(status)) {
                const delay =
                  retryAfterMs(res.headers?.['retry-after']) ??
                  (1 + Math.random()) * (backoffMs / 2);
                backoffMs = Math.min(backoffMs * 2, kMaxRetryDelayMs);

                if (Math.max(1, delay) < expiresAt - performance.now()) {
                  retryTimer = setTimeout(
                    guard('export retry', () =>
                      attempt(transport, options, encoded),
                    ),
                    delay,
                  );
                  return;
                }
              }

              fail(`OTLP collector responded with HTTP ${status}`);
            }),
          );
          res.on(
            'error',
            guard('export response error', (err) => {
              if (request === activeRequest) {
                fail(`OTLP export response stream error: ${err.message}`);
              }
            }),
          );
          // Always drain the response so the pooled connection is reusable.
          res.resume();
        }),
      );

      request.on(
        'error',
        guard('export request error', (err) => {
          if (request === activeRequest) {
            fail(`Failed to export spans to ${endpoint}: ${err.message}`);
          }
        }),
      );
      request.end(encoded);
    } catch (err) {
      // If sending threw after creating the request, release its socket.
      try {
        request?.destroy();
      } finally {
        fail(`Failed to export spans to ${endpoint}: ${err.message}`);
      }
    }
  }

  guard('export attempt', () => {
    try {
      // The endpoint is fixed at activation. Encode the batch once so every
      // attempt sends the same bytes and shares the same request options.
      const parsed = getExportUrl();
      const transport = parsed.protocol === 'https:' ? https : http;
      const encoded = Buffer.from(body);
      const options = {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: 'POST',
        agent: kExportAgents[parsed.protocol],
        headers: {
          ...getExportHeaders(),
          'content-type': 'application/json',
          'content-length': encoded.length,
        },
      };
      attempt(transport, options, encoded);
    } catch (err) {
      fail(`Failed to export spans to ${endpoint}: ${err.message}`);
    }
  })();
  return exportDone;
}

function startFlusher(options) {
  maxBufferSize = options?.maxBufferSize ?? kDefaultMaxBufferSize;
  flushIntervalMs = options?.flushInterval ?? kDefaultFlushIntervalMs;
  exportTimeoutMs = options?.exportTimeout ?? kDefaultExportTimeoutMs;

  process.on('beforeExit', guardedBeforeExitFlush);
}

// Resets per-run state for the test suite; tracing itself never resets
// once started.
function resetCaches() {
  if (flushTimer != null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  flushScheduled = false;
  flushIntervalMs = kDefaultFlushIntervalMs;
  exportTimeoutMs = kDefaultExportTimeoutMs;
  resetSerializeCaches();
  exportFailureCount = 0;
  lastExportWarningTime = 0;
  maxBufferSize = kDefaultMaxBufferSize;
  spanBuffer = [];
  inFlightExports.clear();
}

module.exports = {
  addSpan,
  flush,
  startFlusher,
  resetCaches,
};
