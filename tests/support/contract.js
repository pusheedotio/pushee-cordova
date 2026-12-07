'use strict';

const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

/** The monorepo's contract, when the SDK is checked out inside it (not in a mirrored public repo). */
const CONTRACT_PATH = join(__dirname, '..', '..', '..', '..', 'docs', 'sdk-contract.md');
/** The same fixture the Expo SDK tests against (a copy of the contract's example blocks). */
const FIXTURE_PATH = join(__dirname, '..', 'contract-examples.json');

/** Same block syntax that the server's ContractExamplesTest reads. */
function parseContract(markdown) {
  const blocks = [...markdown.matchAll(/```(json|text) (request|response|example) ?([^\n]*)\n([\s\S]*?)```/g)];
  const exchanges = [];
  const examples = {};
  let pending = null;
  for (const [, lang, kind, header, content] of blocks) {
    const body = lang === 'json' && content.trim() !== '' ? JSON.parse(content) : null;
    const words = header.trim().split(/\s+/);
    if (kind === 'example') {
      examples[words[0]] = body;
    } else if (kind === 'request') {
      pending = { method: words[0], path: words[1], modifiers: words.slice(2), request: body };
    } else if (pending !== null) {
      exchanges.push(Object.assign({}, pending, { status: Number(words[0]), response: body }));
      pending = null;
    }
  }
  return { exchanges, examples };
}

function loadContractExamples() {
  return JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
}

function contractAvailable() {
  return existsSync(CONTRACT_PATH);
}

function find(examples, method, pathPrefix, status, predicate) {
  const p = predicate || (() => true);
  const hit = examples.exchanges.find((e) => e.method === method && e.path.startsWith(pathPrefix) && e.status === status && p(e));
  if (hit === undefined) throw new Error(`No contract example for ${method} ${pathPrefix} ${status}`);
  return hit;
}

module.exports = { CONTRACT_PATH, FIXTURE_PATH, parseContract, loadContractExamples, contractAvailable, find };
