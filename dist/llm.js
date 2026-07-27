// LLM 백엔드 계층. Ollama HTTP 배관과 OllamaProvider 구현이 여기 산다.
// index.ts는 chat()을 직접 부르지 않고 LlmProvider 인터페이스만 사용한다.
export function buildApiUrl(host, apiPath) {
    const url = new URL(host);
    const basePath = url.pathname.replace(/\/+$/, "");
    url.pathname = `${basePath}${apiPath}`;
    return url;
}
export function authHeaders(options) {
    const headers = { "content-type": "application/json" };
    if (options.apiKey)
        headers.authorization = `Bearer ${options.apiKey}`;
    return headers;
}
export function stripOllamaPath(host) {
    const url = new URL(host);
    url.pathname = url.pathname.replace(/\/ollama\/?$/, "") || "/";
    return url.toString();
}
export function buildOllamaChatBody(request) {
    const body = {
        model: request.model,
        stream: true,
        messages: request.messages,
        ...(request.tools?.length ? { tools: request.tools } : {})
    };
    if (request.forceJson)
        body.format = "json";
    const ollamaOptions = {};
    if (typeof request.temperature === "number")
        ollamaOptions.temperature = request.temperature;
    if (typeof request.numCtx === "number" && request.numCtx > 0) {
        ollamaOptions.num_ctx = request.numCtx;
    }
    if (Object.keys(ollamaOptions).length)
        body.options = ollamaOptions;
    return body;
}
// Ollama /api/chat 스트리밍 구현을 LlmProvider 뒤로 숨긴다.
export function createOllamaProvider(deps) {
    const { t } = deps;
    return {
        name: "ollama",
        async streamChat(request) {
            const { host, apiKey, messages, signal, onDelta } = request;
            const body = buildOllamaChatBody(request);
            const response = await fetch(buildApiUrl(host, "/api/chat"), {
                method: "POST",
                headers: authHeaders({ apiKey }),
                signal,
                body: JSON.stringify(body)
            });
            if (!response.ok) {
                const errBody = await response.text();
                const sentImages = messages.some((m) => m.images?.length);
                const hint = sentImages ? t("ollama_img_hint", request.model) : "";
                throw new Error(t("ollama_fail", response.status, errBody, hint));
            }
            if (!response.body)
                throw new Error(t("ollama_no_body"));
            let content = "";
            const tool_calls = [];
            let promptTokens = 0;
            let completionTokens = 0;
            const decoder = new TextDecoder();
            const reader = response.body.getReader();
            let buffer = "";
            const handleLine = (line) => {
                const trimmed = line.trim();
                if (!trimmed)
                    return;
                let chunk;
                try {
                    chunk = JSON.parse(trimmed);
                }
                catch {
                    return; // 부분 라인 등은 무시
                }
                const delta = chunk.message?.content ?? "";
                if (delta) {
                    content += delta;
                    onDelta?.(delta, content);
                }
                if (chunk.message?.tool_calls?.length) {
                    tool_calls.push(...chunk.message.tool_calls);
                }
                if (typeof chunk.prompt_eval_count === "number")
                    promptTokens = chunk.prompt_eval_count;
                if (typeof chunk.eval_count === "number")
                    completionTokens = chunk.eval_count;
            };
            while (true) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                buffer += decoder.decode(value, { stream: true });
                let newlineIndex;
                while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
                    const line = buffer.slice(0, newlineIndex);
                    buffer = buffer.slice(newlineIndex + 1);
                    handleLine(line);
                }
            }
            if (buffer.trim())
                handleLine(buffer);
            content = content.trim();
            if (!content && !tool_calls.length)
                throw new Error(t("ollama_empty"));
            return {
                content,
                tool_calls: tool_calls.length ? tool_calls : undefined,
                promptTokens,
                completionTokens
            };
        }
    };
}
// ── OpenAI-compatible 백엔드 (SSE streaming + non-streaming 폴백) ───────────────
// 매핑/파싱 로직은 순수 함수로 분리해 fetch 없이 단위 테스트한다. 멀티모달 images는
// 후속 단계로 보류. tools specs는 OpenAI tool format과 동일해 그대로 보낸다.
// baseUrl이 이미 /v1로 끝나면 /v1 중복을 피한다(chat/models가 공유).
function openAiApiPath(host, endpoint) {
    const trimmedPath = new URL(host).pathname.replace(/\/+$/, "");
    return /\/v1$/.test(trimmedPath) ? endpoint : `/v1${endpoint}`;
}
export function openAiChatUrl(host) {
    return buildApiUrl(host, openAiApiPath(host, "/chat/completions"));
}
// doctor 도달성 체크용. 표준 GET /v1/models 엔드포인트.
export function openAiModelsUrl(host) {
    return buildApiUrl(host, openAiApiPath(host, "/models"));
}
// GET /v1/models 응답({ data: [{ id }] })에서 모델 이름(id)을 뽑는다.
// data가 배열이 아니면 명확히 throw한다(파싱 실패와 빈 목록을 구분).
export function parseOpenAiModelNames(json) {
    const data = json?.data;
    if (!Array.isArray(data)) {
        throw new Error("OpenAI-compatible models response had no `data` array");
    }
    const names = [];
    for (const item of data) {
        const id = item?.id;
        if (typeof id === "string" && id.trim())
            names.push(id);
    }
    return names.sort((a, b) => a.localeCompare(b));
}
// 내부 ToolCall.arguments는 객체지만 OpenAI는 JSON 문자열로 돌려준다. 안전하게 객체로 환원.
function safeParseArgs(raw) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        return raw;
    }
    if (typeof raw === "string") {
        try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                return parsed;
            }
        }
        catch {
            /* 깨진 JSON → {} */
        }
    }
    return {};
}
// 내부 Message[] → OpenAI messages[]. protocol.ts 타입은 id가 없으므로 변환 단계에서만
// 결정적 id(call_<msgIdx>_<i>)를 합성하고, 이어지는 role:"tool" 메시지에 순서대로 부여한다.
// (Gara의 루프는 항상 assistant(tool_calls) → tool(result) 순서라는 전제.)
export function toOpenAiMessages(messages) {
    const out = [];
    let pendingToolCallIds = [];
    messages.forEach((m, idx) => {
        if (m.role === "assistant" && m.tool_calls?.length) {
            const toolCalls = m.tool_calls.map((tc, i) => ({
                id: `call_${idx}_${i}`,
                type: "function",
                function: {
                    name: tc.function.name,
                    arguments: JSON.stringify(tc.function.arguments ?? {})
                }
            }));
            pendingToolCallIds = toolCalls.map((tc) => tc.id);
            out.push({ role: "assistant", content: m.content ?? "", tool_calls: toolCalls });
        }
        else if (m.role === "tool") {
            const id = pendingToolCallIds.shift();
            out.push({ role: "tool", content: m.content, ...(id ? { tool_call_id: id } : {}) });
        }
        else {
            out.push({ role: m.role, content: m.content });
        }
    });
    return out;
}
export function buildOpenAiChatBody(request, opts) {
    const stream = opts?.stream ?? false;
    return {
        model: request.model,
        messages: toOpenAiMessages(request.messages),
        stream,
        // 스트리밍에서도 토큰 사용량을 받기 위한 표준 옵션(마지막 청크에 usage가 실린다).
        ...(stream ? { stream_options: { include_usage: true } } : {}),
        ...(typeof request.temperature === "number" ? { temperature: request.temperature } : {}),
        ...(request.tools?.length ? { tools: request.tools } : {}),
        ...(request.forceJson ? { response_format: { type: "json_object" } } : {})
    };
}
// SSE 라인에서 data 페이로드를 뽑는다. data 라인이 아니면(빈 줄/주석/event 필드) null.
export function parseSseLine(line) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:"))
        return null;
    return trimmed.slice("data:".length).trim();
}
// OpenAI 스트리밍 청크(chat.completion.chunk)를 ChatResponse로 누적하는 상태 기계.
// tool_calls.arguments는 문자열 조각으로 쪼개져 오므로 index별로 이어붙였다가
// finish()에서 safeParseArgs로 객체화한다. 순수 함수라 fetch 없이 단위 테스트한다.
export function createOpenAiStreamAccumulator() {
    let content = "";
    const toolCalls = new Map();
    let promptTokens = 0;
    let completionTokens = 0;
    return {
        // 청크 하나를 반영하고, 새로 도착한 본문 델타를 돌려준다(없으면 "").
        handleChunk(json) {
            const data = (json ?? {});
            const usage = data.usage;
            if (usage) {
                if (typeof usage.prompt_tokens === "number")
                    promptTokens = usage.prompt_tokens;
                if (typeof usage.completion_tokens === "number") {
                    completionTokens = usage.completion_tokens;
                }
            }
            const delta = data.choices?.[0]?.delta ?? {};
            const rawToolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
            rawToolCalls.forEach((tc, i) => {
                const item = tc;
                const index = typeof item.index === "number" ? item.index : i;
                const entry = toolCalls.get(index) ?? { name: "", argsText: "" };
                if (typeof item.function?.name === "string")
                    entry.name += item.function.name;
                if (typeof item.function?.arguments === "string") {
                    entry.argsText += item.function.arguments;
                }
                toolCalls.set(index, entry);
            });
            const deltaText = typeof delta.content === "string" ? delta.content : "";
            content += deltaText;
            return deltaText;
        },
        finish() {
            const tool_calls = [...toolCalls.entries()]
                .sort(([a], [b]) => a - b)
                .map(([, tc]) => ({
                function: { name: tc.name, arguments: safeParseArgs(tc.argsText) }
            }));
            const trimmed = content.trim();
            if (!trimmed && tool_calls.length === 0) {
                throw new Error("OpenAI-compatible response had no content or tool calls");
            }
            return {
                content: trimmed,
                tool_calls: tool_calls.length ? tool_calls : undefined,
                promptTokens,
                completionTokens
            };
        }
    };
}
export function parseOpenAiChatResponse(json) {
    const data = (json ?? {});
    const message = data.choices?.[0]?.message ?? {};
    const content = typeof message.content === "string" ? message.content.trim() : "";
    const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const tool_calls = rawToolCalls.map((tc) => {
        const fn = tc?.function ?? {};
        return {
            function: {
                name: typeof fn.name === "string" ? fn.name : "",
                arguments: safeParseArgs(fn.arguments)
            }
        };
    });
    if (!content && tool_calls.length === 0) {
        throw new Error("OpenAI-compatible response had no content or tool calls");
    }
    const usage = data.usage ?? {};
    return {
        content,
        tool_calls: tool_calls.length ? tool_calls : undefined,
        promptTokens: typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0,
        completionTokens: typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0
    };
}
// OpenAI /v1/chat/completions SSE 스트리밍 구현을 LlmProvider 뒤로 숨긴다.
// stream:true를 무시하고 일반 JSON으로 응답하는 서버는 content-type으로 감지해
// 기존 비스트리밍 파서로 폴백한다(onDelta는 그 경우 발화되지 않음).
export function createOpenAiCompatibleProvider(deps) {
    const { t } = deps;
    return {
        name: "openai-compatible",
        async streamChat(request) {
            const response = await fetch(openAiChatUrl(request.host), {
                method: "POST",
                headers: authHeaders({ apiKey: request.apiKey }),
                signal: request.signal,
                body: JSON.stringify(buildOpenAiChatBody(request, { stream: true }))
            });
            if (!response.ok) {
                const errBody = await response.text();
                throw new Error(t("openai_fail", response.status, errBody));
            }
            const contentType = response.headers.get("content-type") ?? "";
            if (!contentType.includes("text/event-stream")) {
                return parseOpenAiChatResponse(await response.json());
            }
            if (!response.body) {
                throw new Error("OpenAI-compatible response had no body");
            }
            const acc = createOpenAiStreamAccumulator();
            const decoder = new TextDecoder();
            const reader = response.body.getReader();
            let buffer = "";
            let full = "";
            let sawDone = false;
            const handleLine = (line) => {
                const payload = parseSseLine(line);
                if (payload === null)
                    return;
                if (payload === "[DONE]") {
                    sawDone = true;
                    return;
                }
                let chunk;
                try {
                    chunk = JSON.parse(payload);
                }
                catch {
                    return; // 부분 라인 등은 무시
                }
                const delta = acc.handleChunk(chunk);
                if (delta) {
                    full += delta;
                    request.onDelta?.(delta, full);
                }
            };
            while (!sawDone) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                buffer += decoder.decode(value, { stream: true });
                let newlineIndex;
                while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
                    handleLine(buffer.slice(0, newlineIndex));
                    buffer = buffer.slice(newlineIndex + 1);
                }
            }
            if (!sawDone && buffer.trim())
                handleLine(buffer);
            return acc.finish();
        }
    };
}
