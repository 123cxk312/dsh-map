export interface ToolResult {
  text: string;
  meta: Record<string, unknown>;
}

export interface ToolConfig {
  defaultMap?: string;
}

/** Tool-execution fields forwarded to SafeFs; approval uses agent/callId. */
export type ToolExec = import('../security/types.ts').AccessContext;

export interface TextContent {
  type: 'text';
  text: string;
}

export interface ToolOutput {
  schema: Record<string, unknown>;
  render: (args: unknown, value: unknown) => TextContent[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: ToolOutput;
  execute(args: unknown, exec: ToolExec): Promise<unknown>;
}

export const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string', required: true },
    meta: { type: 'object', additionalProperties: true },
  },
};

export function renderResult(_args: unknown, value: unknown): TextContent[] {
  const text =
    value !== null && typeof value === 'object' && typeof (value as Record<string, unknown>).text === 'string'
      ? String((value as Record<string, unknown>).text)
      : '';
  return [{ type: 'text', text }];
}
