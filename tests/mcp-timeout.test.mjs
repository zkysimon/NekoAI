import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const deadlines = [];
const context = vm.createContext({ AbortSignal: {
  timeout(ms) { const c = new AbortController(); deadlines.push({ms, c}); return c.signal; },
  any: signals => AbortSignal.any(signals)
}});
vm.runInContext(source.replace('export default {', 'const worker = {') +
  '\nthis.api = {parseMcpTimeout, outboundSignal, DEFAULT_MCP_TIMEOUT_MS, DEFAULT_MCP_DISCOVERY_TIMEOUT_MS};', context);
const api = context.api;
test('default budgets and route wiring', () => {
  assert.equal(api.DEFAULT_MCP_TIMEOUT_MS, 100000);
  assert.equal(api.DEFAULT_MCP_DISCOVERY_TIMEOUT_MS, 5000);
  assert.match(source, /tools\/call.*parseMcpTimeout\(env\.MCP_TIMEOUT_MS/);
  assert.match(source, /tools\/list.*parseMcpTimeout\(env\.MCP_DISCOVERY_TIMEOUT_MS/);
});
test('configuration validation', () => {
  assert.equal(api.parseMcpTimeout('120000', 100000, 300000), 120000);
  for (const value of [undefined, '', '-1', 'NaN', '1e5', '300001', '999']) {
    assert.equal(api.parseMcpTimeout(value, 100000, 300000), 100000);
  }
});
test('simulated slow response before deadline', () => {
  const signal = api.outboundSignal(undefined, api.DEFAULT_MCP_TIMEOUT_MS);
  const timer = deadlines.at(-1);
  assert.ok(timer.ms > 89000);
  assert.equal(signal.aborted, false);
  timer.c.abort(new DOMException('deadline', 'TimeoutError'));
  assert.equal(signal.reason.name, 'TimeoutError');
});
test('active cancellation and pre-cancelled request', () => {
  const c = new AbortController();
  const signal = api.outboundSignal(c.signal, 100000);
  c.abort();
  assert.equal(signal.aborted, true);
  assert.equal(api.outboundSignal(c.signal, 100000).aborted, true);
});
