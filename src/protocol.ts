// LLM 공용 프로토콜 타입. 순수 타입만 두어 순환 의존을 막는다.
// (index.ts, llm.ts 양쪽이 여기서 import 한다.)

export type Role = "system" | "user" | "assistant" | "tool";

export type ToolCall = {
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
};

export type Message = {
  role: Role;
  content: string;
  tool_calls?: ToolCall[];
  images?: string[]; // Ollama 멀티모달: 순수 base64 문자열 배열(data URI 아님)
};

export type ChatResponse = {
  content: string;
  tool_calls?: ToolCall[];
  promptTokens: number;
  completionTokens: number;
};

// 한 번의 LLM 호출 요청. AgentRuntime/runAgent은 이 형태만 알면 된다.
export interface ChatRequest {
  model: string;
  host: string;
  apiKey?: string;
  messages: Message[];
  tools?: unknown[];
  signal?: AbortSignal;
  onDelta?: (delta: string, full: string) => void;
  // 직전 응답이 깨진 JSON일 때만 유효 JSON 강제(작은 모델 안전망).
  forceJson?: boolean;
  // 샘플링 온도. 에이전트 루프는 0(도구 호출/JSON 포맷 안정성), recap 등은 미지정(모델 기본).
  temperature?: number;
  // Ollama num_ctx(컨텍스트 토큰 수). 미설정 시 서버 기본(보통 작아서 히스토리가 잘림)을 쓰므로
  // contextWindow 값을 넘겨 서버가 전체 창을 쓰게 한다. OpenAI 호환 백엔드는 무시.
  numCtx?: number;
}

// 모든 LLM 백엔드(Ollama, OpenAI-compatible 등)가 구현하는 단일 인터페이스.
// runAgent은 구체 구현(Ollama 등)을 직접 알지 않고 이 인터페이스만 사용한다.
export interface LlmProvider {
  readonly name: string;
  streamChat(request: ChatRequest): Promise<ChatResponse>;
}
