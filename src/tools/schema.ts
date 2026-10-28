import { zodToJsonSchema } from 'zod-to-json-schema';
import type { ToolDefinition, OpenAITool } from '../types.js';


/**
 * 把 Zod schema 转换为 OpenAI 兼容的工具定义。
 * 去掉 zod-to-json-schema 默认添加的 $schema 字段——
 * 大多数 OpenAI 兼容 API 会拒绝它。
 */
export function toOpenAITool(def: ToolDefinition): OpenAITool {
  const json = zodToJsonSchema(def.schema, {
    target: 'jsonSchema7',
    $refStrategy: 'none',
  }) as Record<string, unknown>;
  // zod-to-json-schema 可能会在顶层输出 $schema 字段；这里直接删掉。
  delete json.$schema;

  return {
    type: 'function',
    function: {
      name: def.name,
      description: def.description,
      parameters: json as OpenAITool['function']['parameters'],
    },
  };
}
