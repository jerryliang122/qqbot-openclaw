import assert from 'node:assert/strict';
import plugin, { getQQBotRuntime, qqbotPlugin } from '../index.js';
import { getAdapters } from '../src/adapter/resolve.js';
import { getRequestContext, runWithRequestContext } from '../src/request-context.js';
import { createPluginLogger } from '../src/utils/plugin-logger.js';

const registrations: unknown[] = [];
function register(runtime: object) {
  plugin.register({
    runtime,
    registerChannel: ({ plugin }: { plugin: unknown }) => registrations.push(plugin),
  } as Parameters<typeof plugin.register>[0]);
  assert.equal(getQQBotRuntime(), runtime);
}

const diagnostics: string[] = [];
const logger = createPluginLogger({
  output: { ...console, debug: (message) => diagnostics.push(message) },
});
register({ version: '2026.12.10', config: { current: {} } });
const missing = getAdapters(getQQBotRuntime(), logger);
assert.equal(missing.inboundRun, null);
assert.equal(missing.getConfig, null);
assert.ok(diagnostics.some(line => line.includes('inboundRun') && line.includes('getConfig')));

const inbound = {
  buildContext() { return this; },
  ingress: { async resolve() { return this; } },
};
const config = {
  current() { return this; },
  async mutateConfigFile({ afterWrite, mutate }: { afterWrite: string; mutate: Function }) {
    assert.equal(this, config);
    assert.equal(afterWrite, 'hot-reload');
    assert.equal(mutate(this), 'updated');
  },
};
register({ version: '2026.12.10', channel: { inbound }, config });
assert.deepEqual(registrations, [qqbotPlugin, qqbotPlugin]);
const adapters = getAdapters(getQQBotRuntime(), logger);
assert.notEqual(adapters, missing);
assert.equal(getAdapters(getQQBotRuntime()), adapters);
assert.equal(adapters.getConfig!(), config);
assert.equal(adapters.buildInboundContext!({}), inbound);
assert.equal(await adapters.resolveChannelMessageIngress!({}), inbound.ingress);
await adapters.persistConfig!(() => 'updated');

await Promise.all(['a', 'b'].map(accountId => {
  const trace = { accountId, messageId: 'msg-' + accountId, openId: 'user-' + accountId };
  const ctx = { ...trace, target: 'qqbot:c2c:' + trace.openId };
  return runWithRequestContext(ctx, async () => {
    await Promise.resolve();
    assert.equal(getRequestContext(), ctx);
    let observed: unknown;
    createPluginLogger({
      output: { ...console, info: (_, meta) => { observed = meta; } },
    }).info('trace');
    assert.deepEqual(observed, trace);
  });
}));
assert.equal(getRequestContext(), undefined);
console.log('Runtime registration, optional methods, replacement, binding and tracing passed');
