/**
 * 补充测试覆盖
 *
 * 覆盖关键路径：
 * 1. 配额管理器原子操作
 * 2. 本地文件白名单
 * 3. 文档公开的环境变量名
 *
 * 运行方式: npx tsx tests/additional-coverage.test.ts
 */
import assert from 'node:assert';
import path from 'node:path';

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

async function main(): Promise<void> {
  console.log('\n=== 补充测试覆盖 ===\n');

  // 测试 1: 配额管理器原子操作
  await test('checkAndConsumePassiveReplyQuota 原子操作', async () => {
    const { checkAndConsumePassiveReplyQuota, clearQuotaCache, registerMsgIdWindow } = await import('../src/features/quota-manager.js');
    
    clearQuotaCache();
    // 生产等价形态：入站登记时预注册窗口（无 receivedAt 的重建会被拒绝）
    registerMsgIdWindow({ accountId: 'test', msgId: 'MSG_1', scope: 'c2c', receivedAt: Date.now() });
    
    // 测试原子消耗
    const result1 = await checkAndConsumePassiveReplyQuota({
      accountId: 'test',
      msgId: 'MSG_1',
      scope: 'c2c',
      log: { debug: () => {} },
    });
    
    assert.ok(result1.canReply, '第一次应该成功');
    assert.ok(typeof result1.rollback === 'function', '应该返回回滚函数');
    
    // 测试回滚
    result1.rollback();
    
    // 再次消耗应该仍然成功（因为回滚了）
    const result2 = await checkAndConsumePassiveReplyQuota({
      accountId: 'test',
      msgId: 'MSG_1',
      scope: 'c2c',
      log: { debug: () => {} },
    });
    
    assert.ok(result2.canReply, '回滚后应该可以再次消耗');
    
    clearQuotaCache();
  });

  // 测试 4: 反应式配额——超文档上限不阻断（平台实测不执行 4/5 次口径）
  await test('checkAndConsumePassiveReplyQuota 超文档上限仍放行（反应式）', async () => {
    const { checkAndConsumePassiveReplyQuota, clearQuotaCache, registerMsgIdWindow } = await import('../src/features/quota-manager.js');
    
    clearQuotaCache();
    registerMsgIdWindow({ accountId: 'test', msgId: 'MSG_2', scope: 'c2c', receivedAt: Date.now() });
    
    // 文档口径 C2C 4 次——前 4 次正常
    for (let i = 0; i < 4; i++) {
      const result = await checkAndConsumePassiveReplyQuota({
        accountId: 'test',
        msgId: 'MSG_2',
        scope: 'c2c',
        log: { debug: () => {} },
      });
      assert.ok(result.canReply, `第 ${i + 1} 次应该成功`);
    }
    
    // 第 5 次超文档上限仍放行（count 仅观测），且继续发号 seq
    const result5 = await checkAndConsumePassiveReplyQuota({
      accountId: 'test',
      msgId: 'MSG_2',
      scope: 'c2c',
      log: { debug: () => {} },
    });
    
    assert.ok(result5.canReply, '反应式：超文档上限不阻断（平台实测不执行）');
    assert.ok(result5.seq >= 5, '超限后仍要发新 msg_seq（40054005 唯一性）');
    
    clearQuotaCache();
  });

  // 测试 5: 消耗闭包的回滚机制（rollbackPassiveReplyQuota 已随反应式配额删除）
  await test('消耗闭包 rollback 正确回滚观测计数', async () => {
    const { checkAndConsumePassiveReplyQuota, clearQuotaCache, getQuotaStats, registerMsgIdWindow } = await import('../src/features/quota-manager.js');
    
    clearQuotaCache();
    registerMsgIdWindow({ accountId: 'test', msgId: 'MSG_3', scope: 'c2c', receivedAt: Date.now() });
    
    // 消耗配额（拿到回滚闭包）
    const reservation = await checkAndConsumePassiveReplyQuota({
      accountId: 'test',
      msgId: 'MSG_3',
      scope: 'c2c',
      log: { debug: () => {} },
    });
    
    const stats1 = getQuotaStats('test', 'c2c');
    assert.equal(stats1.totalUsage, 1, '消耗后配额应该为 1');
    
    // 回滚
    reservation.rollback();
    
    const stats2 = getQuotaStats('test', 'c2c');
    assert.equal(stats2.totalUsage, 0, '回滚后配额应该为 0');
    
    clearQuotaCache();
  });

  // 测试 6: 纯相对路径也必须经过本地文件白名单
  await test('媒体相对路径不能用中间目录穿越白名单', async () => {
    const { sendMedia } = await import('../src/outbound/media-send.js');
    // 以普通目录名开头，绕过旧版 isLocalFilePath；规范化后指向允许根之外的 Node 可执行文件。
    const traversal = `placeholder/../${path.relative(process.cwd(), process.execPath)}`;
    const result = await sendMedia({
      to: 'qqbot:c2c:test-user',
      source: traversal,
      accountId: 'missing-gateway',
    });

    assert.match(result.error ?? '', /不在允许的目录/);
  });

  // 测试 7: 文档公开的环境变量名必须可直接启动 default 账户
  await test('QQBOT_APPID / QQBOT_SECRET 环境变量兼容', async () => {
    const keys = ['QQBOT_APPID', 'QQBOT_SECRET'] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    try {
      process.env.QQBOT_APPID = ' documented-app-id ';
      process.env.QQBOT_SECRET = ' documented-secret ';

      const { listQQBotAccountIds, resolveQQBotAccount } = await import('../src/config.js');
      const cfg = {} as any;
      assert.deepEqual(listQQBotAccountIds(cfg), ['default']);
      const account = resolveQQBotAccount(cfg, 'default');
      assert.equal(account.appId, 'documented-app-id');
      assert.equal(account.clientSecret, 'documented-secret');
      assert.equal(account.secretSource, 'env');
    } finally {
      for (const key of keys) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  // ── 汇总 ──────────────────────────────────────────────────

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.error(`FAILED: ${failedTests.join(', ')}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
