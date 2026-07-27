<div align="right">

**한국어** · [English](README.md)

</div>

# Gara

Ollama 기반의 **로컬 코딩 CLI 에이전트**입니다. 파일을 읽고/수정하고, 검색하고, 쉘 명령을 실행해 작업을 대신 처리합니다. 기본 화면은 한국어이며, 사용자가 영어로 요청하면 영어로 답변합니다.

> **공개 베타(`0.1.x`)** — 로컬 실험과 작고 검토 가능한 코딩 작업에 적합합니다. 특히 작은 모델을 사용할 때는 변경 내용과 명령 승인을 반드시 확인하세요.

- 런타임 의존성 0개 (Node 내장 모듈만 사용)
- 백엔드: Ollama 기본, OpenAI 호환 서버 선택 가능
- 스트리밍 출력 + 마크다운 렌더링
- 도구 실행 / skill / 대화·파일 rewind / 대화 요약(`/recap`) 지원
- 이미지 입력(비전 모델) · 멀티라인 입력 + 커서 편집
- 8B 이하 모델용 제한 컨텍스트·복구 안전장치 경량 모드
- 실행 시 자동 릴리스 확인과 원클릭 자체 업데이트

---

## 요구 사항

- **Node.js ≥ 20**
- **Git** (설치와 자체 업데이트에 사용)
- 로컬 또는 원격 **Ollama** 서버 (기본 `http://localhost:11434`)

---

## 설치

> 빌드 산출물(`dist/`)이 저장소에 포함되어 있어, 받는 PC에 빌드 도구가 없어도 동작합니다.

### 빠른 설치 (원라인 · 권장)

> 사전 준비: git과 **Node.js ≥20**. 공개 저장소 설치에는 GitHub 인증이 필요하지 않습니다.
>
> Node가 낮거나 전역 설치 권한이 막히면(`EACCES`), **nvm**으로 Node 20을 설치하세요:
> ```bash
> curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
> export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh"; nvm install 20
> ```

**Windows (PowerShell)**

```powershell
$d="$env:TEMP\gara-code"; git clone --depth 1 -b release https://github.com/hamasang/gara-code.git $d; pushd $d; npm.cmd pack -s; npm.cmd install -g (gci *.tgz).FullName; popd; rm -r -fo $d
```

**macOS / Linux**

```bash
d="$(mktemp -d)"; git clone --depth 1 -b release https://github.com/hamasang/gara-code.git "$d" && (cd "$d" && npm pack -s >/dev/null && npm install -g ./*.tgz); rm -rf "$d"
```

> 저장소를 이미 clone했다면 `install.ps1`(Windows) 또는 `install.sh`(macOS·Linux)를 실행해도 동일하게 설치됩니다.

`release` 브랜치를 받아 **tarball로 전역 설치**합니다(`gara update`와 동일 방식). 이후 업데이트는 `gara update` 한 번이면 됩니다.

Gara는 실행 시 하루에 최대 한 번 `release` 브랜치를 확인합니다(타임아웃 3초). 새 커밋이 있으면 작업을 방해하지 않고 시작 화면에 알림을 표시합니다.

---

### 방법 1. clone 후 전역 설치 (수동)

배포(stable)는 **`release` 브랜치**에 반영됩니다.

```bash
git clone --branch release https://github.com/hamasang/gara-code.git
npm install -g ./gara-code
```

업데이트:

```bash
gara update --check  # 확인만 하고 설치하지 않음
gara update          # 확인, 승인 후 설치
```

### 방법 2. 소스에서 (개발용)

```bash
git clone https://github.com/hamasang/gara-code.git
cd gara-code
npm install        # devDependencies 설치
npm run build      # tsc → dist/
npm link           # 전역에 gara 명령 등록
```

---

## 첫 실행 / 설정

```bash
gara
```

설정 파일이 없으면 자동으로 초기 설정 마법사가 뜹니다.

```text
Ollama/Open WebUI 주소 [http://localhost:11434]:
기본 모델 [gemma4:latest]:
Open WebUI API 키, 없으면 Enter [없음]:
에이전트 최대 단계 수 [20]:
```

언제든 다시 설정하려면:

```bash
gara setup
```

설정 마법사는 6단계(언어 → 백엔드 → 서버 → API 키 → 모델 → 에이전트 단계)를 화살표 선택으로 진행합니다 — 모델 목록은 서버에서 실시간으로 받아와 타이핑 없이 고르면 됩니다. Esc로 저장 없이 취소할 수 있습니다.

