'use strict';

/**
 * A small Jest-compatible `describe` / `it` / `expect` / `jest.fn` on top of node:test and
 * node:assert, so the suites ported from the Expo SDK read the same and run without npm install.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { isDeepStrictEqual, format } = require('node:util');

function isObject(v) {
  return v !== null && typeof v === 'object';
}

function isAsymmetric(v) {
  return isObject(v) && typeof v.asymmetricMatch === 'function';
}

/** Jest's toEqual: recursive equality that ignores properties whose value is undefined. */
function equals(a, b) {
  if (isAsymmetric(b)) return b.asymmetricMatch(a);
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => equals(v, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    if (a instanceof Error || b instanceof Error) return a === b;
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && equals(a[k], b[k]));
  }
  return false;
}

function matchesObject(actual, expected) {
  if (isAsymmetric(expected)) return expected.asymmetricMatch(actual);
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((v, i) => matchesObject(actual[i], v));
  }
  if (isObject(expected)) {
    if (!isObject(actual)) return false;
    return Object.keys(expected).every((k) => k in actual && matchesObject(actual[k], expected[k]));
  }
  return equals(actual, expected);
}

function show(v) {
  return format('%o', v);
}

function matchers(actual, negate) {
  const check = (pass, message) => {
    if (pass === negate) assert.fail((negate ? 'Expected not: ' : '') + message);
  };
  const m = {
    toBe: (e) => check(Object.is(actual, e), `${show(actual)} toBe ${show(e)}`),
    toEqual: (e) => check(equals(actual, e), `${show(actual)} toEqual ${show(e)}`),
    toStrictEqual: (e) => check(isDeepStrictEqual(actual, e), `${show(actual)} toStrictEqual ${show(e)}`),
    toMatchObject: (e) => check(matchesObject(actual, e), `${show(actual)} toMatchObject ${show(e)}`),
    toHaveLength: (n) => check(actual !== null && actual !== undefined && actual.length === n, `${show(actual)} toHaveLength ${n} (has ${actual && actual.length})`),
    toContain: (e) => check(typeof actual === 'string' ? actual.includes(e) : Array.from(actual).some((v) => Object.is(v, e)), `${show(actual)} toContain ${show(e)}`),
    toMatch: (re) => check(typeof re === 'string' ? actual.includes(re) : re.test(actual), `${show(actual)} toMatch ${re}`),
    toBeNull: () => check(actual === null, `${show(actual)} toBeNull`),
    toBeUndefined: () => check(actual === undefined, `${show(actual)} toBeUndefined`),
    toBeDefined: () => check(actual !== undefined, `${show(actual)} toBeDefined`),
    toBeTruthy: () => check(Boolean(actual), `${show(actual)} toBeTruthy`),
    toBeFalsy: () => check(!actual, `${show(actual)} toBeFalsy`),
    toBeGreaterThan: (n) => check(actual > n, `${show(actual)} > ${n}`),
    toBeGreaterThanOrEqual: (n) => check(actual >= n, `${show(actual)} >= ${n}`),
    toBeLessThan: (n) => check(actual < n, `${show(actual)} < ${n}`),
    toBeLessThanOrEqual: (n) => check(actual <= n, `${show(actual)} <= ${n}`),
    toBeInstanceOf: (c) => check(actual instanceof c, `${show(actual)} toBeInstanceOf ${c.name}`),
    toHaveProperty: (...args) =>
      check(isObject(actual) && args[0] in actual && (args.length < 2 || equals(actual[args[0]], args[1])), `${show(actual)} toHaveProperty ${args[0]}`),
    toThrow: (expected) => {
      let threw = false;
      let error;
      try {
        actual();
      } catch (e) {
        threw = true;
        error = e;
      }
      let pass = threw;
      if (threw && expected !== undefined) {
        if (typeof expected === 'function') pass = error instanceof expected;
        else if (expected instanceof RegExp) pass = expected.test(error && error.message);
        else if (typeof expected === 'string') pass = String(error && error.message).includes(expected);
        else if (isObject(expected)) pass = matchesObject(error, expected);
      }
      check(pass, `function toThrow ${expected === undefined ? '' : show(expected)}${threw ? ` (threw ${show(error)})` : ''}`);
    },
    toHaveBeenCalledTimes: (n) => check(actual.mock.calls.length === n, `called ${actual.mock.calls.length} times, expected ${n}`),
    toHaveBeenCalledWith: (...args) => check(actual.mock.calls.some((c) => equals(c, args)), `toHaveBeenCalledWith ${show(args)}; calls ${show(actual.mock.calls)}`),
    toHaveBeenCalled: () => check(actual.mock.calls.length > 0, 'toHaveBeenCalled'),
  };
  return m;
}

function expect(actual) {
  const base = matchers(actual, false);
  base.not = matchers(actual, true);
  const settle = (mode) => {
    const wrap = (negate) =>
      new Proxy(
        {},
        {
          get: (_, name) => async (...args) => {
            let value;
            let rejected = false;
            try {
              value = await actual;
            } catch (e) {
              rejected = true;
              value = e;
            }
            if (mode === 'resolves' && rejected) assert.fail(`Expected the promise to resolve, it rejected with ${show(value)}`);
            if (mode === 'rejects' && !rejected) assert.fail(`Expected the promise to reject, it resolved with ${show(value)}`);
            matchers(value, negate)[name](...args);
          },
        },
      );
    const p = wrap(false);
    return new Proxy(p, { get: (t, name) => (name === 'not' ? wrap(true) : t[name]) });
  };
  Object.defineProperty(base, 'resolves', { get: () => settle('resolves') });
  Object.defineProperty(base, 'rejects', { get: () => settle('rejects') });
  return base;
}

expect.objectContaining = (o) => ({ asymmetricMatch: (a) => matchesObject(a, o) });
expect.arrayContaining = (list) => ({ asymmetricMatch: (a) => Array.isArray(a) && list.every((e) => a.some((v) => equals(v, e))) });
expect.stringMatching = (re) => ({ asymmetricMatch: (a) => typeof a === 'string' && (typeof re === 'string' ? a.includes(re) : re.test(a)) });
expect.any = (c) => ({ asymmetricMatch: (a) => (c === String ? typeof a === 'string' : c === Number ? typeof a === 'number' : a instanceof c) });

function fn(impl) {
  const mock = { calls: [] };
  const f = function (...args) {
    mock.calls.push(args);
    return impl === undefined ? undefined : impl.apply(this, args);
  };
  f.mock = mock;
  return f;
}

function title(template, args) {
  let i = 0;
  return template.replace(/%[sjdpio]/g, () => {
    const v = args[i++];
    return typeof v === 'string' ? v : JSON.stringify(v);
  });
}

function it(name, body) {
  return test.it(name, body);
}
it.each = (rows) => (name, body) => {
  rows.forEach((row) => {
    const args = Array.isArray(row) ? row : [row];
    test.it(title(name, args), () => body(...args));
  });
};
it.skip = (name, body) => test.it.skip(name, body);

function describe(name, body) {
  return test.describe(name, body);
}
describe.skip = (name, body) => test.describe.skip(name, body);

module.exports = { describe, it, expect, jest: { fn }, beforeEach: test.beforeEach, afterEach: test.afterEach };
