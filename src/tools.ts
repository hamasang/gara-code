// 도구 계층 추상화. 구체 도구 구현은 여기 두지 않는다(builtin 구현은 index.ts에 상주).
// AgentRuntime/runAgent은 ToolRegistry 인터페이스만 바라본다.

// 도구 실행에 필요한 런타임 설정(확인 자동승인 여부, 셸 타임아웃 등).
// CliOptions가 구조적으로 이 타입을 만족하므로 tools.ts는 CliOptions를 알 필요가 없다.
export interface ToolRuntimeOptions {
  yes: boolean;
  shellTimeout: number;
  // 확인 없이 실행을 허용할 shell 명령 접두 목록(allowlist).
  allowedCommands?: string[];
  // LLM을 재호출하는 도구(task 서브에이전트 등)가 쓰는 선택 필드. CliOptions가 채워준다.
  model?: string;
  host?: string;
  apiKey?: string;
  provider?: "ollama" | "openai-compatible";
  maxSteps?: number;
  contextWindow?: number; // Ollama num_ctx로 전달(서버가 전체 컨텍스트 창을 쓰게)
}

export interface ToolExecutionContext {
  options: ToolRuntimeOptions;
  signal?: AbortSignal;
  // read_file이 이미지를 만나면 base64를 여기에 담는다(호출부가 메시지에 첨부).
  attachments?: string[];
}

export interface AgentTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  execute(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<string>;
}

export interface ToolProvider {
  readonly name: string;
  loadTools(): AgentTool[];
}

// 모델에 전달하는 도구 정의 형태(Ollama /api/chat의 tools 항목).
export interface ToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolRegistry {
  list(): AgentTool[];
  find(name: string): AgentTool | undefined;
  specs(): ToolSpec[];
}

export function createToolRegistry(providers: ToolProvider[]): ToolRegistry {
  const tools = new Map<string, AgentTool>();
  for (const provider of providers) {
    for (const tool of provider.loadTools()) {
      if (tools.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
      tools.set(tool.name, tool);
    }
  }
  return {
    list: () => [...tools.values()],
    find: (name) => tools.get(name),
    specs: () =>
      [...tools.values()].map((tool) => ({
        type: "function" as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema
        }
      }))
  };
}