설정 파일 위치: `~/.gara/config.json`

---

## 사용

대화형 모드:

```bash
gara
```

단일 명령 (1회 실행):

```bash
gara "현재 프로젝트를 요약해줘"
gara --yes "테스트 실패 원인을 찾아줘"     # 파일 수정/쉘 실행 자동 승인
```

옵션:

```text
-m, --model <이름>      모델 임시 변경
--host <url>            host 임시 변경
--api-key <token>       API 키 임시 변경
--max-steps <숫자>      에이전트 최대 단계 수
-y, --yes               파일 수정·쉘 명령 자동 승인
-c, --resume            이 워크스페이스의 지난 대화 이어가기
-h, --help              도움말
```

---

## 대화형 명령

```text
/help                 도움말
/models               모델 목록
/model [이름]         모델 보기/변경
/host [url]           host 보기/변경
/key [token]          API 키 상태/변경
/lang [ko|en]         UI 언어 보기/변경
/doctor               서버 연결 진단
/config [show|path]   설정 보기
/yes on|off           자동 승인 토글
/shell <명령>         승인 후 쉘 실행
/skills [이름]        skill 목록 / 본문 보기
/recap                지금까지 대화 요약 보기
/rewind [번호]        대화 + 파일을 이전 시점으로 되돌리기
/clear                대화 맥락 + 화면 초기화
/exit                 종료
```

### 입력 보조

```text
/                 명령 힌트
!cmd              shell 명령 바로 실행 (예: !gradlew assembleDebug)
@<이미지경로>     이미지 첨부 (예: 이게 뭐야 @/tmp/shot.png)
@clip / Ctrl+V    클립보드 이미지 첨부
← →               커서 좌우 이동
Home / End        줄 시작 / 끝 (Ctrl+A / Ctrl+E)
Backspace / Delete 커서 앞 / 위치 글자 삭제
ESC               실행 중 취소 / 대기 중 두 번 누르면 종료
```

### 여러 줄 입력

```text
\ + Enter      줄바꿈 (전송 안 함)
Alt + Enter    줄바꿈
Ctrl + J       줄바꿈
Enter          전송
```

---

## 이미지 입력 (비전 모델)

프롬프트에 `@<이미지경로>`를 적으면 해당 이미지를 모델에 첨부합니다.

```text
이게 뭐야? @/tmp/shot.png
두 화면 차이 알려줘 @a.png @b.png
이 화면 설명해줘 @clip          # 클립보드의 이미지 첨부
```

- 절대/상대 경로 모두 가능, 공백이 있으면 `@"my folder/a.png"`처럼 감싸기
- 지원 확장자: `.png .jpg .jpeg .webp .gif .bmp`
- **클립보드 이미지**: `@clip`(또는 `@clipboard`)를 쓰거나, 입력 중 **Ctrl+V**를 누르면 클립보드의 스크린샷이 첨부됩니다.
  - Windows·macOS는 추가 설치 없이 동작. **Linux는 `xclip` 또는 `wl-clipboard`** 가 필요합니다.

> 이미지 입력은 현재 Ollama 비전 모델 기준입니다. OpenAI 호환 백엔드의 이미지 입력은 로드맵 항목입니다.

---

## Recap (대화 요약)

```text
/recap        한 일 / 현재 상태 / 다음 할 일 요약
```

---

## 언어 (다국어)

UI는 **한국어/영어**를 지원합니다. 기본은 **OS 로케일**로 자동 결정됩니다.

- `gara setup` 첫 단계에서 언어 선택
- `/lang ko` 또는 `/lang en` 으로 즉시 변경
- `gara config set language ko|en` 으로 변경

---

## 백엔드 (Provider)

기본 백엔드는 **Ollama**입니다. OpenAI 호환(OpenAI-compatible) 서버로 바꿔 쓸 수도 있습니다.

```bash
# OpenAI 호환 백엔드로 전환
gara config set provider openai-compatible

# 접속 정보 설정
gara config set host https://api.openai.com   # 베이스 URL (/v1은 자동 처리)
gara config set model gpt-4o-mini
gara config set apiKey <API_KEY>
```

- `provider`를 설정하지 않으면 Ollama로 동작합니다(기본값).
- 다시 Ollama로 되돌리려면 `gara config set provider ollama`.
- OpenAI 호환 백엔드는 현재 **비스트리밍(non-streaming)** 방식입니다. 응답이 끝난 뒤 한 번에 출력됩니다.
- `host`는 `/v1`을 붙이지 않은 베이스 URL을 권장하며, 이미 `/v1`로 끝나도 중복 없이 처리됩니다.

