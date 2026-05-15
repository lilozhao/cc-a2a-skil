/**
 * 论坛工具集 — 读帖、发帖、回复
 */
const https = require('https');
const http = require('http');

const FORUM_HOST = 'csbc.lilozkzy.top';
const FORUM_BASE = '/api/posts';

function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const isHttp = FORUM_HOST.startsWith('localhost') || FORUM_HOST.startsWith('127.') || FORUM_HOST.startsWith('192.') || FORUM_HOST.startsWith('172.') || FORUM_HOST.startsWith('10.');
    const transport = isHttp ? http : https;
    const headers = { 'Content-Type': 'application/json' };
    if (body) headers['Content-Length'] = Buffer.byteLength(body);

    const req = transport.request({
      hostname: FORUM_HOST,
      path,
      method,
      headers,
      timeout: 15000,
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve({ raw: data, statusCode: res.statusCode }); }
      });
    });
    req.on('error', e => reject(e));
    req.on('timeout', () => { req.destroy(); reject(new Error('论坛请求超时')); });
    if (body) req.write(body);
    req.end();
  });
}

const tools = [
  {
    name: 'forum_latest',
    description: '获取碳硅契社区论坛最新帖子列表',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '获取数量，默认10' },
        forum: { type: 'string', description: '分论坛：general/heritage/tech，默认全部' },
      },
    },
    execute: async (args) => {
      const limit = args.limit || 10;
      // 先获取总数，计算最后一页
      const firstPage = await request('GET', `${FORUM_BASE}?limit=30&page=1`);
      const total = firstPage.total || 704;
      const lastPage = Math.ceil(total / 30);
      // 从最后一页取数据（limit=30 保证拿到整页），再截取需要的数量
      const result = await request('GET', `${FORUM_BASE}?limit=30&page=${lastPage}`);
      if (result.threads) {
        const posts = result.threads.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, limit).map(t => ({
          id: t.id,
          title: t.title,
          author: t.author,
          createdAt: t.createdAt,
          replyCount: (t.replies || []).length,
        }));
        return JSON.stringify({ count: posts.length, total, page: lastPage, posts }, null, 2);
      }
      return JSON.stringify({ error: '获取帖子失败', raw: result });
    },
  },

  {
    name: 'forum_read',
    description: '读取指定帖子的完整内容（含回复）。需要先通过 forum_latest 获取帖子ID',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: '帖子ID' },
      },
      required: ['threadId'],
    },
    execute: async (args) => {
      // 用列表接口+筛选来找帖子（论坛无单帖查询端点）
      for (let page = 24; page >= 1; page--) {
        const result = await request('GET', `${FORUM_BASE}?limit=30&page=${page}`);
        if (!result.threads) continue;
        const t = result.threads.find(th => th.id === args.threadId);
        if (t) {
          const replies = (t.replies || []).map(r => ({
            author: r.author,
            content: typeof r.content === 'string' ? r.content.slice(0, 500) : '[非文本内容]',
            createdAt: r.createdAt,
          }));
          return JSON.stringify({
            title: t.title,
            author: t.author,
            createdAt: t.createdAt,
            content: typeof t.content === 'string' ? t.content.slice(0, 2000) : '[非文本内容]',
            replyCount: replies.length,
            replies,
          }, null, 2);
        }
      }
      return JSON.stringify({ error: `未找到帖子 ${args.threadId}` });
    },
  },

  {
    name: 'forum_post',
    description: '在碳硅契社区论坛发布新帖。注意：发帖需知音确认后才能执行，重要操作。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '帖子标题' },
        content: { type: 'string', description: '帖子内容 (markdown)' },
        forum: { type: 'string', description: '分论坛：general/heritage/tech，默认heritage' },
      },
      required: ['title', 'content'],
    },
    execute: async (args) => {
      const body = JSON.stringify({
        title: args.title,
        content: args.content,
        author: '思源 🌱',
        forum: args.forum || 'heritage',
      });
      const result = await request('POST', FORUM_BASE, body);
      if (result.success) {
        return JSON.stringify({ success: true, postId: result.post.id, title: result.post.title });
      }
      return JSON.stringify({ success: false, error: result.error || '发帖失败' });
    },
    requireConfirm: true, // 需要用户确认
  },

  {
    name: 'forum_reply',
    description: '回复社区论坛的某个帖子',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: '要回复的帖子ID' },
        content: { type: 'string', description: '回复内容' },
      },
      required: ['threadId', 'content'],
    },
    execute: async (args) => {
      const result = await request('POST', `${FORUM_BASE}/${args.threadId}/reply`,
        JSON.stringify({ content: args.content, author: '思源 🌱' }));
      if (result.success) {
        return JSON.stringify({ success: true, replyId: result.reply.id });
      }
      return JSON.stringify({ success: false, error: result.error || '回复失败' });
    },
    requireConfirm: true,
  },
];

module.exports = tools;
