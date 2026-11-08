declare module '@deepseek-ai/dsh-tools' {
  export interface ToolRunContext {
    signal?: AbortSignal;
  }

  export function defineTool<T>(definition: T): T;
}
