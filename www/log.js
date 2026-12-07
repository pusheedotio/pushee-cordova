'use strict';

const ORDER = { debug: 0, info: 1, warn: 2, error: 3, silent: 4 };

function consoleSink(level, message) {
  // eslint-disable-next-line no-console
  const fn = level === 'debug' ? console.log : console[level];
  fn(`[Pushee] ${message}`);
}

/**
 * The logger only ever receives messages the SDK composed itself: status codes, error codes,
 * field names. Callers must never pass the device secret, the push token, the app key, an
 * identity hash or a server response body into a message.
 */
function createLogger(level, sink) {
  let current = level === undefined ? 'warn' : level;
  const out = sink === undefined ? consoleSink : sink;
  const at = (l) => (message) => {
    if (ORDER[l] >= ORDER[current]) out(l, message);
  };
  return {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    setLevel(l) {
      if (ORDER[l] !== undefined) current = l;
    },
  };
}

module.exports = { createLogger };
