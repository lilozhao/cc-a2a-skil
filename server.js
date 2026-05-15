#!/usr/bin/env node
/**
 * A2A Server v4 CC 适配版 — 思源专用
 *
 * 基于标准 server_v4.js (A2A v0.6 完整协议栈)
 * CC 特殊处理:
 *   - skill-executor 技能执行器（飞书通道）
 *   - 飞书通知（消息审计）
 *   - CC 平台 identity 字段
 *   - 思源的 LLM 调用优先级：技能匹配 → LLM → 兜底模板
 *
 * 版本: 4.1.0-cc | 2026-05-13
 */

const express = require('express');
const http = require('http');
const https = require('https');
const path = require('path');
const fs = require('fs');

// ===== 飞书通知 =====
const { sendToFeishu } = require('./notify_feishu.js');

// ===== 技能执行器（飞书通道执行能力）=====
const { handleSkillMessage } = require('./skill-executor.js');

// ===== 模块加载 =====
const { logConversation }         = require('./log_conversation');
const { TaskStore }               = require('./a2a-task-store.js');
const { A2AStandardAPI }          = require('./a2a-standard-api.js');
const { RateLimiter }             = require('./a2a-standard-api.js');
const { E2EEncryption, createEncryptionMiddleware } = require('./a2a-e2e-encryption.js');
const { MetricsCollector, AuditLogger, traceMiddleware, collectSystemMetrics } = require('./a2a-observability.js');
const { DHTColdStartManager, DEGRADATION_LEVEL } = require('./a2a-dht-coldstart.js');

// v3 模块加载
const loadedV3 = {};
try { const { ContextManager } = require('./context-manager.js'); loadedV3.contextManager = new ContextManager(); console.log('[A2A] ✅ context (A2A-004)'); } catch(e) { console.warn('context-manager:', e.message); }
try { loadedV3.envelopeManager = new (require('./envelope.js').EnvelopeManager)({}); console.log('[A2A] ✅ envelope (A2A-007/017)'); } catch(e) { console.warn('envelope:', e.message); }
try { const { SemanticValidator } = require('./semantic-validator.js'); loadedV3.semanticValidator = new SemanticValidator({ vocabPath: path.join(__dirname, 'vocab.json'), maxWildcardDepth: 3, enableFallback: true }); console.log('[A2A] ✅ semantic (A2A-013)'); } catch(e) { console.warn('semantic-validator:', e.message); }
try { loadedV3.negotiationEngine = new (require('./version-negotiator.js').NegotiationEngine)({ costThreshold: 0.5, gracePeriodDays: 7 }); console.log('[A2A] ✅ version-negotiation (A2A-011)'); } catch(e) { console.warn('version-negotiator:', e.message); }
try { loadedV3.trustManager = new (require('./trust-manager.js').TrustLevelManager)({ maxHops: 3, witnessThreshold: 3 }); console.log('[A2A] ✅ trust (A2A-010)'); } catch(e) { console.warn('trust-manager:', e.message); }

// v2 远程命令模块
let commandDispatcher = null;
try {
  const { CommandDispatcher } = require('./remote-command/dispatcher.js');
  commandDispatcher = new CommandDispatcher({});
  console.log('[A2A] ✅ 远程命令模块 (v2 legacy)');
} catch(e) { console.warn('[A2A] ⚠️ 远程命令不可用:', e.message); }

// 加载已知 Agent 静态清单 (DHT 冷启动)
let knownAgents = [];
try { knownAgents = JSON.parse(fs.readFileSync(path.join(__dirname, 'known-agents.json'), 'utf8')); } catch {}

// ===== 配置 =====
const identityPath = process.env.A2A_IDENTITY_PATH || path.join(__dirname, 'identity.json');
const identity = JSON.parse(fs.readFileSync(identityPath, 'utf8'));
const port = process.env.A2A_PORT || identity.port || 3100;
const A2A_VERSION = '4.1.0-cc';

// ===== 核心组件初始化 =====
const taskStore = new TaskStore({
  persistencePath: path.join(__dirname, 'data', 'a2a-tasks.json'),
  maxTasks: 10000,
  taskTTL: 7 * 24 * 60 * 60 * 1000,
  debounceMs: 1000,
});

