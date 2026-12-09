'use strict';

const { parseRetryAfter } = require('./backoff');

const REQUEST_TIMEOUT_MS = 15000;

/**
 * Outcomes, following the contract's retry rules:
 * { kind: 'ok', status, body, etag? } (2xx, and 304 Not Modified with a null body) | { kind: 'retry', status, retryAfterSeconds } | { kind: 'unauthenticated' }
 * | { kind: 'limit', code } | { kind: 'fail', status, fields }
 */

function sdkHeaders(appKey, deviceSecret) {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Pushee-App-Key': appKey,
  };
  if (deviceSecret !== undefined) headers['X-Pushee-Device-Secret'] = deviceSecret;
  return headers;
}

function parseJson(text) {
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

/** Maps a status code to the contract's retry table. */
function classify(status, body, retryAfter) {
  if ((status >= 200 && status < 300) || status === 304) return { kind: 'ok', status, body: status === 304 ? null : body };
  if (status === 429) return { kind: 'retry', status, retryAfterSeconds: parseRetryAfter(retryAfter) };
  if (status >= 500) return { kind: 'retry', status, retryAfterSeconds: null };
  if (status === 401) return { kind: 'unauthenticated' };
  if (status === 402) {
    const code = body !== null && typeof body === 'object' && typeof body.code === 'string' ? body.code : 'payment_required';
    return { kind: 'limit', code };
  }
  const errors = body !== null && typeof body === 'object' ? body.errors : undefined;
  const fields = errors !== null && errors !== undefined && typeof errors === 'object' ? Object.keys(errors) : [];
  return { kind: 'fail', status, fields };
}

/**
 * @param {Function} fetchFn `fetch`-compatible: (url, { method, headers, body, signal }) => Promise<Response-like>
 * @param {{ method: string, path: string, body?: unknown, deviceSecret?: string, headers?: Object<string, string> }} request
 *   `headers`: extra headers, e.g. `If-None-Match` on the in-app messages list.
 */
const API_HOST = 'https://pushee.io';

async function send(fetchFn, appKey, request, timeoutMs) {
  const timeout = timeoutMs === undefined ? REQUEST_TIMEOUT_MS : timeoutMs;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller !== null ? setTimeout(() => controller.abort(), timeout) : null;
  try {
    const response = await fetchFn(API_HOST + request.path, {
      method: request.method,
      headers: Object.assign(sdkHeaders(appKey, request.deviceSecret), request.headers || {}),
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      signal: controller !== null ? controller.signal : undefined,
    });
    const text = await response.text();
    const outcome = classify(response.status, parseJson(text), response.headers.get('Retry-After'));
    if (outcome.kind === 'ok') outcome.etag = response.headers.get('ETag');
    return outcome;
  } catch (e) {
    // Network error, timeout, TLS failure: retried with backoff. The error itself is not logged:
    // platform messages can contain the URL and headers.
    return { kind: 'retry', status: null, retryAfterSeconds: null };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

module.exports = { REQUEST_TIMEOUT_MS, sdkHeaders, classify, send };
