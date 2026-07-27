// 도구 계층 추상화. 구체 도구 구현은 여기 두지 않는다(builtin 구현은 index.ts에 상주).
// AgentRuntime/runAgent은 ToolRegistry 인터페이스만 바라본다.
export function createToolRegistry(providers) {
    const tools = new Map();
    for (const provider of providers) {
        for (const tool of provider.loadTools()) {
            if (tools.has(tool.name))
                throw new Error(`Duplicate tool name: ${tool.name}`);
            tools.set(tool.name, tool);
        }
    }
    return {
        list: () => [...tools.values()],
        find: (name) => tools.get(name),
        specs: () => [...tools.values()].map((tool) => ({
            type: "function",
            function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.inputSchema
            }
        }))
    };
}