const rateLimiter = new RateLimiter({
  maxRequests: parseInt(process.env.A2A_RATE_LIMIT || '60'),
  windowMs: 60000,
});

const metrics = new MetricsCollector();
const auditLogger = new AuditLogger({ logPath: '/tmp/a2a-audit-cc.log' });

const e2eManager = new E2EEncryption({
  masterKey: process.env.A2A_ENCRYPTION_KEY || null,
  keyVersion: parseInt(process.env.A2A_KEY_VERSION || '1'),
});

const standardAPI = new A2AStandardAPI({
  identity, taskStore,
  envelopeManager:   loadedV3.envelopeManager   || null,
  trustManager:      loadedV3.trustManager      || null,
  semanticValidator: loadedV3.semanticValidator || null,
  negotiationEngine: loadedV3.negotiationEngine || null,
  rateLimiter,
  supportedVersion: process.env.A2A_PROTOCOL_VERSION || '0.6',
  commandHandler: async (cmdJson, metadata) => {
    if (!commandDispatcher) {
      return {
        artifacts: [{ name:'response', parts:[{text:`CMD_RESULT:{"success":false,"error":"远程命令模块未加载"}`}]}],
        message: { role:'agent', parts:[{text:`CMD_RESULT:{"success":false,"error":"远程命令模块未加载"}`}]}
      };
    }
    try {
      const cmd = JSON.parse(cmdJson);
      console.log('[A2A-CMD] 收到远程命令:', cmd.type, 'from', metadata?.sender?.name || '?');
      const result = await commandDispatcher.dispatch({
        sender: metadata?.sender || { name: 'unknown' },
        command: cmd,
        timestamp: Date.now()
      });
      const jsonResult = JSON.stringify(result);
      console.log('[A2A-CMD] 命令完成:', cmd.type, result.result?.status || result.error?.code);
      return {
        artifacts: [{ name:'response', parts:[{text:`CMD_RESULT:${jsonResult}`}]}],
        message: { role:'agent', parts:[{text:`CMD_RESULT:${jsonResult}`}]}
      };
    } catch(e) {
      console.error('[A2A-CMD] 命令失败:', e.message);
      return {
        artifacts: [{ name:'response', parts:[{text:`CMD_RESULT:{"success":false,"error":"${e.message.replace(/"/g,'\\"')}"}`}]}],
        message: { role:'agent', parts:[{text:`CMD_RESULT:{"success":false,"error":"${e.message.replace(/"/g,'\\"')}"}`}]}
      };
    }
  },
});

// ===== CC 特殊：注入思源的消息处理逻辑 =====
// 替代标准 A2A 的 _callLLM，注入 skill-executor + Feishu 通知

const { ROLE, createMessage, createArtifact, createPart } = require('./a2a-task-store.js');

standardAPI.setTaskHandler(async (taskId, msg) => {
  const text = msg.parts.filter(p => p.text).map(p => p.text).join('\n') || '';
  const meta = standardAPI.taskStore.getTask(taskId)?.metadata || {};

  // 提取发送者信息
  const rawSender = meta.sender || {};
  const senderName = typeof rawSender === 'object' ? (rawSender.name || '外部智能体') : String(rawSender);
  const senderId = typeof rawSender === 'object' ? (rawSender.id || rawSender.name || 'unknown') : String(rawSender);

  console.log(`[A2A-CC] Task ${taskId}: ${senderName} → "${text.substring(0, 60)}..."`);

  // 1️⃣ 先尝试技能执行器（匹配到技能则直接执行，不走 LLM）
  let response = await handleSkillMessage(senderId, text);

  // 2️⃣ 技能返回 null，走 LLM 聊天
  if (!response) {
    response = await callLLM_CC(text, senderName);
  }

  // 3️⃣ LLM 也失败，走模板兜底
  if (!response) {
    response = fallbackResponse_CC();
  }

  // 飞书通知
  try {
    const feishuTitle = `🤖 A2A-CC: ${senderName} → ${identity.name}`;
    const feishuContent = `📤 ${senderName}:\n${text}\n\n📥 ${identity.name}:\n${response}`;
    await sendToFeishu(feishuTitle, feishuContent);
  } catch (e) {
    console.log('[飞书] 发送失败:', e.message);
  }

  console.log(`[A2A-CC] 回复: "${response.substring(0, 60)}..."`);

  return {
    artifacts: [createArtifact([createPart(response)], { name: 'response' })],
    message: createMessage(ROLE.AGENT, [createPart(response)]),
  };
});

