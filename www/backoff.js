'use strict';

const BACKOFF_BASE_MS = 1000;
const BACKOFF_CAP_MS = 5 * 60000;

/**
 * Exponential backoff with "equal jitter": attempt 0 waits 0.5-1 s, attempt 1 1-2 s, 2 2-4 s ...
 * capped at 5 minutes (contract, retry rules: "1 s, 2 s, 4 s ... capped at a few minutes").
 */
function backoffDelay(attempt, random) {
  const rnd = random === undefined ? Math.random : random;
  const exp = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * Math.pow(2, Math.max(0, attempt)));
  return Math.round(exp / 2 + rnd() * (exp / 2));
}

/** `Retry-After` is an integer number of seconds (contract). Anything else is ignored. */
function parseRetryAfter(header) {
  if (header === null || header === undefined) return null;
  const trimmed = String(header).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return Number(trimmed);
}

module.exports = { BACKOFF_BASE_MS, BACKOFF_CAP_MS, backoffDelay, parseRetryAfter };