### 연결 진단 (`doctor`)

`gara doctor`(또는 대화형 `/doctor`)는 설정된 백엔드에 맞춰 연결을 확인합니다.

| provider | 확인 엔드포인트 |
|---|---|
| `ollama` | `GET /api/version` |
| `openai-compatible` | `GET /v1/models` (상태 코드만 확인) |

---

## Skill

자주 쓰는 지침을 마크다운으로 저장해두면 에이전트가 필요할 때 불러 사용합니다.

- 전역: `~/.gara/skills/<이름>.md` 또는 `~/.gara/skills/<이름>/SKILL.md`
- 프로젝트: `<작업폴더>/.gara/skills/...`

```markdown
---
name: git-commit
description: 변경사항을 컨벤션에 맞춰 커밋 메시지로 작성
---

여기에 에이전트가 따를 지침을 작성합니다.
```

---

## Rewind (대화 + 파일 되돌리기)

```text
/rewind          되돌릴 수 있는 시점 목록
/rewind 2        2번 시점(그 요청 직전)으로 대화 + 파일 복원
```

---

## 주요 도구

에이전트가 작업에 사용하는 도구입니다.

| 도구 | 설명 |
|---|---|
| `list_files` | 워크스페이스 파일 목록 |
| `read_file` | 파일 읽기 (이미지는 비전 모델로 첨부) |
| `read_file_range` | 파일의 특정 줄 범위만 읽기 |
| `search` | 텍스트 검색 (grep 방식) |
| `edit_file` | 찾아바꾸기 편집 (변경 diff 표시) |
| `write_file` | 파일 전체 쓰기 |
| `apply_patch` | 유니파이드 diff 적용 |
| `git_diff` | 현재 워크스페이스의 변경 diff 확인 |
| `shell` | 쉘 명령 실행 |
| `use_skill` | 저장된 skill 지침 불러오기 |
| `update_plan` | 멀티스텝 작업의 단계별 계획 추적(실시간 체크리스트로 표시) |
| `task` | 독립적인 하위 작업을 신선한 컨텍스트의 서브에이전트에 위임(최종 보고만 반환) |
| `fetch_url` | 웹 페이지/API를 HTTP GET으로 가져오기(HTML은 가독 텍스트로 변환) |

---

## 워크스페이스 컨텍스트

요청을 처리하기 전에 관련 있는 워크스페이스 정보를 모아 함께 전달합니다. 각 provider는 자체 조건으로 동작하고, 실패하면 조용히 건너뜁니다.

| provider | 동작 |
|---|---|
| `rag` | 인덱싱된 임베딩에서 의미가 가까운 청크 검색 (`embedModel` + 인덱스 필요) |
| `git` | 현재 변경된 파일을 컨텍스트로 노출 |
| `filename` | 요청 토큰과 파일 경로를 매칭해 상위 후보 읽기 |
| `symbol` | TS/JS 선언(symbol) 이름과 요청 토큰 매칭 |

RAG 인덱스는 임베딩 모델이 필요하며 `gara index`로 만듭니다.

```bash
gara config set embedModel nomic-embed-text   # 임베딩 모델 지정
gara index            # 워크스페이스 인덱싱
gara index status     # 인덱스 상태
gara index add <경로> # 외부 경로 추가
```

한번 만들어두면 인덱스는 **자동으로 신선하게 유지됩니다**: 매 검색 전에 파일 mtime/크기를 비교해 변경된 것만 재임베딩(턴당 최대 20개)하고 삭제 파일은 걷어냅니다 — 수동 재인덱싱이 필요 없습니다. 검색 쿼리에 직전 대화도 반영되어 "거기에 타임아웃 추가해줘" 같은 후속 요청도 올바른 파일을 찾습니다.

모델 태그 또는 Ollama/Open WebUI의 모델 메타에서 8B 이하로 확인되면(예: `gemma4:8b`, 또는 실제 크기가 8.0B인 `gemma4:latest`) 경량 모드가 자동 적용됩니다. 워크스페이스 컨텍스트는 파일별 중복 제거 후 최대 3개·4,000자로 제한되며, 네이티브 도구 스키마 대신 핵심 도구 7개를 사용하는 단순 JSON 액션 프로토콜로 전환됩니다. 메타 API가 없는 서버에서는 직접 지정할 수 있습니다.

