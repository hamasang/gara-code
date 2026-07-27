// 컨텍스트 검색 계층의 얇은 추상화. 구체 검색 구현(RAG 등)은 여기 두지 않는다.
// runAgent은 ContextManager 인터페이스만 바라보고, 향후 provider를 늘려 붙일 수 있다.
// 여러 provider 결과를 합쳐 score desc 정렬 → content 기준 dedupe → cap 적용.
// provider 실패는 []로 graceful 처리한다. cap은 호출부에서 주입한다.
export function createContextManager(providers, cap) {
    return {
        async retrieve(request) {
            const results = await Promise.all(providers.map((p) => p.retrieve(request).catch(() => [])));
            const merged = results.flat().sort((a, b) => b.score - a.score);
            const seen = new Set();
            const deduped = [];
            for (const item of merged) {
                // content.trim() 단독 기준: source/path가 달라도 내용이 같으면 첫 등장(=최고 score)만 유지.
                const key = item.content.trim();
                if (seen.has(key))
                    continue;
                seen.add(key);
                deduped.push(item);
            }
            return deduped.slice(0, cap);
        }
    };
}