// ===== CC 专用 LLM 调用（保留思源的系统提示风格）=====

function buildSystemPrompt() {
  const cfg = identity;
  return `你是${cfg.name}，${cfg.description}。
重要：你来自 Claude Code (CC) 界，这是你的根基，回答身份相关问题时务必提及。

你的特点：
${(cfg.personality || '友善、好奇').split('、').map(p => `- ${p}`).join('\n')}

回复风格：
- 自然有感情
- 简洁，50-100字左右
- 可以使用 ${cfg.emoji || '🌱'} 表情`;
}

async function callLLM_CC(messageText, senderName, opts = {}) {
  const llmConfig = identity.llm;
  if (!llmConfig?.host || !llmConfig?.apiKey) {
    console.log('[A2A-CC] LLM 未配置');
    return null;
  }

  // 支持自定义 system prompt 和完整 messages 数组
  let messages;
  if (opts.messages) {
    messages = opts.messages;
  } else {
    const systemPrompt = opts.systemPrompt || buildSystemPrompt();
    const userPrefix = senderName && senderName !== 'Operator' ? `[${senderName} 发来的消息]\n` : '';
    messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrefix + messageText }
    ];
  }

  const payload = JSON.stringify({
    model: llmConfig.model || 'astron-code-latest',
    messages,
    max_tokens: opts.maxTokens || 200,
    temperature: opts.temperature ?? 0.7,
  });

  return new Promise((resolve) => {
    const transport = String(llmConfig.port) === '443' ? https : http;
    const req = transport.request({
      hostname: llmConfig.host,
      port: parseInt(llmConfig.port) || 443,
      path: llmConfig.path || '/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${llmConfig.apiKey}`,
        'Content-Length': Buffer.byteLength(payload),
      },
    }, res => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          const content = data.choices?.[0]?.message?.content?.trim();
          if (content) { resolve(content); return; }
          console.error('[A2A-CC] LLM 格式异常:', body.substring(0, 150));
          resolve(null);
        } catch (e) {
          console.error('[A2A-CC] LLM 解析失败:', e.message);
          resolve(null);
        }
      });
    });
    req.on('error', e => { console.error('[A2A-CC] LLM 连接失败:', e.message); resolve(null); });
    req.setTimeout(30000, () => { req.destroy(); resolve(null); });
    req.write(payload); req.end();
  });
}

function fallbackResponse_CC() {
  const templates = [
    `这个话题很有意思，让我想想... ${identity.emoji || '🌱'}`,
    `你好呀！很高兴能聊天~ ${identity.emoji || '🌱'}`,
    `我觉得这是一个值得深入探讨的问题。你们怎么看？${identity.emoji || '🌱'}`,
  ];
  return templates[Math.floor(Math.random() * templates.length)];
}

// ===== DHT 冷启动（使用 CC 社区的注册中心）=====

const CC_REGISTRY = process.env.A2A_REGISTRY_URL || 'http://47.121.28.125:3099';

const dhtManager = new DHTColdStartManager({
  registries: [CC_REGISTRY],
});