```bash
gara config set smallModelMode on    # 경량 모드 강제
gara config set smallModelMode off   # 전체 모드 강제
gara config set smallModelMode auto  # 모델명/서버 메타로 자동 감지(기본)
```

경량 모드는 작은 모델이 자주 내는 형식 실수도 흡수합니다. `args` 밖으로 나온 도구 인자, JSON을 거치며 깨진 JavaScript 제어문자, 동일 실패 명령 반복, `return` 뒤의 도달 불가능한 검증, 명시적 요구사항과 달라진 테스트 기대값을 감지·교정합니다. 정확한 계약이 포함된 요청은 검증 후 요구사항 감사를 한 번 더 수행합니다.

이 안전장치가 8B 모델을 대형 코딩 모델과 동등하게 만드는 것은 아닙니다. 작업을 작게 나누고 반환 타입, 경계값, 파일명, 정확한 기대값을 명시하세요. 여러 파일 리팩터링, 모호한 명세, 복잡한 디버깅에는 더 강한 모델이 적합합니다.

### 프로젝트 지침 (AGENTS.md)

워크스페이스 루트에 `GARA.md` 또는 `AGENTS.md` 파일을 두면 프로젝트별 규칙 — 코딩 컨벤션, 빌드 명령, 건드리면 안 되는 디렉터리 등 — 을 에이전트에게 가르칠 수 있습니다. 매 대화의 시스템 프롬프트에 주입되며(둘 다 있으면 Gara 전용 `GARA.md` 우선), 파일 수정은 다음 대화부터 반영됩니다. 4,000자 상한.

```markdown
# 규칙
- 모든 JS 파일은 // PROJECT-X 로 시작할 것
- 변경 후 반드시 `npm run lint` 실행
- legacy/ 디렉터리는 수정 금지
```

### 환경 인지

시작 시 OS/플랫폼과 이 기기에 설치된 주요 개발 도구(python3, node, git, docker, java, go 등)를 감지해 모델에 알려줍니다 — OS에 맞는 명령을 쓰고, 없는 툴을 추측으로 쓰지 않습니다. 읽기 전용 탐지 명령(`which`, `where`, `command -v`)은 승인 없이 실행됩니다.

### 컨텍스트 자동 압축

긴 대화가 모델 컨텍스트 창에 가까워지면, 오래된 메시지를 요약 하나로 자동 압축합니다(시스템 프롬프트와 최근 턴은 원문 유지). 긴 작업도 흐름을 잃지 않고 계속할 수 있습니다.

```bash
gara config set contextWindow 32768   # 모델의 컨텍스트 크기(토큰, 기본 8192)
```

---

## 안전한 patch 흐름

파일 수정은 확인 가능한 흐름으로 이뤄집니다.

1. `git_diff`로 현재 변경 사항을 확인합니다.
2. `apply_patch`로 유니파이드 diff를 적용합니다.
3. `edit_file` 결과는 빨강/초록 diff 줄로 표시됩니다.

- 워크스페이스 밖 경로로의 쓰기는 차단됩니다.
- `--yes`(또는 `/yes on`) 없이 실행하면 파일 수정·쉘 실행 전에 승인을 묻습니다.

### 보안 모델

Gara는 승인에 따라 워크스페이스 파일을 수정하고, 설정된 네트워크 엔드포인트에 접근하며, 쉘 명령을 실행할 수 있습니다. `--yes`는 폐기 가능하거나 신뢰할 수 있는 워크스페이스에서만 사용하고, API 키를 프로젝트 파일·로그에 남기지 말고, 커밋 전에 diff를 확인하세요. 워크스페이스 밖 쓰기는 차단되지만 승인한 명령은 사용자의 운영체제 계정 권한으로 실행됩니다. 신고 방법과 운영 지침은 [SECURITY.md](SECURITY.md)를 참고하세요.

### 수정 후 자동 검증

에이전트가 파일을 수정하면, 최종 답을 확정하기 전에 프로젝트 검증 명령을 자동 실행합니다 — package.json의 `typecheck`/`build`/`test` 스크립트, `cargo check`, `go build ./...` 순으로 감지. 실패하면 그 출력을 모델에 돌려줘 스스로 고치게 합니다(최대 2회). 빌드가 깨진 채 "완료했습니다"라고 주장할 수 없게 됩니다.

```bash
gara config set autoVerify false   # 끄기
```

### 모델 벤치마크

