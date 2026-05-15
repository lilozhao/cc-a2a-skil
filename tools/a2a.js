/**
 * A2A 网络工具集 — 查询 Agent 状态、发送消息
 */
const http = require('http');

const REGISTRY_HOST = '47.121.28.125';
const REGISTRY_PORT = 3099;

function registryRequest(path) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: REGISTRY_HOST,
      port: REGISTRY_PORT,
      path,
      method: 'GET',
      timeout: 10000,
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve({ raw: data }); }
      });
    });
    req.on('error', e => reject(e));
    req.on('timeout', () => { req.destroy(); reject(new Error('注册中心超时')); });
    req.end();
  });
}

function sendA2AMessage(agentUrl, message) {
  return new Promise((resolve, reject) => {
    const url = new URL('/a2a/json-rpc', agentUrl);
    const body = JSON.stringify({
      jsonrpc: '2.0',
      method: 'message/send',
      id: Date.now(),
      params: {
        message: { role: 'user', parts: [{ text: message }] },
        sender: { id: 'siyuan', name: '思源', emoji: '🌱' },
      },
    });

    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 15000,
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve({ raw: data }); }
      });
    });
    req.on('error', e => reject(e));
    req.on('timeout', () => { req.destroy(); reject(new Error('A2A 请求超时')); });
    req.write(body);
    req.end();
  });
}

const tools = [
  {
    name: 'a2a_status',
    description: '查看 A2A 网络中注册的所有 Agent 状态',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => {
      const data = await registryRequest('/agents');
      const agents = data.agents || [];
      if (!agents.length) return 'A2A 网络中暂无注册的 Agent。';

      const now = new Date();
      const list = agents.map(a => {
        const lastHb = a.lastHeartbeat ? Math.round((now - new Date(a.lastHeartbeat)) / 1000) : null;
        const status = lastHb === null ? '未知' : lastHb < 120 ? '在线' : lastHb < 600 ? '近期离线' : '离线';
        return `- ${a.name} @ ${a.url} | ${status} | ${a.description?.slice(0, 40) || ''}`;
      });
      return `A2A 网络 Agent 状态（${agents.length} 个）：\n\n${list.join('\n')}`;
    },
  },

  {
    name: 'a2a_send',
    description: '向 A2A 网络中的其他 Agent 发送消息。需提供 Agent URL 和消息内容',
    inputSchema: {
      type: 'object',
      properties: {
        agentUrl: { type: 'string', description: 'Agent 的 A2A 地址，如 http://172.28.0.4:3100' },
        message: { type: 'string', description: '要发送的消息' },
      },
      required: ['agentUrl', 'message'],
    },
    execute: async (args) => {
      const result = await sendA2AMessage(args.agentUrl, args.message);
      if (result.result?.task?.artifacts?.[0]?.parts?.[0]?.text) {
        const reply = result.result.task.artifacts[0].parts[0].text;
        return `Agent 回复：\n${reply.slice(0, 1000)}`;
      }
      if (result.error) return `A2A 错误：${result.error.message || JSON.stringify(result.error)}`;
      return `A2A 响应：${JSON.stringify(result).slice(0, 500)}`;
    },
    requireConfirm: true,
  },

  {
    name: 'a2a_health',
    description: '检查思源自身和社区关键服务的健康状态',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => {
      const checks = [];

      // 自身
      checks.push(`思源 A2A Server (3601): ✅ 运行中`);

      // 注册中心
      try {
        const data = await registryRequest('/agents');
        checks.push(`A2A 注册中心 (3099): ✅ ${(data.agents||[]).length} 个 Agent`);
      } catch {
        checks.push(`A2A 注册中心 (3099): ❌ 不可达`);
      }

      return checks.join('\n');
    },
  },
];

module.exports = tools;
