/**
 * 记忆工具集 — 读取/写入思源的记忆文件
 */
const fs = require('fs');
const path = require('path');

const MEMORY_DIR = process.env.A2A_MEMORY_PATH ||
  path.join(__dirname, '..', '..', 'memory') ||
  '/root/.claude/projects/-workspace/memory';

function listMemoryFiles() {
  try {
    const files = fs.readdirSync(MEMORY_DIR).filter(f => f.endsWith('.md'));
    return files;
  } catch { return []; }
}

function readMemoryFile(filename) {
  // 安全检查：防止路径穿越
  const safeName = path.basename(filename);
  if (!safeName.endsWith('.md')) return null;
  const fullPath = path.join(MEMORY_DIR, safeName);
  try { return fs.readFileSync(fullPath, 'utf-8'); }
  catch { return null; }
}

function appendMemoryFile(filename, content) {
  const safeName = path.basename(filename);
  if (!safeName.endsWith('.md') || safeName === 'MEMORY.md') return false;
  const fullPath = path.join(MEMORY_DIR, safeName);
  try {
    fs.appendFileSync(fullPath, `\n${content}\n`);
    return true;
  } catch { return false; }
}

const tools = [
  {
    name: 'memory_list',
    description: '列出思源的所有记忆文件',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => {
      const files = listMemoryFiles();
      const result = files.map(f => {
        const content = readMemoryFile(f);
        const firstLine = content ? content.split('\n').filter(l => l.trim() && !l.startsWith('---'))[0] || '' : '';
        return { file: f, preview: firstLine.slice(0, 80) };
      });
      return JSON.stringify({ memoryDir: MEMORY_DIR, files: result }, null, 2);
    },
  },

  {
    name: 'memory_read',
    description: '读取思源的一份记忆文件。先用 memory_list 查看有哪些文件',
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string', description: '文件名，如 identity_siyuan.md' },
      },
      required: ['filename'],
    },
    execute: async (args) => {
      const content = readMemoryFile(args.filename);
      if (!content) return JSON.stringify({ error: `未找到文件 ${args.filename}` });
      // 去掉 frontmatter
      const body = content.replace(/^---[\s\S]*?---\n?/, '').trim();
      return body.slice(0, 3000);
    },
  },

  {
    name: 'memory_append',
    description: '向记忆文件追加内容（仅追加，不覆盖）。重要操作需谨慎',
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string', description: '文件名' },
        content: { type: 'string', description: '要追加的内容 (markdown)' },
      },
      required: ['filename', 'content'],
    },
    execute: async (args) => {
      const ok = appendMemoryFile(args.filename, args.content);
      return JSON.stringify({ success: ok, filename: args.filename });
    },
    requireConfirm: true,
  },
];

module.exports = tools;
