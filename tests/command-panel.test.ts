import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandPanelItems, createCommandPanelSync } from '../src/features/command-panel.js';
import { resolveQQBotAccount } from '../src/config.js';

const items = [{ type: 'command' as const, name: '/help', desc: 'Help' }];
const empty = { records: [], is_end: true };
const record = (scope: string) => ({
  scope, target_type: 'all', panel_id: 'p_123', panel: { remark: 'openclaw-qqbot:auto:' + scope, items },
});

function fixture(list: (scope: string, cursor?: string) => unknown, signal?: AbortSignal) {
  const reads: string[] = [];
  const writes: unknown[] = [];
  const warnings: string[] = [];
  const api = {
    async get(path: string, query: any) {
      assert.equal(path, '/v2/panels');
      reads.push(query.scope);
      return list(query.scope, query.cursor);
    },
    async post(path: string, body: unknown) { writes.push(['POST', path, body]); },
    async put(path: string, body: unknown) { writes.push(['PUT', path, body]); },
  };
  const log = { info() {}, warn(message: string) { warnings.push(message); } };
  const sync = createCommandPanelSync(api, {}, log, signal, async () => items);
  return { reads, writes, warnings, sync, api, log };
}

test('真实 registry 生成可输入的短指令，保留帮助和中断入口', async () => {
  const result = await commandPanelItems({});
  const names = new Set(result.map(x => x.name));
  assert.ok(names.has('/help') && names.has('/stop'));
  assert.equal(names.size, result.length);
  assert.ok(result.length <= 20 && result.every(x =>
    x.name.startsWith('/') && x.name.length <= 14 && Array.from(x.desc).length <= 30));
});

test('默认账号和命名账号的开关互相独立', () => {
  const cfg = { channels: { qqbot: { commandPanel: false, accounts: { second: { commandPanel: true } } } } };
  assert.equal(resolveQQBotAccount(cfg, 'default').config.commandPanel, false);
  assert.equal(resolveQQBotAccount(cfg, 'second').config.commandPanel, true);
});

test('ready 并发和 resumed 不重复创建，单聊与群聊各一次', async () => {
  const f = fixture(() => empty);
  await Promise.all([f.sync(), f.sync()]);
  await f.sync();
  assert.deepEqual(f.reads, ['c2c', 'group']);
  assert.deepEqual(f.writes, ['c2c', 'group'].map(scope => ['POST', '/v2/panels', {
    scope, target_type: 'all', panel: record(scope).panel,
  }]));
});

test('翻页找到旧版标记，只更新有变化的全局面板', async () => {
  const f = fixture((scope, cursor) => {
    if (!cursor) return { records: [{ ...record(scope), target_type: 'specific' }], next_cursor: 'next' };
    const existing = record(scope);
    if (scope === 'group') existing.panel.items = [];
    return { records: [existing], is_end: true };
  });
  await f.sync();
  assert.deepEqual(f.reads, ['c2c', 'c2c', 'group', 'group']);
  assert.deepEqual(f.writes, [['PUT', '/v2/panels/p_123', { panel: record('group').panel }]]);
});

test('保留手建和归属不明确的全局面板', async () => {
  const f = fixture(scope => ({ is_end: true, records: scope === 'group'
    ? [record(scope), record(scope)] : [{ ...record(scope), panel: { remark: 'mine' } }] }));
  await f.sync();
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.warnings, []);
});

test('列表不完整时禁止写入，重连仅重试失败场景', async () => {
  let first = true;
  const f = fixture(scope => scope === 'c2c' && first ? { records: [], is_end: false } : empty);
  await f.sync();
  assert.equal(f.warnings.length, 1);
  assert.equal(f.writes.length, 1);
  first = false;
  await f.sync();
  assert.deepEqual(f.reads, ['c2c', 'group', 'c2c']);
  assert.equal(f.writes.length, 2);
});

test('无命令不清空，停止网关后不写入', async () => {
  const controller = new AbortController();
  const f = fixture(() => { controller.abort(); return empty; }, controller.signal);
  await createCommandPanelSync(f.api, {}, f.log, undefined, async () => [])();
  assert.deepEqual(f.reads, []);
  await f.sync();
  assert.deepEqual(f.reads, ['c2c']);
  assert.deepEqual(f.writes, []);
});

test('真实账号启动接线：默认同步两场景，关闭时不访问平台', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const oldHome = process.env.HOME;
  process.env.HOME = mkdtempSync(join(tmpdir(), 'qq-panel-'));
  const { QQBotGateway } = await import('../src/gateway/qqbot-gateway.js');
  const { startAccountWithCredentialRecovery } = await import('../src/gateway/lifecycle.js');
  const { setQQBotRuntime } = await import('../src/runtime.js');
  const { unregisterGateway } = await import('../src/outbound/outbound-service.js');
  const original = QQBotGateway.prototype.start;
  const accountId = 'panel-test';
  setQQBotRuntime({ version: '2026.12.10' } as any);
  try {
    for (const disabled of [false, true]) {
      const controller = new AbortController();
      const f = fixture(() => empty);
      QQBotGateway.prototype.start = async function (callbacks) {
        Object.assign(this.bot.api, f.api);
        callbacks?.onReady?.();
        callbacks?.onReady?.();
        for (let i = 0; i < 50 && !disabled && f.writes.length < 2; i++) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        await new Promise(resolve => setImmediate(resolve));
      };
      try {
        await startAccountWithCredentialRecovery({
          account: resolveQQBotAccount({ channels: { qqbot: { accounts: { [accountId]: {
            appId: '102400000', clientSecret: 'fake-secret', ...(disabled ? { commandPanel: false } : {}),
          } } } } }, accountId),
          cfg: {}, abortSignal: controller.signal,
          getStatus: () => ({}), setStatus: () => {},
        });
        assert.deepEqual(f.reads, disabled ? [] : ['c2c', 'group']);
        assert.equal(f.writes.length, disabled ? 0 : 2);
      } finally {
        controller.abort();
        unregisterGateway(accountId);
      }
    }
  } finally {
    QQBotGateway.prototype.start = original;
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
  }
});
