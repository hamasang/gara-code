// 컨텍스트 검색 계층의 얇은 추상화. 구체 검색 구현(RAG 등)은 여기 두지 않는다.
// runAgent은 ContextManager 인터페이스만 바라보고, 향후 provider를 늘려 붙일 수 있다.

// 검색 provider가 필요로 하는 최소 런타임 설정. CliOptions가 구조적으로 이를 만족한다.
export interface RetrievalConfig {
  host: string;
  apiKey?: string;
  embedModel?: string;
  ragSources?: string[]; // 인덱스 증분 갱신이 외부 소스 경로도 추적할 수 있도록
}

export interface ContextRequest {
  query: string;
  config: RetrievalConfig;
  signal?: AbortSignal;
}

// 검색으로 끌어온 컨텍스트 한 조각. 문자열 렌더링은 소비처(index.ts)가 담당한다.
export interface ContextItem {
  source: string;    // provider 이름 (예: "rag")
  path?: string;     // 출처 파일 경로(있으면)
  content: string;
  score: number;     // 정렬/dedupe 기준 (RAG는 cosine 유사도)
}

// 관련 컨텍스트를 구조화된 항목으로 돌려주는 단일 provider(예: RAG). 결과 없으면 [].
export interface ContextProvider {
  readonly name: string;
  retrieve(request: ContextRequest): Promise<ContextItem[]>;
}

export interface ContextManager {
  retrieve(request: ContextRequest): Promise<ContextItem[]>;
}

// 여러 provider 결과를 합쳐 score desc 정렬 → content 기준 dedupe → cap 적용.
// provider 실패는 []로 graceful 처리한다. cap은 호출부에서 주입한다.
export function createContextManager(providers: ContextProvider[], cap: number): ContextManager {
  return {
    async retrieve(request) {
      const results = await Promise.all(providers.map((p) => p.retrieve(request).catch(() => [])));
      const merged = results.flat().sort((a, b) => b.score - a.score);

      const seen = new Set<string>();
      const deduped: ContextItem[] = [];
      for (const item of merged) {
        // content.trim() 단독 기준: source/path가 달라도 내용이 같으면 첫 등장(=최고 score)만 유지.
        const key = item.content.trim();
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(item);
      }

      return deduped.slice(0, cap);
    }
  };
}