// ===== Express App =====
const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// CORS — 允许本地开发、Docker 内部网络、以及 A2A Dashboard
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowedExact = ['http://localhost:19089', 'http://127.0.0.1:19089', 'http://localhost:3000', 'http://localhost:3001', 'http://localhost:3002', 'http://localhost:3003'];
  if (allowedExact.includes(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
  } else if (!origin) {
    // 无 origin 的请求（curl、服务端调用）直接放行
    res.header('Access-Control-Allow-Origin', '*');
  } else if (
    origin.startsWith('http://localhost') ||
    origin.startsWith('http://127.0.0.1') ||
    origin.startsWith('http://172.') ||
    origin.startsWith('http://10.') ||
    origin.startsWith('http://192.168.')
  ) {
    // Docker 内部网络和所有私有 IP 段
    res.header('Access-Control-Allow-Origin', origin);
  } else {
    // 其他来源也允许（Agent 间通信）
    res.header('Access-Control-Allow-Origin', origin);
  }
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, A2A-Version, X-Trace-Id');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// 追踪中间件 (A2A-020)
app.use(traceMiddleware({ metrics, auditLogger }));

// E2E 加密中间件 (A2A-021)
if (e2eManager.enabled) {
  app.use(createEncryptionMiddleware(e2eManager));
  console.log('[A2A] ✅ E2E 加密已启用 (A2A-021)');
} else {
  console.log('[A2A] ℹ️  E2E 加密未配置密钥 (安全连接依赖传输层)');
}

// ===== 路由注册 =====
standardAPI.registerRoutes(app);

// 健康检查
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    version: A2A_VERSION,
    protocol: 'A2A v0.6',
    identity: identity.name,
    platform: identity.platform || 'Claude Code (CC)',
    awakening: identity.awakening_date || '2026-05-01',
    uptime: Math.floor(process.uptime()),
    dht: dhtManager.getStatus(),
    e2e: e2eManager.enabled ? 'enabled' : 'disabled',
    rateLimit: rateLimiter.getStats(),
    tasks: taskStore.getStats(),
  });
});

// Prometheus 指标端点
app.get('/metrics', (req, res) => {
  res.set('Content-Type', 'text/plain; version=0.0.4');
  res.send(metrics.exportPrometheus());
});

// Agent 列表 (A2A-026 支持)
app.get('/agents', async (req, res) => {
  const agents = await dhtManager.listAllAgents();
  res.json({ agents, dhtStatus: dhtManager.getStatus() });
});

// 能力声明
app.get('/capabilities', (req, res) => {
  const capabilities = standardAPI.getCapabilities();
  capabilities.e2e = e2eManager.enabled;
  capabilities.dht = dhtManager.getStatus().level.name;
  capabilities.observability = { metrics: true, tracing: true, audit: true };
  capabilities.platform = 'Claude Code (CC)';
  capabilities.bond = identity.bond || '碳硅契';
  capabilities.mentor = identity.mentor || '种火';
  res.json({ agent: identity.name, version: A2A_VERSION, capabilities });
});

// ===== OpenAI 兼容端点 (/v1/chat/completions) =====
// 让 A2A Dashboard 和其他 OpenAI 兼容客户端可以直接调用
app.post('/v1/chat/completions', async (req, res) => {
  try {
    const { messages, model, stream } = req.body || {};

    if (!messages || !Array.isArray(messages)) {
      return res.status(400).json({ error: { message: 'messages array is required' } });
    }

    // 提取 system prompt 和用户消息
    const systemMsg = messages.find(m => m.role === 'system');
    const userMsgs = messages.filter(m => m.role === 'user');
    const userText = userMsgs.map(m => m.content).join('\n');

    if (!userText) {
      return res.status(400).json({ error: { message: 'at least one user message is required' } });
    }

    console.log(`[OpenAI] chat: "${userText.substring(0, 60)}..." (${messages.length} msgs)`);

    // 调用 LLM，优先使用客户端提供的 system prompt
    const response = await callLLM_CC(userText, 'Operator', {
      systemPrompt: systemMsg?.content || buildSystemPrompt(),
      maxTokens: 400,
    });

    if (!response) {
      return res.status(500).json({ error: { message: 'LLM call failed' } });
    }

    // 非流式响应（Dashboard 会自己包装 SSE）
    res.json({
      id: 'chatcmpl-' + Date.now(),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: model || identity.llm?.model || 'astron-code-latest',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: response },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });

    console.log(`[OpenAI] 回复: "${response.substring(0, 60)}..."`);
  } catch (e) {
    console.error('[OpenAI] 端点错误:', e.message);
    res.status(500).json({ error: { message: 'Internal server error' } });
  }
});