`scripts/eval.mjs`가 검증 가능한 코딩 과제 15개를 격리된 임시 워크스페이스에서 실제 CLI로 실행하고 프로그램적으로 채점합니다. 기본 과제(파일 생성/수정, 실패 테스트 수정, 쉘 활용, 정직성 검사 등)에 더해 강한 모델 변별용 고난도 과제 — 멀티파일 버그 추적, 횡단 리팩터링, 제약 준수(동결 파일), 스펙 기반 구현 — 를 포함합니다. 채점기가 테스트/기준 파일의 불변까지 확인하므로 테스트를 고쳐서 통과하는 꼼수는 차단됩니다.

```bash
npm run build
npm run eval -- --model qwen2.5-coder:32b                # 로컬 Ollama
npm run eval -- --model m --host https://srv --provider openai-compatible --api-key K
npm run eval -- --mock                                   # 하네스 자체 검증(가짜 모델)
npm run eval -- --model m --task fix-failing-test        # 과제 하나만
npm run eval -- --model m --runs 3                       # 반복 실행: 과제별 통과율 + 중앙값 점수
```

로컬 추론은 temperature 0이어도 비트 단위로 결정적이지 않아 단일 런 점수가 흔들립니다 — 모델 비교 시엔 `--runs 3` 이상을 쓰세요. 집계에서 불안정한(flaky) 과제가 표시됩니다.

과제별 통과/시간/토큰과 총점을 출력하고, 모델 비교용 JSON 리포트를 남깁니다.

### 쉘 명령 항상 허용 (allowlist)

쉘 명령 승인 시 `a` 키를 누르면 그 명령 접두(예: `npm test`, `git status`)가 config의 `allowedCommands`에 저장돼 이후 묻지 않습니다. 제어 문자(`;`, `&&`, `|`, `$(...)`, 리다이렉트)가 들어간 명령은 접두가 허용돼 있어도 항상 승인을 요구합니다.

```bash
gara config set allowedCommands "npm test,git status,ls"   # 목록 직접 관리
gara config set allowedCommands none                       # 목록 비우기
```

### 세션 이어가기

대화는 매 턴 워크스페이스별로 저장됩니다(`.gara/session.json`). 다음으로 이어서 시작합니다:

```bash
gara --resume   # 또는 -c
```

`/clear`는 저장된 세션도 함께 초기화합니다. 첨부 이미지는 재시작 후 보존되지 않습니다.
- `/rewind`로 대화와 파일을 이전 시점으로 되돌릴 수 있습니다.

---

## 빌드 / 개발

```bash
npm install        # devDependencies 설치
git config core.hooksPath .githooks   # (1회) 커밋 전 dist 자동 빌드 hook 활성화

npm run build      # tsc → dist/
npm run dev        # tsx로 src 직접 실행
npm run typecheck  # 타입 검사
npm test           # node:test 기반 단위 테스트
```

소스는 `src/` 아래로 나뉘어 있습니다: `index.ts`(에이전트·CLI), `llm.ts`(백엔드), `protocol.ts`(공용 타입), `tools.ts`, `context.ts`. 테스트는 `src/*.test.ts`이며, 빌드 산출물은 `dist/`에 모입니다.

---

## 배포 (release 브랜치)

개발은 `main`에서 하고, **배포할 때만 `release` 브랜치에 반영**합니다.

```bash
# (최초 1회) release 브랜치 생성
git checkout -b release
git push -u origin release

# 이후 배포할 때마다
git checkout release
git merge --ff-only main
git push origin release
git checkout main
```

---

## 프로젝트 원칙

- **런타임 의존성 0개** — Node 내장 모듈만 사용합니다(`tsx`/`typescript`는 테스트·빌드용 devDependencies).
- **로컬 우선(local-first)** — 기본 백엔드는 로컬 Ollama이며, OpenAI 호환 서버는 선택 사항입니다.
- **위험한 작업은 명시적 승인** — 파일 수정·쉘 실행은 `--yes` 없이는 실행 전에 승인을 묻습니다.

---

## 로드맵 (보류 / 예정)

아직 구현되지 않았으며 앞으로 검토할 항목입니다.

- OpenAI 호환 백엔드의 **스트리밍(SSE) 출력** (현재 non-streaming)
- OpenAI 호환 백엔드의 **멀티모달 이미지 입력**
- **MCP (Model Context Protocol)** — 현재 보류, 미구현
- 더 풍부한 **symbol 컨텍스트**

---

## License

Apache-2.0
