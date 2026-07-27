#!/usr/bin/env node
import { exec } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stdin as input, stdout as output } from "node:process";
import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { authHeaders, buildApiUrl, createOllamaProvider, createOpenAiCompatibleProvider, openAiModelsUrl, parseOpenAiModelNames, stripOllamaPath } from "./llm.js";
import { createToolRegistry } from "./tools.js";
import { createContextManager } from "./context.js";
const execAsync = promisify(exec);
// LLM 백엔드. runAgent/recap은 이 인터페이스만 사용한다(구체 구현은 llm.ts).
const ollama = createOllamaProvider({ t });
const openaiCompatible = createOpenAiCompatibleProvider({ t });
// config.provider로 백엔드를 고른다. 미설정/미지값은 기존 동작대로 ollama.
export function selectProvider(config) {
    return config.provider === "openai-compatible" ? openaiCompatible : ollama;
}
const cwd = process.cwd();
const defaultHost = "http://localhost:11434";
const defaultModel = "gemma4:latest";
const configDir = path.join(os.homedir(), ".gara");
const configPath = path.join(configDir, "config.json");
const globalSkillsDir = path.join(configDir, "skills");
const workspaceSkillsDir = path.join(cwd, ".gara", "skills");
const workspaceRagDir = path.join(cwd, ".gara");
const workspaceRagIndexPath = path.join(workspaceRagDir, "index.json");
const sessionFilePath = path.join(workspaceRagDir, "session.json"); // 대화 세션 저장(--resume)
const RAG_CHUNK_SIZE = 900; // target chars per chunk
const RAG_CHUNK_OVERLAP = 3; // lines of overlap between chunks
const RAG_TOP_K = 5;
const RAG_MIN_SCORE = 0.3;
const RAG_REFRESH_MAX_FILES = 20; // 턴당 증분 재임베딩 파일 상한(지연 한도)
const RETRIEVAL_QUERY_MAX = 1200; // 검색 쿼리(현재+직전 발화) 길이 상한
const SMALL_MODEL_MAX_CONTEXT_ITEMS = 3;
const SMALL_MODEL_CONTEXT_BUDGET = 4000; // 자동 주입 컨텍스트 전체 문자 예산
const GIT_MAX_FILES = 3; // git context provider가 한 번에 surface하는 변경 파일 수
const GIT_SCORE = 0.5; // git 항목 고정 score(표시 순서용; cap=합이라 RAG eviction 없음)
const FILENAME_MAX_FILES = 3; // filename provider가 read하는 상위 후보 수
const FILENAME_SCORE = 0.4; // filename 항목 고정 score band(RAG≥0.3·git=0.5와 구분)
const FILENAME_WALK_LIMIT = 500; // 경로만 수집(읽기 없음)이라 저렴 — searchFiles와 동일
const SYMBOL_MAX_FILES = 3; // symbol provider가 산출하는 상위 후보 수
const SYMBOL_SCORE = 0.45; // symbol 항목 고정 score band(filename 0.4 < symbol < git 0.5)
const SYMBOL_MAX_SCAN = 40; // 비용 천장: 한 턴에 내용 read하는 TS/JS 파일 수 상한
const SYMBOL_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]);
const MAX_RANGE_LINES = 400; // read_file_range가 한 번에 반환하는 최대 라인 수
const defaultContextWindow = 32768; // contextWindow 미설정 시 기본값(토큰). 최신 로컬 모델
// (gemma3/4·qwen2.5/3·llama3.x)은 ≥32k라, 옛 8k 기본값은
// 작업 기억을 매 턴 압축으로 날려 루프/망각을 유발했다.
const FETCH_MAX_CHARS = 8000; // fetch_url이 반환하는 본문 상한(chars)
const FETCH_TIMEOUT_MS = 30_000; // fetch_url 요청 타임아웃
const MAX_VERIFY_ATTEMPTS = 2; // 자동 검증 실패 → 모델 재시도 허용 횟수
const COMPACT_THRESHOLD_RATIO = 0.75; // 컨텍스트 창의 이 비율을 넘으면 자동 압축
const COMPACT_KEEP_TAIL = 4; // 압축 시 원문을 유지할 최근 메시지 수
const COMPACT_MIN_MESSAGES = 8; // 이보다 짧은 대화는 압축하지 않음
const COMPACT_TRANSCRIPT_MAX = 12000; // 요약 요청에 넣을 기록 상한(chars)
let loadedSkills = [];
let activeCheckpoint; // 현재 턴의 파일 백업을 수집할 대상
const useColor = Boolean(output.isTTY && !process.env.NO_COLOR);
let spinnerPaused = false;
let sessionKeysSuspended = false; // selectOption 픽커 동작 중 세션 전역 키(Esc/Ctrl+C) 무시
// ── 컬러 팔레트 ─────────────────────────────────────────────────────────────────
// 표준 ANSI 16색만 쓴다 — 사용자의 터미널 테마 색으로 렌더되므로 밝은/어두운 배경 어디서도
// 항상 읽힌다(고정 hex는 한쪽 배경에서 안 보이는 문제가 있어 폐기). 본문 텍스트는 색을 입히지
// 않고 터미널 기본 전경색을 쓴다. Compose 느낌은 색이 아니라 구조(카드/칩/스낵바)로 낸다.
const colors = {
    reset: useColor ? "\x1b[0m" : "",
    bold: useColor ? "\x1b[1m" : "",
    dim: useColor ? "\x1b[2m" : "",
    cyan: useColor ? "\x1b[36m" : "", // 주 강조(어시스턴트 ●, 프롬프트 ❯, ◆/▸/✦)
    brightCyan: useColor ? "\x1b[36m" : "", // 동일 강조(과도한 밝기 방지)
    green: useColor ? "\x1b[32m" : "", // 성공(OK, 검증 통과, diff +)
    yellow: useColor ? "\x1b[33m" : "", // 경고
    red: useColor ? "\x1b[31m" : "", // 오류(diff -)
    gray: useColor ? "\x1b[90m" : "" // 보조 텍스트·테두리
};
const reverse = useColor ? "\x1b[7m" : ""; // 반전 비디오: 칩/스낵바 pill(테마색 기반이라 항상 가독)
const ignoredDirs = new Set([
    ".git",
    "node_modules",
    "dist",
    "build",
    ".next",
    ".turbo",
    "coverage",
    ".gara"
]);
// Built-in 도구들. 각 execute는 기존 runTool 분기 로직을 그대로 옮긴 것이다.
// (실제 작업 함수 listFiles/readWorkspaceFile/... 는 함수 선언이라 hoisting되어 안전.)
// update_plan의 status 동의어를 표준화한다(작은 모델의 표기 변형 흡수).
export function normalizePlanStatus(raw) {
    const s = typeof raw === "string" ? raw.toLowerCase().trim() : "";
    if (["done", "complete", "completed", "finished", "ok", "x", "checked"].includes(s))
        return "done";
    if (["in_progress", "in-progress", "inprogress", "doing", "current", "active", "wip", "started", "running"].includes(s)) {
        return "in_progress";
    }
    return "pending";
}
// update_plan 입력 정규화: 객체 배열/문자열 배열/줄바꿈 문자열 모두 흡수한다.
export function normalizePlanSteps(raw) {
    const items = Array.isArray(raw)
        ? raw
        : typeof raw === "string"
            ? raw
                .split("\n")
                .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, "")) // 불릿/번호 제거
                .filter((line) => line.trim())
            : [];
    const steps = [];
    for (const item of items) {
        if (typeof item === "string") {
            if (item.trim())
                steps.push({ title: item.trim(), status: "pending" });
            continue;
        }
        if (item && typeof item === "object") {
            const o = item;
            const title = [o.title, o.step, o.task, o.name, o.description].find((v) => typeof v === "string" && v.trim().length > 0);
            if (!title)
                continue;
            steps.push({ title: title.trim(), status: normalizePlanStatus(o.status) });
        }
    }
    return steps.slice(0, 20); // 폭주 방지
}
// HTML을 모델이 읽기 좋은 평문으로 변환한다(zero-dep, 정규식 기반 최선 노력).
// script/style/주석 제거 → 블록 종료 태그를 줄바꿈으로 → 태그 제거 → 엔티티 복원 → 공백 정리.
export function htmlToText(html) {
    let text = html
        .replace(/<script[\s\S]*?<\/script\s*>/gi, " ")
        .replace(/<style[\s\S]*?<\/style\s*>/gi, " ")
        .replace(/<!--[\s\S]*?-->/g, " ");
    text = text
        .replace(/<\s*li[^>]*>/gi, "\n- ")
        .replace(/<\s*(?:br|\/p|\/div|\/h[1-6]|\/tr|\/table|\/section|\/article|\/ul|\/ol|\/blockquote|\/pre)[^>]*>/gi, "\n")
        .replace(/<[^>]+>/g, " ");
    text = text
        .replace(/&nbsp;/gi, " ")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&apos;|&#0*39;/gi, "'")
        .replace(/&#(\d+);/g, (match, code) => {
        const n = Number(code);
        return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
    })
        .replace(/&amp;/gi, "&"); // &amp;는 마지막에(이중 디코딩 방지)
    // 라인 내 공백 압축 + 연속 빈 줄을 1개로
    const lines = text.split("\n").map((line) => line.replace(/[ \t\r]+/g, " ").trim());
    const out = [];
    for (const line of lines) {
        if (line || out[out.length - 1] !== "")
            out.push(line);
    }
    return out.join("\n").trim();
}
// 모델에게 돌려줄 체크리스트 표현([x]/[>]/[ ]). printToolResult가 이 형태를 색상으로 렌더한다.
export function renderPlan(steps) {
    return steps
        .map((s) => `${s.status === "done" ? "[x]" : s.status === "in_progress" ? "[>]" : "[ ]"} ${s.title}`)
        .join("\n");
}
const builtinToolProvider = {
    name: "builtin",
    loadTools() {
        return [
            {
                name: "list_files",
                description: "List files in the workspace directory",
                inputSchema: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Optional relative path within the workspace" }
                    }
                },
                async execute(args) {
                    const pathArg = pickString(args, ["path", "file", "filename", "filepath", "file_path"]);
                    return await listFiles(pathArg ?? ".");
                }
            },
            {
                name: "read_file",
                description: "Read the content of a file in the workspace",
                inputSchema: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Relative path to the file" }
                    },
                    required: ["path"]
                },
                async execute(args, ctx) {
                    const pathArg = pickString(args, ["path", "file", "filename", "filepath", "file_path"]);
                    const p = requireArg(pathArg, "path", `read_file usage: {"path":"relative path"}`);
                    if (isImagePath(p)) {
                        const full = resolveWorkspacePath(p);
                        if (!existsSync(full)) {
                            throw new Error(`No image at '${p}'. Use list_files to find the real location.`);
                        }
                        ctx.attachments?.push(await readImageBase64(full));
                        return `Read and attached image '${p}'. Look at the attached image and answer.`;
                    }
                    const content = await readWorkspaceFile(p);
                    // 대용량 파일은 이후 컨텍스트 단계에서 잘리므로, 범위 읽기로 유도한다.
                    if (content.length > 6000) {
                        const totalLines = content.split("\n").length;
                        return (`[File '${p}' is large (${totalLines} lines). If this output is cut off, ` +
                            `use read_file_range with specific line ranges instead.]\n\n${content}`);
                    }
                    return content;
                }
            },
            {
                name: "read_file_range",
                description: `Read a text file by 1-based line range (max ${MAX_RANGE_LINES} lines). Prefer this over read_file for large files.`,
                inputSchema: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Relative path to the file" },
                        start: { type: "number", description: "1-based start line (default 1)" },
                        end: {
                            type: "number",
                            description: `1-based end line, inclusive (default: end of file, capped at ${MAX_RANGE_LINES} lines)`
                        }
                    },
                    required: ["path"]
                },
                async execute(args) {
                    const pathArg = pickString(args, ["path", "file", "filename", "filepath", "file_path"]);
                    const p = requireArg(pathArg, "path", `read_file_range usage: {"path":"relative path","start":1,"end":120}`);
                    if (isImagePath(p) || isNonTextPath(p)) {
                        throw new Error(`read_file_range supports text files only; '${p}' looks binary. Use read_file for images.`);
                    }
                    const fullPath = resolveWorkspacePath(p); // 워크스페이스 밖 접근 차단(기존 안전장치)
                    const info = await stat(fullPath);
                    if (!info.isFile())
                        throw new Error(`${p} is not a file.`);
                    const lines = (await readFile(fullPath, "utf8")).split("\n");
                    const total = lines.length;
                    // start: 1-based, 1 미만이면 1로 클램핑
                    let start = Math.trunc(pickNumber(args, ["start", "from", "begin", "start_line", "startLine"]) ?? 1);
                    if (start < 1)
                        start = 1;
                    if (start > total) {
                        throw new Error(`read_file_range: start (${start}) is beyond end of file ('${p}' has ${total} lines).`);
                    }
                    // end 미지정 → EOF까지(이후 MAX_RANGE_LINES로 상한). 지정 시 end < start면 에러.
                    const endArg = pickNumber(args, ["end", "to", "finish", "end_line", "endLine"]);
                    const wantEnd = endArg === undefined ? total : Math.trunc(endArg);
                    if (wantEnd < start) {
                        throw new Error(`read_file_range: end (${wantEnd}) must be >= start (${start}).`);
                    }
                    let end = Math.min(wantEnd, total); // EOF 클램핑
                    let truncated = false;
                    if (end - start + 1 > MAX_RANGE_LINES) {
                        end = start + MAX_RANGE_LINES - 1; // 최대 라인 수 초과분 잘라냄
                        truncated = true;
                    }
                    const body = lines.slice(start - 1, end).map((line, i) => `L${start + i}: ${line}`).join("\n");
                    const requestedLabel = endArg === undefined ? `${start}-EOF` : `${start}-${Math.trunc(endArg)}`;
                    const header = `File: ${p}\n` +
                        `Requested range: ${requestedLabel}\n` +
                        `Returned range: ${start}-${end}\n` +
                        `Total lines: ${total}`;
                    let out = `${header}\n\n${body}`;
                    if (truncated) {
                        out += `\n\n[Truncated to ${MAX_RANGE_LINES} lines (max). Call read_file_range again with start=${end + 1} to continue.]`;
                    }
                    return out;
                }
            },
            {
                name: "search",
                description: "Search for text within files in the workspace",
                inputSchema: {
                    type: "object",
                    properties: {
                        query: { type: "string", description: "Text to search for" },
                        path: { type: "string", description: "Optional relative path to limit the search" }
                    },
                    required: ["query"]
                },
                async execute(args) {
                    const pathArg = pickString(args, ["path", "file", "filename", "filepath", "file_path"]);
                    const query = pickString(args, ["query", "text", "q", "pattern"]);
                    return await searchFiles(requireArg(query, "query", `search usage: {"query":"text to find","path":"optional"}`), pathArg ?? ".");
                }
            },
            {
                name: "edit_file",
                description: "Edit a file by replacing specific text",
                inputSchema: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Relative path to the file" },
                        find: { type: "string", description: "Exact text to find and replace" },
                        replace: { type: "string", description: "Replacement text" }
                    },
                    required: ["path", "find", "replace"]
                },
                async execute(args, ctx) {
                    const pathArg = pickString(args, ["path", "file", "filename", "filepath", "file_path"]);
                    const p = requireArg(pathArg, "path", `edit_file usage: {"path":...,"find":...,"replace":...}`);
                    const find = pickString(args, ["find", "search", "old"]);
                    const content = pickString(args, ["content", "text", "body", "data"]);
                    // find 없이 content가 오면(작은 모델이 흔히 그럼) 전체 덮어쓰기로 자동 처리
                    if (!find && content !== undefined) {
                        return await writeWorkspaceFile(p, sanitizeSourceControlChars(p, content), ctx.options);
                    }
                    if (!find) {
                        throw new Error(`edit_file needs find and replace. To rewrite the whole file, use write_file({"path":"${pathArg}","content":"full content"}).`);
                    }
                    return await editFile(p, find, pickString(args, ["replace", "replacement", "new"]) ?? "", ctx.options);
                }
            },
            {
                name: "write_file",
                description: "Write or create a file with the given content",
                inputSchema: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Relative path to the file" },
                        content: { type: "string", description: "Full file content to write" }
                    },
                    required: ["path", "content"]
                },
                async execute(args, ctx) {
                    const pathArg = pickString(args, ["path", "file", "filename", "filepath", "file_path"]);
                    return await writeWorkspaceFile(requireArg(pathArg, "path", `write_file usage: {"path":"relative path","content":"full content"}`), sanitizeSourceControlChars(pathArg ?? "", requireArg(pickString(args, ["content", "text", "body", "data"]), "content", `write_file needs content.`)), ctx.options);
                }
            },
            {
                name: "shell",
                description: "Run a shell command in the workspace directory",
                inputSchema: {
                    type: "object",
                    properties: {
                        command: { type: "string", description: "Shell command to execute" }
                    },
                    required: ["command"]
                },
                async execute(args, ctx) {
                    const command = pickString(args, ["command", "cmd", "shell"]);
                    return await runShell(requireArg(command, "command", `shell usage: {"command":"command to run"}`), ctx.options, ctx.signal);
                }
            },
            {
                name: "use_skill",
                description: "Load the full instructions of a named skill before performing a task it covers",
                inputSchema: {
                    type: "object",
                    properties: {
                        name: { type: "string", description: "The skill name to load" }
                    },
                    required: ["name"]
                },
                async execute(args) {
                    return useSkill(requireArg(pickString(args, ["name", "skill"]), "name", `use_skill usage: {"name":"skill name"}`));
                }
            },
            {
                name: "apply_patch",
                description: "Apply a unified diff (git diff format) to workspace files. Shows a preview and asks for approval; only applies if `git apply --check` passes.",
                inputSchema: {
                    type: "object",
                    properties: {
                        patch: { type: "string", description: "Unified diff text (git diff format, with a/ and b/ paths)" }
                    },
                    required: ["patch"]
                },
                async execute(args, ctx) {
                    const patch = requireArg(pickString(args, ["patch", "diff", "content"]), "patch", `apply_patch usage: {"patch":"<unified diff>"}`);
                    const state = await gitRepoState(ctx.signal);
                    if (state === "no-git")
                        throw new Error("git is not available on PATH. apply_patch requires git.");
                    if (state === "not-repo")
                        throw new Error(`Not a git repository: ${cwd}. apply_patch requires a git workspace.`);
                    // 경로 파싱 + 안전성 검증(절대경로/.. 거부, 워크스페이스 밖 차단)
                    const paths = parsePatchPaths(patch);
                    if (!paths.length) {
                        throw new Error("apply_patch: no file paths found. Provide a unified diff in git diff format.");
                    }
                    for (const p of paths) {
                        if (path.isAbsolute(p) || p.split(/[\\/]/).includes("..")) {
                            throw new Error(`apply_patch: refusing unsafe path '${p}' (absolute or parent traversal).`);
                        }
                        resolveWorkspacePath(p); // 워크스페이스 밖이면 throw
                    }
                    const tmp = path.join(os.tmpdir(), `gara-patch-${process.pid}-${Date.now()}.patch`);
                    try {
                        await writeFile(tmp, patch, "utf8");
                        // dry-run: --check가 통과해야만 진행(runShellDirect는 종료코드를 안 주므로 sentinel로 판별)
                        const check = await runShellDirect(`git apply --check "${tmp}" && echo __GARA_OK__ || echo __GARA_FAIL__`, ctx.signal, 60_000);
                        if (!check.includes("__GARA_OK__")) {
                            throw new Error(`apply_patch dry-run failed (git apply --check):\n${check.replace("__GARA_FAIL__", "").trim()}`);
                        }
                        // diff preview → 승인(거절 시 throw, --yes면 자동 통과) → 실제 적용
                        output.write("\n");
                        printDiff(patch);
                        await confirm(t("confirm_patch", paths.join(", ")), ctx.options);
                        for (const p of paths)
                            recordFileBackup(resolveWorkspacePath(p)); // /rewind용 백업
                        const applied = await runShellDirect(`git apply "${tmp}" && echo __GARA_OK__ || echo __GARA_FAIL__`, ctx.signal, 120_000);
                        if (!applied.includes("__GARA_OK__")) {
                            throw new Error(`apply_patch failed:\n${applied.replace("__GARA_FAIL__", "").trim()}`);
                        }
                        return `Applied patch to ${paths.length} file(s): ${paths.join(", ")}`;
                    }
                    finally {
                        await rm(tmp, { force: true }).catch(() => undefined);
                    }
                }
            },
            {
                name: "git_diff",
                description: "Show the git diff of the workspace (read-only). Optionally limit to a path or show staged changes.",
                inputSchema: {
                    type: "object",
                    properties: {
                        path: { type: "string", description: "Optional relative path to limit the diff" },
                        staged: { type: "boolean", description: "Show staged changes (--cached) instead of the working tree" }
                    }
                },
                async execute(args, ctx) {
                    const state = await gitRepoState(ctx.signal);
                    if (state === "no-git")
                        throw new Error("git is not available on PATH. git_diff requires git.");
                    if (state === "not-repo")
                        throw new Error(`Not a git repository: ${cwd}. git_diff requires a git workspace.`);
                    const staged = args.staged === true || args.staged === "true";
                    const pathArg = pickString(args, ["path", "file", "filename", "filepath", "file_path"]);
                    let cmd = `git --no-pager diff${staged ? " --cached" : ""}`;
                    if (pathArg) {
                        resolveWorkspacePath(pathArg); // 워크스페이스 밖 차단
                        cmd += ` -- "${pathArg}"`;
                    }
                    return await runShellDirect(cmd, ctx.signal, 60_000);
                }
            },
            {
                name: "update_plan",
                description: "Create or update your step-by-step plan for the current task. Pass the FULL list every time; keep exactly one step in_progress while working and mark steps done as you finish them.",
                inputSchema: {
                    type: "object",
                    properties: {
                        steps: {
                            type: "array",
                            description: "The full plan as an ordered list of steps",
                            items: {
                                type: "object",
                                properties: {
                                    title: { type: "string", description: "Short step description" },
                                    status: {
                                        type: "string",
                                        enum: ["pending", "in_progress", "done"],
                                        description: "Step status (default: pending)"
                                    }
                                },
                                required: ["title"]
                            }
                        }
                    },
                    required: ["steps"]
                },
                async execute(args) {
                    const steps = normalizePlanSteps(args.steps ?? args.plan ?? args.todos ?? args.tasks);
                    if (!steps.length) {
                        throw new Error(`update_plan usage: {"steps":[{"title":"...","status":"pending|in_progress|done"}]}`);
                    }
                    const done = steps.filter((s) => s.status === "done").length;
                    return `Plan updated (${done}/${steps.length} done):\n${renderPlan(steps)}`;
                }
            },
            {
                name: "task",
                description: "Delegate a self-contained subtask to a subagent with its own fresh context and tool access. Best for broad exploration or analysis across many files, whose intermediate output would flood your context. You receive ONLY the subagent's final report.",
                inputSchema: {
                    type: "object",
                    properties: {
                        task: {
                            type: "string",
                            description: "Complete, self-contained task description: the goal, any relevant paths or hints, and exactly what the final report must contain"
                        }
                    },
                    required: ["task"]
                },
                async execute(args, ctx) {
                    const taskPrompt = requireArg(pickString(args, ["task", "prompt", "description", "query", "instruction"]), "task", `task usage: {"task":"self-contained task description"}`);
                    const report = await runSubagentTask(taskPrompt, ctx.options, ctx.signal);
                    return `Subagent report:\n${report}`;
                }
            },
            {
                name: "fetch_url",
                description: "Fetch a web page or API over HTTP GET and return its readable text (HTML is converted to plain text). Use for documentation, articles, changelogs, or JSON APIs.",
                inputSchema: {
                    type: "object",
                    properties: {
                        url: { type: "string", description: "The http(s) URL to fetch" }
                    },
                    required: ["url"]
                },
                async execute(args, ctx) {
                    const raw = requireArg(pickString(args, ["url", "link", "uri", "address", "href"]), "url", `fetch_url usage: {"url":"https://example.com/page"}`);
                    let url;
                    try {
                        url = new URL(raw.trim());
                    }
                    catch {
                        throw new Error(`fetch_url: invalid URL '${raw}'.`);
                    }
                    if (url.protocol !== "http:" && url.protocol !== "https:") {
                        throw new Error(`fetch_url supports only http/https URLs (got '${url.protocol}').`);
                    }
                    // 자체 타임아웃 + 바깥 취소(ESC) 신호를 하나의 컨트롤러로 합친다.
                    const controller = new AbortController();
                    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
                    const onOuterAbort = () => controller.abort();
                    ctx.signal?.addEventListener("abort", onOuterAbort, { once: true });
                    try {
                        const response = await fetch(url, {
                            signal: controller.signal,
                            redirect: "follow",
                            headers: {
                                "user-agent": "gara-cli",
                                accept: "text/html,application/json,text/plain,*/*"
                            }
                        });
                        const contentType = response.headers.get("content-type") ?? "";
                        if (!response.ok) {
                            const body = await response.text().catch(() => "");
                            throw new Error(`fetch_url: HTTP ${response.status} for ${url}\n${clampForContext(body, 500)}`);
                        }
                        if (/image|video|audio|octet-stream|pdf|zip|font/i.test(contentType)) {
                            throw new Error(`fetch_url: unsupported binary content-type '${contentType}'.`);
                        }
                        const bodyText = await response.text();
                        const isHtml = /html/i.test(contentType) || /^\s*<(?:!doctype|html)/i.test(bodyText);
                        const text = isHtml ? htmlToText(bodyText) : bodyText;
                        const truncated = text.length > FETCH_MAX_CHARS;
                        const header = `URL: ${response.url}\n` +
                            `Status: ${response.status}\n` +
                            `Content-Type: ${contentType || "unknown"}` +
                            (truncated ? `\n[Truncated to ${FETCH_MAX_CHARS} of ${text.length.toLocaleString()} chars]` : "");
                        return `${header}\n\n${truncated ? text.slice(0, FETCH_MAX_CHARS) : text}`;
                    }
                    catch (error) {
                        // 타임아웃에 의한 abort는 명확한 메시지로 바꾼다(사용자 취소는 그대로 전파).
                        if (controller.signal.aborted && !ctx.signal?.aborted) {
                            throw new Error(`fetch_url: timed out after ${Math.round(FETCH_TIMEOUT_MS / 1000)}s for ${url}.`);
                        }
                        throw error;
                    }
                    finally {
                        clearTimeout(timer);
                        ctx.signal?.removeEventListener("abort", onOuterAbort);
                    }
                }
            }
        ];
    }
};
// runAgent/recap은 이 레지스트리만 바라본다(구체 도구 구현은 알지 못함).
// (export는 테스트용 — 등록 일관성 검증)
export const toolRegistry = createToolRegistry([builtinToolProvider]);
// 모델 태그에 명시된 파라미터 크기가 8B 이하이면 경량 모드를 쓴다.
// 크기를 알 수 없는 latest/custom 태그는 기존 동작을 유지한다.
export function isSmallModel(model) {
    const match = model.toLowerCase().match(/(?:^|[:_\-])(\d+(?:\.\d+)?)b(?:$|[:_.\-])/);
    return match ? Number(match[1]) <= 8 : false;
}
export function toolSpecsForModel(registry, model, small = isSmallModel(model)) {
    const specs = registry.specs();
    // 일부 8B 모델/서버 조합은 native tools가 있으면 빈 응답을 반환한다. 소형 모델은
    // 시스템 프롬프트의 단순 JSON 액션 프로토콜을 사용하고 스키마는 보내지 않는다.
    return small ? [] : specs;
}
// 작은 모델은 서로 다른 provider가 같은 파일을 중복 주입하지 않게 하고, 항목 수와
// 전체 문자 수를 함께 제한한다. 마지막 항목은 예산에 맞춰 자르되 출처 경로는 보존한다.
export function limitContextForModel(items, model, small = isSmallModel(model)) {
    if (!small)
        return items;
    const seenPaths = new Set();
    const limited = [];
    let used = 0;
    for (const item of items) {
        if (limited.length >= SMALL_MODEL_MAX_CONTEXT_ITEMS || used >= SMALL_MODEL_CONTEXT_BUDGET)
            break;
        if (item.path && seenPaths.has(item.path))
            continue;
        if (item.path)
            seenPaths.add(item.path);
        const remaining = SMALL_MODEL_CONTEXT_BUDGET - used;
        const content = item.content.length > remaining ? item.content.slice(0, remaining) : item.content;
        if (!content.trim())
            break;
        limited.push({ ...item, content });
        used += content.length;
    }
    return limited;
}
// 서브에이전트용 레지스트리: task 자신은 제외한다(재귀 위임 방지 — 깊이 1 고정).
const subagentToolProvider = {
    name: "builtin-subagent",
    loadTools: () => builtinToolProvider.loadTools().filter((tool) => tool.name !== "task")
};
export const subagentToolRegistry = createToolRegistry([subagentToolProvider]);
// RAG를 ContextProvider로 감싼다(구현 retrieveContext는 index.ts에 그대로 — 향후 provider 추가 지점).
const ragContextProvider = {
    name: "rag",
    retrieve: (req) => retrieveContext(req.query, req.config, req.signal)
};
// 읽기 전용 git 변경파일 provider. 자체 조건(git repo + 변경 존재)으로 게이트한다.
const gitContextProvider = {
    name: "git",
    retrieve: (req) => retrieveGitChangedFiles(req.signal)
};
// 읽기 전용 filename provider. embedModel 없이 쿼리 토큰 ↔ 파일 경로 매칭으로 동작.
const filenameContextProvider = {
    name: "filename",
    retrieve: (req) => retrieveFilenameMatches(req.query)
};
// 읽기 전용 symbol provider. TS/JS 내용을 정규식 스캔해 심볼 이름 ↔ 쿼리 토큰 매칭.
const symbolContextProvider = {
    name: "symbol",
    retrieve: (req) => retrieveSymbolMatches(req.query, req.signal)
};
// cap = 네 provider per-provider cap의 합 → 어떤 provider도 개수로 서로를 밀어내지 않는다.
const contextManager = createContextManager([ragContextProvider, gitContextProvider, filenameContextProvider, symbolContextProvider], RAG_TOP_K + GIT_MAX_FILES + FILENAME_MAX_FILES + SYMBOL_MAX_FILES);
const agentDeps = { llm: ollama, tools: toolRegistry, context: contextManager };
async function main() {
    const parsed = parseArgs(process.argv.slice(2));
    // UI 언어를 먼저 결정한다(config.language > OS 로케일 > en).
    applyLanguage(await loadConfig().catch(() => ({})));
    if (parsed.command === "help" || parsed.flags.help || parsed.flags.h) {
        printUsage();
        return;
    }
    if (parsed.command === "setup" || shouldRunFirstSetup(parsed)) {
        await setup();
        if (parsed.command === "setup")
            return;
    }
    if (parsed.command === "config") {
        await configCommand(parsed);
        return;
    }
    if (parsed.command === "models") {
        await modelsCommand(await loadOptions(parsed));
        return;
    }
    if (parsed.command === "doctor") {
        await doctorCommand(await loadOptions(parsed));
        return;
    }
    if (parsed.command === "update") {
        await updateCommand(await loadOptions(parsed), parsed.flags.check === true);
        return;
    }
    if (parsed.command === "index") {
        await indexCommand(await loadOptions(parsed), parsed.values);
        return;
    }
    const options = await loadOptions(parsed);
    await maybeNotifyUpdate(options);
    loadedSkills = await loadSkills().catch(() => []);
    await detectInstalledTools().catch(() => []); // 환경 인지: 설치 도구 1회 감지(시스템 프롬프트 주입)
    if (!options.prompt) {
        await startInteractive(options);
        return;
    }
    await runAgent(options, { ...agentDeps, llm: selectProvider(options) });
}
function shouldRunFirstSetup(parsed) {
    const setupFreeCommands = new Set(["help", "config", "update", "index"]);
    return !existsSync(configPath) && !setupFreeCommands.has(parsed.command);
}
async function selectOption(nonTty, title, choices, defaultIndex = 0) {
    console.log(`  ${title}`);
    if (nonTty) {
        choices.forEach((c, i) => console.log(`    ${i + 1}. ${c.label}${c.hint ? `  (${c.hint})` : ""}`));
        const answer = (await questionOrDefault(nonTty, `  > [${defaultIndex + 1}]: `, "")).trim();
        const n = Number(answer);
        return Number.isInteger(n) && n >= 1 && n <= choices.length ? n - 1 : defaultIndex;
    }
    return await new Promise((resolve) => {
        let index = Math.min(Math.max(defaultIndex, 0), choices.length - 1);
        let rendered = false;
        const render = () => {
            if (rendered)
                output.write(`\x1b[${choices.length + 1}A`);
            for (let i = 0; i < choices.length; i++) {
                const sel = i === index;
                const marker = sel ? `${colors.cyan}❯ ◉${colors.reset}` : `  ${colors.gray}○${colors.reset}`;
                const label = sel ? `${colors.bold}${choices[i].label}${colors.reset}` : choices[i].label;
                const hint = choices[i].hint ? `  ${colors.gray}${choices[i].hint}${colors.reset}` : "";
                output.write(`\x1b[2K    ${marker} ${label}${hint}\n`);
            }
            output.write(`\x1b[2K    ${colors.gray}${t("select_help")}${colors.reset}\n`);
            rendered = true;
        };
        emitKeypressEvents(input);
        const wasRaw = Boolean(input.isRaw);
        sessionKeysSuspended = true; // 인터랙티브 세션 안이라면 전역 Esc/Ctrl+C 핸들러를 잠재운다
        if (!wasRaw) {
            input.setRawMode(true);
            input.resume();
        }
        output.write("\x1b[?25l"); // 커서 숨김
        const cleanup = () => {
            input.off("keypress", onKey);
            sessionKeysSuspended = false;
            if (!wasRaw) {
                // standalone(setup 등)에서만 스트림을 정리 — 세션의 raw/flow 상태는 건드리지 않는다
                input.setRawMode(false);
                input.pause();
            }
            output.write("\x1b[?25h");
        };
        const onKey = (_chunk, key) => {
            if (key.ctrl && key.name === "c") {
                cleanup();
                output.write("\n");
                process.exit(130);
            }
            if (key.name === "up" || key.sequence === "k") {
                index = (index - 1 + choices.length) % choices.length;
                render();
                return;
            }
            if (key.name === "down" || key.sequence === "j") {
                index = (index + 1) % choices.length;
                render();
                return;
            }
            const num = Number(key.sequence);
            if (Number.isInteger(num) && num >= 1 && num <= choices.length) {
                index = num - 1;
                render();
                return;
            }
            if (key.name === "return" || key.name === "enter") {
                cleanup();
                resolve(index);
                return;
            }
            if (key.name === "escape") {
                cleanup();
                resolve(-1);
            }
        };
        input.on("keypress", onKey);
        render();
    });
}
function setupStepHeader(step, total, title) {
    console.log("");
    console.log(`${colors.cyan}◆${colors.reset} ${colors.bold}${title}${colors.reset} ${colors.gray}(${step}/${total})${colors.reset}`);
}
async function setup() {
    const current = await loadConfig();
    // TTY에서는 텍스트 질문마다 readline을 짧게 열고 닫는다(셀렉트의 keypress와 충돌 방지).
    // 비TTY(파이프)는 기존 방식대로 답변 스트림을 순서대로 소비한다.
    const nonTty = input.isTTY ? undefined : await createPrompt();
    const askText = async (label, fallback) => {
        if (nonTty)
            return ask(nonTty, label, fallback);
        const rl = createInterface({ input, output });
        try {
            const answer = (await rl.question(`  ${label} [${fallback}]: `)).trim();
            return answer || fallback;
        }
        catch {
            return fallback;
        }
        finally {
            rl.close();
        }
    };
    const askHidden = async (label, fallback) => {
        if (nonTty)
            return askSecret(nonTty, label, fallback);
        const shown = fallback ? t("val_set") : t("val_none");
        const rl = createInterface({ input, output });
        try {
            const answer = (await rl.question(`  ${label} [${shown}]: `)).trim();
            return answer || fallback;
        }
        catch {
            return fallback;
        }
        finally {
            rl.close();
        }
    };
    const cancelled = () => {
        console.log("");
        printWarn(t("setup_cancelled"));
    };
    const TOTAL = 6;
    printHeader(t("setup_title"));
    try {
        // 1/6 언어
        setupStepHeader(1, TOTAL, t("setup_lang"));
        const langIdx = await selectOption(nonTty, t("setup_pick_one"), [
            { label: "한국어" },
            { label: "English" }
        ], currentLang === "ko" ? 0 : 1);
        if (langIdx < 0)
            return cancelled();
        const language = langIdx === 0 ? "ko" : "en";
        currentLang = language; // 이후 단계 문구가 선택 언어로 표시된다
        // 2/6 백엔드
        setupStepHeader(2, TOTAL, t("setup_provider"));
        const providerIdx = await selectOption(nonTty, t("setup_pick_one"), [
            { label: "Ollama / Open WebUI", hint: t("setup_provider_ollama_hint") },
            { label: t("setup_provider_openai"), hint: "/v1/chat/completions" }
        ], current.provider === "openai-compatible" ? 1 : 0);
        if (providerIdx < 0)
            return cancelled();
        const provider = providerIdx === 1 ? "openai-compatible" : undefined;
        // 3/6 서버 주소
        setupStepHeader(3, TOTAL, t("setup_host"));
        const host = await askText(t("setup_host_label"), current.host);
        // Open WebUI 계정/키 발급 안내(키가 없을 때만)
        if (!current.apiKey && !provider) {
            const webBase = webUiBase(host);
            console.log("");
            console.log(`  ${colors.bold}1.${colors.reset} ${t("setup_step1")}:  ${colors.cyan}${webBase}${colors.reset}`);
            console.log(`  ${colors.bold}2.${colors.reset} ${t("setup_step2")}`);
            console.log(`  ${colors.bold}3.${colors.reset} ${t("setup_step3")}`);
            const open = await askText(t("setup_open_browser"), "n");
            if (/^y(es)?$/i.test(open.trim())) {
                await openInBrowser(webBase);
                printDim(t("setup_paste_key"));
            }
        }
        // 4/6 API 키
        setupStepHeader(4, TOTAL, t("setup_apikey"));
        const apiKey = await askHidden(t("setup_apikey_label"), current.apiKey ?? "");
        // 5/6 모델 — 서버에서 목록을 받아와 고른다(실패 시 직접 입력)
        setupStepHeader(5, TOTAL, t("setup_model"));
        let model = "";
        const fetching = startActivity("모델", t("setup_fetch_models"));
        let names = [];
        try {
            names = await fetchModelNames({ host, apiKey: apiKey || undefined, provider });
        }
        catch {
            names = [];
        }
        finally {
            fetching.stop();
        }
        if (names.length) {
            const MAX_LISTED = 15;
            const listed = names.slice(0, MAX_LISTED);
            const choices = [
                ...listed.map((n) => ({ label: n, hint: n === current.model ? t("setup_current_mark") : undefined })),
                { label: t("setup_manual_entry"), hint: names.length > MAX_LISTED ? t("setup_more_models", names.length - MAX_LISTED) : undefined }
            ];
            const defaultIdx = Math.max(0, listed.indexOf(current.model));
            const modelIdx = await selectOption(nonTty, t("setup_pick_model"), choices, defaultIdx);
            if (modelIdx < 0)
                return cancelled();
            model = modelIdx < listed.length ? listed[modelIdx] : await askText(t("setup_model_label"), current.model);
        }
        else {
            printDim(`  ${t("setup_fetch_fail")}`);
            model = await askText(t("setup_model_label"), current.model);
        }
        // 6/6 에이전트 최대 단계
        setupStepHeader(6, TOTAL, t("setup_maxsteps"));
        const maxStepsText = await askText(t("setup_maxsteps_label"), String(current.maxSteps));
        const maxSteps = Number(maxStepsText) || current.maxSteps;
        await saveConfig({
            host,
            model,
            apiKey: apiKey || undefined,
            maxSteps,
            shellTimeout: current.shellTimeout,
            releaseBranch: current.releaseBranch,
            language,
            provider,
            // setup에서 묻지 않는 기존 설정은 그대로 보존(조용한 리셋 방지).
            embedModel: current.embedModel,
            ragSources: current.ragSources,
            contextWindow: current.contextWindow,
            allowedCommands: current.allowedCommands,
            autoVerify: current.autoVerify,
            smallModelMode: current.smallModelMode
        });
        // 완료 요약(안드로이드 마지막 화면풍)
        console.log("");
        printOk(t("setup_done_title"));
        const row = (label, value) => console.log(`  ${colors.gray}${label.padEnd(10)}${colors.reset}${value}`);
        row("language", language === "ko" ? "한국어" : "English");
        row("provider", provider ?? "ollama");
        row("host", host);
        row("model", model);
        row("apiKey", apiKey ? t("val_set") : t("val_none"));
        row("maxSteps", String(maxSteps));
        printDim(t("setup_saved", configPath));
    }
    finally {
        nonTty?.close();
    }
}
async function createPrompt() {
    if (input.isTTY) {
        const rl = createInterface({ input, output });
        return {
            question: (query) => rl.question(query),
            close: () => rl.close()
        };
    }
    const answers = (await readStdin()).split(/\r?\n/);
    let index = 0;
    return {
        question: async (query) => {
            output.write(query);
            return answers[index++] ?? "";
        },
        close: () => undefined
    };
}
function readStdin() {
    return new Promise((resolve) => {
        let data = "";
        input.setEncoding("utf8");
        input.on("data", (chunk) => {
            data += chunk;
        });
        input.on("end", () => resolve(data));
        input.resume();
    });
}
async function ask(prompt, label, fallback) {
    const answer = await questionOrDefault(prompt, `${label} [${fallback}]: `, fallback);
    return answer.trim() || fallback;
}
async function askSecret(prompt, label, fallback) {
    const shownFallback = fallback ? t("val_set") : t("val_none");
    const answer = await questionOrDefault(prompt, `${label} [${shownFallback}]: `, fallback);
    return answer.trim() || fallback;
}
async function questionOrDefault(prompt, query, fallback) {
    try {
        return await prompt.question(query);
    }
    catch {
        return fallback;
    }
}
function isAbortError(error) {
    return error instanceof Error && error.name === "AbortError";
}
async function configCommand(parsed) {
    const subcommand = parsed.values[0] ?? "show";
    if (subcommand === "show") {
        const config = await loadConfig();
        printHeader(t("cfg_title"));
        console.log(JSON.stringify(redactConfig(config), null, 2));
        console.log(`${colors.gray}${t("cfg_path_label", configPath)}${colors.reset}`);
        return;
    }
    if (subcommand === "set") {
        const key = parsed.values[1];
        const value = parsed.values.slice(2).join(" ");
        if (!key || !value) {
            throw new Error(t("cfg_set_usage"));
        }
        const config = await loadConfig();
        if (key === "host")
            config.host = value;
        else if (key === "model")
            config.model = value;
        else if (key === "apiKey")
            config.apiKey = value;
        else if (key === "maxSteps")
            config.maxSteps = Number(value);
        else if (key === "shellTimeout")
            config.shellTimeout = Number(value);
        else if (key === "releaseBranch")
            config.releaseBranch = value;
        else if (key === "language")
            config.language = value === "ko" ? "ko" : "en";
        else if (key === "embedModel")
            config.embedModel = value || undefined;
        else if (key === "provider")
            config.provider = value === "openai-compatible" ? "openai-compatible" : undefined;
        else if (key === "contextWindow")
            config.contextWindow = Number(value) || defaultContextWindow;
        else if (key === "allowedCommands") {
            // 쉼표 구분 목록. "none"이면 비운다.
            const entries = value === "none" ? [] : value.split(",").map((v) => v.trim()).filter(Boolean);
            config.allowedCommands = entries.length ? entries : undefined;
        }
        else if (key === "autoVerify")
            config.autoVerify = value === "false" ? false : undefined;
        else if (key === "smallModelMode") {
            if (!["auto", "on", "off"].includes(value)) {
                throw new Error(t("cfg_small_mode_invalid"));
            }
            config.smallModelMode = value === "auto" ? undefined : value;
        }
        else
            throw new Error(t("cfg_unknown_key", key));
        await saveConfig(config);
        printOk(t("cfg_changed", key));
        return;
    }
    if (subcommand === "path") {
        console.log(configPath);
        return;
    }
    throw new Error(t("cfg_unknown_cmd", subcommand));
}
function printModelList(names, currentModel) {
    printHeader(t("models_title"));
    for (const name of names) {
        const marker = name === currentModel ? "*" : "-";
        console.log(`${marker} ${name}`);
    }
}
// 서버에서 모델 이름 목록을 가져온다(provider-aware). setup 마법사와 models 명령이 공용.
async function fetchModelNames(options) {
    const headers = authHeaders(options);
    const timeout = AbortSignal.timeout(10_000);
    if (options.provider === "openai-compatible") {
        // OpenAI 호환: GET /v1/models → { data: [{ id }] }
        const response = await fetch(openAiModelsUrl(options.host), { headers, signal: timeout });
        if (!response.ok)
            throw new Error(t("models_fail"));
        return parseOpenAiModelNames(await response.json());
    }
    const urls = [
        buildApiUrl(options.host, "/api/tags"),
        new URL("/api/models", stripOllamaPath(options.host))
    ];
    for (const url of urls) {
        const response = await fetch(url, { headers, signal: timeout }).catch(() => null);
        if (!response?.ok)
            continue;
        const names = extractModelNames(await response.json());
        if (names.length)
            return names;
    }
    throw new Error(t("models_fail"));
}
// Ollama /api/show에서 모델 메타(파라미터 크기·양자화·컨텍스트 길이)를 가져온다.
// 실패하거나 OpenAI 호환 백엔드면 undefined(그쪽은 노출 API가 없다).
export function parseModelInfo(json) {
    const data = json;
    if (!data || typeof data !== "object")
        return undefined;
    const params = typeof data.details?.parameter_size === "string" ? data.details.parameter_size : undefined;
    const quant = typeof data.details?.quantization_level === "string" ? data.details.quantization_level : undefined;
    let ctx;
    for (const [k, v] of Object.entries(data.model_info ?? {})) {
        if (k.endsWith(".context_length") && typeof v === "number")
            ctx = v;
    }
    return params || quant || ctx ? { params, quant, ctx } : undefined;
}
const modelInfoCache = new Map();
const modelShowFieldCache = new Map();
export function clearModelInfoCache() {
    modelInfoCache.clear();
    modelShowFieldCache.clear();
}
export async function fetchModelParamSize(options, fetcher = fetch) {
    if (options.provider === "openai-compatible")
        return undefined; // 노출 API 없음
    const key = `${options.provider ?? "ollama"}\n${options.host}\n${options.model}`;
    const cached = modelInfoCache.get(key);
    if (cached)
        return cached;
    // Ollama는 model, 일부 Open WebUI 버전은 name 필드를 요구한다. 호스트별 성공 필드를
    // 기억해 이후 모델 조회에서는 실패 요청을 먼저 보내지 않는다.
    const hostKey = `${options.provider ?? "ollama"}\n${options.host}`;
    const preferred = modelShowFieldCache.get(hostKey);
    const fields = preferred
        ? [preferred, preferred === "model" ? "name" : "model"]
        : ["model", "name"];
    for (const field of fields) {
        try {
            const response = await fetcher(buildApiUrl(options.host, "/api/show"), {
                method: "POST",
                headers: authHeaders(options),
                signal: AbortSignal.timeout(8000),
                body: JSON.stringify({ [field]: options.model })
            });
            if (!response.ok)
                continue;
            const info = parseModelInfo(await response.json());
            if (!info)
                continue;
            modelInfoCache.set(key, info);
            modelShowFieldCache.set(hostKey, field);
            return info;
        }
        catch {
            // 다른 필드 형식도 시도한다. 일시적 실패 결과는 캐시하지 않는다.
        }
    }
    return undefined;
}
export function isSmallParameterSize(params) {
    const match = params?.trim().match(/^(\d+(?:\.\d+)?)\s*B$/i);
    return match ? Number(match[1]) <= 8 : false;
}
export function resolveSmallModelMode(mode, model, params) {
    if (mode === "on")
        return true;
    if (mode === "off")
        return false;
    return isSmallModel(model) || isSmallParameterSize(params);
}
export function shouldRetryWithoutForcedJson(error, forcedJson) {
    return forcedJson && error instanceof Error && /(empty response|빈 응답)/i.test(error.message);
}
async function modelsCommand(options) {
    const names = await fetchModelNames(options);
    if (names.length === 0) {
        printWarn(t("models_no_names"));
        return;
    }
    printModelList(names, options.model);
}
function extractModelNames(data) {
    const names = new Set();
    collectModelNames(data, names);
    return [...names].sort((left, right) => left.localeCompare(right));
}
function collectModelNames(value, names) {
    if (typeof value === "string")
        return;
    if (!value || typeof value !== "object")
        return;
    if (Array.isArray(value)) {
        for (const item of value)
            collectModelNames(item, names);
        return;
    }
    const record = value;
    const name = record.name ?? record.model ?? record.id;
    if (typeof name === "string" && name.trim()) {
        names.add(name);
    }
    const collections = [record.models, record.data];
    for (const collection of collections) {
        if (Array.isArray(collection))
            collectModelNames(collection, names);
    }
}
async function doctorCommand(options) {
    printHeader(t("doctor_title"));
    console.log(`${t("doctor_cfgfile")}  ${configPath}`);
    console.log(`Host       ${options.host}`);
    const info = await fetchModelParamSize(options);
    const modelMeta = info
        ? ` ${colors.gray}(${[info.params, info.quant, info.ctx ? `ctx ${info.ctx.toLocaleString()}` : ""].filter(Boolean).join(" · ")})${colors.reset}`
        : "";
    console.log(`Model      ${options.model}${modelMeta}`);
    console.log(`Provider   ${selectProvider(options).name}`);
    console.log(`API key    ${options.apiKey ? t("val_set") : t("val_none")}`);
    if (options.provider === "openai-compatible") {
        // OpenAI-compatible: 표준 GET /v1/models 도달성만 확인(대용량 목록 본문은 미출력).
        const response = await fetch(openAiModelsUrl(options.host), { headers: authHeaders(options) });
        console.log(`Models     ${response.status}`);
        return;
    }
    const versionUrl = buildApiUrl(options.host, "/api/version");
    const response = await fetch(versionUrl, { headers: authHeaders(options) });
    console.log(`Version    ${response.status}`);
    if (response.ok) {
        console.log(await response.text());
    }
}
async function startInteractive(options) {
    const prompt = await createSessionPrompt();
    let messages = createConversation(options.model);
    if (options.resume) {
        const saved = await loadSavedSession();
        if (saved) {
            messages = [{ role: "system", content: systemPrompt(options.model) }, ...saved]; // 시스템 프롬프트는 항상 최신
            printDim(t("session_resumed", saved.length));
        }
        else {
            printWarn(t("session_none"));
        }
    }
    const checkpoints = [];
    let sessionOptions = { ...options };
    let activeAbort;
    let exitArmed = false;
    let removeKeys = () => undefined;
    setTerminalTitle(sessionOptions);
    printWelcome(sessionOptions);
    // 모델 메타(파라미터 크기 등) — Ollama /api/show에서 best-effort로 가져와 표시.
    const modelInfo = await fetchModelParamSize(sessionOptions);
    if (modelInfo) {
        const meta = [modelInfo.params, modelInfo.quant, modelInfo.ctx ? `ctx ${modelInfo.ctx.toLocaleString()}` : ""]
            .filter(Boolean)
            .join(" · ");
        printDim(t("model_meta", sessionOptions.model, meta));
    }
    const projectInstructions = loadProjectInstructions();
    if (projectInstructions)
        printDim(t("instructions_loaded", projectInstructions.file));
    // RAG 온보딩: embedModel은 있는데 인덱스가 없거나 구버전이면 안내(자동 빌드는 하지 않음)
    if (sessionOptions.embedModel) {
        const idx = await loadRagIndex();
        if (!idx)
            printDim(t("index_suggest"));
        else if (!idx.files)
            printDim(t("index_v1_notice"));
    }
    removeKeys = installInteractiveKeys({
        isRunning: () => Boolean(activeAbort),
        cancel: () => {
            activeAbort?.abort();
            printWarn(t("cancel_request"));
            exitArmed = false;
        },
        exit: () => {
            exitInteractive(prompt, removeKeys);
        },
        armExit: () => {
            if (exitArmed) {
                exitInteractive(prompt, removeKeys);
                return;
            }
            exitArmed = true;
            printDim(t("esc_again"));
        }
    });
    try {
        while (true) {
            const answer = await prompt.question(promptLabel(sessionOptions));
            if (answer === undefined)
                return;
            const line = answer.trim();
            exitArmed = false;
            if (!line)
                continue;
            if (line === "/" || line === "?") {
                printCommandSuggestions();
                continue;
            }
            if (line.startsWith("!")) {
                await runShellSafely(line.slice(1).trim(), sessionOptions);
                continue;
            }
            if (line === "/clear" || line === "/reset") {
                messages = createConversation(sessionOptions.model);
                checkpoints.length = 0;
                await clearSavedSession(); // 이어가기 대상도 함께 초기화
                console.clear();
                printDim(t("ctx_reset"));
                continue;
            }
            if (line === "/rewind" || line.startsWith("/rewind ")) {
                const arg = line.slice("/rewind".length).trim();
                if (!arg) {
                    printRewindList(checkpoints);
                    continue;
                }
                const n = Number(arg);
                if (!Number.isInteger(n) || n < 1 || n > checkpoints.length) {
                    printWarn(t("rewind_range", checkpoints.length));
                    continue;
                }
                messages = await restoreCheckpoint(checkpoints, n - 1);
                void saveSession(messages); // 되돌린 시점을 저장본에도 반영
                printOk(t("rewind_done", n));
                continue;
            }
            if (line === "/recap") {
                activeAbort = new AbortController();
                try {
                    await recapConversation(messages, sessionOptions, activeAbort.signal);
                }
                catch (error) {
                    if (isAbortError(error))
                        printWarn(t("recap_cancelled"));
                    else
                        printWarn(error instanceof Error ? error.message : String(error));
                }
                finally {
                    activeAbort = undefined;
                }
                continue;
            }
            if (line.startsWith("/")) {
                const shouldExit = await runInteractiveCommandSafely(line, sessionOptions);
                if (shouldExit)
                    exitInteractive(prompt, removeKeys);
                const config = await loadConfig();
                sessionOptions = { ...sessionOptions, ...config };
                applyLanguage(config); // /lang·config set language 변경 즉시 반영
                // 언어/모델 변경을 최신 시스템 프롬프트에 즉시 반영한다.
                if (messages[0]?.role === "system") {
                    messages[0].content = systemPrompt(sessionOptions.model);
                }
                continue;
            }
            // 턴 시작 시점의 체크포인트(대화 스냅샷). 파일 백업은 이 턴 동안 수집된다.
            const checkpoint = {
                label: line,
                messages: cloneMessages(messages),
                backups: new Map()
            };
            checkpoints.push(checkpoint);
            activeCheckpoint = checkpoint;
            activeAbort = new AbortController();
            try {
                await runAgent({ ...sessionOptions, prompt: line }, { ...agentDeps, llm: selectProvider(sessionOptions) }, messages, activeAbort.signal);
            }
            catch (error) {
                if (isAbortError(error)) {
                    printWarn(t("request_cancelled"));
                }
                else {
                    throw error;
                }
            }
            finally {
                activeAbort = undefined;
                activeCheckpoint = undefined;
                void saveSession(messages); // 턴 종료마다 세션 영속화(--resume용)
            }
        }
    }
    finally {
        removeKeys();
        prompt.close();
    }
}
function exitInteractive(prompt, removeKeys) {
    removeKeys();
    prompt.close();
    if (input.isTTY && input.isRaw)
        input.setRawMode(false);
    output.write("\x1b[?25h");
    process.exit(0);
}
async function runInteractiveCommandSafely(line, options) {
    try {
        return await runInteractiveCommand(line, options);
    }
    catch (error) {
        printWarn(error instanceof Error ? error.message : String(error));
        return false;
    }
}
async function runShellSafely(command, options) {
    if (!command) {
        console.log(t("shell_usage_bang"));
        return;
    }
    try {
        printHook(await runShellDirect(command));
    }
    catch (error) {
        printWarn(error instanceof Error ? error.message : String(error));
    }
}
function installInteractiveKeys(handlers) {
    if (!input.isTTY)
        return () => undefined;
    emitKeypressEvents(input);
    const previousRawMode = input.isRaw;
    input.setRawMode(true);
    output.write("\x1b[?2004h"); // bracketed paste 활성화(멀티라인 붙여넣기)
    const onKeypress = (_chunk, key) => {
        if (sessionKeysSuspended)
            return; // 픽커가 키를 전유하는 동안 세션 키 무시
        if (key.ctrl && key.name === "c") {
            handlers.exit();
            return;
        }
        if (key.name !== "escape")
            return;
        if (handlers.isRunning())
            handlers.cancel();
        else
            handlers.armExit();
    };
    input.on("keypress", onKeypress);
    return () => {
        input.off("keypress", onKeypress);
        output.write("\x1b[?2004l"); // bracketed paste 비활성화
        input.setRawMode(previousRawMode);
    };
}
function moveCursorUp(lines) {
    if (lines > 0)
        output.write(`\x1b[${lines}A`);
}
async function createSessionPrompt() {
    if (input.isTTY) {
        let closed = false;
        let pendingResolve;
        return {
            question: (query) => {
                if (closed)
                    return Promise.resolve(undefined);
                return new Promise((resolve) => {
                    let buffer = "";
                    let cursorPos = 0; // buffer 내 커서 인덱스(0..buffer.length)
                    let cursorPhysRow = 0; // 직전 렌더 후 커서가 블록 최상단에서 몇 번째 물리 행(wrap 포함)에 있는지
                    pendingResolve = resolve;
                    output.write(`${sectionLine("")}\n`);
                    const contPrefix = `${colors.gray}…${colors.reset} `; // 이어지는 줄 들여쓰기(폭 2, ❯ 와 정렬)
                    const hintText = () => {
                        if (buffer.startsWith("/"))
                            return `${colors.gray}${t("hint_slash")}${colors.reset}`;
                        if (buffer.startsWith("!"))
                            return `${colors.gray}${t("hint_bang")}${colors.reset}`;
                        if (buffer.startsWith("@"))
                            return `${colors.gray}${t("hint_at")}${colors.reset}`;
                        return "";
                    };
                    // 입력 블록 전체를 다시 그린다. 터미널 자동 줄바꿈(wrap)을 고려해
                    // 논리 행이 아니라 "물리 행" 단위로 커서를 올리고/이동한다(긴 줄 복제 버그 방지).
                    const render = (suppressHint = false) => {
                        const cols = Math.max(1, output.columns ?? 80);
                        // 표시 폭 w가 차지하는 물리 행 수(deferred wrap: 정확히 폭을 채우면 다음 행으로 넘기지 않음).
                        const physRows = (w) => (w <= 0 ? 1 : Math.floor((w - 1) / cols) + 1);
                        // 1) 직전 블록 최상단으로 올라가 아래를 전부 지운다.
                        if (cursorPhysRow > 0)
                            output.write(`\x1b[${cursorPhysRow}A`);
                        output.write("\r\x1b[J");
                        const lines = buffer.split("\n");
                        const rows = lines.map((ln, i) => (i === 0 ? `${query}${ln}` : `${contPrefix}${ln}`));
                        const ht = hintText();
                        const showHint = !suppressHint && lines.length === 1 && ht !== "";
                        if (showHint)
                            rows.push(ht);
                        output.write(rows.join("\n"));
                        // 2) 행별 물리 행 수와 전체 물리 행 수
                        const rowPhys = rows.map((r) => physRows(displayWidth(r)));
                        const totalPhys = rowPhys.reduce((a, b) => a + b, 0);
                        // 3) cursorPos를 (논리행 row, 행 내 문자 오프셋 pos)으로 변환
                        let pos = cursorPos;
                        let row = 0;
                        while (row < lines.length - 1 && pos > lines[row].length) {
                            pos -= lines[row].length + 1; // +1 = 줄바꿈 문자
                            row++;
                        }
                        const prefix = row === 0 ? query : contPrefix;
                        const cw = displayWidth(prefix) + displayWidth(lines[row].slice(0, pos));
                        // 4) 커서의 물리 행/열 계산
                        const inRowPhys = cw <= 0 ? 0 : Math.floor((cw - 1) / cols); // 논리행 내 커서가 위치한 물리 행
                        const targetCol = cw - inRowPhys * cols; // 0..cols
                        let targetPhys = inRowPhys;
                        for (let i = 0; i < row; i++)
                            targetPhys += rowPhys[i];
                        // 5) 출력 직후 커서(마지막 물리 행 끝)에서 목표 물리 행/열로 이동
                        const up = totalPhys - 1 - targetPhys;
                        if (up > 0)
                            output.write(`\x1b[${up}A`);
                        output.write("\r");
                        if (targetCol > 0)
                            output.write(`\x1b[${targetCol}C`);
                        cursorPhysRow = targetPhys;
                    };
                    render();
                    const finish = (value) => {
                        input.off("keypress", onKeypress);
                        pendingResolve = undefined;
                        resolve(value);
                    };
                    const commitInput = () => {
                        cursorPos = buffer.length; // 줄바꿈 전 커서를 블록 끝으로
                        render(true); // 힌트 제거하고 최종 입력 유지
                        output.write("\n");
                    };
                    // Ctrl+V: 클립보드 이미지를 임시 PNG로 저장하고 그 @경로를 커서 위치에 삽입한다.
                    // 전송 시 extractInlineImages가 일반 이미지처럼 첨부한다(이미지가 없으면 무시).
                    const pasteClipboardImage = () => {
                        grabClipboardImage()
                            .then((clip) => {
                            if (!clip)
                                return;
                            const token = `@"${clip}" `;
                            buffer = buffer.slice(0, cursorPos) + token + buffer.slice(cursorPos);
                            cursorPos += token.length;
                            render();
                        })
                            .catch(() => undefined);
                    };
                    let pasting = false;
                    const onKeypress = (chunk, key) => {
                        // bracketed paste 마커 감지: \x1b[200~ ... \x1b[201~
                        const seq = key.sequence ?? "";
                        if (key.code === "[200~" || seq.includes("[200~")) {
                            pasting = true;
                            return;
                        }
                        if (key.code === "[201~" || seq.includes("[201~")) {
                            pasting = false;
                            cursorPos = buffer.length;
                            render();
                            return;
                        }
                        // 붙여넣기 중에는 줄바꿈/탭/문자를 그대로 버퍼에 넣고 전송하지 않는다.
                        if (pasting) {
                            if (key.name === "return" || key.name === "enter")
                                buffer += "\n";
                            else if (key.name === "tab")
                                buffer += "\t";
                            else if (chunk && chunk >= " ")
                                buffer += chunk;
                            return; // 렌더는 paste 종료 시 1회
                        }
                        if (key.ctrl && key.name === "c") {
                            commitInput();
                            finish(undefined);
                            return;
                        }
                        // Ctrl+V: 클립보드 이미지 붙여넣기(터미널이 가로채지 않는 경우)
                        if (key.ctrl && key.name === "v") {
                            pasteClipboardImage();
                            return;
                        }
                        // 줄바꿈(전송 아님): Alt+Enter, Ctrl+J, 또는 줄 끝 백슬래시 + Enter
                        const isEnter = key.name === "return" || key.name === "enter";
                        if ((isEnter && key.meta) || (key.ctrl && key.name === "j")) {
                            buffer = buffer.slice(0, cursorPos) + "\n" + buffer.slice(cursorPos);
                            cursorPos++;
                            render();
                            return;
                        }
                        if (isEnter && cursorPos === buffer.length && buffer.endsWith("\\")) {
                            buffer = `${buffer.slice(0, -1)}\n`;
                            cursorPos = buffer.length;
                            render();
                            return;
                        }
                        if (isEnter) {
                            commitInput();
                            finish(buffer);
                            return;
                        }
                        // 커서 이동
                        if (key.name === "left") {
                            if (cursorPos > 0) {
                                cursorPos--;
                                render();
                            }
                            return;
                        }
                        if (key.name === "right") {
                            if (cursorPos < buffer.length) {
                                cursorPos++;
                                render();
                            }
                            return;
                        }
                        if (key.name === "home" || (key.ctrl && key.name === "a")) {
                            cursorPos = buffer.lastIndexOf("\n", cursorPos - 1) + 1; // 현재 줄 시작
                            render();
                            return;
                        }
                        if (key.name === "end" || (key.ctrl && key.name === "e")) {
                            const nl = buffer.indexOf("\n", cursorPos);
                            cursorPos = nl < 0 ? buffer.length : nl; // 현재 줄 끝
                            render();
                            return;
                        }
                        // 편집
                        if (key.name === "backspace") {
                            if (cursorPos > 0) {
                                buffer = buffer.slice(0, cursorPos - 1) + buffer.slice(cursorPos);
                                cursorPos--;
                                render();
                            }
                            return;
                        }
                        if (key.name === "delete") {
                            if (cursorPos < buffer.length) {
                                buffer = buffer.slice(0, cursorPos) + buffer.slice(cursorPos + 1);
                                render();
                            }
                            return;
                        }
                        if (key.name === "escape")
                            return;
                        if (key.name === "up" || key.name === "down")
                            return; // 행간 이동은 미지원
                        if (!chunk || chunk < " ")
                            return;
                        buffer = buffer.slice(0, cursorPos) + chunk + buffer.slice(cursorPos);
                        cursorPos += chunk.length;
                        render();
                    };
                    input.on("keypress", onKeypress);
                });
            },
            close: () => {
                closed = true;
                pendingResolve?.(undefined);
                pendingResolve = undefined;
            }
        };
    }
    const answers = (await readStdin()).split(/\r?\n/);
    let index = 0;
    return {
        question: async (query) => {
            if (index >= answers.length)
                return undefined;
            output.write(query);
            const answer = answers[index++];
            output.write(`${answer}\n`);
            return answer;
        },
        close: () => undefined
    };
}
async function runInteractiveCommand(commandLine, options) {
    const [command, ...parts] = commandLine.slice(1).split(/\s+/);
    const value = parts.join(" ").trim();
    if (command === "exit" || command === "quit" || command === "q")
        return true;
    if (command === "help") {
        printInteractiveHelp();
        return false;
    }
    if (command === "clear") {
        console.clear();
        return false;
    }
    if (command === "pwd") {
        console.log(cwd);
        return false;
    }
    if (command === "config") {
        await configCommand(parseArgs(["config", ...(value ? value.split(/\s+/) : ["show"])]));
        return false;
    }
    if (command === "doctor") {
        await doctorCommand(options);
        return false;
    }
    if (command === "update") {
        await updateCommand(options, value === "check" || value === "--check");
        return false;
    }
    if (command === "index") {
        await indexCommand(options, value ? value.split(/\s+/) : []);
        return false;
    }
    if (command === "models") {
        await modelsCommand(options);
        return false;
    }
    if (command === "model") {
        if (!value) {
            // 인자 없이: 서버 목록을 받아 화살표 픽커로 선택(TTY 한정). 비TTY/조회 실패 시 현재 모델 출력.
            if (!input.isTTY) {
                console.log(options.model);
                return false;
            }
            const fetching = startActivity("모델", t("setup_fetch_models"));
            let names = [];
            try {
                names = await fetchModelNames(options);
            }
            catch {
                names = [];
            }
            finally {
                fetching.stop();
            }
            if (!names.length) {
                printWarn(t("models_fail"));
                console.log(options.model);
                return false;
            }
            const MAX_LISTED = 15;
            const listed = names.slice(0, MAX_LISTED);
            if (names.length > MAX_LISTED)
                printDim(`  ${t("setup_more_models", names.length - MAX_LISTED)} — /model <name>`);
            const idx = await selectOption(undefined, t("setup_pick_model"), listed.map((n) => ({ label: n, hint: n === options.model ? t("setup_current_mark") : undefined })), Math.max(0, listed.indexOf(options.model)));
            if (idx < 0)
                return false; // Esc → 변경 없음
            const picked = listed[idx];
            const config = await loadConfig();
            config.model = picked;
            await saveConfig(config);
            printOk(t("cmd_model_changed", picked));
            return false;
        }
        const config = await loadConfig();
        config.model = value;
        await saveConfig(config);
        printOk(t("cmd_model_changed", value));
        return false;
    }
    if (command === "host") {
        if (!value) {
            console.log(options.host);
            return false;
        }
        const config = await loadConfig();
        config.host = value;
        await saveConfig(config);
        printOk(t("cmd_host_changed", value));
        return false;
    }
    if (command === "key") {
        if (!value) {
            console.log(options.apiKey ? t("cmd_key_yes") : t("cmd_key_no"));
            return false;
        }
        const config = await loadConfig();
        config.apiKey = value;
        await saveConfig(config);
        printOk(t("cmd_key_changed"));
        return false;
    }
    if (command === "lang") {
        if (value !== "ko" && value !== "en") {
            if (!value) {
                console.log(t("cmd_lang_current", currentLang));
                return false;
            }
            console.log(t("cmd_lang_usage"));
            return false;
        }
        const config = await loadConfig();
        config.language = value;
        await saveConfig(config);
        currentLang = value;
        printOk(t("cmd_lang_changed", value));
        return false;
    }
    if (command === "yes") {
        if (value !== "on" && value !== "off") {
            console.log(t("cmd_yes_status", options.yes ? t("word_on") : t("word_off")));
            return false;
        }
        options.yes = value === "on";
        printOk(t("cmd_yes_set", options.yes ? t("word_turned_on") : t("word_turned_off")));
        return false;
    }
    if (command === "shell") {
        if (!value) {
            console.log(t("cmd_shell_usage"));
            return false;
        }
        console.log(await runShell(value, options));
        return false;
    }
    if (command === "skills" || command === "skill") {
        if (value) {
            const skill = findSkill(value);
            if (!skill) {
                printWarn(t("cmd_skill_notfound", value));
                return false;
            }
            printHeader(`skill: ${skill.name}`);
            console.log(skill.body);
            return false;
        }
        if (!loadedSkills.length) {
            printDim(t("cmd_skills_empty"));
            return false;
        }
        printHeader("skills");
        for (const skill of loadedSkills) {
            console.log(`  ${colors.bold}${skill.name}${colors.reset}  ${colors.gray}${skill.description}${colors.reset}`);
        }
        return false;
    }
    printWarn(t("cmd_unknown", command));
    return false;
}
function printInteractiveHelp() {
    printHeader(t("help_title"));
    console.log(t("help_body"));
}
function printCommandSuggestions() {
    printHeader("shortcuts");
    console.log(t("suggestions_body"));
}
function createConversation(model = defaultModel) {
    return [
        { role: "system", content: systemPrompt(model) },
    ];
}
// ── 세션 저장/이어가기 (--resume) ───────────────────────────────────────────────
// 매 턴 종료 시 대화를 <workspace>/.gara/session.json에 남기고, --resume(-c)로 복원한다.
// 파일 백업(체크포인트)은 프로세스를 넘어 보존하지 않는다 — 복원 대상은 대화뿐.
// 저장된 JSON에서 유효한 대화만 골라낸다(손상/구버전 파일 방어). 시스템 메시지는
// 항상 최신 프롬프트로 다시 만들 것이므로 제외하고 돌려준다.
export function parseSavedSession(json) {
    const data = json;
    if (!data || data.version !== 1 || !Array.isArray(data.messages))
        return undefined;
    const valid = data.messages.filter((m) => {
        const msg = m;
        return Boolean(msg &&
            typeof msg === "object" &&
            typeof msg.content === "string" &&
            ["user", "assistant", "tool"].includes(msg.role));
    });
    return valid.length ? valid : undefined;
}
async function saveSession(messages) {
    try {
        await mkdir(workspaceRagDir, { recursive: true });
        // base64 이미지는 용량 문제로 저장하지 않는다(본문에 [이미지: ...] 라벨은 남아 있음).
        const slim = messages.filter((m) => m.role !== "system").map(({ images: _images, ...rest }) => rest);
        await writeFile(sessionFilePath, JSON.stringify({ version: 1, savedAt: new Date().toISOString(), messages: slim }), "utf8");
    }
    catch {
        // 세션 저장 실패는 치명적이지 않다
    }
}
async function loadSavedSession() {
    try {
        if (!existsSync(sessionFilePath))
            return undefined;
        return parseSavedSession(JSON.parse(await readFile(sessionFilePath, "utf8")));
    }
    catch {
        return undefined;
    }
}
async function clearSavedSession() {
    await rm(sessionFilePath, { force: true }).catch(() => undefined);
}
// /recap: 지금까지의 대화를 모델로 요약해 보여준다(자리를 비웠다 돌아온 사용자용).
async function recapConversation(messages, options, signal) {
    const convo = messages.filter((m) => m.role !== "system");
    if (convo.length === 0) {
        printDim(t("recap_empty"));
        return;
    }
    const transcript = convo
        .map((m) => {
        const who = m.role === "user" ? "User" : m.role === "assistant" ? "Assistant" : "Tool";
        const img = m.images?.length ? ` [이미지 ${m.images.length}개]` : "";
        return `${who}: ${m.content}${img}`;
    })
        .join("\n\n");
    const recapMessages = [
        {
            role: "system",
            content: "You write a concise recap of the conversation so far for a user who may have stepped away. Be brief and factual. Reply in the user's language."
        },
        {
            role: "user",
            content: `다음은 지금까지의 대화입니다. 사용자가 빠르게 따라잡을 수 있도록 recap을 작성하세요.\n` +
                `아래 형식으로 한국어 불릿으로 간결히 작성하세요(없는 항목은 생략):\n\n` +
                `## 한 일\n## 현재 상태\n## 다음 할 일\n\n` +
                `대화:\n\n${clampForContext(transcript, 12000)}`
        }
    ];
    const thinking = startActivity("요약", "recap 생성 중");
    try {
        const response = await selectProvider(options).streamChat({
            model: options.model,
            host: options.host,
            apiKey: options.apiKey,
            messages: recapMessages,
            tools: toolRegistry.specs(),
            signal,
            numCtx: options.contextWindow
        });
        thinking.stop();
        printHeader("recap");
        printAssistant(response.content);
        console.log("");
    }
    finally {
        thinking.stop();
    }
}
// ── 컨텍스트 자동 압축 ──────────────────────────────────────────────────────────
// 대화가 contextWindow에 가까워지면 오래된 메시지를 모델 요약 한 개로 치환한다.
// system(0번)과 최근 COMPACT_KEEP_TAIL개는 원문 유지. 실패하면 원문을 그대로 둔다.
// 대략적 토큰 추정(chars/3). 한국어(≈1.5~2 chars/token)와 영어(≈4)의 절충값.
// 실제 측정치(promptTokens)가 1차 신호이고 이 추정은 첫 호출 안전망이다.
export function estimateTokens(messages) {
    let chars = 0;
    for (const m of messages) {
        chars += m.content.length;
        if (m.tool_calls)
            chars += JSON.stringify(m.tool_calls).length;
    }
    return Math.ceil(chars / 3);
}
// 압축 경계: 꼬리 COMPACT_KEEP_TAIL개를 남기되, 경계가 role:"tool" 위에 떨어지면
// 그 묶음의 assistant(tool_calls)까지 뒤로 물러난다(네이티브 tool 쌍 분리 방지).
// 압축할 중간 구간이 없으면 -1.
export function compactCutIndex(messages) {
    if (messages.length < COMPACT_MIN_MESSAGES)
        return -1;
    let cut = messages.length - COMPACT_KEEP_TAIL;
    while (cut > 1 && messages[cut].role === "tool")
        cut--;
    return cut > 1 ? cut : -1;
}
// 요약 대상 구간을 역할 라벨 붙은 기록으로 만든다(도구 호출은 이름+인자만).
export function buildCompactTranscript(middle) {
    return middle
        .map((m) => {
        const who = m.role === "user" ? "User" : m.role === "assistant" ? "Assistant" : "Tool";
        const calls = m.tool_calls?.length
            ? m.tool_calls
                .map((tc) => `[called ${tc.function.name} ${JSON.stringify(tc.function.arguments)}]`)
                .join(" ")
            : "";
        const sep = calls && m.content ? " " : "";
        return `${who}: ${calls}${sep}${m.content}`;
    })
        .join("\n\n");
}
// 중간 구간을 요약 메시지 하나로 치환한다(in-place — 대화 배열 참조가 공유되므로).
export function applyCompaction(messages, cut, summary) {
    const removed = cut - 1;
    messages.splice(1, removed, {
        role: "user",
        content: `Earlier conversation was compacted to save context. ` +
            `Summary of what happened so far:\n\n${summary}`
    });
    return removed;
}
async function compactMessages(messages, options, llm, signal) {
    const cut = compactCutIndex(messages);
    if (cut < 0)
        return false;
    const transcript = buildCompactTranscript(messages.slice(1, cut));
    const activity = startActivity("압축", t("compact_running"));
    try {
        const response = await llm.streamChat({
            model: options.model,
            host: options.host,
            apiKey: options.apiKey,
            messages: [
                {
                    role: "system",
                    content: "You compress an ongoing coding-agent conversation to free context space. " +
                        "Write a dense, factual summary that lets the agent continue the task: " +
                        "the original request(s), files read/edited (exact paths), commands run and their key results, " +
                        "decisions made, current state, and what remains to be done. No pleasantries."
                },
                { role: "user", content: clampForContext(transcript, COMPACT_TRANSCRIPT_MAX) }
            ],
            signal,
            temperature: 0, // 사실 요약 — 결정적으로
            numCtx: options.contextWindow
        });
        const summary = response.content.trim();
        if (!summary)
            return false;
        const removed = applyCompaction(messages, cut, summary);
        activity.stop();
        printDim(t("compact_done", removed));
        return true;
    }
    catch (error) {
        if (isAbortError(error))
            throw error; // 사용자 취소는 평소처럼 전파
        return false; // 요약 실패 → 원문 유지, 다음 기회에 재시도
    }
    finally {
        activity.stop();
    }
}
// ── 자동 검증 루프 ──────────────────────────────────────────────────────────────
// 에이전트가 파일을 수정한 턴은 최종 응답 전에 프로젝트 검증 명령(typecheck/build 등)을
// 자동 실행한다. 실패하면 출력을 모델에 돌려줘 스스로 고치게 한다(최대 MAX_VERIFY_ATTEMPTS회).
// package.json scripts에서 검증 명령을 고른다: 빠른 신호 순서(typecheck > build > test).
export function verifyCommandFromScripts(scripts) {
    if (!scripts || typeof scripts !== "object" || Array.isArray(scripts))
        return undefined;
    const s = scripts;
    if (typeof s.typecheck === "string")
        return "npm run typecheck";
    if (typeof s.build === "string")
        return "npm run build";
    if (typeof s.test === "string")
        return "npm test";
    return undefined;
}
let verifyCommandCache;
export async function detectVerifyCommand() {
    if (verifyCommandCache !== undefined)
        return verifyCommandCache ?? undefined;
    verifyCommandCache = null;
    try {
        if (existsSync(path.join(cwd, "package.json"))) {
            const pkg = JSON.parse(await readFile(path.join(cwd, "package.json"), "utf8"));
            const command = verifyCommandFromScripts(pkg.scripts);
            if (command)
                verifyCommandCache = { command, source: "package.json" };
        }
        else if (existsSync(path.join(cwd, "Cargo.toml"))) {
            verifyCommandCache = { command: "cargo check", source: "Cargo.toml" };
        }
        else if (existsSync(path.join(cwd, "go.mod"))) {
            verifyCommandCache = { command: "go build ./...", source: "go.mod" };
        }
    }
    catch {
        // 감지 실패 → 검증 생략(치명적이지 않음)
    }
    return verifyCommandCache ?? undefined;
}
// 종료 코드가 필요한 하네스 내부용 셸 실행(runShellDirect는 출력만 준다).
export async function execShellWithCode(command, signal, timeout = 600_000) {
    const oemLabel = await detectOemEncodingLabel();
    return await new Promise((resolve, reject) => {
        const child = exec(command, {
            cwd,
            timeout,
            signal,
            windowsHide: true,
            maxBuffer: 2 * 1024 * 1024, // 폭주 방지(검증/구문검사용; 모델엔 clampForContext로 더 축약)
            encoding: "buffer"
        }, (error, out, err) => {
            if (error && isAbortError(error)) {
                reject(error); // 사용자 취소는 전파
                return;
            }
            const output = capShellOutput([
                decodeShellBytes(out, oemLabel).trim(),
                decodeShellBytes(err, oemLabel).trim()
            ]
                .filter(Boolean)
                .join("\n"));
            if (!error) {
                resolve({ code: 0, output });
                return;
            }
            if (error.killed) {
                resolve({ code: 1, output: `${output}\n(stopped: timeout ${Math.round(timeout / 1000)}s exceeded)`.trim() });
                return;
            }
            const rawCode = error.code;
            resolve({ code: typeof rawCode === "number" ? rawCode : 1, output: output || String(error) });
        });
        child.stdin?.end();
    });
}
export function verificationFailureMessage(command, verifyOutput) {
    return (`Automatic verification FAILED after your edits.\n` +
        `Command: ${command}\n` +
        `Output:\n${clampForContext(verifyOutput, 4000)}\n\n` +
        `Fix the reported problems now using the tools, then finish. Do not claim completion while verification fails.`);
}
export function shellFailureRecoveryMessage(command, outputText, writtenPaths) {
    const files = writtenPaths.length ? writtenPaths.join(", ") : "the relevant source file";
    const values = outputText.match(/actual:\s*['"]([^'"]*)['"][\s\S]*?expected:\s*['"]([^'"]*)['"]/i);
    let concreteHint = "";
    if (values) {
        const actual = values[1];
        const expected = values[2];
        const missingStart = expected.length > 0 && actual[0] !== expected[0];
        const missingEnd = expected.length > 0 && actual.at(-1) !== expected.at(-1);
        if ((missingStart || missingEnd) && (expected.startsWith("-") || expected.endsWith("-"))) {
            concreteHint =
                `CONCRETE DIAGNOSIS: actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)}. ` +
                    `Required leading/trailing hyphens were removed. Remove or adjust any trim step such as /^-+|-+$/g; do not strip required edge separators.\n`;
        }
    }
    return (`\n\nRECOVERY REQUIRED — command failed: ${command || "shell command"}\n` +
        `Do not run the same command again until you have changed the cause. ` +
        `Read ${files} again, then compare every actual value/error with the expected result above.\n` +
        `Before editing, check execution order and reachability: validation/throw logic must come BEFORE return statements. ` +
        `For string transformations, preserve required separators and apply rules in the user's stated order.\n` +
        concreteHint +
        `Make one focused source-code fix; never weaken or rewrite the tests. Then rerun the exact command.\n` +
        `Failure excerpt: ${clampForContext(outputText, 1200)}`);
}
export function needsRequirementAudit(prompt) {
    return /(정확히|반드시|기대값|결과는|형태로|절대|must\b|exact(?:ly)?\b|expected\b|do not\b|don't\b|never\b|===|!==)/i.test(prompt);
}
export function requirementAuditMessage(prompt) {
    return (`REQUIREMENTS AUDIT REQUIRED. A passing test is not enough because the test itself may be wrong.\n` +
        `Original request:\n${prompt}\n\n` +
        `Use read_file now to compare the implementation AND tests against every exact input, expected output, export shape, and do-not-change constraint above. ` +
        `Do not alter expected values to match the implementation. If any literal or edge behavior differs, fix the implementation/test to match the ORIGINAL REQUEST, rerun verification, then finish.`);
}
async function runTurnVerification(options, signal) {
    if (options.autoVerify === false)
        return undefined;
    const detected = await detectVerifyCommand();
    if (!detected)
        return undefined;
    const activity = startActivity("검증", t("verify_running", detected.command));
    try {
        const { code, output } = await execShellWithCode(detected.command, signal, options.shellTimeout);
        return { command: detected.command, ok: code === 0, output };
    }
    finally {
        activity.stop();
    }
}
// 확장자별 "실행하지 않는" 구문 검사 명령. node --check / py_compile은 파싱만 하므로
// 대화형(readline) 스크립트도 멈추지 않는다. 검사기가 없는 확장자는 undefined(건너뜀).
function syntaxCheckCommand(relativePath) {
    const ext = path.extname(relativePath).toLowerCase();
    const q = `"${relativePath.replace(/"/g, '\\"')}"`;
    if (ext === ".js" || ext === ".cjs" || ext === ".mjs") {
        if (!installedTools?.includes("node"))
            return undefined;
        return `node --check ${q}`;
    }
    if (ext === ".py") {
        const py = installedTools?.includes("python3") ? "python3" : installedTools?.includes("python") ? "python" : undefined;
        return py ? `${py} -m py_compile ${q}` : undefined;
    }
    return undefined;
}
// 이번 턴에 쓴 파일들을 결정적으로 구문 검사한다. 첫 실패를 {command, output}로 반환(없으면 undefined).
export async function syntaxCheckWritten(paths, signal) {
    for (const p of paths) {
        const cmd = syntaxCheckCommand(p);
        if (!cmd)
            continue;
        let full;
        try {
            full = resolveWorkspacePath(p);
        }
        catch {
            continue;
        }
        if (!existsSync(full))
            continue;
        const activity = startActivity("검증", t("verify_running", cmd));
        try {
            const { code, output } = await execShellWithCode(cmd, signal, 30_000);
            if (code !== 0)
                return { command: cmd, output };
        }
        catch {
            // 검사 자체 실패(검사기 부재 등)는 무시 — 검증 불가일 뿐 깨졌다는 증거 아님
        }
        finally {
            activity.stop();
        }
    }
    return undefined;
}
// ── 서브에이전트(task 도구) ─────────────────────────────────────────────────────
// 위임받은 작업을 신선한 컨텍스트에서 수행하는 컴팩트 루프. 본 대화에는 최종 보고만 돌아간다.
const SUBAGENT_DEFAULT_MAX_STEPS = 12;
// 서브에이전트 응답이 JSON 프로토콜(도구 호출/final)인지 자연어 보고서인지 판별.
export function looksLikeJsonAction(content) {
    const trimmed = content.trimStart();
    return trimmed.startsWith("{") || /```(?:json)?\s*\{/.test(trimmed);
}
function subagentSystemPrompt() {
    return (systemPrompt() +
        `\n\nSubagent mode:\n` +
        `You are a SUBAGENT handling one delegated task. The "task" tool is NOT available to you — never delegate further. ` +
        `Work autonomously and never ask the user questions. When finished, reply with a final message that is a complete, ` +
        `self-contained report (exact paths, line numbers, snippets as needed) — the parent agent sees ONLY that final message.`);
}
async function runSubagentTask(taskPrompt, options, signal) {
    const llm = selectProvider(options);
    const model = options.model ?? defaultModel;
    const host = options.host ?? defaultHost;
    const maxSteps = options.maxSteps ?? SUBAGENT_DEFAULT_MAX_STEPS;
    const messages = [
        { role: "system", content: subagentSystemPrompt() },
        { role: "user", content: `Workspace: ${cwd}\n\nDelegated task:\n${taskPrompt}${projectInstructionsReminder()}` }
    ];
    let forceJsonNext = false;
    let parseRetries = 0;
    for (let step = 1; step <= maxSteps; step++) {
        const activity = startActivity("서브에이전트", t("subagent_step", step, maxSteps));
        const response = await llm
            .streamChat({
            model,
            host,
            apiKey: options.apiKey,
            messages,
            tools: subagentToolRegistry.specs(),
            signal,
            forceJson: forceJsonNext,
            temperature: 0, // 에이전트 루프와 동일: 포맷 안정성 우선
            numCtx: options.contextWindow
        })
            .finally(() => activity.stop());
        forceJsonNext = false;
        const assistantMsg = { role: "assistant", content: response.content };
        if (response.tool_calls?.length)
            assistantMsg.tool_calls = response.tool_calls;
        messages.push(assistantMsg);
        // 네이티브 tool calling 경로 — 중간 호출은 dim으로만 표시(본 출력 오염 방지)
        if (response.tool_calls?.length) {
            for (const toolCall of response.tool_calls) {
                const name = toolCall.function.name;
                const args = normalizeToolArgs(toolCall.function.arguments);
                printDim(`    · ${formatToolLabel(name, args)}`);
                const result = await executeTool(subagentToolRegistry, name, args, {
                    options,
                    signal,
                    attachments: []
                });
                messages.push({ role: "tool", content: clampForContext(result) });
            }
            continue;
        }
        // 자연어 응답 → 그대로 최종 보고
        if (!looksLikeJsonAction(response.content))
            return response.content;
        const action = parseAction(response.content);
        if (action.action === "parse_error") {
            if (parseRetries >= 2)
                return response.content; // 복구 불가 → 원문 보고
            parseRetries++;
            forceJsonNext = true;
            messages.push({
                role: "user",
                content: `직전 응답이 올바른 JSON이 아닙니다. 도구 호출 {"action":"<tool_name>","args":{...}} ` +
                    `또는 완료 {"action":"final","message":"보고 내용"} 중 하나만 출력하세요.`
            });
            continue;
        }
        if (action.action === "tool") {
            printDim(`    · ${formatToolLabel(action.tool, action.args)}`);
            const result = await executeTool(subagentToolRegistry, action.tool, action.args, {
                options,
                signal,
                attachments: []
            });
            messages.push({ role: "user", content: `Tool result for ${action.tool}:\n${clampForContext(result)}` });
            continue;
        }
        return action.message;
    }
    return `(Subagent stopped after ${maxSteps} steps without a final answer. Check partial changes with git_diff if needed.)`;
}
// 검색 쿼리 구성: 현재 프롬프트에 직전 실제 사용자 발화(최대 2개)를 합쳐 멀티턴 맥락을
// 반영한다. 도구 결과/교정/압축 요약 등 시스템성 user 메시지는 제외하고, 래퍼에서 원
// 요청만 추출한다(뒤따르는 컨텍스트 블록 오염은 발화당 400자 캡으로 제한).
export function buildRetrievalQuery(messages, prompt) {
    const prior = [];
    for (let i = messages.length - 1; i >= 0 && prior.length < 2; i--) {
        const m = messages[i];
        if (m.role !== "user")
            continue;
        if (m.content.startsWith("Tool result for "))
            continue;
        if (m.content.startsWith("Earlier conversation was compacted"))
            continue;
        if (m.content.startsWith("Automatic verification FAILED"))
            continue;
        if (m.content.startsWith("You finished without creating"))
            continue;
        const marker = "User request:\n";
        const at = m.content.indexOf(marker);
        const text = (at >= 0 ? m.content.slice(at + marker.length) : m.content).trim();
        if (text)
            prior.push(text.slice(0, 400));
    }
    prior.reverse();
    const combined = [...prior, prompt].join("\n");
    return combined.length > RETRIEVAL_QUERY_MAX ? combined.slice(combined.length - RETRIEVAL_QUERY_MAX) : combined;
}
async function runAgent(options, deps, messages = createConversation(options.model), signal) {
    // latest/custom 태그도 서버 메타에 실제 크기가 있으면 경량 모드를 적용한다.
    const modelInfo = options.smallModelMode ? undefined : await fetchModelParamSize(options);
    const smallModel = resolveSmallModelMode(options.smallModelMode, options.model, modelInfo?.params);
    if (messages[0]?.role === "system")
        messages[0].content = systemPrompt(options.model, smallModel);
    const { text: promptText, images: promptImages } = await extractInlineImages(options.prompt);
    // Context: retrieve relevant context from all providers (silent on failure).
    // 게이트는 두지 않는다 — 각 provider가 자체 조건을 판단(RAG는 embedModel, git은 repo/변경).
    const ctxActivity = startActivity("Context", t("rag_retrieving"));
    const retrievedItems = await deps.context
        .retrieve({ query: buildRetrievalQuery(messages, options.prompt), config: options, signal })
        .catch(() => [])
        .finally(() => ctxActivity.stop());
    const ctxItems = limitContextForModel(retrievedItems, options.model, smallModel);
    const ragContext = renderContext(ctxItems);
    if (ctxItems.length)
        printContextChips(ctxItems);
    const userMessage = {
        role: "user",
        content: `Workspace: ${cwd}\n\nUser request:\n${promptText}${ragContext}${projectInstructionsReminder()}`
    };
    if (promptImages.length) {
        userMessage.images = promptImages;
        printDim(t("imgs_attached", promptImages.length));
    }
    messages.push(userMessage);
    const startedAt = Date.now();
    let totalIn = 0;
    let totalOut = 0;
    let parseRetries = 0;
    const maxParseRetries = 2;
    // 소형 모델은 native tools를 보내지 않으므로 첫 턴부터 JSON 액션을 강제한다.
    let forceJsonNext = smallModel;
    let fileWritten = false; // write_file/edit_file/apply_patch가 실제로 성공했는지
    let shellVerifiedAfterWrite = false; // 마지막 파일 쓰기 뒤 성공한 shell 검증이 있었는지
    const writtenPaths = new Set(); // 이번 턴에 쓴 파일 경로(자동 구문 검사 대상)
    let syntaxChecked = false; // 구문 검사 1회
    let verifyAttempts = 0; // 자동 검증 실패 → 재시도 횟수
    let fileGuardRetries = 0; // 파일 쓰기 누락/거짓 완료 교정 횟수
    const maxFileGuard = 3;
    const wantsFileWrite = taskWantsFileWrite(options.prompt); // KO/EN 프롬프트 신호(보조)
    // 파일 쓰기가 명시적으로 요청됐거나, 모델이 실제로 썼다고 주장했는데 도구 증거가 없는 상태.
    // 파일명 언급만으로는 읽기/설명 답변까지 오탐하므로 완료 동사를 함께 요구한다.
    const unwrittenClaim = (finalText) => !fileWritten && (wantsFileWrite || claimsFileWrite(finalText));
    // 교정 재시도를 더 시도할지(아직 횟수 남음).
    const shouldHaveWritten = (finalText) => unwrittenClaim(finalText) && fileGuardRetries < maxFileGuard;
    // final 직전 검증: ① 프로젝트 검증 명령(테스트/빌드)이 있으면 실행해 실패 시 수정 루프,
    // ② 객관적 명령이 없으면(단독 스크립트 등) 모델에게 "도구로 네 발언이 진실인지 직접 확인하라"고
    // 1회 자기검증을 시킨다. 재시도가 큐잉되면 true(호출부는 continue).
    let selfVerifyUsed = false;
    let requirementsAuditUsed = false;
    const verifyBeforeFinal = async () => {
        if (!fileWritten)
            return false;
        if (verifyAttempts < MAX_VERIFY_ATTEMPTS) {
            const verdict = await runTurnVerification(options, signal);
            if (verdict && !verdict.ok) {
                verifyAttempts++;
                printWarn(t("verify_fail", verdict.command));
                messages.push({ role: "user", content: verificationFailureMessage(verdict.command, verdict.output) });
                return true;
            }
            if (verdict?.ok) {
                printOk(t("verify_pass", verdict.command));
                return false; // 객관적 검증 통과 → 자기검증 불필요
            }
        }
        // 프로젝트 검증 명령이 없으면 → 결정적 구문 검사(실행 아님, 안전)로 깨진 코드를 잡는다(1회).
        if (!syntaxChecked && options.autoVerify !== false) {
            syntaxChecked = true;
            const problem = await syntaxCheckWritten([...writtenPaths], signal);
            if (problem) {
                verifyAttempts++;
                printWarn(t("verify_fail", problem.command));
                messages.push({ role: "user", content: verificationFailureMessage(problem.command, problem.output) });
                return true;
            }
        }
        // 모델이 파일 작성 후 이미 테스트/실행을 성공시켰으면 같은 검증을 다시 시키지 않는다.
        if (shellVerifiedAfterWrite) {
            if (smallModel && !requirementsAuditUsed && needsRequirementAudit(options.prompt)) {
                requirementsAuditUsed = true;
                forceJsonNext = true;
                messages.push({ role: "user", content: requirementAuditMessage(options.prompt) });
                return true;
            }
            return false;
        }
        // 그래도 객관 검증이 없었던 경우 → 모델 주도 자기검증(도구로 직접 확인) 1회
        if (!selfVerifyUsed && options.autoVerify !== false) {
            selfVerifyUsed = true;
            forceJsonNext = true;
            printDim(t("self_verify"));
            messages.push({ role: "user", content: selfVerifyMessage() });
            return true;
        }
        return false;
    };
    // 같은 실패 반복 감지: 시그니처별 누적 횟수(중간에 다른 도구가 끼어도 3회째면 중단).
    // shell 실패는 "Error:"가 아니라 종료코드/타임아웃 꼬리표로 오므로 isToolFailure로 함께 본다.
    const failureCounts = new Map();
    const noteFailure = (tool, result) => {
        if (!isToolFailure(result))
            return false;
        const sig = `${tool}:${result.slice(0, 300)}`;
        const n = (failureCounts.get(sig) ?? 0) + 1;
        failureCounts.set(sig, n);
        return n >= 3;
    };
    // 자동 압축: 직전 호출의 실측 promptTokens가 1차 신호, 추정치는 첫 호출 안전망.
    const compactThreshold = Math.floor((options.contextWindow ?? defaultContextWindow) * COMPACT_THRESHOLD_RATIO);
    let lastPromptTokens = 0;
    for (let step = 1; step <= options.maxSteps; step++) {
        if (lastPromptTokens > compactThreshold || estimateTokens(messages) > compactThreshold) {
            const compacted = await compactMessages(messages, options, deps.llm, signal);
            if (compacted)
                lastPromptTokens = 0;
        }
        const thinking = startActivity("생각", "응답 중");
        // 스트리밍 표시: 첫 비공백 문자가 '{'면 JSON 프로토콜 → 숨김(스피너 유지),
        // 아니면 자연어 → 스피너 멈추고 토큰 실시간 출력
        const stream = {
            mode: "pending",
            printed: false
        };
        let streamer;
        const onDelta = (delta, full) => {
            if (stream.mode === "pending") {
                const lead = full.trimStart()[0];
                if (!lead)
                    return;
                if (lead === "{") {
                    stream.mode = "json";
                    return;
                }
                stream.mode = "text";
                thinking.stop();
                streamer = createMarkdownStreamer();
                streamer.feed(full); // 지금까지 누적분(마크다운 줄 단위 렌더)
                stream.printed = true;
                return;
            }
            if (stream.mode === "text" && streamer) {
                streamer.feed(delta);
                stream.printed = true;
            }
        };
        const chatRequest = {
            model: options.model,
            host: options.host,
            apiKey: options.apiKey,
            messages,
            tools: toolSpecsForModel(deps.tools, options.model, smallModel),
            signal,
            onDelta,
            forceJson: forceJsonNext,
            temperature: 0, // 에이전트 루프: 도구 호출/JSON 포맷 안정성 우선
            numCtx: options.contextWindow
        };
        let response;
        try {
            response = await deps.llm.streamChat(chatRequest);
        }
        catch (error) {
            if (!shouldRetryWithoutForcedJson(error, forceJsonNext))
                throw error;
            // 일부 소형 모델은 Ollama format:json에서 빈 응답을 낸다. JSON 지침은 유지하되
            // 서버의 강제 format만 제거해 한 번 호환 재시도한다(중복 스트리밍은 숨김).
            response = await deps.llm.streamChat({ ...chatRequest, forceJson: false, onDelta: undefined });
        }
        finally {
            thinking.stop();
        }
        forceJsonNext = smallModel; // 소형 모델의 모든 후속 턴도 JSON 액션 형식 유지
        if (stream.mode === "text" && streamer)
            streamer.flush();
        totalIn += response.promptTokens;
        totalOut += response.completionTokens;
        lastPromptTokens = response.promptTokens;
        if (process.env.MILES_DEBUG) {
            console.error(`\n[DEBUG step ${step}] content: ${response.content}`);
            console.error(`[DEBUG step ${step}] tool_calls: ${JSON.stringify(response.tool_calls)}`);
        }
        const assistantMsg = { role: "assistant", content: response.content };
        if (response.tool_calls?.length)
            assistantMsg.tool_calls = response.tool_calls;
        messages.push(assistantMsg);
        // 네이티브 tool calling 경로
        if (response.tool_calls?.length) {
            let aborted = false;
            for (const toolCall of response.tool_calls) {
                const toolName = toolCall.function.name;
                const toolArgs = normalizeToolArgs(toolCall.function.arguments);
                printToolCall(toolName, toolArgs);
                const activity = startActivity("작업", formatToolLabel(toolName, toolArgs));
                const attachments = [];
                const result = await executeTool(deps.tools, toolName, toolArgs, { options, signal, attachments }).finally(() => activity.stop());
                if (process.env.MILES_DEBUG)
                    console.error(`[DEBUG step ${step}] tool ${toolName}: ${result.slice(0, 200)}`);
                printToolResult(toolName, result);
                const canonicalTool = resolveToolName(toolName) ?? toolName;
                if ((canonicalTool === "write_file" || canonicalTool === "edit_file" || canonicalTool === "apply_patch") &&
                    !result.startsWith("Error:")) {
                    fileWritten = true;
                    shellVerifiedAfterWrite = false;
                    const wp = pickString(toolArgs, ["path", "file", "filename", "filepath", "file_path"]);
                    if (wp)
                        writtenPaths.add(wp);
                }
                if (canonicalTool === "shell" &&
                    fileWritten &&
                    !isToolFailure(result) &&
                    isVerificationShellCommand(pickString(toolArgs, ["command", "cmd", "shell"]) ?? "", [...writtenPaths])) {
                    shellVerifiedAfterWrite = true;
                }
                const shouldAbort = noteFailure(toolName, result);
                const shellCommand = pickString(toolArgs, ["command", "cmd", "shell"]) ?? "";
                const recovery = canonicalTool === "shell" && isToolFailure(result)
                    ? shellFailureRecoveryMessage(shellCommand, result, [...writtenPaths])
                    : "";
                const toolMessage = { role: "tool", content: `${clampForContext(result)}${recovery}` };
                if (attachments.length)
                    toolMessage.images = attachments;
                messages.push(toolMessage);
                if (shouldAbort) {
                    aborted = true;
                    break;
                }
            }
            if (aborted) {
                printWarn(t("agent_repeat_error"));
                printAgentDone(startedAt, totalIn, totalOut);
                return;
            }
            continue;
        }
        // 자연어로 스트리밍된 경우(네이티브 모델) → 이미 실시간 출력됨, 최종 답으로 처리
        if (stream.mode === "text") {
            // 파일 쓰기 누락/거짓 완료 교정(언어 독립): 파일을 만들었다는데 실제 쓰기가 없으면 재시도.
            if (shouldHaveWritten(response.content)) {
                fileGuardRetries++;
                forceJsonNext = true;
                output.write("\n");
                printWarn(t("agent_write_nudge"));
                messages.push({ role: "user", content: writeNudgeMessage(options.prompt) });
                continue;
            }
            // 검증(프로젝트 명령) + 자기검증(도구로 직접 확인) — 재시도 큐잉되면 루프 계속.
            if (await verifyBeforeFinal())
                continue;
            // 정직성: 재시도를 다 써도 파일을 안 만들었는데 완료를 주장하면, 거짓을 그대로 두지 않고
            // 검증 실패를 명시한다(산문은 이미 스트리밍됐으므로 경고를 덧붙인다).
            if (unwrittenClaim(response.content)) {
                output.write("\n");
                printWarn(t("unverified_no_write"));
                process.exitCode = 1;
            }
            console.log("");
            printAgentDone(startedAt, totalIn, totalOut);
            return;
        }
        // 폴백: prompt-JSON 파싱(숨김 모드로 누적된 JSON 블롭)
        const action = parseAction(response.content);
        if (process.env.MILES_DEBUG)
            console.error(`[DEBUG step ${step}] parsed action: ${JSON.stringify(action)}`);
        // JSON 파싱 자체가 실패한 경우만 재시도 (원 작업 + 프로토콜을 다시 명시)
        if (action.action === "parse_error") {
            if (parseRetries >= maxParseRetries) {
                printWarn(t("agent_bad_json"));
                printHook(action.raw);
                console.log("");
                printAgentDone(startedAt, totalIn, totalOut);
                return;
            }
            parseRetries++;
            forceJsonNext = true; // 다음 시도는 format:json으로 유효 JSON 강제
            messages.push({
                role: "user",
                content: `직전 응답이 올바른 JSON이 아닙니다. 다른 텍스트 없이 JSON 객체 하나만 출력하세요.\n` +
                    `원래 요청: ${options.prompt}\n` +
                    `도구 호출: {"action":"<tool_name>","args":{...}} / 완료: {"action":"final","message":"..."}`
            });
            continue;
        }
        if (action.action === "tool") {
            printToolCall(action.tool, action.args);
            const activity = startActivity("작업", formatToolLabel(action.tool, action.args));
            const attachments = [];
            const result = await executeTool(deps.tools, action.tool, action.args, { options, signal, attachments }).finally(() => activity.stop());
            if (process.env.MILES_DEBUG)
                console.error(`[DEBUG step ${step}] tool ${action.tool}: ${result.slice(0, 200)}`);
            printToolResult(action.tool, result);
            const canonicalAction = resolveToolName(action.tool) ?? action.tool;
            if ((canonicalAction === "write_file" || canonicalAction === "edit_file" || canonicalAction === "apply_patch") &&
                !result.startsWith("Error:")) {
                fileWritten = true;
                shellVerifiedAfterWrite = false;
                const wp = pickString(action.args, ["path", "file", "filename", "filepath", "file_path"]);
                if (wp)
                    writtenPaths.add(wp);
            }
            if (canonicalAction === "shell" &&
                fileWritten &&
                !isToolFailure(result) &&
                isVerificationShellCommand(pickString(action.args, ["command", "cmd", "shell"]) ?? "", [...writtenPaths])) {
                shellVerifiedAfterWrite = true;
            }
            const shouldAbort = noteFailure(action.tool, result);
            const shellCommand = pickString(action.args, ["command", "cmd", "shell"]) ?? "";
            const recovery = canonicalAction === "shell" && isToolFailure(result)
                ? shellFailureRecoveryMessage(shellCommand, result, [...writtenPaths])
                : "";
            const toolMessage = {
                role: "user",
                content: `Tool result for ${action.tool}:\n${clampForContext(result)}${recovery}`
            };
            if (attachments.length)
                toolMessage.images = attachments;
            messages.push(toolMessage);
            if (shouldAbort) {
                printWarn(t("agent_repeat_error"));
                printAgentDone(startedAt, totalIn, totalOut);
                return;
            }
            continue;
        }
        // 파일 쓰기 누락/거짓 완료 교정(언어 독립): 파일명을 말했는데 실제 쓰기가 없으면 재시도.
        if (shouldHaveWritten(action.message)) {
            fileGuardRetries++;
            forceJsonNext = true;
            printWarn(t("agent_write_nudge"));
            messages.push({ role: "user", content: writeNudgeMessage(options.prompt) });
            continue;
        }
        // 검증(프로젝트 명령) + 자기검증(도구로 직접 확인) — 재시도 큐잉되면 final 출력 보류.
        if (await verifyBeforeFinal())
            continue;
        // 정직성: 파일을 안 만들었는데 완료를 주장하면 그 주장을 출력하지 않고 검증 실패를 명시한다.
        if (unwrittenClaim(action.message)) {
            printWarn(t("unverified_no_write"));
            process.exitCode = 1;
        }
        else {
            printAssistant(action.message);
        }
        console.log("");
        printAgentDone(startedAt, totalIn, totalOut);
        return;
    }
    printWarn(t("agent_max_steps", options.maxSteps));
    process.exitCode = 1;
}
function parseArgs(args) {
    const flags = {};
    const values = [];
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--host")
            flags.host = requireValue(args, ++index, "--host");
        else if (arg === "--api-key")
            flags.apiKey = requireValue(args, ++index, "--api-key");
        else if (arg === "--model" || arg === "-m")
            flags.model = requireValue(args, ++index, arg);
        else if (arg === "--max-steps")
            flags.maxSteps = requireValue(args, ++index, "--max-steps");
        else if (arg === "--yes" || arg === "-y")
            flags.yes = true;
        else if (arg === "--resume" || arg === "-c")
            flags.resume = true;
        else if (arg === "--check")
            flags.check = true;
        else if (arg === "--help" || arg === "-h")
            flags.help = true;
        else
            values.push(arg);
    }
    const knownCommands = new Set(["run", "setup", "config", "models", "doctor", "update", "help", "index"]);
    const command = knownCommands.has(values[0] ?? "") ? values.shift() : "run";
    return { command, flags, values };
}
async function loadOptions(parsed) {
    const config = await loadConfig();
    return {
        host: stringFlag(parsed.flags.host) ?? process.env.OLLAMA_HOST ?? config.host,
        apiKey: stringFlag(parsed.flags.apiKey) ??
            process.env.OPENWEBUI_API_KEY ??
            process.env.OLLAMA_API_KEY ??
            config.apiKey,
        model: stringFlag(parsed.flags.model) ?? process.env.OLLAMA_MODEL ?? config.model,
        maxSteps: numberFlag(parsed.flags.maxSteps) ?? config.maxSteps,
        shellTimeout: config.shellTimeout,
        releaseBranch: config.releaseBranch,
        embedModel: config.embedModel,
        ragSources: config.ragSources,
        provider: config.provider,
        contextWindow: config.contextWindow,
        allowedCommands: config.allowedCommands,
        autoVerify: config.autoVerify,
        smallModelMode: config.smallModelMode,
        yes: parsed.flags.yes === true,
        resume: parsed.flags.resume === true,
        prompt: parsed.values.join(" ").trim()
    };
}
async function loadConfig() {
    const fallback = {
        host: defaultHost,
        model: defaultModel,
        maxSteps: 20, // 디버그 루프(수정→컴파일→재실행)에 12는 부족했음
        shellTimeout: 600_000, // 10\uBD84 \u2014 gradle \uBE4C\uB4DC \uB4F1 \uAE34 \uBA85\uB839 \uD5C8\uC6A9
        releaseBranch: "release",
        embedModel: undefined,
        ragSources: undefined,
        contextWindow: defaultContextWindow,
        smallModelMode: undefined,
    };
    if (!existsSync(configPath))
        return fallback;
    const raw = (await readFile(configPath, "utf8")).replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    return {
        host: parsed.host || fallback.host,
        apiKey: parsed.apiKey,
        model: parsed.model || fallback.model,
        maxSteps: parsed.maxSteps || fallback.maxSteps,
        shellTimeout: parsed.shellTimeout || fallback.shellTimeout,
        releaseBranch: parsed.releaseBranch || fallback.releaseBranch,
        language: parsed.language === "ko" || parsed.language === "en" ? parsed.language : undefined,
        embedModel: parsed.embedModel || undefined,
        ragSources: Array.isArray(parsed.ragSources) ? parsed.ragSources : undefined,
        provider: parsed.provider === "openai-compatible" ? "openai-compatible" : undefined,
        contextWindow: parsed.contextWindow || fallback.contextWindow,
        allowedCommands: Array.isArray(parsed.allowedCommands)
            ? parsed.allowedCommands.filter((v) => typeof v === "string" && v.trim().length > 0)
            : undefined,
        autoVerify: parsed.autoVerify === false ? false : undefined, // undefined = 켜짐(기본)
        smallModelMode: ["on", "off"].includes(parsed.smallModelMode ?? "")
            ? parsed.smallModelMode
            : undefined,
    };
}
async function saveConfig(config) {
    await mkdir(configDir, { recursive: true });
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}
// skill 로드: ~/.gara/skills 와 <workspace>/.gara/skills 의 *.md 또는
// <name>/SKILL.md 파일을 읽어 frontmatter(name/description)를 파싱한다.
async function loadSkills() {
    const skills = new Map();
    for (const dir of [globalSkillsDir, workspaceSkillsDir]) {
        if (!existsSync(dir))
            continue;
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            let filePath;
            if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
                filePath = path.join(dir, entry.name);
            }
            else if (entry.isDirectory()) {
                const skillFile = path.join(dir, entry.name, "SKILL.md");
                if (existsSync(skillFile))
                    filePath = skillFile;
            }
            if (!filePath)
                continue;
            const raw = await readFile(filePath, "utf8").catch(() => "");
            if (!raw)
                continue;
            const skill = parseSkill(raw, entry.name.replace(/\.md$/i, ""), filePath);
            // 워크스페이스 skill이 전역 skill을 덮어쓰도록 Map에 set
            skills.set(skill.name, skill);
        }
    }
    return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name));
}
function parseSkill(raw, fallbackName, source) {
    const text = raw.replace(/^﻿/, "");
    let name = fallbackName;
    let description = "";
    let body = text;
    const fm = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
    if (fm) {
        body = fm[2].trim();
        for (const line of fm[1].split(/\r?\n/)) {
            const m = line.match(/^(\w+)\s*:\s*(.+)$/);
            if (!m)
                continue;
            const key = m[1].toLowerCase();
            const value = m[2].trim().replace(/^["']|["']$/g, "");
            if (key === "name")
                name = value;
            else if (key === "description")
                description = value;
        }
    }
    return { name, description, body, source };
}
function skillsSection() {
    if (!loadedSkills.length)
        return "";
    const list = loadedSkills
        .map((s) => `- ${s.name}: ${s.description || "(설명 없음)"}`)
        .join("\n");
    return `\n\nAvailable skills (call use_skill with the skill name to load its full instructions before doing the task):\n${list}`;
}
function findSkill(name) {
    const target = name.trim().toLowerCase();
    return (loadedSkills.find((s) => s.name.toLowerCase() === target) ??
        loadedSkills.find((s) => s.name.toLowerCase().includes(target)));
}
function useSkill(name) {
    const skill = findSkill(name);
    if (!skill) {
        const available = loadedSkills.map((s) => s.name).join(", ") || "(없음)";
        return `Skill '${name}' not found. Available skills: ${available}`;
    }
    return `Skill '${skill.name}' instructions:\n\n${skill.body}`;
}
function redactConfig(config) {
    return {
        ...config,
        apiKey: config.apiKey ? "********" : undefined
    };
}
function stringFlag(value) {
    return typeof value === "string" && value.trim() ? value : undefined;
}
function numberFlag(value) {
    if (typeof value !== "string")
        return undefined;
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
}
function requireValue(args, index, flag) {
    const value = args[index];
    if (!value)
        throw new Error(t("arg_value_required", flag));
    return value;
}
function printUsage() {
    printHeader(t("usage_title"));
    console.log(t("usage_body", configPath));
}
// ── Compose(Material) 컴포넌트 ─────────────────────────────────────────────────
// 카드: 헤더 + 구분선 + 본문 행을 둥근 테두리로 감싼다(테두리는 gray, 본문은 기본 전경색).
// 폭은 displayWidth로 보정(ANSI/CJK 안전). indent 2칸.
function mdCard(header, rows, indent = "  ") {
    const r = colors.reset;
    const inner = Math.max(displayWidth(header), ...rows.map(displayWidth));
    const pad = (s) => s + " ".repeat(inner - displayWidth(s));
    const bar = "─".repeat(inner + 2);
    const b = colors.gray;
    const out = [`${indent}${b}╭${bar}╮${r}`, `${indent}${b}│${r} ${pad(header)} ${b}│${r}`];
    if (rows.length) {
        out.push(`${indent}${b}├${bar}┤${r}`);
        for (const row of rows)
            out.push(`${indent}${b}│${r} ${pad(row)} ${b}│${r}`);
    }
    out.push(`${indent}${b}╰${bar}╯${r}`);
    return out;
}
// 칩(pill): 반전 비디오로 테마색 블록을 만든다. accent 색을 주면 그 색 블록(없으면 중립).
function mdChip(label, accent = "") {
    return `${accent}${reverse} ${label} ${colors.reset}`;
}
// 스낵바: 내용 폭만큼의 반전 비디오 한 줄(완료 요약 등 일시 알림용).
function mdSnackbar(text, accent = "") {
    return `${accent}${reverse} ${text} ${colors.reset}`;
}
function printWelcome(options) {
    const keyStatus = options.apiKey ? t("welcome_key_set") : t("welcome_key_none");
    const approval = options.yes ? t("welcome_approve_on") : t("welcome_approve_off");
    const r = colors.reset;
    // 카드 헤더: ◆ 브랜드 + Gara + 서브타이틀·버전
    const header = `${colors.bold}${colors.cyan}◆  Gara${r}` +
        `   ${colors.gray}${t("welcome_subtitle")} · v0.1.0${r}`;
    // 본문: 라벨(gray) + 값(기본 전경색 — 어느 배경에서도 읽힘)
    const item = (label, value) => `${colors.gray}${label.padEnd(7)}${r}${value}`;
    const rows = [
        item("model", options.model),
        item("host", shorten(options.host, 52)),
        item("cwd", shorten(cwd, 54))
    ];
    // 상태 칩 줄: provider만 accent(cyan), 나머지는 중립 pill
    const chips = [
        mdChip(options.provider === "openai-compatible" ? "openai" : "ollama", colors.cyan),
        mdChip(keyStatus),
        mdChip(approval)
    ];
    if (loadedSkills.length)
        chips.push(mdChip(`${loadedSkills.length} skills`));
    console.log("");
    for (const line of mdCard(header, rows))
        console.log(line);
    console.log("");
    console.log(`   ${chips.join(" ")}`);
    console.log("");
    console.log(`   ${colors.gray}${t("welcome_tagline")}${r}`);
    console.log("");
}
function promptLabel(options) {
    return `${colors.cyan}❯${colors.reset} `;
}
function setTerminalTitle(options) {
    if (!output.isTTY)
        return;
    const workspace = path.basename(cwd) || cwd;
    output.write(`\x1b]0;Gara - ${options.model} - ${workspace}\x07`);
}
function sectionLine(label) {
    const text = label ? ` ${label} ` : "";
    const width = lineWidth();
    const fill = "─".repeat(Math.max(0, width - text.length));
    return `${colors.gray}${text}${fill}${colors.reset}`;
}
function lineWidth() {
    return Math.min(120, Math.max(40, output.columns ?? 88));
}
function shorten(value, maxLength) {
    return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}
function visibleLength(value) {
    return value.replace(/\x1b\[[0-9;]*m/g, "").length;
}
function stripAnsi(value) {
    return value.replace(/\x1b\[[0-9;]*m/g, "");
}
// 단일 코드포인트의 터미널 표시 폭(동아시아 와이드 문자/이모지는 2칸).
function charWidth(cp) {
    if (cp >= 0x1100 &&
        (cp <= 0x115f || // Hangul Jamo
            cp === 0x2329 || cp === 0x232a ||
            (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || // CJK 기수~Yi
            (cp >= 0xac00 && cp <= 0xd7a3) || // 한글 음절
            (cp >= 0xf900 && cp <= 0xfaff) || // CJK 호환
            (cp >= 0xfe30 && cp <= 0xfe4f) ||
            (cp >= 0xff00 && cp <= 0xff60) || // 전각
            (cp >= 0xffe0 && cp <= 0xffe6) ||
            (cp >= 0x1f300 && cp <= 0x1faff) || // 이모지 영역
            (cp >= 0x20000 && cp <= 0x3fffd))) {
        return 2;
    }
    return 1;
}
// ANSI를 제거한 텍스트의 실제 표시 폭(커서 열 계산용).
function displayWidth(value) {
    let width = 0;
    for (const ch of stripAnsi(value))
        width += charWidth(ch.codePointAt(0) ?? 0);
    return width;
}
function printHeader(title) {
    console.log(sectionLine(title));
}
function printOk(message) {
    console.log(`${colors.green}OK${colors.reset} ${message}`);
}
function printWarn(message) {
    console.log(`${colors.yellow}${t("label_warn")}${colors.reset} ${message}`);
}
function printDim(message) {
    console.log(`${colors.gray}${message}${colors.reset}`);
}
const donePhrases = [
    "Forged",
    "Tempered",
    "Hammered",
    "Quenched",
    "Cast",
    "Honed",
    "Welded",
    "Annealed",
    "Wrought",
    "Shaped",
    "Stamped",
    "Milled",
    "Smelted",
    "Kindled",
    "Riveted",
    "Drawn",
    "Burnished",
    "Etched",
    "Minted",
];
function printAgentDone(startedAt, totalIn = 0, totalOut = 0) {
    const elapsedSeconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    const phrase = donePhrases[Math.floor(Math.random() * donePhrases.length)];
    const tok = (totalIn || totalOut)
        ? `  ·  ↑${totalIn.toLocaleString()} ↓${totalOut.toLocaleString()} tok`
        : "";
    // 스낵바 스타일 완료 알림: ✦ + 동작 + 경과/토큰 (cyan 반전 pill)
    console.log(mdSnackbar(`✦ ${phrase}  ·  ${elapsedSeconds}s${tok}`, colors.cyan));
}
function printHook(message) {
    const lines = renderMarkdownForCli(message);
    if (lines.length === 0 || !lines[0])
        return;
    console.log(`  ${colors.gray}⎿${colors.reset}  ${lines[0]}`);
    for (const line of lines.slice(1)) {
        console.log(`     ${line}`);
    }
}
function printRewindList(checkpoints) {
    if (!checkpoints.length) {
        printDim(t("rewind_empty"));
        return;
    }
    printHeader("rewind");
    checkpoints.forEach((cp, i) => {
        const files = cp.backups.size ? ` ${colors.gray}${t("rewind_files", cp.backups.size)}${colors.reset}` : "";
        console.log(`  ${colors.bold}${i + 1}${colors.reset}  ${shorten(cp.label, 64)}${files}`);
    });
    console.log(`  ${colors.gray}${t("rewind_title_hint")}${colors.reset}`);
}
// 어시스턴트 최종 답변: ⎿ 없이 ● 불릿 + 마크다운(Claude 스타일).
function printAssistant(message) {
    const lines = renderMarkdownForCli(message);
    if (lines.length === 0 || !lines[0])
        return;
    console.log(`${colors.cyan}●${colors.reset} ${lines[0]}`);
    for (const line of lines.slice(1)) {
        console.log(`  ${line}`);
    }
}
// 모델 컨텍스트에 넣을 도구 결과가 너무 크면 잘라낸다(맥락 폭증 방지).
function clampForContext(text, max = 6000) {
    if (text.length <= max)
        return text;
    return `${text.slice(0, max)}\n…(${(text.length - max).toLocaleString()} chars omitted)`;
}
// 도구 실행 결과를 사용자에게 간결히 표시한다(Claude의 ⎿ 요약 스타일).
function printToolResult(tool, result) {
    const lines = result.split(/\r?\n/);
    const isError = result.startsWith("Error:");
    const marker = isError ? `${colors.yellow}⎿${colors.reset}` : `${colors.gray}⎿${colors.reset}`;
    // 오류는 항상 그대로 보여준다.
    if (isError) {
        console.log(`  ${marker}  ${colors.yellow}${shorten(lines[0] ?? "", 80)}${colors.reset}`);
        return;
    }
    // 읽기/목록/검색: 한 줄 요약("Read 75 lines" 식)
    if (tool === "read_file") {
        console.log(`  ${marker}  ${colors.gray}Read ${countLabel(lines.length, "line")}${colors.reset}`);
        return;
    }
    if (tool === "list_files") {
        const n = result === "(no files)" ? 0 : lines.length;
        console.log(`  ${marker}  ${colors.gray}Listed ${countLabel(n, "file")}${colors.reset}`);
        return;
    }
    if (tool === "search") {
        const n = result === "(no matches)" ? 0 : lines.length;
        console.log(`  ${marker}  ${colors.gray}Found ${countLabel(n, "match", "es")}${colors.reset}`);
        return;
    }
    // update_plan: 체크리스트를 ✓/◐/○로 색상 렌더(헤더 줄 + [x]/[>]/[ ] 라인들)
    if (resolveToolName(tool) === "update_plan") {
        // 체크리스트 카드: 헤더(진행 요약) + 구분선 + ☑/◔/☐ 행
        const r = colors.reset;
        const header = `${colors.bold}${colors.cyan}☰ Plan${r}  ${colors.gray}${shorten(lines[0]?.replace(/^Plan updated \(|\):?$/g, "") ?? "", 40)}${r}`;
        const rows = lines.slice(1).map((line) => {
            if (line.startsWith("[x] "))
                return `${colors.green}☑${r} ${colors.gray}${shorten(line.slice(4), 60)}${r}`;
            if (line.startsWith("[>] "))
                return `${colors.cyan}◔${r} ${colors.bold}${shorten(line.slice(4), 60)}${r}`;
            if (line.startsWith("[ ] "))
                return `${colors.gray}☐ ${shorten(line.slice(4), 60)}${r}`;
            return `${colors.gray}${shorten(line, 64)}${r}`;
        });
        for (const cardLine of mdCard(header, rows))
            console.log(cardLine);
        return;
    }
    // edit_file / write_file / use_skill / shell: 결과 메시지 미리보기(최대 6줄)
    const preview = lines.slice(0, 6).map((l) => shorten(l, 88));
    console.log(`  ${marker}  ${colors.gray}${preview[0] ?? ""}${colors.reset}`);
    for (const line of preview.slice(1)) {
        console.log(`     ${colors.gray}${line}${colors.reset}`);
    }
    if (lines.length > 6) {
        console.log(`     ${colors.gray}… +${lines.length - 6} lines${colors.reset}`);
    }
}
function countLabel(n, unit, plural = "s") {
    return `${n.toLocaleString()} ${unit}${n === 1 ? "" : plural}`;
}
function renderMarkdownForCli(markdown) {
    const rendered = [];
    const lines = markdown.trimEnd().split(/\r?\n/);
    let inCode = false;
    let codeLang = "";
    for (const rawLine of lines) {
        const fence = rawLine.match(/^```(\S*)?\s*$/);
        if (fence) {
            inCode = !inCode;
            codeLang = inCode ? fence[1] ?? "" : "";
            if (inCode && codeLang) {
                rendered.push(`${colors.gray}${codeLang}${colors.reset}`);
            }
            continue;
        }
        if (inCode) {
            rendered.push(`  ${colors.gray}${rawLine}${colors.reset}`);
            continue;
        }
        rendered.push(renderMarkdownLine(rawLine));
    }
    return rendered;
}
function renderMarkdownLine(line) {
    if (!line.trim())
        return "";
    // 가로 구분선: ---, ***, ___
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        return `${colors.gray}${"─".repeat(Math.min(48, lineWidth()))}${colors.reset}`;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
        const level = heading[1].length;
        const text = renderInlineMarkdown(heading[2], true);
        if (level === 1)
            return `${colors.bold}${colors.cyan}# ${text}${colors.reset}`;
        if (level === 2)
            return `${colors.bold}${colors.cyan}${text}${colors.reset}`;
        return `${colors.bold}${text}${colors.reset}`;
    }
    const quote = line.match(/^>\s?(.*)$/);
    if (quote) {
        return `${colors.gray}│${colors.reset} ${colors.gray}${renderInlineMarkdown(quote[1])}${colors.reset}`;
    }
    const unordered = line.match(/^(\s*)[-*+]\s+(.+)$/);
    if (unordered) {
        return `${unordered[1]}${colors.cyan}•${colors.reset} ${renderInlineMarkdown(unordered[2])}`;
    }
    const ordered = line.match(/^(\s*)(\d+)[.)]\s+(.+)$/);
    if (ordered) {
        return `${ordered[1]}${colors.cyan}${ordered[2]}.${colors.reset} ${renderInlineMarkdown(ordered[3])}`;
    }
    return renderInlineMarkdown(line);
}
function renderInlineMarkdown(line, skipBold = false) {
    let out = line;
    // 인라인 코드 먼저(내부의 *, _ 등을 다른 규칙이 건드리지 않게)
    out = out.replace(/`([^`]+)`/g, `${colors.yellow}$1${colors.reset}`);
    // 링크 [text](url) → text (url)
    out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, `$1 ${colors.gray}($2)${colors.reset}`);
    // 굵게 **x** __x__
    if (!skipBold) {
        out = out.replace(/\*\*([^*]+)\*\*/g, `${colors.bold}$1${colors.reset}`);
        out = out.replace(/__([^_]+)__/g, `${colors.bold}$1${colors.reset}`);
    }
    // 취소선 ~~x~~
    out = out.replace(/~~([^~]+)~~/g, `${colors.gray}$1${colors.reset}`);
    // 이탤릭 *x* / _x_ (단어 경계, 굵게/스니펫과 충돌 최소화)
    out = out.replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, `$1${colors.bold}$2${colors.reset}`);
    return out;
}
// 스트리밍용 줄 단위 마크다운 렌더러. 완성된 줄이 생길 때마다 출력.
// 첫 비어있지 않은 줄에 ● 불릿, 이후 줄은 2칸 들여쓰기(printAssistant와 동일).
function createMarkdownStreamer() {
    let pending = "";
    let inCode = false;
    let bulletUsed = false;
    const writeLine = (text) => {
        if (!text) {
            output.write("\n");
            return;
        }
        const prefix = bulletUsed ? "  " : `${colors.cyan}●${colors.reset} `;
        bulletUsed = true;
        output.write(`${prefix}${text}\n`);
    };
    const emit = (raw) => {
        const fence = raw.match(/^```(\S*)?\s*$/);
        if (fence) {
            const wasInCode = inCode;
            inCode = !inCode;
            if (!wasInCode && fence[1])
                writeLine(`${colors.gray}${fence[1]}${colors.reset}`);
            return;
        }
        if (inCode) {
            writeLine(`${colors.gray}${raw}${colors.reset}`);
            return;
        }
        writeLine(renderMarkdownLine(raw));
    };
    return {
        feed(delta) {
            pending += delta;
            let nl;
            while ((nl = pending.indexOf("\n")) >= 0) {
                emit(pending.slice(0, nl));
                pending = pending.slice(nl + 1);
            }
        },
        flush() {
            if (pending) {
                emit(pending);
                pending = "";
            }
        }
    };
}
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
// Material의 차분한 진행 표시: 단일 i18n 문구("작업 중…"/"Working…")로 통일(이중언어 일관).
function startActivity(_label, _message) {
    if (!output.isTTY) {
        return { stop: () => undefined };
    }
    const startedAt = Date.now();
    const word = t("activity_working");
    let frame = 0;
    let stopped = false;
    const render = () => {
        if (spinnerPaused || stopped)
            return;
        const elapsedSeconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
        const glyph = SPINNER_FRAMES[frame % SPINNER_FRAMES.length];
        const text = `${colors.brightCyan}${glyph}${colors.reset} ${colors.bold}${word}…${colors.reset}` +
            ` ${colors.gray}(esc · ${elapsedSeconds}s)${colors.reset}`;
        frame++;
        output.write(`\r${text}\x1b[K`);
    };
    render();
    const interval = setInterval(render, 90);
    return {
        stop() {
            if (stopped)
                return;
            stopped = true;
            clearInterval(interval);
            output.write("\r\x1b[K");
        }
    };
}
function formatToolLabel(tool, args) {
    const target = typeof args.path === "string" ? ` ${args.path}` : "";
    const labels = {
        list_files: `${t("tool_list_files")}${target}`,
        read_file: `${t("tool_read_file")}${target}`,
        search: `${t("tool_search")}${typeof args.query === "string" ? ` "${args.query}"` : ""}`,
        edit_file: `${t("tool_edit_file")}${target}`,
        write_file: `${t("tool_write_file")}${target}`,
        shell: `${t("tool_shell")}${typeof args.command === "string" ? ` ${args.command}` : ""}`,
        use_skill: `${t("tool_use_skill")}${typeof args.name === "string" ? ` ${args.name}` : ""}`,
        update_plan: t("tool_update_plan"),
        task: `${t("tool_task")}${typeof args.task === "string" ? ` ${shorten(args.task, 48)}` : ""}`,
        fetch_url: `${t("tool_fetch_url")}${typeof args.url === "string" ? ` ${shorten(args.url, 60)}` : ""}`
    };
    return labels[tool] ?? tool;
}
// 도구 호출 헤더를 영구 라인으로 출력. 액션은 ▸(채워진 삼각), 어시스턴트 발화는 ●로 구분.
function printToolCall(tool, args) {
    const label = formatToolLabel(tool, args);
    console.log(`${colors.brightCyan}▸${colors.reset} ${label}`);
}
// 주입된 컨텍스트를 출처별 칩으로 표시한다(rag/git/filename/symbol × 개수).
// 출처 순서는 안정적으로 정렬해 매 턴 일관되게 보인다.
function printContextChips(items) {
    const order = ["rag", "git", "filename", "symbol"];
    const counts = new Map();
    for (const it of items)
        counts.set(it.source, (counts.get(it.source) ?? 0) + 1);
    const sources = [...counts.keys()].sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
    const chips = sources.map((s) => mdChip(`${s} ${counts.get(s)}`));
    console.log(`  ${colors.gray}${t("context_label_short")}${colors.reset} ${chips.join(" ")}`);
}
// ── i18n ────────────────────────────────────────────────────────────
// UI 문자열 테이블(ko/en). 화면별로 키를 채운다.
const I18N = {
    ko: {
        // setup
        setup_title: "Gara 초기 설정",
        setup_lang: "언어 / Language (ko/en)",
        setup_host: "Ollama/Open WebUI 주소",
        setup_account_title: "계정 / API 키 발급",
        setup_step1: "가입/로그인",
        setup_step2: "우측 상단 프로필 > 설정 > 계정 으로 이동",
        setup_step3: "API 키 섹션에서 새 키를 발급해 복사",
        setup_open_browser: "지금 브라우저로 가입 페이지를 열까요? (y/N)",
        setup_paste_key: "브라우저에서 가입 후, 발급한 API 키를 아래에 붙여넣으세요.",
        setup_model: "기본 모델",
        setup_apikey: "API 키",
        setup_maxsteps: "에이전트 최대 단계 수",
        setup_pick_one: "선택하세요:",
        setup_provider: "백엔드 종류",
        setup_provider_ollama_hint: "기본 권장",
        setup_provider_openai: "OpenAI 호환 서버",
        setup_host_label: "서버 주소",
        setup_apikey_label: "API 키 (없으면 Enter)",
        setup_model_label: "모델 이름",
        setup_pick_model: "사용할 모델을 선택하세요:",
        setup_manual_entry: "직접 입력…",
        setup_more_models: "+{0}개 더 있음",
        setup_current_mark: "현재 설정",
        setup_fetch_models: "서버에서 모델 목록 가져오는 중",
        setup_fetch_fail: "모델 목록을 가져오지 못했습니다. 직접 입력으로 진행합니다.",
        setup_maxsteps_label: "최대 단계 수",
        setup_cancelled: "설정을 취소했습니다. 저장된 변경 없음.",
        setup_done_title: "설정 완료",
        select_help: "↑↓ 이동 · Enter 선택 · Esc 취소",
        setup_saved: "설정을 저장했습니다: {0}",
        val_set: "설정됨",
        val_none: "없음",
        // help / suggestions
        help_title: "명령어",
        help_body: `  /help                 도움말
  /exit                 종료
  /config [show|path]   설정 보기
  /config set k v       설정 변경
  /doctor               서버 연결 확인
  /update [check]       새 릴리스 확인 또는 업데이트
  /models               모델 목록 보기
  /model [name]         모델 선택(목록에서) 또는 변경
  /host [url]           Host 보기 또는 변경
  /key [token]          API key 상태 확인 또는 변경
  /lang [ko|en]         UI 언어 보기/변경
  /yes on|off           자동 승인 켜기/끄기
  /shell <명령>         쉘 명령 실행
  /skills               사용 가능한 skill 목록
  /recap                지금까지 대화 요약 보기
  /rewind [번호]        대화+파일을 이전 시점으로 되돌리기
  /pwd                  현재 작업공간 보기
  /clear                대화 맥락 + 화면 초기화
  /index [status|clear|add|remove]  인덱스 관리

이미지: 프롬프트에 @<경로>를 적으면 첨부됩니다. 예: 이게 뭐야 @C:\\shot.png
       (공백 포함 경로는 @"..."로 감싸기 · 비전 모델 필요)

그 외 입력은 에이전트에게 전달됩니다.`,
        suggestions_body: `  /help          도움말              /models        모델 목록
  /doctor        연결 진단           /config show   설정 보기
  /model [name]  모델 변경           /host [url]    Host 변경
  /key [token]   API key 변경        /lang [ko|en]  언어 변경
  /update        업데이트 확인       /skills        skill 목록
  /clear         맥락 초기화         /recap         대화 요약 보기
  /rewind [n]    이전 시점 복원      /shell <cmd>   승인 후 쉘 실행
  /exit          종료

  !<cmd>         쉘 바로 실행        예: !npm.cmd run build
  @<이미지경로>  이미지 첨부         예: 이게 뭐야 @C:\\shot.png
  @clip / Ctrl+V 클립보드 이미지 첨부 (비전 모델 필요)`,
        // usage / welcome
        usage_title: "사용법",
        usage_body: `  gara
  gara "작업 요청"
  gara run "작업 요청"
  gara setup
  gara config show
  gara config set <host|model|apiKey|maxSteps|shellTimeout|language|smallModelMode> <값>
  gara models
  gara doctor
  gara update [--check]
  gara index [status|clear|add|remove]

옵션:
  -m, --model <이름>     모델 임시 변경
  --host <url>           Ollama/Open WebUI host 임시 변경
  --api-key <token>      Bearer token 임시 변경
  --max-steps <숫자>     에이전트 최대 단계 수
  -y, --yes              파일 수정과 쉘 명령 자동 승인
  -c, --resume           이 워크스페이스의 지난 대화 이어가기
  -h, --help             도움말

설정 파일: {0}

에이전트는 PC의 언어를 따릅니다 (config set language 로 변경).`,
        welcome_subtitle: "로컬 코딩 에이전트",
        activity_working: "작업 중",
        welcome_tagline: "/help 도움말  ·  /model 모델  ·  @경로 첨부  ·  esc 중단",
        welcome_key_set: "API 키 있음",
        welcome_key_none: "API 키 없음",
        welcome_approve_on: "자동 승인",
        welcome_approve_off: "승인 필요",
        // 공통 / 명령 / 진행 / confirm
        label_warn: "주의",
        hint_slash: "  /help  /models  /recap  /rewind  /clear  /exit",
        hint_bang: "  shell: !<cmd>",
        hint_at: "  @<경로>  @clip (클립보드 이미지)",
        cancel_request: "현재 요청을 취소했습니다.",
        esc_again: "한 번 더 ESC를 누르면 종료합니다.",
        request_cancelled: "요청이 취소되었습니다.",
        recap_cancelled: "recap을 취소했습니다.",
        compact_running: "이전 대화 압축 중",
        compact_done: "컨텍스트 압축: 메시지 {0}개를 요약으로 치환했습니다.",
        ctx_reset: "대화 맥락을 초기화했습니다.",
        session_resumed: "지난 세션을 이어갑니다 (메시지 {0}개 복원). /clear 로 새로 시작할 수 있습니다.",
        instructions_loaded: "{0} 프로젝트 지침을 불러왔습니다.",
        model_meta: "모델 {0} · {1}",
        session_none: "이어갈 저장된 세션이 없습니다. 새 대화로 시작합니다.",
        rewind_range: "1 ~ {0} 사이의 번호를 지정하세요. (/rewind 로 목록 확인)",
        rewind_done: "체크포인트 #{0} 시점으로 되돌렸습니다.",
        rewind_empty: "되돌릴 체크포인트가 없습니다. 메시지를 한 번 이상 보낸 뒤 사용하세요.",
        rewind_title_hint: "/rewind <번호> 로 그 시점(요청 직전)으로 대화+파일을 되돌립니다.",
        rewind_files: "(파일 {0}개 변경)",
        file_restored: "파일 복원: {0}개 되돌림, {1}개 삭제",
        shell_usage_bang: "사용법: !<쉘 명령>",
        cmd_model_changed: "모델을 변경했습니다: {0}",
        cmd_host_changed: "Host를 변경했습니다: {0}",
        cmd_key_yes: "API key가 설정되어 있습니다.",
        cmd_key_no: "API key가 없습니다.",
        cmd_key_changed: "API key를 변경했습니다.",
        cmd_yes_status: "자동 승인은 현재 {0}입니다. /yes on 또는 /yes off를 사용하세요.",
        word_on: "켜짐",
        word_off: "꺼짐",
        cmd_yes_set: "자동 승인을 {0}.",
        word_turned_on: "켰습니다",
        word_turned_off: "껐습니다",
        cmd_shell_usage: "사용법: /shell <명령>",
        cmd_skill_notfound: "'{0}' skill을 찾지 못했습니다.",
        cmd_skills_empty: "로드된 skill이 없습니다. ~/.gara/skills 또는 .gara/skills에 추가하세요.",
        cmd_unknown: "알 수 없는 명령입니다: /{0}. /help를 입력하세요.",
        cmd_lang_current: "현재 UI 언어: {0}",
        cmd_lang_changed: "UI 언어를 변경했습니다: {0}",
        cmd_lang_usage: "사용법: /lang ko 또는 /lang en",
        recap_empty: "아직 요약할 대화가 없습니다.",
        imgs_attached: "이미지 {0}개를 첨부했습니다.",
        agent_repeat_error: "같은 오류가 반복되어 중지했습니다. 요청을 더 구체적으로 다시 시도해 주세요.",
        agent_lie_retry: "파일을 저장했다고 했지만 실제 저장이 없었습니다. 다시 시도합니다.",
        agent_write_nudge: "파일 작업 요청으로 보이지만 파일이 쓰이지 않았습니다. 한 번 더 확인합니다.",
        agent_bad_json: "모델이 올바른 JSON을 반환하지 못했습니다.",
        agent_max_steps: "{0}단계 안에 완료 응답을 받지 못해 중지했습니다.",
        confirm_shell: "쉘 명령을 실행할까요: {0}",
        confirm_edit: "{0} 파일을 수정할까요?",
        confirm_overwrite: "{0} 파일을 덮어쓸까요?",
        confirm_create: "{0} 파일을 생성할까요?",
        confirm_patch: "위 패치를 적용할까요? ({0})",
        declined: "사용자가 작업을 거부했습니다.",
        allow_saved: "'{0}' 명령을 항상 허용 목록에 추가했습니다. (config의 allowedCommands)",
        verify_running: "수정 검증 중: {0}",
        verify_pass: "검증 통과: {0}",
        verify_fail: "검증 실패: {0} — 모델에게 수정을 요청합니다.",
        self_verify: "자기검증: 모델에게 도구로 결과를 직접 확인하도록 요청합니다.",
        unverified_no_write: "모델이 파일을 만들었다고 했지만 실제로 생성된 파일이 없습니다. 이 응답은 신뢰할 수 없습니다(파일 쓰기 미수행).",
        // config / doctor / models / update / ollama
        cfg_title: "설정",
        cfg_path_label: "경로: {0}",
        cfg_set_usage: "사용법: gara config set <host|model|apiKey|maxSteps|shellTimeout|releaseBranch|language|embedModel|contextWindow|allowedCommands|autoVerify|smallModelMode> <값>",
        cfg_small_mode_invalid: "smallModelMode는 auto, on, off 중 하나여야 합니다.",
        cfg_unknown_key: "알 수 없는 설정 키입니다: {0}",
        cfg_changed: "{0} 값을 변경했습니다.",
        cfg_unknown_cmd: "알 수 없는 config 명령입니다: {0}",
        models_title: "모델 목록",
        models_no_names: "응답은 받았지만 모델명을 찾지 못했습니다.",
        models_fail: "모델 목록을 가져오지 못했습니다. host와 API key를 확인하세요.",
        doctor_title: "진단",
        doctor_cfgfile: "설정 파일",
        upd_title: "업데이트 확인",
        upd_no_remote: "원격 '{0}' 브랜치를 확인하지 못했습니다.",
        upd_no_remote_hint: "release 브랜치가 아직 없다면 배포용 커밋을 '{0}'에 푸시하세요. (또는 gara config set releaseBranch <이름>)",
        upd_installed: "설치본",
        upd_remote: "원격({0})",
        upd_uptodate: "이미 최신 버전입니다.",
        upd_new: "새 릴리스가 있습니다.",
        upd_check_hint: "설치하려면 'gara update'를 실행하세요.",
        upd_confirm: "'{0}' 최신 버전을 내려받아 전역 재설치할까요?",
        upd_done: "업데이트 완료. 새 터미널에서 gara를 다시 실행하세요.",
        upd_fail: "업데이트 실패: {0}",
        upd_pack_fail: "패킹된 tarball(.tgz)을 찾지 못했습니다.",
        upd_notify: "새 릴리스가 있습니다 ({0} → {1}) — 'gara update' 또는 /update 로 적용",
        browser_fail: "브라우저를 열지 못했습니다. 직접 접속하세요: {0}",
        arg_value_required: "{0} 옵션에는 값이 필요합니다.",
        ollama_no_body: "Ollama가 응답 본문을 반환하지 않았습니다.",
        ollama_empty: "Ollama가 빈 응답을 반환했습니다.",
        ollama_fail: "Ollama 요청 실패: {0} {1}{2}",
        openai_fail: "OpenAI 호환 요청 실패: {0} {1}",
        ollama_img_hint: " (이미지를 전송했습니다. 이미지가 너무 작거나(수십 px 이하) 형식이 깨졌을 수 있으니 제대로 된 이미지인지 확인하세요. 그래도 실패하면 모델 '{0}'이 비전을 지원하지 않는 경우입니다.)",
        // 도구 라벨 / 클립보드
        tool_list_files: "파일 목록 확인",
        tool_read_file: "파일 읽기",
        tool_search: "검색",
        tool_edit_file: "파일 수정",
        tool_write_file: "파일 저장",
        tool_shell: "쉘 실행",
        tool_use_skill: "skill 로드",
        tool_update_plan: "계획 갱신",
        tool_task: "서브에이전트 위임:",
        tool_fetch_url: "URL 가져오기",
        subagent_step: "서브에이전트 작업 중 (step {0}/{1})",
        clip_not_found: "클립보드에서 이미지를 찾지 못했습니다.",
        clip_linux_hint: " (Linux는 xclip 또는 wl-clipboard 설치 필요)",
        // RAG / index
        rag_retrieving: "컨텍스트 검색 중",
        rag_context_label: "관련 워크스페이스 컨텍스트 (RAG 인덱스):",
        context_label: "관련 워크스페이스 컨텍스트:",
        context_found: "컨텍스트 {0}개 항목 주입됨",
        context_label_short: "컨텍스트",
        newfile_label: "새 파일",
        index_title: "인덱스 상태",
        index_building: "인덱스 빌드 중",
        index_progress: "파일 {0}/{1} 임베딩 중…",
        index_done: "인덱스 완료: {0}개 청크, {1}개 파일",
        index_cleared: "인덱스를 삭제했습니다.",
        index_none: "인덱스가 없습니다. gara index 로 생성하세요.",
        index_refreshed: "RAG 인덱스 갱신: 변경 파일 {0}개 반영",
        index_suggest: "embedModel이 설정돼 있습니다. gara index 를 실행하면 RAG 검색이 활성화됩니다.",
        index_v1_notice: "RAG 인덱스가 구버전 형식입니다. gara index 로 재구축하면 자동 갱신이 활성화됩니다.",
        index_v1_hint: "재구축 필요",
        index_no_model: "embedModel이 설정되지 않았습니다. gara config set embedModel <이름> 으로 설정하세요.",
        index_source_added: "소스를 추가했습니다: {0}",
        index_source_removed: "소스를 제거했습니다: {0}",
        index_add_usage: "사용법: gara index add <경로>",
        index_remove_usage: "사용법: gara index remove <경로>"
    },
    en: {
        // setup
        setup_title: "Gara initial setup",
        setup_lang: "Language / 언어 (ko/en)",
        setup_host: "Ollama/Open WebUI address",
        setup_account_title: "Account / API key",
        setup_step1: "Sign up / log in",
        setup_step2: "Go to top-right Profile > Settings > Account",
        setup_step3: "Issue a new key in the API Keys section and copy it",
        setup_open_browser: "Open the sign-up page in a browser now? (y/N)",
        setup_paste_key: "After signing up, paste the issued API key below.",
        setup_model: "Default model",
        setup_apikey: "API key",
        setup_maxsteps: "Max agent steps",
        setup_pick_one: "Choose one:",
        setup_provider: "Backend type",
        setup_provider_ollama_hint: "recommended default",
        setup_provider_openai: "OpenAI-compatible server",
        setup_host_label: "Server address",
        setup_apikey_label: "API key (Enter to skip)",
        setup_model_label: "Model name",
        setup_pick_model: "Pick the model to use:",
        setup_manual_entry: "Enter manually…",
        setup_more_models: "+{0} more",
        setup_current_mark: "current",
        setup_fetch_models: "Fetching model list from the server",
        setup_fetch_fail: "Could not fetch the model list. Falling back to manual entry.",
        setup_maxsteps_label: "Max steps",
        setup_cancelled: "Setup cancelled. Nothing was saved.",
        setup_done_title: "Setup complete",
        select_help: "↑↓ move · Enter select · Esc cancel",
        setup_saved: "Settings saved: {0}",
        val_set: "set",
        val_none: "none",
        // help / suggestions
        help_title: "Commands",
        help_body: `  /help                 Help
  /exit                 Quit
  /config [show|path]   Show settings
  /config set k v       Change a setting
  /doctor               Check server connection
  /update [check]       Check for a new release or update
  /models               List models
  /model [name]         Pick from the model list, or set directly
  /host [url]           Show or change host
  /key [token]          Show or change API key
  /lang [ko|en]         Show or change UI language
  /yes on|off           Toggle auto-approve
  /shell <cmd>          Run a shell command
  /skills               List available skills
  /recap                Summarize the conversation so far
  /rewind [n]           Revert conversation+files to an earlier point
  /pwd                  Show current workspace
  /clear                Reset conversation context + screen
  /index [status|clear|add|remove]  Manage RAG index

Images: write @<path> in your prompt to attach. e.g. what is this @C:\\shot.png
        (wrap paths containing spaces in @"..." · vision model required)

Anything else is sent to the agent.`,
        suggestions_body: `  /help          Help                /models        Models
  /doctor        Diagnose            /config show   Show settings
  /model [name]  Change model        /host [url]    Change host
  /key [token]   Change API key      /lang [ko|en]  Change language
  /update        Check update        /skills        Skills
  /clear         Reset context       /recap         Summarize chat
  /rewind [n]    Revert point        /shell <cmd>   Run shell (confirm)
  /exit          Quit

  !<cmd>         Run shell now       e.g. !npm.cmd run build
  @<image path>  Attach image        e.g. what is this @C:\\shot.png
  @clip / Ctrl+V Attach clipboard image (vision model required)`,
        // usage / welcome
        usage_title: "Usage",
        usage_body: `  gara
  gara "task request"
  gara run "task request"
  gara setup
  gara config show
  gara config set <host|model|apiKey|maxSteps|shellTimeout|language|smallModelMode> <value>
  gara models
  gara doctor
  gara update [--check]
  gara index [status|clear|add|remove]

Options:
  -m, --model <name>     temporarily change model
  --host <url>           temporarily change Ollama/Open WebUI host
  --api-key <token>      temporarily change Bearer token
  --max-steps <n>        max agent steps
  -y, --yes              auto-approve file edits and shell commands
  -c, --resume           continue the last conversation in this workspace
  -h, --help             help

Config file: {0}

The assistant follows your system language (change with: config set language).`,
        welcome_subtitle: "local coding agent",
        activity_working: "Working",
        welcome_tagline: "/help commands  ·  /model  ·  @path attaches  ·  esc interrupts",
        welcome_key_set: "API key",
        welcome_key_none: "no API key",
        welcome_approve_on: "auto approve",
        welcome_approve_off: "approval required",
        // common / commands / progress / confirm
        label_warn: "Warning",
        hint_slash: "  /help  /models  /recap  /rewind  /clear  /exit",
        hint_bang: "  shell: !<cmd>",
        hint_at: "  @<path>  @clip (clipboard image)",
        cancel_request: "Cancelled the current request.",
        esc_again: "Press ESC once more to quit.",
        request_cancelled: "Request cancelled.",
        recap_cancelled: "Recap cancelled.",
        compact_running: "Compacting earlier conversation",
        compact_done: "Context compacted: replaced {0} messages with a summary.",
        ctx_reset: "Conversation context reset.",
        session_resumed: "Resumed the last session ({0} messages restored). Use /clear to start fresh.",
        instructions_loaded: "Loaded project instructions from {0}.",
        model_meta: "model {0} · {1}",
        session_none: "No saved session to resume. Starting a new conversation.",
        rewind_range: "Choose a number between 1 and {0}. (/rewind to list)",
        rewind_done: "Reverted to checkpoint #{0}.",
        rewind_empty: "No checkpoints to revert to. Send at least one message first.",
        rewind_title_hint: "Use /rewind <number> to revert conversation+files to that point (just before the request).",
        rewind_files: "({0} files changed)",
        file_restored: "Files restored: {0} reverted, {1} deleted",
        shell_usage_bang: "Usage: !<shell command>",
        cmd_model_changed: "Model changed: {0}",
        cmd_host_changed: "Host changed: {0}",
        cmd_key_yes: "An API key is set.",
        cmd_key_no: "No API key set.",
        cmd_key_changed: "API key changed.",
        cmd_yes_status: "Auto-approve is currently {0}. Use /yes on or /yes off.",
        word_on: "on",
        word_off: "off",
        cmd_yes_set: "Auto-approve {0}.",
        word_turned_on: "enabled",
        word_turned_off: "disabled",
        cmd_shell_usage: "Usage: /shell <command>",
        cmd_skill_notfound: "Skill '{0}' not found.",
        cmd_skills_empty: "No skills loaded. Add them to ~/.gara/skills or .gara/skills.",
        cmd_unknown: "Unknown command: /{0}. Type /help.",
        cmd_lang_current: "Current UI language: {0}",
        cmd_lang_changed: "UI language changed: {0}",
        cmd_lang_usage: "Usage: /lang ko or /lang en",
        recap_empty: "No conversation to summarize yet.",
        imgs_attached: "Attached {0} image(s).",
        agent_repeat_error: "Stopped after repeated errors. Please retry with a more specific request.",
        agent_lie_retry: "Claimed to have saved a file but no actual write happened. Retrying.",
        agent_write_nudge: "The request seems to require file changes but none were made — checking once more.",
        agent_bad_json: "The model did not return valid JSON.",
        agent_max_steps: "Stopped: no final response within {0} steps.",
        confirm_shell: "Run this shell command: {0}",
        confirm_edit: "Edit file {0}?",
        confirm_overwrite: "Overwrite file {0}?",
        confirm_create: "Create file {0}?",
        confirm_patch: "Apply the patch above? ({0})",
        declined: "User declined the operation.",
        allow_saved: "Added '{0}' to the always-allow list (allowedCommands in config).",
        verify_running: "Verifying changes: {0}",
        verify_pass: "Verification passed: {0}",
        verify_fail: "Verification failed: {0} — asking the model to fix.",
        self_verify: "Self-check: asking the model to confirm its result with tools.",
        unverified_no_write: "The model claimed it created a file, but no file was actually written. This answer is NOT trustworthy (no write happened).",
        // config / doctor / models / update / ollama
        cfg_title: "Settings",
        cfg_path_label: "Path: {0}",
        cfg_set_usage: "Usage: gara config set <host|model|apiKey|maxSteps|shellTimeout|releaseBranch|language|embedModel|contextWindow|allowedCommands|autoVerify|smallModelMode> <value>",
        cfg_small_mode_invalid: "smallModelMode must be one of: auto, on, off.",
        cfg_unknown_key: "Unknown config key: {0}",
        cfg_changed: "Changed {0}.",
        cfg_unknown_cmd: "Unknown config command: {0}",
        models_title: "Models",
        models_no_names: "Got a response but found no model names.",
        models_fail: "Failed to fetch models. Check host and API key.",
        doctor_title: "Diagnostics",
        doctor_cfgfile: "Config file",
        upd_title: "Update check",
        upd_no_remote: "Could not reach the remote '{0}' branch.",
        upd_no_remote_hint: "If the release branch doesn't exist yet, push a release commit to '{0}'. (or: gara config set releaseBranch <name>)",
        upd_installed: "Installed",
        upd_remote: "Remote({0})",
        upd_uptodate: "Already up to date.",
        upd_new: "A new release is available.",
        upd_check_hint: "Run 'gara update' to install it.",
        upd_confirm: "Download the latest '{0}' and reinstall globally?",
        upd_done: "Update complete. Run gara again in a new terminal.",
        upd_fail: "Update failed: {0}",
        upd_pack_fail: "Could not find the packed tarball (.tgz).",
        upd_notify: "A new release is available ({0} → {1}) — apply with 'gara update' or /update",
        browser_fail: "Could not open the browser. Visit directly: {0}",
        arg_value_required: "Option {0} requires a value.",
        ollama_no_body: "Ollama returned no response body.",
        ollama_empty: "Ollama returned an empty response.",
        ollama_fail: "Ollama request failed: {0} {1}{2}",
        openai_fail: "OpenAI-compatible request failed: {0} {1}",
        ollama_img_hint: " (An image was sent. It may be too small (a few dozen px) or malformed — check it is a valid image. If it still fails, the model '{0}' may not support vision.)",
        // tool labels / clipboard
        tool_list_files: "List files",
        tool_read_file: "Read file",
        tool_search: "Search",
        tool_edit_file: "Edit file",
        tool_write_file: "Write file",
        tool_shell: "Run shell",
        tool_use_skill: "Load skill",
        tool_update_plan: "Updating plan",
        tool_task: "Delegating to subagent:",
        tool_fetch_url: "Fetching URL",
        subagent_step: "Subagent working (step {0}/{1})",
        clip_not_found: "No image found in the clipboard.",
        clip_linux_hint: " (Linux needs xclip or wl-clipboard)",
        // RAG / index
        rag_retrieving: "Retrieving context",
        rag_context_label: "Relevant workspace context (RAG index):",
        context_label: "Relevant workspace context:",
        context_found: "Context: {0} items injected",
        context_label_short: "context",
        newfile_label: "new file",
        index_title: "Index status",
        index_building: "Building index",
        index_progress: "Embedding file {0}/{1}…",
        index_done: "Index complete: {0} chunks from {1} files",
        index_cleared: "Index cleared.",
        index_none: "No index found. Run gara index to create one.",
        index_refreshed: "RAG index refreshed: {0} changed files applied",
        index_suggest: "embedModel is set. Run gara index to enable RAG retrieval.",
        index_v1_notice: "The RAG index uses an old format. Rebuild with gara index to enable auto-refresh.",
        index_v1_hint: "rebuild needed",
        index_no_model: "embedModel not set. Run: gara config set embedModel <name>",
        index_source_added: "Source added: {0}",
        index_source_removed: "Source removed: {0}",
        index_add_usage: "Usage: gara index add <path>",
        index_remove_usage: "Usage: gara index remove <path>"
    }
};
let currentLang = "en";
// UI 언어 코드(ko/en)를 OS 로케일로 결정한다. 한국어가 아니면 영어로 폴백.
function detectLocaleCode() {
    let raw = process.env.LC_ALL || process.env.LC_MESSAGES ||
        process.env.LANG || process.env.LANGUAGE || "";
    if (!raw) {
        try {
            raw = Intl.DateTimeFormat().resolvedOptions().locale;
        }
        catch {
            raw = "en";
        }
    }
    const code = raw.toLowerCase().replace(/_/g, "-").split("-")[0].split(".")[0];
    return code === "ko" ? "ko" : "en";
}
// 현재 UI 언어 결정: config.language(명시) > OS 로케일 > en.
function applyLanguage(config) {
    currentLang = config.language ?? detectLocaleCode();
}
// 현재 언어로 UI 문자열 조회. 키가 없으면 영어 → 키 자체 순으로 폴백. {0}{1}.. 를 args로 치환.
function t(key, ...args) {
    let s = I18N[currentLang][key] ?? I18N.en[key] ?? key;
    args.forEach((a, i) => { s = s.split(`{${i}}`).join(String(a)); });
    return s;
}
// ── 프로젝트 지침 파일 (GARA.md / AGENTS.md) ───────────────────────────────────
// 워크스페이스 루트의 지침 파일을 시스템 프롬프트에 주입한다. 사용자가 프로젝트별
// 규칙·빌드 명령·금기사항을 문서로 가르치는 통로 — 모델 한계를 사용자가 커버한다.
// 새 대화(systemPrompt 재생성)마다 다시 읽으므로 파일 수정이 즉시 반영된다.
const PROJECT_INSTRUCTION_FILES = ["GARA.md", "AGENTS.md"]; // 앞이 우선(Gara 전용 > 범용 표준)
const PROJECT_INSTRUCTIONS_MAX = 4000; // 작은 컨텍스트 보호용 상한(chars)
export function loadProjectInstructions() {
    for (const name of PROJECT_INSTRUCTION_FILES) {
        try {
            const full = path.join(cwd, name);
            if (!existsSync(full))
                continue;
            const content = readFileSync(full, "utf8").trim();
            if (content)
                return { file: name, content };
        }
        catch {
            // 읽기 실패 → 다음 후보
        }
    }
    return undefined;
}
export function projectInstructionsSection(loaded = loadProjectInstructions()) {
    if (!loaded)
        return "";
    const clipped = loaded.content.length > PROJECT_INSTRUCTIONS_MAX
        ? `${loaded.content.slice(0, PROJECT_INSTRUCTIONS_MAX)}\n…(truncated — read ${loaded.file} for the rest)`
        : loaded.content;
    return (`\n\nProject instructions (from ${loaded.file}, written by the user for this workspace — ` +
        `follow them; where they conflict with the defaults above, the project instructions win):\n${clipped}`);
}
// 프로젝트 지침 근접 리마인더: 시스템 프롬프트 끝에 있는 지침을 사용자 메시지(작업 지점)
// 바로 옆으로 끌어온다 — 소형 모델은 지침과 작업의 거리가 멀수록 준수율이 떨어진다.
export function projectInstructionsReminder(loaded = loadProjectInstructions()) {
    if (!loaded)
        return "";
    return `\n\n(Before creating or editing any file, follow the project instructions from ${loaded.file}.)`;
}
// ── 환경 인지 ──────────────────────────────────────────────────────────────────
// 시작 시 1회, 이 기기에 설치된 주요 개발 도구를 감지해 시스템 프롬프트에 주입한다.
// 모델이 OS에 안 맞는 명령(which/where 혼동)이나 없는 툴(python 등)을 추측으로 쓰는 것을 막는다.
const COMMON_DEV_TOOLS = [
    "python3", "python", "pip3", "node", "npm", "pnpm", "yarn",
    "git", "docker", "kubectl", "java", "gradle", "mvn",
    "go", "cargo", "rustc", "make"
];
let installedTools;
export async function detectInstalledTools() {
    if (installedTools)
        return installedTools;
    const probe = process.platform === "win32" ? "where" : "which";
    const results = await Promise.all(COMMON_DEV_TOOLS.map(async (tool) => {
        try {
            await execAsync(`${probe} ${tool}`, { timeout: 3_000, windowsHide: true });
            return tool;
        }
        catch {
            return undefined;
        }
    }));
    installedTools = results.filter((tool) => Boolean(tool));
    return installedTools;
}
export function environmentSection() {
    const isWin = process.platform === "win32";
    const shellName = isWin ? "cmd.exe" : "/bin/sh";
    const probeHint = isWin ? "where <tool>" : "which <tool>";
    const toolsLine = installedTools?.length
        ? `\n- Installed dev tools (detected): ${installedTools.join(", ")}`
        : "";
    return (`\n\nEnvironment:\n` +
        `- Platform: ${process.platform} (${os.arch()}), OS release ${os.release()}\n` +
        `- The shell tool runs commands via ${shellName}. Node ${process.version} is available.\n` +
        `- Use OS-appropriate commands (e.g. ${isWin ? "'where', 'dir', 'type'" : "'which', 'ls', 'cat'"}).` +
        toolsLine +
        `\n- Before relying on any other tool, verify it exists first (${probeHint} or '<tool> --version').`);
}
function systemPrompt(model = defaultModel, small = isSmallModel(model)) {
    const tools = small
        ? "list_files, read_file, read_file_range, search, edit_file, write_file, shell"
        : "list_files, read_file, read_file_range, search, edit_file, write_file, shell, apply_patch, git_diff, use_skill, update_plan, task, fetch_url";
    const planningRule = small
        ? "2. Keep the task simple: inspect, make one focused change, then verify."
        : "2. For a task of 3+ steps, call update_plan first and keep exactly one step in_progress.";
    return `You are Gara, a coding assistant working in a local workspace.

Use tools to do the work. If native tool calling is available, use it. Otherwise reply with ONE JSON object only — no prose, one action per reply:
- Tool: {"action":"<tool>","args":{...}}
- Done: {"action":"final","message":"brief result"}
Examples:
{"action":"search","args":{"query":"handleLogin"}}
{"action":"edit_file","args":{"path":"src/auth.ts","find":"timeout = 10","replace":"timeout = 30"}}
{"action":"shell","args":{"command":"node test.js"}}
{"action":"final","message":"Set the auth timeout to 30s in src/auth.ts."}

Tools: ${tools}

How to work:
1. Locate the relevant files (search/list_files) and READ them before changing anything.
${planningRule}
3. Make the smallest change that satisfies the request; match the file's existing style; don't touch unrelated code.
4. After writing, VERIFY with a tool — re-read the file, or run it / the tests via shell — and fix whatever fails.

Core rules:
- Truth: never say a file was created/edited or that something runs/works unless a tool result THIS turn proves it. If you can't prove it, say so plainly — don't claim it. A tool failure is real; report it, don't pretend success.
- Copy user-provided text EXACTLY — file names, strings, content go in verbatim. Never translate or reword them (Korean stays Korean).
- In JSON string values, double every backslash. For example, JavaScript /\\s+/ must be encoded as /\\\\s+/ so the written source keeps the backslash.
- edit_file is an exact find/replace (both required); read the target first. To rewrite a whole file, use write_file with the full content.
- Never modify tests/fixtures/expected values to make a check pass — fix the code, or honestly report you couldn't within the constraints.
- If the same action fails twice, STOP repeating it — re-read, change approach, or report the blocker.
- On a tool failure, recover with another tool (e.g. search/list_files to find a path), don't ask the user until you've exhausted options. Never act outside the workspace.
- Quick standalone script: pick a language that runs here with no build step (plain .js via node) unless the user asks for TypeScript.
- Paths use forward slashes "/". To view an image, read_file its path.

A "workspace context" block may be auto-attached ([rag]/[git]/[filename]/[symbol] tags) — a best-effort hint, not truth; open the real file before relying on it.${environmentSection()}${projectInstructionsSection()}

Reply in ${currentLang === "ko" ? "Korean" : "English"}; match the user's language if they switch. Be concise — finish with one short paragraph: what changed and how you verified it.${skillsSection()}`;
}
// host(예: .../ollama)에서 Open WebUI 웹 주소(가입/로그인 페이지)를 만든다.
function webUiBase(host) {
    try {
        return stripOllamaPath(host);
    }
    catch {
        return host;
    }
}
// OS별 기본 브라우저로 URL을 연다(실패해도 setup을 막지 않음).
async function openInBrowser(url) {
    try {
        const platform = process.platform;
        if (platform === "win32") {
            await execAsync(`start "" "${url}"`, { shell: "cmd.exe", windowsHide: true });
        }
        else if (platform === "darwin") {
            await execAsync(`open "${url}"`);
        }
        else {
            await execAsync(`xdg-open "${url}"`);
        }
    }
    catch {
        printWarn(t("browser_fail", url));
    }
}
const knownTools = new Set([
    "list_files",
    "read_file",
    "read_file_range",
    "search",
    "edit_file",
    "write_file",
    "shell",
    "use_skill",
    "apply_patch",
    "git_diff",
    "update_plan",
    "task",
    "fetch_url"
]);
// 작은 모델이 흔히 지어내는 툴 이름을 실제 툴로 흡수한다(다른 에이전트 툴셋 이름 포함).
const toolAliases = {
    read: "read_file",
    cat: "read_file",
    open: "read_file",
    open_file: "read_file",
    view: "read_file",
    view_file: "read_file",
    get_file: "read_file",
    read_lines: "read_file_range",
    ls: "list_files",
    list: "list_files",
    list_dir: "list_files",
    list_directory: "list_files",
    dir: "list_files",
    tree: "list_files",
    find_files: "list_files",
    grep: "search",
    find: "search",
    search_files: "search",
    search_file: "search",
    search_code: "search",
    code_search: "search",
    write: "write_file",
    create: "write_file",
    create_file: "write_file",
    save: "write_file",
    save_file: "write_file",
    new_file: "write_file",
    edit: "edit_file",
    replace: "edit_file",
    str_replace: "edit_file",
    str_replace_editor: "edit_file",
    modify_file: "edit_file",
    update_file: "edit_file",
    bash: "shell",
    sh: "shell",
    run: "shell",
    exec: "shell",
    execute: "shell",
    run_command: "shell",
    execute_command: "shell",
    run_shell: "shell",
    terminal: "shell",
    cmd: "shell",
    command: "shell",
    diff: "git_diff",
    patch: "apply_patch",
    skill: "use_skill",
    plan: "update_plan",
    todo: "update_plan",
    todos: "update_plan",
    todo_write: "update_plan",
    write_todos: "update_plan",
    update_todo: "update_plan",
    update_todos: "update_plan",
    task_list: "update_plan",
    set_plan: "update_plan",
    subagent: "task",
    sub_agent: "task",
    agent: "task",
    spawn_agent: "task",
    dispatch_agent: "task",
    run_subagent: "task",
    delegate: "task",
    subtask: "task",
    sub_task: "task",
    fetch: "fetch_url",
    web_fetch: "fetch_url",
    webfetch: "fetch_url",
    http_get: "fetch_url",
    get_url: "fetch_url",
    read_url: "fetch_url",
    open_url: "fetch_url",
    visit: "fetch_url",
    browse: "fetch_url",
    curl: "fetch_url",
    wget: "fetch_url"
};
// 툴 이름을 정규화한다: 등록된 이름은 그대로, 대소문자 차이와 별칭은 흡수, 그 외 undefined.
export function resolveToolName(name) {
    if (knownTools.has(name))
        return name;
    const lower = name.toLowerCase().trim();
    if (knownTools.has(lower))
        return lower;
    return toolAliases[lower];
}
// JSON 문자열 안의 "유효하지 않은 백슬래시 이스케이프"를 복구한다.
// 작은 모델이 Windows 경로(C:\Users\...)를 그대로 넣으면 \U \i \S 처럼 JSON에서
// 무효한 이스케이프가 되어 파싱이 깨진다. 유효한 이스케이프(\" \\ \/ \b \f \n \r \t \uXXXX)는
// 그대로 두고, 그 외 단일 백슬래시만 \\로 이중화한다. 이미 \\로 짝지어진 백슬래시는
// 첫 번째 분기가 통째로 소비하므로 중복 이중화되지 않는다(idempotent).
function escapeInvalidJsonBackslashes(text) {
    return text.replace(/\\(["\\/bfnrtu])|\\/g, (match, valid) => (valid ? match : "\\\\"));
}
// 작은 모델이 자주 내는 JSON 오류를 복구 시도한다.
// 원본이 파싱 실패했을 때만 복구본을 쓰므로, 복구가 깨뜨려도 손해 없음(복구본도 실패하면 버림).
export function tryParseJson(text) {
    const fixedBackslashes = escapeInvalidJsonBackslashes(text);
    const candidates = [
        text,
        fixedBackslashes, // Windows 경로 등의 무효 백슬래시 이스케이프 복구
        text.replace(/""/g, '"'), // 따옴표 중복: {""path" → {"path"
        text.replace(/,\s*([}\]])/g, "$1"), // trailing comma
        fixedBackslashes.replace(/,\s*([}\]])/g, "$1"),
        text.replace(/""/g, '"').replace(/,\s*([}\]])/g, "$1"),
        text.replace(/'/g, '"'), // 작은따옴표 → 큰따옴표
    ];
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                return parsed;
            }
        }
        catch {
            // 다음 후보 시도
        }
    }
    return undefined;
}
// 도구 결과가 실패인지 판정. shell은 "Error:" 대신 종료코드/타임아웃 꼬리표를 단다.
function isToolFailure(result) {
    return (result.startsWith("Error:") ||
        result.includes("(command failed: exit code") ||
        result.includes("(stopped: timeout"));
}
// 파일 작성 뒤 실행한 shell이 실제 검증 목적이었는지 보수적으로 판정한다.
// pwd/ls/echo 같은 무관한 성공 명령은 자기검증을 생략할 근거가 되지 않는다.
export function isVerificationShellCommand(command, writtenPaths) {
    const normalized = command.trim().replace(/\s+/g, " ");
    if (!normalized)
        return false;
    if (/^(?:npm|pnpm|yarn) (?:test|run (?:test|typecheck|build|check|lint))\b/i.test(normalized) ||
        /^(?:pytest|python\d* -m pytest|cargo (?:test|check|build)|go (?:test|build)|make (?:test|check|build)|gradle\w* (?:test|check|build)|npx (?:tsc|eslint))\b/i.test(normalized)) {
        return true;
    }
    const runsCode = /^(?:node|python\d*|deno|bun|ruby|php|java)\b/i.test(normalized);
    if (!runsCode)
        return false;
    return writtenPaths.some((p) => {
        const forward = p.replace(/\\/g, "/");
        return normalized.includes(forward) || normalized.includes(path.basename(forward));
    }) || /\bassert(?:\.|\()/.test(normalized);
}
// 사용자 요청이 실제로 파일 쓰기/수정을 원하는지(거짓 완료 검사를 켤지 게이트).
// 만들 대상이 "게임/앱/스크립트/js" 등으로만 표현돼도 잡도록 힌트를 넓힌다
// (예: "가위바위보 게임 js로 만들어줘"는 명백히 파일을 원하지만 옛 정규식은 놓쳤다).
export function taskWantsFileWrite(prompt) {
    // "수정하지 마" / "do not edit"처럼 명시적으로 부정된 동사는 쓰기 의도에서 제외한다.
    // 나머지 문장은 그대로 두므로 "코드는 고치되 테스트는 수정하지 마" 같은 혼합 요청도 잡힌다.
    const actionable = stripNegatedWritePhrases(prompt);
    const wantsVerb = /(저장|만들|생성|작성|기록|수정|고쳐|고치|바꿔|바꾸|변경|개선|편집|추가|삭제|지워|넣어|작동|동작|되게|구현)/.test(actionable) ||
        /\b(write|save|create|edit|modify|update|change|fix|append|remove|delete|implement|build|make)\b/i.test(actionable);
    const fileHint = /(파일|file|스크립트|script|코드|code|게임|game|앱|app|프로그램|program|함수|function|클래스|class|웹|web|페이지|page|봇|bot|서버|server|\.\w{1,6}\b)/i.test(actionable) ||
        /\b(js|ts|jsx|tsx|mjs|cjs|py|java|go|rb|php|rs|cpp|sh|html|css|json|sql)\b/i.test(actionable);
    return wantsVerb && fileHint;
}
function stripNegatedWritePhrases(text) {
    return text
        .replace(/(저장|만들|생성|작성|기록|수정|고치|바꾸|변경|개선|편집|추가|삭제|지우|넣|구현|건드리)(?:하|해)?지\s*(?:마(?:세요)?|말(?:아|라|아줘|아주세요)?|않(?:아|게|도록)?)/g, "")
        .replace(/\b(?:do\s+not|don't|dont|never)\s+(?:\w+\s+){0,2}(?:write|save|create|edit|modify|update|change|fix|append|remove|delete|implement|build|make)\b/gi, "")
        .replace(/\bwithout\s+(?:writing|saving|creating|editing|modifying|updating|changing|removing|deleting)\b/gi, "")
        .replace(/\b(?:no\s+(?:files?|code)\s+(?:was|were)|(?:files?|code)\s+(?:was|were)\s+not)\s+(?:written|saved|created|edited|modified|updated|changed|removed|deleted)\b/gi, "");
}
// 텍스트에 "이름.확장자" 형태의 파일명이 있는지(언어 독립). 코드/텍스트 확장자 화이트리스트로
// "e.g."·버전번호 같은 오탐을 줄이고, 흔한 오탐 "Node.js"는 사전 제거한다.
const FILENAME_RE = /\b[\w./\-]+\.(js|ts|jsx|tsx|mjs|cjs|py|java|go|rb|php|rs|c|cc|cpp|h|hpp|cs|kt|kts|swift|sh|bash|zsh|html?|css|scss|sass|less|json|jsonc|sql|md|markdown|txt|ya?ml|toml|xml|ini|cfg|conf|env|vue|svelte|lua|pl|r|dart|ex|exs|clj|gradle|dockerfile)\b/i;
export function mentionsFilename(text) {
    return FILENAME_RE.test(text.replace(/node\.js/gi, "node"));
}
// 단순 파일명 언급이 아니라 실제 생성/수정 완료를 주장하는 문장인지 판별한다.
// 부정 표현을 먼저 제거해 "수정하지 않았다"도 완료 주장으로 오인하지 않는다.
export function claimsFileWrite(text) {
    if (!mentionsFilename(text))
        return false;
    const claim = stripNegatedWritePhrases(text);
    return (/(생성|작성|저장|수정|변경|편집|추가|삭제|구현)(?:했|됐|완료|함|하였다|했습니다)/.test(claim) ||
        /\b(?:created|wrote|written|saved|edited|modified|updated|changed|added|removed|deleted|implemented)\b/i.test(claim) ||
        /(作成|編集|変更|保存|追加|削除)(?:しました|した|済み)/.test(claim) ||
        /(?:已|已经)?(?:创建|编写|保存|修改|更新|添加|删除)(?:了|完成)?/.test(claim));
}
// 파일 쓰기 누락/거짓 완료 교정: 모델이 파일을 만들었다 하거나 만들었어야 하는데 실제 쓰기가
// 없을 때 재시도시킨다. 진짜 파일이 필요 없으면 답을 다시 말하라고 안내(오탐 시 1~2회 비용).
// 모델 주도 자기검증: 도구로 자신의 최종 주장이 사실인지 직접 확인하게 한다(언어 독립).
export function selfVerifyMessage() {
    return (`Before finishing, VERIFY your own answer is actually true by USING TOOLS — do not rely on memory:\n` +
        `- If you created or edited a file, confirm it exists with the intended content (read_file / list_files / git_diff).\n` +
        `- If you said something runs or works, actually run it now (shell) and read the output.\n` +
        `If verification reveals any problem, fix it and verify again. ` +
        `Only if a tool result in THIS turn proves your answer is correct, repeat your final answer.`);
}
export function writeNudgeMessage(prompt) {
    return (`STOP. You did NOT create any file — claiming you did is a lie. Words are not enough; you MUST call the write_file tool.\n` +
        `Reply with ONLY this JSON (no prose, no explanation), filling in a real filename and the FULL file content:\n` +
        `{"action":"write_file","args":{"path":"<filename>","content":"<the entire file contents>"}}\n` +
        `Do this now. Original request: ${prompt}`);
}
export function parseAction(content) {
    const json = extractJson(content);
    const parsed = tryParseJson(json);
    if (!parsed) {
        // JSON 파싱(복구 포함)이 모두 실패 → 재시도 대상
        return { action: "parse_error", raw: content };
    }
    const action = typeof parsed.action === "string" ? parsed.action : undefined;
    const tool = typeof parsed.tool === "string" ? parsed.tool : undefined;
    // 작은 모델은 종종 {"action":"shell","command":"..."}처럼 args를 생략한다.
    // 제어 필드를 제외한 최상위 값을 인자로 흡수하되, 명시적인 args가 항상 우선한다.
    const topLevelArgs = Object.fromEntries(Object.entries(parsed).filter(([key]) => !["action", "tool", "args", "message"].includes(key)));
    const args = {
        ...topLevelArgs,
        ...(parsed.args && typeof parsed.args === "object"
            ? parsed.args
            : {})
    };
    if (action === "final") {
        const message = typeof parsed.message === "string" ? parsed.message : content;
        return { action: "final", message };
    }
    const resolvedTool = (tool && resolveToolName(tool)) ||
        (action && action !== "final" && action !== "tool" && resolveToolName(action)) ||
        (action === "tool" && tool) ||
        undefined;
    if (resolvedTool) {
        return { action: "tool", tool: resolvedTool, args };
    }
    // 툴 호출 시도로 보이는데(args 동반, final 아님) 이름을 못 풀었다 → final로 삼키지 않고
    // tool로 넘긴다. executeTool이 "Unknown tool" 피드백을 주고 루프가 계속돼 모델이 자가 수정한다.
    if (parsed.args !== undefined && (tool || (action && action !== "final"))) {
        return { action: "tool", tool: tool ?? action ?? "", args };
    }
    if (typeof parsed.message === "string") {
        return { action: "final", message: parsed.message };
    }
    // 유효한 JSON이지만 action/message가 없음 → 정상 final로 간주 (재시도 안 함)
    return { action: "final", message: content };
}
export function extractJson(content) {
    const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced)
        return fenced[1].trim();
    const start = content.indexOf("{");
    if (start < 0)
        return content;
    // 균형 브레이스 스캔(문자열/이스케이프 인지)으로 첫 번째 완결 객체만 추출한다.
    // 모델이 JSON 객체를 연달아 두 개 내는 경우 lastIndexOf("}") 방식은 통째로 깨진다.
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < content.length; i++) {
        const ch = content[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === "\\") {
            if (inString)
                escaped = true;
            continue;
        }
        if (ch === '"') {
            inString = !inString;
            continue;
        }
        if (inString)
            continue;
        if (ch === "{")
            depth++;
        else if (ch === "}") {
            depth--;
            if (depth === 0)
                return content.slice(start, i + 1);
        }
    }
    // 닫히지 않은 객체 → 기존 휴리스틱(가장 바깥 중괄호 범위)으로 폴백
    const end = content.lastIndexOf("}");
    if (end > start)
        return content.slice(start, end + 1);
    return content;
}
// 네이티브 tool_call의 arguments는 모델에 따라 객체이거나 JSON 문자열로 온다. 항상 객체로 정규화.
export function normalizeToolArgs(args) {
    if (args && typeof args === "object" && !Array.isArray(args)) {
        return args;
    }
    if (typeof args === "string" && args.trim()) {
        // 무효 백슬래시 이스케이프(Windows 경로 등)까지 복구해서 파싱한다.
        return tryParseJson(args) ?? {};
    }
    return {};
}
// JSON 파싱은 모델이 코드 문자열에 쓴 \n/\r/\t를 실제 제어문자로 바꾼다. 줄바꿈은
// JS/TS의 작은따옴표·큰따옴표 문자열 안에서 문법 오류가 되므로 소스 이스케이프로 복원한다.
// 주석과 템플릿 리터럴은 건드리지 않아 정상적인 파일 줄바꿈을 보존한다.
export function sanitizeSourceControlChars(filePath, content) {
    if (!/\.(?:[cm]?[jt]sx?)$/i.test(filePath))
        return content;
    let state = "code";
    let escaped = false;
    let out = "";
    for (let i = 0; i < content.length; i++) {
        const ch = content[i];
        const next = content[i + 1];
        if (state === "line_comment") {
            out += ch;
            if (ch === "\n")
                state = "code";
            continue;
        }
        if (state === "block_comment") {
            out += ch;
            if (ch === "*" && next === "/") {
                out += next;
                i++;
                state = "code";
            }
            continue;
        }
        if (state === "code") {
            if (ch === "/" && next === "/") {
                out += ch + next;
                i++;
                state = "line_comment";
                continue;
            }
            if (ch === "/" && next === "*") {
                out += ch + next;
                i++;
                state = "block_comment";
                continue;
            }
            if (ch === "'")
                state = "single";
            else if (ch === '"')
                state = "double";
            else if (ch === "`")
                state = "template";
            out += ch;
            continue;
        }
        if (state === "template") {
            out += ch;
            if (escaped)
                escaped = false;
            else if (ch === "\\")
                escaped = true;
            else if (ch === "`")
                state = "code";
            continue;
        }
        if (escaped) {
            out += ch;
            escaped = false;
            continue;
        }
        if (ch === "\\") {
            out += ch;
            escaped = true;
            continue;
        }
        if (ch === "\n") {
            out += "\\n";
            continue;
        }
        if (ch === "\r") {
            out += "\\r";
            continue;
        }
        if (ch === "\t") {
            out += "\\t";
            continue;
        }
        out += ch;
        if ((state === "single" && ch === "'") || (state === "double" && ch === '"'))
            state = "code";
    }
    return out;
}
// 레지스트리에서 도구를 찾아 실행한다. 미존재/예외를 도구 결과 문자열로 변환(기존 동작 유지).
async function executeTool(registry, tool, args, ctx) {
    const resolved = resolveToolName(tool) ?? tool;
    const found = registry.find(resolved);
    if (!found) {
        // "Error:" 접두로 반복 실패 가드/에러 표시가 작동하게 하고, 가용 툴을 알려 자가 수정을 돕는다.
        const available = registry.list().map((item) => item.name).join(", ");
        return `Error: Unknown tool '${tool}'. Available tools: ${available}`;
    }
    try {
        return await found.execute(args, ctx);
    }
    catch (error) {
        return `Error: ${error instanceof Error ? error.message : String(error)}`;
    }
}
// 여러 후보 키 중 첫 번째 문자열 값을 고른다(작은 모델의 키 이름 변형 흡수).
function pickString(args, keys) {
    for (const key of keys) {
        const value = args[key];
        if (typeof value === "string" && value.trim())
            return value;
    }
    return undefined;
}
function requireArg(value, name, usage) {
    if (value === undefined)
        throw new Error(`${name} argument required. ${usage}`);
    return value;
}
// 여러 후보 키 중 첫 번째 숫자 값을 고른다(모델이 숫자/문자열 어느 쪽으로 줘도 흡수).
function pickNumber(args, keys) {
    for (const key of keys) {
        const value = args[key];
        if (typeof value === "number" && Number.isFinite(value))
            return value;
        if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)))
            return Number(value);
    }
    return undefined;
}
function resolveWorkspacePath(relativePath) {
    const fullPath = path.resolve(cwd, relativePath);
    const relative = path.relative(cwd, fullPath);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error(`Path outside the workspace is not allowed: ${relativePath}`);
    }
    return fullPath;
}
// git 사용 가능 여부 + 현재 워크스페이스가 git repo인지 판별(apply_patch/git_diff 전용).
async function gitRepoState(signal) {
    let out;
    try {
        out = await runShellDirect("git rev-parse --is-inside-work-tree", signal, 15_000);
    }
    catch {
        return "no-git"; // git 바이너리 자체가 없음/실행 불가(출력 없이 실패)
    }
    return out.trim() === "true" ? "ok" : "not-repo";
}
// 유니파이드 diff에서 대상 파일 경로를 뽑는다.
// diff --git 줄 + 표준 헤더 쌍(--- 다음 줄이 +++)만 인정해 내용 줄 오탐을 막는다. /dev/null은 제외.
function parsePatchPaths(patch) {
    const lines = patch.split(/\r?\n/);
    const found = new Set();
    const clean = (s) => s.split("\t")[0].replace(/^[ab]\//, "").trim();
    for (let i = 0; i < lines.length; i++) {
        const g = lines[i].match(/^diff --git a\/(.+?) b\/(.+)$/);
        if (g) {
            found.add(clean(g[1]));
            found.add(clean(g[2]));
            continue;
        }
        if (lines[i].startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
            for (const p of [clean(lines[i].slice(4)), clean(lines[i + 1].slice(4))]) {
                if (p && p !== "/dev/null")
                    found.add(p);
            }
        }
    }
    return [...found];
}
// diff를 색상으로 미리보기 출력(+ 녹색 / - 빨강 / @@ 시안 / 헤더 회색).
function printDiff(patch) {
    const r = colors.reset;
    const MAX_LINES = 60;
    const maxCol = Math.max(20, lineWidth() - 8);
    let adds = 0;
    let dels = 0;
    const body = [];
    for (const line of patch.split(/\r?\n/)) {
        // git diff 메타 헤더(+++/---/diff/index)는 카드 헤더로 대체하므로 본문에서 생략.
        if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) {
            continue;
        }
        const text = shorten(line, maxCol);
        if (line.startsWith("@@"))
            body.push(`${colors.cyan}${text}${r}`);
        else if (line.startsWith("+")) {
            adds++;
            body.push(`${colors.green}${text}${r}`);
        }
        else if (line.startsWith("-")) {
            dels++;
            body.push(`${colors.red}${text}${r}`);
        }
        else
            body.push(`${colors.gray}${text}${r}`);
    }
    const shown = body.slice(0, MAX_LINES);
    if (body.length > MAX_LINES)
        shown.push(`${colors.gray}… +${body.length - MAX_LINES} lines${r}`);
    const paths = parsePatchPaths(patch);
    const stat = `${colors.green}+${adds}${r} ${colors.red}-${dels}${r}`;
    const header = `${colors.bold}${colors.cyan}± ${shorten(paths.join(", ") || "diff", 40)}${r}  ${colors.gray}${stat}${r}`;
    for (const line of mdCard(header, shown))
        console.log(line);
}
// edit_file용 인라인 미니 diff 카드: 교체 전(-) / 후(+) 블록을 카드로 보여준다.
function printMiniDiff(relativePath, oldText, newText) {
    if (oldText === newText)
        return;
    const r = colors.reset;
    const maxCol = Math.max(20, lineWidth() - 8);
    const MAX = 20;
    const oldLines = oldText.split("\n");
    const newLines = newText.split("\n");
    const body = [];
    oldLines.slice(0, MAX).forEach((l) => body.push(`${colors.red}- ${shorten(l, maxCol)}${r}`));
    if (oldLines.length > MAX)
        body.push(`${colors.gray}  … +${oldLines.length - MAX} lines${r}`);
    newLines.slice(0, MAX).forEach((l) => body.push(`${colors.green}+ ${shorten(l, maxCol)}${r}`));
    if (newLines.length > MAX)
        body.push(`${colors.gray}  … +${newLines.length - MAX} lines${r}`);
    const stat = `${colors.red}-${oldLines.length}${r} ${colors.green}+${newLines.length}${r}`;
    const header = `${colors.bold}${colors.cyan}± ${shorten(relativePath, 40)}${r}  ${colors.gray}${stat}${r}`;
    for (const line of mdCard(header, body))
        console.log(line);
}
// write_file 신규 파일용 내용 미리보기 카드(전부 + 라인).
function printNewFileCard(relativePath, content) {
    const r = colors.reset;
    const maxCol = Math.max(20, lineWidth() - 8);
    const MAX = 30;
    const lines = content.split("\n");
    const body = lines.slice(0, MAX).map((l) => `${colors.green}+ ${shorten(l, maxCol)}${r}`);
    if (lines.length > MAX)
        body.push(`${colors.gray}  … +${lines.length - MAX} lines${r}`);
    const header = `${colors.bold}${colors.cyan}✚ ${shorten(relativePath, 40)}${r}  ${colors.gray}${t("newfile_label")} · ${lines.length}L${r}`;
    for (const line of mdCard(header, body))
        console.log(line);
}
async function listFiles(relativePath) {
    const root = resolveWorkspacePath(relativePath);
    const files = [];
    await walk(root, files, 200);
    if (!files.length)
        return "(no files)";
    const note = files.length >= 200 ? "\n[Truncated at 200 files — pass a subdirectory path to see more.]" : "";
    return files.join("\n") + note;
}
async function walk(dir, files, limit) {
    if (files.length >= limit)
        return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
        if (files.length >= limit)
            return;
        const fullPath = path.join(dir, entry.name);
        const relative = path.relative(cwd, fullPath);
        if (entry.isDirectory()) {
            if (!ignoredDirs.has(entry.name))
                await walk(fullPath, files, limit);
        }
        else if (entry.isFile()) {
            // 경로 구분자를 "/"로 통일한다. Windows의 "\b" "\t" 등이 모델이 JSON으로
            // 도구를 호출할 때 유효 이스케이프로 해석돼 경로가 깨지는 문제를 예방한다.
            files.push(relative.split(path.sep).join("/"));
        }
    }
}
function isNotFoundError(error) {
    return (typeof error === "object" &&
        error !== null &&
        error.code === "ENOENT");
}
// 워크스페이스에서 basename(파일명)이 정확히 일치하는 파일 경로들을 찾는다(오류 자동 복구용).
async function findFilesByName(name) {
    const target = name.toLowerCase();
    const files = [];
    await walk(cwd, files, 2000).catch(() => undefined);
    return files.filter((f) => path.basename(f).toLowerCase() === target).slice(0, 10);
}
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
function isImagePath(p) {
    return IMAGE_EXTENSIONS.has(path.extname(p).toLowerCase());
}
// 이미지 파일을 순수 base64 문자열로 읽는다(Ollama 멀티모달 images 필드용, data URI 아님).
async function readImageBase64(fullPath) {
    const buffer = await readFile(fullPath);
    return buffer.toString("base64");
}
// 클립보드의 이미지를 임시 PNG로 저장하고 그 경로를 반환한다(이미지가 없으면 undefined).
// 런타임 의존성 없이 OS 기본 도구만 사용한다.
async function grabClipboardImage() {
    const dest = path.join(os.tmpdir(), `gara-clip-${process.pid}-${Date.now()}.png`);
    try {
        if (process.platform === "win32") {
            const ps = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; ` +
                `$i=[System.Windows.Forms.Clipboard]::GetImage(); ` +
                `if($i){ $i.Save('${dest}',[System.Drawing.Imaging.ImageFormat]::Png); 'OK' } else { 'NONE' }`;
            const { stdout } = await execAsync(`powershell -NoProfile -STA -Command "${ps}"`, {
                windowsHide: true,
                timeout: 15_000
            });
            if (String(stdout).includes("OK") && existsSync(dest))
                return dest;
            return undefined;
        }
        if (process.platform === "darwin") {
            // 1) osascript(기본 내장)로 클립보드 PNG 저장 — 추가 설치 불필요
            const osa = [
                `set f to (open for access (POSIX file "${dest}") with write permission)`,
                `try`,
                `write (the clipboard as «class PNGf») to f`,
                `on error`,
                `close access f`,
                `return "NONE"`,
                `end try`,
                `close access f`,
                `return "OK"`
            ];
            try {
                const { stdout } = await execAsync(`osascript -e '${osa.join("' -e '")}'`, { timeout: 15_000 });
                if (String(stdout).includes("OK") && existsSync(dest) && (await stat(dest)).size > 0)
                    return dest;
            }
            catch {
                // osascript 실패 → pngpaste 폴백
            }
            // 2) pngpaste 폴백(설치돼 있으면)
            try {
                await execAsync(`pngpaste "${dest}"`, { timeout: 15_000 });
                if (existsSync(dest) && (await stat(dest)).size > 0)
                    return dest;
            }
            catch {
                // 미설치
            }
            return undefined;
        }
        // Linux: Wayland(wl-paste) 우선, 실패 시 X11(xclip). 둘 다 없으면 undefined.
        for (const cmd of [
            `wl-paste --type image/png > "${dest}"`,
            `xclip -selection clipboard -t image/png -o > "${dest}"`
        ]) {
            try {
                await execAsync(cmd, { timeout: 15_000 });
                if (existsSync(dest) && (await stat(dest)).size > 0)
                    return dest;
            }
            catch {
                // 다음 도구 시도
            }
        }
        return undefined;
    }
    catch {
        return undefined;
    }
}
// 프롬프트의 @이미지경로 토큰을 찾아 base64로 첨부하고, 텍스트에서는 [이미지: 파일명]으로 치환한다.
// 존재하는 이미지 파일만 첨부하며, 그 외 @토큰은 손대지 않는다. 절대/상대 경로 모두 허용
// (식별용 이미지는 작업공간 밖일 수 있음). 공백 포함 경로는 @"..." / @'...'로 감싼다.
async function extractInlineImages(prompt) {
    const images = [];
    const replacements = [];
    const re = /@(?:"([^"]+)"|'([^']+)'|(\S+))/g;
    let match;
    while ((match = re.exec(prompt)) !== null) {
        const raw = match[1] ?? match[2] ?? match[3] ?? "";
        // @clip / @clipboard: 클립보드 이미지를 첨부
        if (raw === "clip" || raw === "clipboard") {
            const clip = await grabClipboardImage();
            if (clip) {
                try {
                    images.push(await readImageBase64(clip));
                    replacements.push({ token: match[0], label: "[이미지: 클립보드]" });
                }
                catch {
                    // 첨부 실패 시 토큰 유지
                }
            }
            else {
                const hint = process.platform === "linux" ? t("clip_linux_hint") : "";
                printWarn(`${t("clip_not_found")}${hint}`);
            }
            continue;
        }
        if (!isImagePath(raw))
            continue;
        const full = path.resolve(cwd, raw);
        if (!existsSync(full))
            continue;
        try {
            images.push(await readImageBase64(full));
            const base = path.basename(raw);
            const label = base.startsWith("gara-clip-") ? "[이미지: 클립보드]" : `[이미지: ${base}]`;
            replacements.push({ token: match[0], label });
        }
        catch {
            // 읽기 실패 시 첨부를 생략하고 원문 토큰은 그대로 둔다
        }
    }
    let text = prompt;
    for (const { token, label } of replacements)
        text = text.replace(token, label);
    return { text, images };
}
async function readWorkspaceFile(relativePath) {
    const fullPath = resolveWorkspacePath(relativePath);
    try {
        const info = await stat(fullPath);
        if (!info.isFile())
            throw new Error(`${relativePath} is not a file.`);
        return await readFile(fullPath, "utf8");
    }
    catch (error) {
        if (!isNotFoundError(error))
            throw error;
        // 경로가 틀렸을 뿐일 수 있으니, 같은 파일명을 워크스페이스에서 찾아 스스로 복구한다.
        const candidates = await findFilesByName(path.basename(relativePath));
        if (candidates.length === 1) {
            const content = await readFile(resolveWorkspacePath(candidates[0]), "utf8");
            return `(Path '${relativePath}' not found, read '${candidates[0]}' instead. Use this path from now on.)\n\n${content}`;
        }
        if (candidates.length > 1) {
            throw new Error(`No file at '${relativePath}'. Found candidates with the same name:\n${candidates.join("\n")}\nCall read_file again with the exact path.`);
        }
        throw new Error(`No file at '${relativePath}'. Use search or list_files to find the real location, then retry with that path.`);
    }
}
async function searchFiles(query, relativePath) {
    const root = resolveWorkspacePath(relativePath);
    const files = [];
    await walk(root, files, 500);
    const MAX_MATCHES = 100;
    const MAX_LINE_CHARS = 200; // 미니파이 파일 등 긴 라인의 컨텍스트 폭증 방지
    const clip = (line) => line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
    const lowerQuery = query.toLowerCase();
    const exact = [];
    const loose = []; // 대소문자 무시 매칭 — 정확 매칭이 하나도 없을 때 폴백
    for (const file of files) {
        if (exact.length >= MAX_MATCHES)
            break;
        const fullPath = resolveWorkspacePath(file);
        const content = await readFile(fullPath, "utf8").catch(() => "");
        const lines = content.split(/\r?\n/);
        lines.forEach((line, index) => {
            if (line.includes(query)) {
                if (exact.length < MAX_MATCHES)
                    exact.push(`${file}:${index + 1}: ${clip(line)}`);
            }
            else if (loose.length < MAX_MATCHES && line.toLowerCase().includes(lowerQuery)) {
                loose.push(`${file}:${index + 1}: ${clip(line)}`);
            }
        });
    }
    const scanNote = files.length >= 500
        ? "\n[Scanned the first 500 files only — narrow the search with the path argument.]"
        : "";
    if (exact.length) {
        const capNote = exact.length >= MAX_MATCHES ? `\n[Results capped at ${MAX_MATCHES} matches — refine the query.]` : "";
        return exact.join("\n") + capNote + scanNote;
    }
    if (loose.length) {
        return `[No exact matches — showing case-insensitive matches.]\n${loose.join("\n")}${scanNote}`;
    }
    return `(no matches for "${query}" — try a shorter or different term, or another path)${scanNote}`;
}
// 공백/들여쓰기 차이로 정확 일치가 실패할 때, 라인 단위 trim 비교로 같은 블록을 찾아
// 파일 쪽 실제 텍스트(원래 들여쓰기 보존)를 돌려준다. 0개거나 2개 이상(모호)이면 undefined.
export function findFlexibleMatch(content, find) {
    const findLines = find.split("\n").map((line) => line.trim());
    while (findLines.length && findLines[0] === "")
        findLines.shift();
    while (findLines.length && findLines[findLines.length - 1] === "")
        findLines.pop();
    if (!findLines.length)
        return undefined;
    const lines = content.split("\n");
    let match;
    for (let i = 0; i + findLines.length <= lines.length; i++) {
        let ok = true;
        for (let j = 0; j < findLines.length; j++) {
            if (lines[i + j].trim() !== findLines[j]) {
                ok = false;
                break;
            }
        }
        if (ok) {
            if (match !== undefined)
                return undefined; // 두 곳 이상 → 모호, 정확 일치 요구
            match = lines.slice(i, i + findLines.length).join("\n");
        }
    }
    return match;
}
// 유연 매칭으로 찾은 파일 블록의 들여쓰기 기준으로 replace를 재들여쓰기한다.
// (모델이 find의 들여쓰기를 틀렸다면 replace도 같은 만큼 틀렸을 가능성이 높다.)
export function reindentReplacement(fileBlock, find, replace) {
    const indentOf = (text) => {
        for (const line of text.split("\n")) {
            if (line.trim())
                return line.match(/^[ \t]*/)?.[0] ?? "";
        }
        return "";
    };
    const fileIndent = indentOf(fileBlock);
    const findIndent = indentOf(find);
    if (fileIndent === findIndent)
        return replace;
    return replace
        .split("\n")
        .map((line) => {
        if (!line.trim())
            return line;
        if (findIndent && line.startsWith(findIndent))
            return fileIndent + line.slice(findIndent.length);
        if (!findIndent)
            return fileIndent + line;
        return line; // 기준 들여쓰기를 따르지 않는 라인은 손대지 않는다
    })
        .join("\n");
}
// edit_file 미스 시 모델이 자가 수정할 단서를 만든다: find의 첫 의미 라인이
// 등장하는 파일 위치 주변을 라인 번호와 함께 보여준다.
export function editMissMessage(relativePath, content, find) {
    const base = `Could not find the text to replace in ${relativePath}.`;
    const firstLine = find.split("\n").map((line) => line.trim()).find((line) => line.length > 0);
    if (firstLine) {
        const lines = content.split("\n");
        const at = lines.findIndex((line) => line.includes(firstLine));
        if (at >= 0) {
            const from = Math.max(0, at - 3);
            const to = Math.min(lines.length, at + 4);
            const excerpt = lines.slice(from, to).map((line, i) => `L${from + i + 1}: ${line}`).join("\n");
            return (`${base} The file's actual text differs from your "find" (check whitespace and exact characters). ` +
                `Closest region:\n${excerpt}\nCall read_file_range around these lines and retry with the exact text.`);
        }
    }
    return `${base} That text does not appear in the file. Read the file first (read_file or read_file_range) and copy the exact text into "find".`;
}
async function editFile(relativePath, find, replace, options) {
    const fullPath = resolveWorkspacePath(relativePath);
    const current = await readFile(fullPath, "utf8");
    let target = find;
    let replacement = replace;
    if (!current.includes(target)) {
        const flexible = findFlexibleMatch(current, find);
        if (flexible === undefined) {
            throw new Error(editMissMessage(relativePath, current, find));
        }
        target = flexible;
        replacement = reindentReplacement(flexible, find, replace);
    }
    const occurrences = current.split(target).length - 1;
    // 함수 replacer로 "$&" 등 특수 치환 패턴 해석을 차단한다(리터럴 치환 보장).
    const next = current.replace(target, () => replacement);
    printMiniDiff(relativePath, target, replacement); // 승인 전 변경 미리보기(인라인 diff 카드)
    await confirm(t("confirm_edit", relativePath), options);
    recordFileBackup(fullPath);
    await writeFile(fullPath, next, "utf8");
    return occurrences > 1
        ? `Edited ${relativePath}. NOTE: "find" matched ${occurrences} places; only the FIRST was replaced — verify with git_diff.`
        : `Edited ${relativePath}.`;
}
async function writeWorkspaceFile(relativePath, content, options) {
    const fullPath = resolveWorkspacePath(relativePath);
    const exists = existsSync(fullPath);
    if (exists) {
        // 기존 파일 덮어쓰기 → 전후 diff 카드
        const prev = await readFile(fullPath, "utf8").catch(() => "");
        printMiniDiff(relativePath, prev, content);
    }
    else {
        // 신규 파일 → 내용 미리보기 카드(+ 라인)
        printNewFileCard(relativePath, content);
    }
    await confirm(exists ? t("confirm_overwrite", relativePath) : t("confirm_create", relativePath), options);
    recordFileBackup(fullPath);
    await mkdir(path.dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");
    return `${exists ? "Saved" : "Created"} ${relativePath}.`;
}
// 파일 수정 직전, 현재 턴 체크포인트에 원본을 1회만 백업한다.
function recordFileBackup(fullPath) {
    if (!activeCheckpoint)
        return;
    if (activeCheckpoint.backups.has(fullPath))
        return;
    try {
        const original = existsSync(fullPath) ? readFileSync(fullPath, "utf8") : null;
        activeCheckpoint.backups.set(fullPath, original);
    }
    catch {
        activeCheckpoint.backups.set(fullPath, null);
    }
}
// 체크포인트 index 시점으로 대화 + 파일을 복원한다. 새 messages 배열을 반환.
async function restoreCheckpoint(checkpoints, index) {
    // index 이후(자기 포함)의 모든 파일 변경을 최신→과거 순으로 되돌린다.
    // 같은 파일은 가장 오래된 백업이 최종 적용되도록 역순 처리.
    let restored = 0;
    let removed = 0;
    for (let ci = checkpoints.length - 1; ci >= index; ci--) {
        for (const [fullPath, original] of checkpoints[ci].backups) {
            if (original === null) {
                await rm(fullPath, { force: true }).catch(() => undefined);
                removed++;
            }
            else {
                await mkdir(path.dirname(fullPath), { recursive: true }).catch(() => undefined);
                await writeFile(fullPath, original, "utf8").catch(() => undefined);
                restored++;
            }
        }
    }
    const target = checkpoints[index];
    const messages = cloneMessages(target.messages);
    checkpoints.length = index; // index부터 끝까지 제거
    if (restored || removed) {
        printDim(t("file_restored", restored, removed));
    }
    return messages;
}
function cloneMessages(messages) {
    return messages.map((m) => ({
        role: m.role,
        content: m.content,
        ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
        ...(m.images ? { images: [...m.images] } : {})
    }));
}
// ── shell 명령 allowlist ────────────────────────────────────────────────────────
// "a(항상 허용)"로 저장된 접두 명령은 확인 없이 실행한다. 제어 문자(;, &&, |, $() 등)가
// 들어간 명령은 접두가 허용돼 있어도 항상 확인을 요구한다(allowlist 우회 차단).
// 세션 중 'a' 선택을 즉시 반영하기 위한 캐시(최초 사용 시 config 값으로 시드).
let sessionAllowedCommands;
// 항상 허용되는 읽기 전용 탐지 명령(환경 인지용). 제어 문자 가드는 그대로 적용된다.
export const BUILTIN_ALLOWED_COMMANDS = ["which", "where", "command -v"];
export function hasShellControlChars(command) {
    return /[;&|<>`\n]|\$\(/.test(command);
}
export function isCommandAllowed(command, allowed) {
    if (!allowed?.length)
        return false;
    const cmd = command.trim().replace(/\s+/g, " ");
    if (hasShellControlChars(cmd))
        return false;
    return allowed.some((entry) => {
        const prefix = entry.trim().replace(/\s+/g, " ");
        return prefix.length > 0 && (cmd === prefix || cmd.startsWith(`${prefix} `));
    });
}
// 'a' 선택 시 저장할 접두: 첫 토큰 + (서브커맨드로 보이는 두 번째 토큰).
// 플래그(-x)나 경로(./, /, ~) 인자는 접두에 포함하지 않는다.
export function commandAllowPrefix(command) {
    const tokens = command.trim().split(/\s+/);
    const second = tokens[1];
    if (second && /^[A-Za-z][\w:.-]*$/.test(second))
        return `${tokens[0]} ${second}`;
    return tokens[0] ?? command.trim();
}
// 'a(항상 허용)' 선택을 세션에 즉시 반영하고 config에도 영속화한다.
async function rememberAllowedCommand(prefix, seed) {
    sessionAllowedCommands = [...new Set([...(sessionAllowedCommands ?? seed ?? []), prefix])];
    try {
        const config = await loadConfig();
        config.allowedCommands = [...new Set([...(config.allowedCommands ?? []), prefix])];
        await saveConfig(config);
        printDim(t("allow_saved", prefix));
    }
    catch {
        // 저장 실패해도 이 세션 안에서는 유효하다
    }
}
async function runShell(command, options, signal) {
    const allowed = [
        ...BUILTIN_ALLOWED_COMMANDS,
        ...(sessionAllowedCommands ?? options.allowedCommands ?? [])
    ];
    if (!isCommandAllowed(command, allowed)) {
        const choice = await confirm(t("confirm_shell", command), options, { allowAlways: true });
        if (choice === "always") {
            await rememberAllowedCommand(commandAllowPrefix(command), options.allowedCommands);
        }
    }
    return await runShellDirect(command, signal, options.shellTimeout);
}
// ── 셸 출력 인코딩 ───────────────────────────────────────────────────
// Windows cmd 내장 명령(dir, type 등)은 콘솔 OEM 코드페이지(한국어=cp949)로 출력하는데
// Node는 기본 UTF-8로 디코딩해 한글이 깨진다(mojibake). 반면 git/npm 등은 UTF-8을 낸다.
// 그래서 "엄격 UTF-8 시도 → 실패 시 OEM 코드페이지로 폴백" 휴리스틱으로 디코딩한다.
// (ASCII·정상 UTF-8은 그대로 두고, cp949 한글만 폴백으로 복원)
let oemLabelCache;
let oemLabelResolved = false;
function codePageToEncodingLabel(cp) {
    switch (cp) {
        case 949: return "euc-kr"; // 한국어(UHC/cp949)
        case 936: return "gbk"; // 중국어 간체
        case 950: return "big5"; // 중국어 번체
        case 932: return "shift_jis"; // 일본어
        case 866: return "ibm866";
        case 1251: return "windows-1251";
        case 65001: return "utf-8";
        default: return "windows-1252"; // 기타 — 무손실 폴백
    }
}
// 콘솔 OEM 코드페이지를 chcp로 1회 감지해 캐시한다(Windows 한정).
async function detectOemEncodingLabel() {
    if (oemLabelResolved)
        return oemLabelCache ?? "utf-8";
    oemLabelResolved = true;
    if (process.platform !== "win32") {
        oemLabelCache = "utf-8";
        return oemLabelCache;
    }
    try {
        const { stdout } = await execAsync("chcp", { windowsHide: true });
        const cp = Number((String(stdout).match(/(\d{3,5})/) ?? [])[1]);
        oemLabelCache = Number.isFinite(cp) ? codePageToEncodingLabel(cp) : "utf-8";
    }
    catch {
        oemLabelCache = "utf-8";
    }
    return oemLabelCache ?? "utf-8";
}
function decodeShellBytes(data, oemLabel) {
    if (data == null)
        return "";
    if (typeof data === "string")
        return data;
    if (process.platform !== "win32" || oemLabel === "utf-8")
        return data.toString("utf8");
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(data); // 정상 UTF-8(git/npm 등) 보존
    }
    catch {
        try {
            return new TextDecoder(oemLabel).decode(data); // cmd 내장 명령: OEM 코드페이지
        }
        catch {
            return data.toString("utf8");
        }
    }
}
// 셸 출력 줄 수를 캡한다(무한 루프 등으로 출력이 폭주해도 앞/뒤만 남겨 맥락 보존).
const SHELL_MAX_LINES = 300;
export function capShellOutput(text) {
    const lines = text.split("\n");
    if (lines.length <= SHELL_MAX_LINES)
        return text;
    const head = lines.slice(0, 200);
    const tail = lines.slice(-50);
    return `${head.join("\n")}\n… [${(lines.length - 250).toLocaleString()} lines omitted] …\n${tail.join("\n")}`;
}
async function runShellDirect(command, signal, timeout = 600_000) {
    const oemLabel = await detectOemEncodingLabel();
    try {
        // exec를 직접 래핑해 stdin을 즉시 닫는다(EOF). date/time/more 등 입력을 기다리는
        // 대화형 명령이 멈추지 않고 기본값으로 바로 종료되도록 — 무한 hang 방지.
        const { stdout, stderr } = await new Promise((resolve, reject) => {
            const child = exec(command, {
                cwd,
                timeout,
                signal,
                windowsHide: true,
                // 2MB — 폭주(무한 루프 등) 시 빨리 죽게 한다. 모델엔 어차피 clampForContext로 더 줄여 전달.
                maxBuffer: 2 * 1024 * 1024,
                encoding: "buffer" // 직접 디코딩하려고 바이트로 받는다(인코딩 깨짐 방지)
            }, (error, out, err) => {
                if (error) {
                    error.stdout = out;
                    error.stderr = err;
                    reject(error);
                }
                else {
                    resolve({ stdout: out, stderr: err });
                }
            });
            child.stdin?.end();
        });
        const out = decodeShellBytes(stdout, oemLabel).trim();
        const err = decodeShellBytes(stderr, oemLabel).trim();
        return capShellOutput([out, err].filter(Boolean).join("\n")) || "(no output)";
    }
    catch (error) {
        // 빌드 실패 등으로 exit code가 0이 아니어도 stdout/stderr는 살려서 모델에 전달
        const e = error;
        const out = capShellOutput([decodeShellBytes(e.stdout, oemLabel).trim(), decodeShellBytes(e.stderr, oemLabel).trim()]
            .filter(Boolean)
            .join("\n"));
        // 출력 한도 초과: 무한 루프 가능성. 시간 낭비 없이 즉시 알린다(stdin이 EOF인데 while-read 루프 등).
        if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || /maxBuffer/i.test(e.message ?? "")) {
            return `${out}\n(stopped: output limit exceeded — the command produced too much output, likely an infinite loop. It may also be waiting for interactive input, which is not available here.)`.trim();
        }
        if (e.killed) {
            return `${out}\n(stopped: timeout ${Math.round(timeout / 1000)}s exceeded)`.trim();
        }
        // 모델이 실패를 인지하도록 종료 코드를 명시한다(없으면 성공으로 착각하고 진행함).
        const exitCode = e.code;
        if (out) {
            return typeof exitCode === "number" && exitCode !== 0
                ? `${out}\n(command failed: exit code ${exitCode})`
                : out;
        }
        throw error;
    }
}
async function confirm(message, options, opts) {
    if (options.yes)
        return "yes";
    const allowAlways = opts?.allowAlways === true;
    spinnerPaused = true;
    if (input.isTTY) {
        // Material 다이얼로그: 메시지 카드 + 버튼 칩 행. 기본값은 No(Enter/Esc).
        const msg = shorten(stripAnsi(message), Math.max(20, lineWidth() - 6));
        for (const line of mdCard(`${colors.cyan}?${colors.reset} ${msg}`, []))
            console.log(line);
        const buttons = [
            mdChip("y · Yes", colors.green),
            mdChip("N · No"),
            ...(allowAlways ? [mdChip("a · Always", colors.cyan)] : [])
        ];
        output.write(`   ${buttons.join("  ")} `);
        return new Promise((resolve, reject) => {
            const onKey = (_chunk, key) => {
                if (key.ctrl && key.name === "c")
                    return; // installInteractiveKeys가 처리
                const ch = (key.sequence ?? "").toLowerCase();
                const accepted = ch === "y";
                const always = allowAlways && ch === "a";
                const declined = ch === "n" || key.name === "return" || key.name === "enter" || key.name === "escape";
                if (!accepted && !always && !declined)
                    return; // 다른 키는 무시
                input.off("keypress", onKey);
                spinnerPaused = false;
                output.write("\n");
                if (always)
                    resolve("always");
                else if (accepted)
                    resolve("yes");
                else
                    reject(new Error(t("declined")));
            };
            input.on("keypress", onKey);
        });
    }
    // Non-TTY (파이프 입력): readline 사용. EOF(입력 소진)는 거부로 처리(무한 대기 방지).
    const keysLabel = allowAlways ? "[y/N/a]" : "[y/N]";
    output.write(`? ${message} ${keysLabel} `);
    const rl = createInterface({ input, output });
    try {
        const answer = (await new Promise((resolve) => {
            rl.question("").then(resolve).catch(() => resolve(""));
            rl.once("close", () => resolve(""));
        }))
            .trim()
            .toLowerCase();
        if (allowAlways && ["a", "always"].includes(answer))
            return "always";
        if (!["y", "yes"].includes(answer)) {
            throw new Error(t("declined"));
        }
        return "yes";
    }
    finally {
        spinnerPaused = false;
        rl.close();
    }
}
// ── RAG ─────────────────────────────────────────────────────────────────────
// Binary/large file extensions to skip during indexing
const NON_TEXT_EXTS = new Set([
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg",
    ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
    ".zip", ".tar", ".gz", ".bz2", ".7z", ".rar",
    ".exe", ".dll", ".so", ".dylib", ".bin", ".class", ".pyc", ".o", ".a",
    ".mp3", ".mp4", ".avi", ".mov", ".wav", ".ogg",
    ".ttf", ".otf", ".woff", ".woff2", ".eot",
    ".db", ".sqlite", ".sqlite3", ".lock",
    ".tgz", ".map",
]);
function isNonTextPath(p) {
    return NON_TEXT_EXTS.has(path.extname(p).toLowerCase());
}
// Split file content into overlapping chunks, prefixed with the file path.
export function chunkFileContent(content, filePath) {
    const lines = content.split("\n");
    const chunks = [];
    let i = 0;
    while (i < lines.length) {
        let chars = 0;
        let j = i;
        while (j < lines.length && chars + lines[j].length + 1 <= RAG_CHUNK_SIZE) {
            chars += lines[j].length + 1;
            j++;
        }
        if (j === i)
            j = i + 1; // always advance
        const chunkLines = lines.slice(i, j);
        const text = `// ${filePath}\n${chunkLines.join("\n")}`.trim();
        if (text.length > 20)
            chunks.push(text);
        i = Math.max(i + 1, j - RAG_CHUNK_OVERLAP);
    }
    return chunks;
}
// Call Ollama embedding API. Tries /api/embed (new) then /api/embeddings (legacy).
async function embedText(text, options) {
    for (const [apiPath, body] of [
        ["/api/embed", { model: options.embedModel, input: text }],
        ["/api/embeddings", { model: options.embedModel, prompt: text }],
    ]) {
        const res = await fetch(buildApiUrl(options.host, apiPath), {
            method: "POST",
            headers: authHeaders(options),
            body: JSON.stringify(body),
        }).catch(() => null);
        if (!res?.ok)
            continue;
        const data = await res.json();
        const emb = (Array.isArray(data.embeddings?.[0]) ? data.embeddings[0] : null) ??
            (Array.isArray(data.embedding) ? data.embedding : null);
        if (emb)
            return emb;
    }
    throw new Error(`Embedding failed for model '${options.embedModel}'. Is it installed? (ollama pull ${options.embedModel})`);
}
// Dot product / cosine similarity in pure TypeScript.
export function cosineSimilarity(a, b) {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb);
    return denom === 0 ? 0 : dot / denom;
}
async function loadRagIndex() {
    try {
        const raw = await readFile(workspaceRagIndexPath, "utf8");
        const data = JSON.parse(raw);
        if (data.version === 1 || data.version === 2)
            return data;
    }
    catch { /* no index or parse error */ }
    return undefined;
}
// 인덱싱 대상 파일 수집(워크스페이스 + ragSources). indexBuild와 증분 갱신이 같은 기준을 쓴다.
async function collectIndexTargets(options) {
    const wsFiles = [];
    await walk(cwd, wsFiles, 5000);
    const targets = wsFiles
        .filter((f) => !isNonTextPath(f) && !isImagePath(f))
        .map((f) => ({ abs: path.join(cwd, f), label: f }));
    for (const src of options.ragSources ?? []) {
        const s = await stat(src).catch(() => null);
        if (!s)
            continue;
        if (s.isDirectory()) {
            const extFiles = [];
            await walkExternal(src, extFiles, 2000);
            for (const abs of extFiles) {
                if (!isNonTextPath(abs) && !isImagePath(abs))
                    targets.push({ abs, label: abs });
            }
        }
        else if (!isNonTextPath(src) && !isImagePath(src)) {
            targets.push({ abs: src, label: src });
        }
    }
    return targets;
}
// 인덱스 메타와 현재 파일 상태를 비교해 재임베딩/제거 대상을 가른다(순수 — 테스트 가능).
export function diffIndexFiles(indexed, current) {
    const changed = [];
    for (const [label, meta] of current) {
        const prev = indexed[label];
        if (!prev || prev.mtimeMs !== meta.mtimeMs || prev.size !== meta.size)
            changed.push(label);
    }
    const deleted = Object.keys(indexed).filter((label) => !current.has(label));
    return { changed, deleted };
}
// 증분 갱신: 변경/신규 파일만 재임베딩하고 삭제 파일 청크를 걷어낸다(v2 전용).
// 실패하면 원본 인덱스를 그대로 돌려준다(낡았어도 쓸 수는 있게).
async function refreshRagIndex(idx, options, signal) {
    if (!idx.files)
        return idx; // v1 — 변경 추적 불가(재구축 안내는 온보딩에서)
    try {
        const targets = await collectIndexTargets(options);
        const current = new Map();
        const absByLabel = new Map();
        for (const item of targets) {
            const s = await stat(item.abs).catch(() => null);
            if (!s?.isFile())
                continue;
            current.set(item.label, { mtimeMs: s.mtimeMs, size: s.size });
            absByLabel.set(item.label, item.abs);
        }
        const { changed, deleted } = diffIndexFiles(idx.files, current);
        if (!changed.length && !deleted.length)
            return idx;
        const toEmbed = changed.slice(0, RAG_REFRESH_MAX_FILES); // 상한 초과분은 다음 턴에
        const newChunks = [];
        const refreshedMeta = {};
        for (const label of toEmbed) {
            if (signal?.aborted)
                return idx;
            refreshedMeta[label] = current.get(label);
            const raw = await readFile(absByLabel.get(label), "utf8").catch(() => "");
            if (!raw.trim() || raw.includes("\0"))
                continue; // 빈/바이너리 → 메타만 갱신(청크 제거)
            for (const text of chunkFileContent(raw, label)) {
                newChunks.push({ path: label, content: text, embedding: await embedText(text, options) });
            }
        }
        const drop = new Set([...toEmbed, ...deleted]);
        idx.chunks = idx.chunks.filter((c) => !drop.has(c.path)).concat(newChunks);
        for (const label of deleted)
            delete idx.files[label];
        Object.assign(idx.files, refreshedMeta);
        idx.indexedAt = new Date().toISOString();
        await saveRagIndex(idx);
        printDim(t("index_refreshed", toEmbed.length + deleted.length));
        return idx;
    }
    catch {
        return idx; // 임베딩/IO 실패 → 낡은 인덱스로 계속
    }
}
async function saveRagIndex(index) {
    await mkdir(workspaceRagDir, { recursive: true });
    await writeFile(workspaceRagIndexPath, JSON.stringify(index), "utf8");
}
// Retrieve top-K relevant chunks for a query. Returns empty string if no index / no embedModel.
async function retrieveContext(query, options, signal) {
    if (!options.embedModel)
        return [];
    let idx = await loadRagIndex();
    if (!idx || idx.chunks.length === 0)
        return [];
    if (idx.embedModel !== options.embedModel)
        return []; // stale index — silently skip
    idx = await refreshRagIndex(idx, options, signal); // 변경 파일만 재임베딩(신선도 보장)
    let qEmb;
    try {
        qEmb = await embedText(query, options);
    }
    catch {
        return [];
    }
    return idx.chunks
        .map((c) => ({ c, s: cosineSimilarity(qEmb, c.embedding) }))
        .filter((x) => x.s >= RAG_MIN_SCORE)
        .sort((a, b) => b.s - a.s)
        .slice(0, RAG_TOP_K)
        .map(({ c, s }) => ({ source: "rag", path: c.path, content: c.content, score: s }));
}
// 읽기 전용 Git provider: 워크스페이스의 변경 파일을 컨텍스트로 노출.
// git repo가 아니거나 변경이 없으면 []. 실패는 throw하지 않고 [](매니저 catch와 무관하게 안전).
async function retrieveGitChangedFiles(signal) {
    if ((await gitRepoState(signal)) !== "ok")
        return [];
    let raw;
    try {
        raw = await runShellDirect("git status --porcelain", signal, 15_000);
    }
    catch {
        return [];
    }
    // porcelain 라인: "XY <path>" (0-1=상태, 3-=경로). rename은 "orig -> new".
    const paths = [];
    for (const line of raw.split("\n")) {
        if (!line.trim())
            continue;
        if (line.slice(0, 2).includes("D"))
            continue; // 삭제 파일 skip
        let p = line.slice(3).trim();
        const arrow = p.indexOf(" -> ");
        if (arrow !== -1)
            p = p.slice(arrow + 4).trim(); // rename → 새 경로
        if (p)
            paths.push(p);
        if (paths.length >= GIT_MAX_FILES)
            break;
    }
    const items = [];
    for (const p of paths) {
        let full;
        try {
            full = resolveWorkspacePath(p);
        } // 워크스페이스 밖 차단
        catch {
            continue;
        }
        const raw2 = await readFile(full, "utf8").catch(() => "");
        if (!raw2.trim())
            continue; // 읽기 실패/빈 파일 skip
        if (raw2.includes("\0"))
            continue; // 바이너리 skip(RAG 인덱스와 동일 기준)
        const [first] = chunkFileContent(raw2, p); // 너무 큰 파일은 첫 청크만
        if (!first)
            continue;
        items.push({ source: "git", path: p, content: first, score: GIT_SCORE });
    }
    return items;
}
// 쿼리를 매칭 토큰으로 정규화. camelCase/PascalCase 경계를 공백으로 분리해
// "QuickPanelView" → quick/panel/view, "TaskManagerIcon" → task/manager/icon.
// 길이 4 이상, lowercase, 중복 제거. (경로 문자열 자체는 건드리지 않는다.)
export function tokenizeQuery(query) {
    const spaced = query
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2") // quickPanel → quick Panel
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2"); // HTTPServer → HTTP Server
    const seen = new Set();
    const tokens = [];
    for (const raw of spaced.split(/[^a-zA-Z0-9]+/)) {
        const tok = raw.toLowerCase();
        if (tok.length < 4 || seen.has(tok))
            continue;
        seen.add(tok);
        tokens.push(tok);
    }
    return tokens;
}
// 읽기 전용 filename provider: 쿼리 토큰이 상대경로(소문자)에 들어간 파일을
// 매칭 토큰 수 desc로 랭킹해 상위 N개만 read. embedModel 불필요. 실패는 [].
async function retrieveFilenameMatches(query) {
    const tokens = tokenizeQuery(query);
    if (tokens.length === 0)
        return [];
    const files = [];
    try {
        await walk(cwd, files, FILENAME_WALK_LIMIT);
    }
    catch { /* 부분 수집분으로 진행 */ }
    if (files.length === 0)
        return [];
    const ranked = files
        .map((f) => {
        const lower = f.toLowerCase();
        const hits = tokens.reduce((n, t) => (lower.includes(t) ? n + 1 : n), 0);
        return { f, hits };
    })
        .filter((x) => x.hits > 0)
        .sort((a, b) => b.hits - a.hits)
        .slice(0, FILENAME_MAX_FILES);
    const items = [];
    for (const { f } of ranked) {
        let full;
        try {
            full = resolveWorkspacePath(f);
        } // 워크스페이스 밖 차단
        catch {
            continue;
        }
        const raw = await readFile(full, "utf8").catch(() => "");
        if (!raw.trim())
            continue; // 읽기 실패/빈 파일 skip
        if (raw.includes("\0"))
            continue; // 바이너리 skip
        const [first] = chunkFileContent(raw, f); // 큰 파일은 첫 청크만
        if (!first)
            continue;
        items.push({ source: "filename", path: f, content: first, score: FILENAME_SCORE });
    }
    return items;
}
// TS/JS 선언문에서 심볼 이름만 뽑는 경량 정규식(AST 아님). 라인 선두 앵커로
// 주석(//)·문자열 속 키워드를 대체로 배제한다. multiline 플래그로 줄 단위 매칭.
const SYMBOL_PATTERNS = [
    /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
    /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm,
    /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/gm,
    /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/gm,
    /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/gm,
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gm,
];
// 파일 내용에서 심볼 이름 집합(소문자)을 추출.
export function extractSymbols(content) {
    const names = new Set();
    for (const re of SYMBOL_PATTERNS) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(content)) !== null)
            names.add(m[1].toLowerCase());
    }
    return names;
}
// 읽기 전용 symbol provider: TS/JS 파일 내용을 정규식 스캔해 심볼 이름과 쿼리 토큰을 매칭.
// 비용 천장 SYMBOL_MAX_SCAN개 파일만 read. embedModel 불필요. 실패는 [].
async function retrieveSymbolMatches(query, signal) {
    const tokens = tokenizeQuery(query);
    if (tokens.length === 0)
        return [];
    const files = [];
    try {
        await walk(cwd, files, FILENAME_WALK_LIMIT);
    }
    catch { /* 부분 수집분으로 진행 */ }
    const candidates = files.filter((f) => SYMBOL_EXTS.has(path.extname(f).toLowerCase()));
    if (candidates.length === 0)
        return [];
    // hit 파일은 첫 청크 content를 들고 다닌다(재-read 회피; 스캔한 파일만 1회 read).
    const ranked = [];
    let scanned = 0;
    for (const f of candidates) {
        if (scanned >= SYMBOL_MAX_SCAN)
            break; // 비용 천장(초과분은 스캔 안 함)
        if (signal?.aborted)
            break;
        let full;
        try {
            full = resolveWorkspacePath(f);
        } // 워크스페이스 밖 차단
        catch {
            continue;
        }
        const raw = await readFile(full, "utf8").catch(() => "");
        if (!raw.trim())
            continue; // 읽기 실패/빈 파일 skip
        if (raw.includes("\0"))
            continue; // 바이너리 skip
        scanned++;
        const symbols = extractSymbols(raw);
        if (symbols.size === 0)
            continue;
        // 토큰이 심볼 이름(소문자) substring에 들어가면 매칭(filename과 동일 방식).
        const hits = tokens.reduce((n, t) => (Array.from(symbols).some((s) => s.includes(t)) ? n + 1 : n), 0);
        if (hits > 0)
            ranked.push({ f, hits, raw });
    }
    const items = [];
    for (const { f, raw } of ranked.sort((a, b) => b.hits - a.hits).slice(0, SYMBOL_MAX_FILES)) {
        const [first] = chunkFileContent(raw, f); // 큰 파일은 첫 청크만(기존 provider와 일관)
        if (!first)
            continue;
        items.push({ source: "symbol", path: f, content: first, score: SYMBOL_SCORE });
    }
    return items;
}
// ContextItem[] → 주입 문자열. 빈 배열이면 "".
// RAG-only(모든 item이 rag)면 기존 포맷을 byte-identical하게 유지하고,
// 멀티/비-RAG 소스가 섞이면 항목별 [source] path (score) 헤더가 붙은 신 포맷을 쓴다.
function renderContext(items) {
    if (items.length === 0)
        return "";
    // RAG-only: 기존 rag_context_label + 단일 펜스 + "---" 구분 그대로(byte-identical).
    if (items.every((it) => it.source === "rag")) {
        const blocks = items.map((it) => it.content).join("\n\n---\n\n");
        const label = t("rag_context_label");
        return `\n\n${label}\n\`\`\`\n${blocks}\n\`\`\``;
    }
    // 멀티 provider: 중립 라벨 + 항목별 출처/경로/score 헤더. 순서는 manager의 score desc 그대로.
    const label = t("context_label");
    const blocks = items.map((it) => {
        const where = it.path ? ` ${it.path}` : "";
        const head = `[${it.source}]${where} (score: ${it.score.toFixed(2)})`;
        return `${head}\n\`\`\`\n${it.content}\n\`\`\``;
    }).join("\n\n");
    return `\n\n${label}\n\n${blocks}`;
}
// Walk an external directory (outside cwd) and return absolute paths.
async function walkExternal(dir, files, limit) {
    if (files.length >= limit)
        return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
        if (files.length >= limit)
            return;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (!ignoredDirs.has(entry.name))
                await walkExternal(fullPath, files, limit);
        }
        else if (entry.isFile()) {
            files.push(fullPath);
        }
    }
}
// Build (or rebuild) the RAG index.
async function indexBuild(options) {
    if (!options.embedModel) {
        printWarn(t("index_no_model"));
        return;
    }
    printHeader(t("index_building"));
    const allItems = await collectIndexTargets(options);
    const chunks = [];
    const files = {};
    let filesDone = 0;
    for (const item of allItems) {
        filesDone++;
        output.write(`\r${colors.gray}${t("index_progress", filesDone, allItems.length)}${colors.reset}\x1b[K`);
        const s = await stat(item.abs).catch(() => null);
        if (!s?.isFile())
            continue;
        const raw = await readFile(item.abs, "utf8").catch(() => "");
        files[item.label] = { mtimeMs: s.mtimeMs, size: s.size }; // 빈/바이너리도 메타는 기록(재시도 방지)
        if (!raw.trim())
            continue;
        // Skip files that look binary even without a known extension
        if (raw.includes("\0"))
            continue;
        const textChunks = chunkFileContent(raw, item.label);
        for (const text of textChunks) {
            try {
                const embedding = await embedText(text, options);
                chunks.push({ path: item.label, content: text, embedding });
            }
            catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                output.write("\r\x1b[K");
                printWarn(msg);
                return; // stop on first embedding error (likely model missing)
            }
        }
    }
    output.write("\r\x1b[K");
    await saveRagIndex({
        version: 2,
        embedModel: options.embedModel,
        indexedAt: new Date().toISOString(),
        chunks,
        files,
    });
    printOk(t("index_done", chunks.length.toLocaleString(), allItems.length.toLocaleString()));
}
async function indexCommand(options, subArgs) {
    const sub = subArgs[0] ?? "build";
    if (sub === "clear") {
        await rm(workspaceRagIndexPath, { force: true });
        printOk(t("index_cleared"));
        return;
    }
    if (sub === "status") {
        const idx = await loadRagIndex();
        if (!idx) {
            printDim(t("index_none"));
            return;
        }
        printHeader(t("index_title"));
        console.log(`${colors.gray}model  ${colors.reset}${idx.embedModel}`);
        console.log(`${colors.gray}chunks ${colors.reset}${idx.chunks.length.toLocaleString()}`);
        console.log(`${colors.gray}files  ${colors.reset}${idx.files ? Object.keys(idx.files).length.toLocaleString() : `- (v${idx.version} — ${t("index_v1_hint")})`}`);
        console.log(`${colors.gray}date   ${colors.reset}${idx.indexedAt}`);
        console.log(`${colors.gray}file   ${colors.reset}${workspaceRagIndexPath}`);
        return;
    }
    if (sub === "add") {
        const addPath = subArgs[1];
        if (!addPath) {
            printWarn(t("index_add_usage"));
            return;
        }
        const absPath = path.resolve(addPath);
        const config = await loadConfig();
        config.ragSources = [...new Set([...(config.ragSources ?? []), absPath])];
        await saveConfig(config);
        printOk(t("index_source_added", absPath));
        return;
    }
    if (sub === "remove") {
        const removePath = subArgs[1];
        if (!removePath) {
            printWarn(t("index_remove_usage"));
            return;
        }
        const absPath = path.resolve(removePath);
        const config = await loadConfig();
        config.ragSources = (config.ragSources ?? []).filter((s) => s !== absPath);
        await saveConfig(config);
        printOk(t("index_source_removed", absPath));
        return;
    }
    // default: build
    await indexBuild(options);
}
// ── 업데이트 확인(release 브랜치 기준) ───────────────────────────────
// 개발은 main/dev에서 하고, 배포할 때만 release 브랜치에 반영한다.
// 설치본은 HTTPS로 release 브랜치의 최신 커밋(ls-remote)만 확인해 비교하므로
// 로컬 클론이 없어도 동작한다. 실제 적용은 release를 임시 디렉터리에 shallow clone 후
// 전역 재설치하므로 작업 중인 클론을 건드리지 않고, 공개 사용자의 SSH 키 의존성도 피한다.
const repoRemoteUrl = "https://github.com/hamasang/gara-code.git";
const updateStatePath = path.join(configDir, "update-state.json");
export function mergeRemoteUpdateState(previous, remoteSha, checkedAt = new Date().toISOString()) {
    return {
        checkedAt,
        // 최초 확인 때 현재 바이너리의 SHA는 알 수 없다. 원격 SHA로 추정하면 오래된 설치도
        // 최신으로 오판하므로 undefined를 유지하고 첫 `gara update`에서 실제 설치하게 한다.
        installedSha: previous?.installedSha,
        remoteSha
    };
}
function npmBin() {
    return process.platform === "win32" ? "npm.cmd" : "npm";
}
function shortSha(sha) {
    return sha ? sha.slice(0, 7) : "?";
}
// stdout/stderr를 합쳐 반환한다(git/npm 출력 표시용). cwdDir 미지정 시 작업폴더에서 실행.
async function execText(command, cwdDir, timeout = 600_000) {
    const { stdout, stderr } = await execAsync(command, {
        cwd: cwdDir,
        timeout,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024
    });
    return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n") || "(no output)";
}
// release 브랜치의 원격 최신 커밋 SHA. 브랜치가 없거나 실패하면 undefined.
// 자동 확인용이므로 절대 인터랙티브 프롬프트를 띄우면 안 된다 — ssh가 /dev/tty로
// host key 확인을 물으면 세션의 키 입력을 가로챈다(batch 모드로 즉시 실패시킨다).
async function remoteReleaseSha(branch, timeout = 20_000) {
    try {
        const { stdout } = await execAsync(`git ls-remote "${repoRemoteUrl}" "refs/heads/${branch}"`, {
            timeout,
            windowsHide: true,
            env: {
                ...process.env,
                GIT_TERMINAL_PROMPT: "0",
                GIT_SSH_COMMAND: `${process.env.GIT_SSH_COMMAND ?? "ssh"} -oBatchMode=yes`
            }
        });
        const sha = stdout.trim().split(/\s+/)[0];
        return sha && /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined;
    }
    catch {
        return undefined;
    }
}
async function readUpdateState() {
    try {
        return JSON.parse(await readFile(updateStatePath, "utf8"));
    }
    catch {
        return undefined;
    }
}
async function writeUpdateState(state) {
    await mkdir(configDir, { recursive: true });
    await writeFile(updateStatePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}
// confirm()은 keypress 이벤트에 의존한다. 대화형 모드는 이미 raw 모드이지만,
// 단발 CLI(gara update)에서는 일시적으로 raw keypress 모드를 켰다 끈다.
async function withInteractiveKeys(fn) {
    if (!input.isTTY || input.isRaw)
        return fn();
    emitKeypressEvents(input);
    input.setRawMode(true);
    try {
        return await fn();
    }
    finally {
        input.setRawMode(false);
    }
}
// 시작 시 호출. 캐시된 상태를 즉시 보여주고, 하루 1회 최대 3초만 원격을 확인해
// 같은 실행에서 새 릴리스 배너를 표시한다. 네트워크 실패는 시작을 막지 않는다.
async function maybeNotifyUpdate(options) {
    const branch = options.releaseBranch || "release";
    const state = await readUpdateState();
    let notified = false;
    if (state?.installedSha && state.remoteSha && state.installedSha !== state.remoteSha) {
        console.log(`${colors.yellow}↑${colors.reset} ${colors.gray}${t("upd_notify", shortSha(state.installedSha), shortSha(state.remoteSha))}${colors.reset}`);
        notified = true;
    }
    const fresh = state ? Date.now() - Date.parse(state.checkedAt) < 24 * 60 * 60 * 1000 : false;
    if (fresh)
        return;
    const remoteSha = await remoteReleaseSha(branch, 3_000);
    if (!remoteSha)
        return;
    await writeUpdateState(mergeRemoteUpdateState(state, remoteSha)).catch(() => undefined);
    if (!notified && state?.installedSha && state.installedSha !== remoteSha) {
        console.log(`${colors.yellow}↑${colors.reset} ${colors.gray}${t("upd_notify", shortSha(state.installedSha), shortSha(remoteSha))}${colors.reset}`);
    }
}
async function updateCommand(options, checkOnly = false) {
    const branch = options.releaseBranch || "release";
    printHeader(t("upd_title"));
    const remoteSha = await remoteReleaseSha(branch);
    if (!remoteSha) {
        printWarn(t("upd_no_remote", branch));
        printDim(t("upd_no_remote_hint", branch));
        return;
    }
    const state = await readUpdateState();
    const installedSha = state?.installedSha;
    console.log(`${t("upd_installed")}  ${shortSha(installedSha)}`);
    console.log(`${t("upd_remote", branch)}  ${shortSha(remoteSha)}`);
    if (installedSha && installedSha === remoteSha) {
        await writeUpdateState({ checkedAt: new Date().toISOString(), installedSha, remoteSha }).catch(() => undefined);
        printOk(t("upd_uptodate"));
        return;
    }
    printWarn(t("upd_new"));
    if (checkOnly) {
        await writeUpdateState(mergeRemoteUpdateState(state, remoteSha)).catch(() => undefined);
        printDim(t("upd_check_hint"));
        return;
    }
    try {
        await withInteractiveKeys(async () => {
            await confirm(t("upd_confirm", branch), options);
            await applyUpdate(branch, remoteSha);
        });
    }
    catch (error) {
        printDim(error instanceof Error ? error.message : String(error));
    }
}
// release 브랜치를 임시 디렉터리에 shallow clone 후 전역 재설치한다.
async function applyUpdate(branch, remoteSha) {
    const tmp = path.join(os.tmpdir(), `gara-update-${Date.now()}`);
    try {
        await execText(`git clone --quiet --depth 1 --branch "${branch}" "${repoRemoteUrl}" "${tmp}"`, undefined, 120_000);
        // 로컬 폴더를 그대로 `npm install -g <dir>` 하면 npm이 그 폴더로 심볼릭 링크를 걸 수 있다.
        // 그러면 아래 finally에서 임시폴더를 지우는 순간 설치가 깨진다(dangling symlink).
        // 따라서 tarball로 패킹해 설치한다 — tarball 설치는 항상 복사본을 풀어넣는다.
        await execText(`${npmBin()} pack`, tmp, 120_000);
        const tgz = (await readdir(tmp)).find((f) => f.endsWith(".tgz"));
        if (!tgz)
            throw new Error(t("upd_pack_fail"));
        const out = await execText(`${npmBin()} install -g "${path.join(tmp, tgz)}"`, undefined, 300_000);
        if (out && out !== "(no output)")
            printHook(out);
        await writeUpdateState({
            checkedAt: new Date().toISOString(),
            installedSha: remoteSha,
            remoteSha
        }).catch(() => undefined);
        printOk(t("upd_done"));
    }
    catch (error) {
        printWarn(t("upd_fail", error instanceof Error ? error.message : String(error)));
    }
    finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
}
// 이 파일이 CLI로 직접 실행됐을 때만 main()을 돈다.
// import(테스트 등)로 불릴 때는 자동 실행하지 않는다.
// 전역 설치 시 bin이 심볼릭 링크이므로 realpath로 정규화해 비교한다.
function isInvokedDirectly() {
    const entry = process.argv[1];
    if (!entry)
        return false;
    try {
        return import.meta.url === pathToFileURL(realpathSync(entry)).href;
    }
    catch {
        return false;
    }
}
if (isInvokedDirectly()) {
    main().catch((error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    });
}
