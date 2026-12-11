/**
 * QQBot Message 适配器
 *
 * 由 SDK 原语 `createChannelMessageAdapterFromOutbound` 构造（issue #192）。
 *
 * 此前这里是手写的 `{ id, live, receive, outbound }`。但框架契约
 * `ChannelMessageAdapterShape` **没有 `outbound` 这个键**，
 * `createChatChannelPlugin` 也不会把 `base.message.outbound` 提升为
 * `base.outbound` ⇒ 落在 `message` 里的 `outbound` 是**死键**：core 只读
 * `message.send.*` 与 `message.durableFinal`，插件的出站实现对 core 不可见。
 *
 * 改用 SDK 原语后：
 * - `send.text` / `send.media` / `send.payload` 由 outbound 的
 *   `sendText` / `sendMedia` / `sendPayload` 桥接而来，**框架读得到**，
 *   receipt 归一化（issue #195）也回到框架手里；
 * - `durableFinal` 由 SDK 按 `capabilities` 生成，不再是手写形状；
 * - 出站实现本体仍挂在 `base.outbound`（`src/channel.ts`），本文件只做桥接。
 */

import type { OpenClawConfig } from 'openclaw/plugin-sdk';
import { createChannelMessageAdapterFromOutbound } from 'openclaw/plugin-sdk/channel-outbound';
import { qqbotChannelOutbound } from './outbound-adapter.js';

/**
 * live 能力声明（口径说明见各项注释）：
 * - draftPreview: false        —— QQ 无「草稿占位 + 原地改写」两阶段结构
 * - previewFinalization: false —— QQ 无预览稿转正文的 finalize 语义
 * - progressUpdates: true      —— 进度卡片逐条下发
 * - nativeStreaming: true      —— QQ 私聊原生 stream_messages（**仅 C2C**）
 * - quietFinalization: false   —— 无「静默收尾」诉求
 *
 * ⚠️ `nativeStreaming` 是**通道级**声明，而 QQ 流式**只对 C2C 开放**
 * （SDK `openStream` 对非 c2c 目标直接 throw）。群聊实际走进度卡片
 * （`src/outbound/progress-card-publisher.ts`）。声明本身不区分 scope，
 * 真正的 scope 判断由插件内 `StreamingController` 把关——框架消费该标记时
 * 若不按 scope 区分，本声明仅作提示性元数据，不改变实际行为。
 */
export const qqbotMessageLiveAdapter = {
  capabilities: {
    /**
     * 保持 false（**不是漏声明**）：该能力在框架语义下是「先发一条可编辑的
     * 草稿消息占位」（Telegram 的 edit-preview 模型）。QQ 私聊原生流式是
     * `openStream → update(前缀增长) → complete` 的**单消息流式**，且平台
     * 约束「已下发文本的前缀不可变更」，没有「草稿占位 + 原地改写为终稿」的
     * 两阶段结构，故不适用。
     */
    draftPreview: false,
    /** QQ 无「预览稿转正文」的 finalize 语义。 */
    previewFinalization: false,
    /** 进度卡片：逐条下发，不原地刷新。 */
    progressUpdates: true,
    /** QQ 私聊原生流式（`stream_messages`），仅 C2C 有效。 */
    nativeStreaming: true,
    /** 无静默收尾诉求。 */
    quietFinalization: false,
  },
  finalizer: {
    capabilities: {
      finalEdit: false,
      normalFallback: true,
      previewReceipt: false,
      retainOnAmbiguousFailure: true,
    },
  },
};

/**
 * 入站确认策略。
 *
 * `after_agent_dispatch` —— 收到消息后等 agent 派发完再确认（默认）。
 * `after_receive_record` —— 收到即确认（记录入站后不等派发）。
 */
export const qqbotMessageReceiveAdapter = {
  defaultAckPolicy: 'after_agent_dispatch' as const,
  supportedAckPolicies: ['after_receive_record', 'after_agent_dispatch'] as const,
};

/**
 * QQBot Message Adapter
 *
 * 出站实现本体在 `qqbotChannelOutbound`（同时挂在 `base.outbound`）；
 * 这里只做「outbound → message 契约」的桥接，让 core 读得到 `send.*`
 * 与 `durableFinal`。
 */
export const qqbotMessageAdapter = createChannelMessageAdapterFromOutbound<OpenClawConfig>({
  id: 'qqbot',
  outbound: qqbotChannelOutbound,
  live: qqbotMessageLiveAdapter,
  receive: qqbotMessageReceiveAdapter,
});
