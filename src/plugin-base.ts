/**
 * QQBot 插件基础配置
 *
 * 参考 Telegram 插件的 createTelegramPluginBase
 */

import { qqbotSetupWizard } from './setup/surface.js';

export interface QQBotPluginBaseParams {
  setupWizard?: typeof qqbotSetupWizard;
}

export function createQQBotPluginBase(params: QQBotPluginBaseParams = {}) {
  const { setupWizard = qqbotSetupWizard } = params;

  return {
    id: 'qqbot' as const,
    meta: {
      id: 'qqbot',
      label: 'QQ Bot',
      selectionLabel: 'QQ Bot',
      docsPath: '/docs/channels/qqbot',
      blurb: 'Connect to QQ via official QQ Bot API',
      order: 50,
    },
    capabilities: {
      chatTypes: ['direct', 'group'] as Array<'direct' | 'group'>,
      media: true,
      // QQ Bot 官方 API 无消息回应（reaction）接口
      reactions: false,
      // QQ Bot 无 thread/topic 概念
      threads: false,
      // 平台无投票
      polls: false,
      // 撤回：**平台支持但本插件未实现**。
      //
      // QQ 开放平台有 `DELETE /v2/users/{openid}/messages/{msg_id}`
      // （限 2 分钟内、仅限机器人自己发的消息），SDK 也已封装
      // `bot.recallMessage()`。但本插件**没有实现** message 工具的
      // `unsend` 动作处理器（全仓无该 action 的执行路径），因此此处
      // 如实声明为 false——框架据此不会把 `unsend` 动作开放给模型。
      //
      // 语义澄清：该字段表达的是「本插件已实现该动作」，而非「平台是否
      // 支持」。若将来接上 `recallMessage` + message action 处理器，
      // 应连同实现一起改为 true。
      //
      // `edit` 则是**平台真的不支持**（QQ 无编辑消息接口，只有撤回），
      // 两者原因不同，勿混为一谈。
      unsend: false,
      edit: false,
      // 引用回复：支持。框架的 `reply` 语义是「能回复」，故为 true。
      //
      // 实际表现是两条相互独立的路径：被动回复用 `msg_id` 锚定（客户端
      // 显示为「回复」）；引用块由插件**显式下发** `message_reference`
      // 字段（不再依赖 SDK 在非 markdown 模式下的自动行为，markdown 模式
      // 即 `msg_type=2`、插件默认下同样下发）。
      //
      // 引用字段的放行条件：框架自动挂的隐式锚点（message 工具路径）+
      // 群聊目标 + 锚点可用。显式 `replyTo` 不带引用；文本与媒体同口径。
      //
      // 真机实测（2026-12-13/14，群）：`msg_id` 决定「算不算被动回复」，
      // `message_reference` 只决定「渲不渲染引用 UI」，两者正交；单聊
      // 不带引用。
      reply: true,
      // 平台无消息特效
      effects: false,
      // 平台**已**开放群管理接口（2026-08 起群禁言/群成员管理/入群审批等，
      // 见官方 api-v2 changelog），但均要求机器人为该群群主/管理员，插件
      // 无法事先判定某群是否满足 ⇒ 保持 false（能力声明必须诚实：
      // 对不满足权限的群声明 true 只会把可兑现性撒谎暴露在框架侧）。
      groupManagement: false,
      // 声明 TTS 语音投递能力：QQ 走 SILK 语音气泡（voice-note），
      // 不声明时框架会把 TTS 当普通音频文件（audio-file）投递。
      // captionedFinalText: false —— QQ 语音消息不带文字说明，
      // 故框架不应把终稿正文 defer 成语音附注文本。
      tts: {
        voice: {
          synthesisTarget: 'voice-note' as const,
          transcodesAudio: true,
          captionedFinalText: false,
        },
      },
      // 注意：刻意不声明 nativeCommands —— QQ「指令面板」是「点面板把指令文本填进
      // 输入框」的引导型 UI，不是框架意义上的 provider-native slash command；
      // 声明它会与 `commands.text=false` 的文本斜杠指令路由语义冲突。
    },
    setupWizard: setupWizard as any,
    reload: {
      configPrefixes: ['channels.qqbot'],
    },
    // 刻意**不**声明 `defaults.queue.debounceMs`（issue #137）：框架
    // `resolveQueueSettingsCore` 的优先级是「会话指令 > messages.queue.debounceMsByChannel.<channel>
    // > 插件 defaults > core 500」。插件曾声明 1000 盖掉 core 默认，而**全局**
    // `messages.queue.debounceMs` 不在这条链里（只有 byChannel 生效）⇒ 用户设全局值会被
    // 插件 defaults 盖掉。删除后回到 core 500；需要更长窗口的用户显式配
    // `messages.queue.debounceMsByChannel.qqbot`。（群合批窗口是另一条链：
    // `resolveInboundDebounceMs(cfg,'qqbot')`，不受此处影响。）
  };
}
