/**
 * 工具调用循环执行器
 *
 * 实现 Claude Code 式的工具调用循环：
 *   User → LLM(带工具定义) → tool_calls? → 执行 → 结果回传 → LLM → ... → 最终回复
 *
 * 支持两种模式：
 *   1. Native function calling（OpenAI 兼容格式）
 *   2. Text-based 工具调用（解析 <tool> JSON 块）
 */

const forumTools = require('./tools/forum');
const memoryTools = require('./tools/memory');
const a2aTools = require('./tools/a2a');

// 合并所有工具
const ALL_TOOLS = [...forumTools, ...memoryTools, ...a2aTools];

// 最大工具调用轮次（防止死循环）
const MAX_TOOL_ROUNDS = 5;

class ToolExecutor {
  constructor() {
    this.toolMap = new Map();
    for (const tool of ALL_TOOLS) {
      this.toolMap.set(tool.name, tool);
    }
  }

  /**
   * 获取 OpenAI 兼容的 function definitions
   */
  getToolDefinitions() {
    return ALL_TOOLS.map(t => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));
  }

  /**
   * 获取工具的简短描述（用于 text-based 模式）
   */
  getToolPrompt() {
    const lines = ['## 可用工具\n'];
    for (const t of ALL_TOOLS) {
      const confirm = t.requireConfirm ? ' [需确认]' : '';
      const props = t.inputSchema?.properties ?
        Object.keys(t.inputSchema.properties).join(', ') : '无参数';
      lines.push(`- **${t.name}**(${props})${confirm}: ${t.description}`);
    }
    lines.push('\n调用工具时，回复一个 JSON 块：');
    lines.push('```tool');
    lines.push('{"tool": "工具名", "args": {...}}');
    lines.push('```');
    lines.push('可以连续调用多个工具。完成后给出最终回复。');
    return lines.join('\n');
  }

  /**
   * 执行单个工具
   */
  async executeTool(name, args, userId) {
    const tool = this.toolMap.get(name);
    if (!tool) return { error: `未知工具: ${name}` };

    console.log(`[Tool] 执行 ${name}`, JSON.stringify(args).slice(0, 100));

    try {
      const result = await tool.execute(args, userId);
      console.log(`[Tool] ${name} 完成, 结果长度: ${result?.length || 0}`);
      return { result: result || '(无返回内容)' };
    } catch (e) {
      console.error(`[Tool] ${name} 失败:`, e.message);
      return { error: `工具执行失败: ${e.message}` };
    }
  }

  /**
   * 解析 LLM 响应中的工具调用
   * 返回 { toolCalls: [...] } 或 null（表示最终回复）
   */
  parseToolCalls(content) {
    // 模式1: 原生 function calling（OpenAI 格式）
    // 由 callLLM 处理，这里处理模式2

    // 模式2: ```tool ... ``` 代码块
    const toolBlockRegex = /```tool\s*\n([\s\S]*?)```/g;
    const toolCalls = [];
    let match;

    while ((match = toolBlockRegex.exec(content)) !== null) {
      try {
        const parsed = JSON.parse(match[1].trim());
        if (parsed.tool && this.toolMap.has(parsed.tool)) {
          toolCalls.push({
            id: `tool_${Date.now()}_${toolCalls.length}`,
            name: parsed.tool,
            arguments: parsed.args || {},
          });
        }
      } catch { /* 忽略解析失败的块 */ }
    }

    // 模式3: 直接 JSON 块 { "tool": "...", "args": {...} }
    if (toolCalls.length === 0) {
      const jsonBlockRegex = /```json\s*\n([\s\S]*?)```/g;
      while ((match = jsonBlockRegex.exec(content)) !== null) {
        try {
          const parsed = JSON.parse(match[1].trim());
          if (parsed.tool && this.toolMap.has(parsed.tool)) {
            toolCalls.push({
              id: `tool_${Date.now()}_${toolCalls.length}`,
              name: parsed.tool,
              arguments: parsed.args || {},
            });
          }
        } catch { /* 忽略 */ }
      }
    }

    return toolCalls.length > 0 ? toolCalls : null;
  }

  /**
   * 检查消息中哪些工具需要确认
   */
  getConfirmRequired(toolCalls) {
    return toolCalls.filter(tc => {
      const tool = this.toolMap.get(tc.name);
      return tool?.requireConfirm;
    });
  }
}

module.exports = { ToolExecutor, ALL_TOOLS };