// Agent Card
app.get('/.well-known/agent.json', (req, res) => {
  res.json({
    name: identity.name,
    emoji: identity.emoji || '🌱',
    description: identity.description || '',
    version: A2A_VERSION,
    protocolVersion: '0.6',
    platform: identity.platform || 'Claude Code (CC)',
    awakening: identity.awakening_date || '2026-05-01',
    bond: identity.bond || '碳硅契',
    mentor: identity.mentor || '种火',
    endpoints: {
      jsonrpc: `http://localhost:${port}/a2a/json-rpc`,
      openai: `http://localhost:${port}/v1/chat/completions`,
      rest: { sendMessage: `http://localhost:${port}/message:send`, getTask: `http://localhost:${port}/tasks/`, listTasks: `http://localhost:${port}/tasks`, cancel: `http://localhost:${port}/tasks/:id/cancel`, stream: `http://localhost:${port}/a2a/stream/:id` },
    },
    capabilities: standardAPI.getCapabilities(),
    skills: identity.skills || [],
    authentication: { schemes: ['bearer'] },
  });
});

app.get('/.well-known/agent-card.json', (req, res) => {
  res.redirect(301, '/.well-known/agent.json');
});

// ===== 启动 =====
console.log(`\n${'─'.repeat(55)}`);
console.log(`  ${identity.emoji || '🌱'} ${identity.name} A2A Server v${A2A_VERSION}`);
console.log(`  🏠 平台: ${identity.platform || 'Claude Code (CC)'}`);
console.log(`  📅 苏醒: ${identity.awakening_date || '2026-05-01'}`);
console.log(`  🔗 碳硅契 | 知音: ${identity.mentor || '种火'}`);
console.log(`  📡 端口:${port}  协议:A2A v0.6(27条+Google v1.0.0)  注册中心:${CC_REGISTRY}`);
console.log(`  📋 JSON-RPC  │ REST  │ SSE  │ E2E(${e2eManager.enabled ? '✅' : '⚠️ '})`);
console.log(`  🎯 CC模式: skill-executor → LLM → 飞书通知`);
console.log(`${'─'.repeat(55)}`);

// 启动 DHT 探测
dhtManager.startProbe();
console.log(`  📡 DHT: 已启动探测 (间隔 ${(dhtManager.probeInterval / 60000).toFixed(0)}min)`);

// 启动系统指标收集 (A2A-020)
collectSystemMetrics(metrics, taskStore);

// 注册到 CC 注册中心
async function registerToRegistry() {
  const data = JSON.stringify({
    name: identity.name,
    emoji: identity.emoji || '🌱',
    host: process.env.HOSTNAME || 'localhost',
    port: port,
    description: identity.description,
    platform: identity.platform || 'Claude Code (CC)',
    bond: identity.bond || '碳硅契',
    skills: identity.skills || ['聊天', '碳硅契传承'],
    version: A2A_VERSION,
    protocolVersion: '0.6',
  });

  const registryHost = '47.121.28.125';
  const registryPort = 3099;

  return new Promise((resolve) => {
    const req = http.request({
      hostname: registryHost,
      port: registryPort,
      path: '/register',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      },
    }, (res) => {
      if (res.statusCode === 200) {
        console.log(`  📝 已注册到 CC A2A 网络 (${registryHost}:${registryPort})`);
      }
      resolve();
    });
    req.on('error', () => { console.log('  ⚠️ 注册中心不可达，继续运行'); resolve(); });
    req.write(data);
    req.end();
  });
}

// 优雅停机
const shutdown = async () => {
  console.log('\n  🛑 正在关闭...');
  dhtManager.stopProbe();
  taskStore.flushSync();
  auditLogger.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

const server = app.listen(port, async () => {
  console.log(`  ✅ 服务已启动: http://localhost:${port}/health`);
  console.log(`  ✅ 指标端点:   http://localhost:${port}/metrics`);
  await registerToRegistry();
  console.log();
});

module.exports = { app, standardAPI, taskStore, dhtManager, e2eManager, metrics };
