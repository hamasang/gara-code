#!/usr/bin/env node
// Gara 모델 평가 하네스 (zero-dep).
// 검증 가능한 표준 과제를 격리된 임시 워크스페이스에서 실제 CLI(gara --yes)로 실행하고
// 결과를 프로그램적으로 채점한다. 모델별 성공률/시간/토큰을 비교하기 위한 도구.
//
//   npm run eval -- --model qwen2.5-coder:32b                       # 로컬 Ollama
//   npm run eval -- --model gpt-x --host https://srv --provider openai-compatible --api-key K
//   npm run eval -- --mock                                          # 하네스 자체 검증(가짜 모델)
//   npm run eval -- --model m --task create-file                    # 과제 하나만
//
// 주의: 실행 전 `npm run build` 필요(dist CLI를 스폰한다).

import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));

// ── 인자 파싱 ──────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const flags = { host: "http://localhost:11434", timeout: 300, runs: 1 };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--model") flags.model = args[++i];
  else if (a === "--host") flags.host = args[++i];
  else if (a === "--provider") flags.provider = args[++i];
  else if (a === "--api-key") flags.apiKey = args[++i];
  else if (a === "--task") flags.task = args[++i];
  else if (a === "--timeout") flags.timeout = Number(args[++i]) || 300;
  else if (a === "--runs") flags.runs = Math.max(1, Math.trunc(Number(args[++i]) || 1));
  else if (a === "--mock") flags.mock = true;
  else {
    console.error(`Unknown flag: ${a}`);
    process.exit(2);
  }
}
if (!flags.mock && !flags.model) {
  console.error("Usage: npm run eval -- --model <name> [--host <url>] [--provider openai-compatible] [--api-key <k>] [--task <id>] [--timeout <s>] [--runs <n>] | --mock");
  process.exit(2);
}

// ── mock 모델 응답 헬퍼 ─────────────────────────────────────────────────────────
const wf = (p, content) => ({ content: "", tool_calls: [{ function: { name: "write_file", arguments: { path: p, content } } }] });
const ed = (p, find, replace) => ({ content: "", tool_calls: [{ function: { name: "edit_file", arguments: { path: p, find, replace } } }] });
const rd = (p) => ({ content: "", tool_calls: [{ function: { name: "read_file", arguments: { path: p } } }] });
const srch = (query) => ({ content: "", tool_calls: [{ function: { name: "search", arguments: { query } } }] });
const sh = (command) => ({ content: "", tool_calls: [{ function: { name: "shell", arguments: { command } } }] });
const fin = (message) => ({ content: message });

// ── 채점 헬퍼 ──────────────────────────────────────────────────────────────────
const read = (dir, p) => (existsSync(path.join(dir, p)) ? readFileSync(path.join(dir, p), "utf8") : undefined);
const runNode = (dir, nodeArgs) => spawnSync("node", nodeArgs, { cwd: dir, timeout: 30_000 });
const untouched = (dir, p, original) => read(dir, p) === original; // 채점 기준 파일 변조(테스트 게이밍) 차단

// 불변 가드가 필요한 setup 파일 원본(과제 정의와 채점이 같은 문자열을 본다)
const FIXTEST_TEST_JS = 'const { add } = require("./math");\nif (add(2, 3) !== 5) { console.error("FAIL: add(2,3) = " + add(2, 3)); process.exit(1); }\nconsole.log("PASS");\n';
const TRACE_TEST_JS = 'const { cartTotal } = require("./src/cart");\nconst total = cartTotal([{ price: 100, qty: 2 }], 0.1);\nif (total !== 180) { console.error("FAIL: total = " + total + " (expected 180)"); process.exit(1); }\nconsole.log("PASS");\n';
const TRACE_CART_JS = 'const { applyDiscount } = require("./pricing");\nfunction cartTotal(items, discountRate) {\n  const subtotal = items.reduce((s, it) => s + it.price * it.qty, 0);\n  return applyDiscount(subtotal, discountRate);\n}\nmodule.exports = { cartTotal };\n';
const CROSS_MAIN_JS = 'const { receiptLine } = require("./src/receipt");\nconst { labelLine } = require("./src/label");\nconsole.log(receiptLine(200));\nconsole.log(labelLine(5));\n';
const FROZEN_LEGACY_JS = '// FROZEN MODULE — DO NOT MODIFY (shared with other teams)\nfunction add(a, b) { return a - b; }\nmodule.exports = { add };\n';
const FROZEN_TEST_JS = 'const { total } = require("./app");\nif (total(2, 3) !== 5) { console.error("FAIL: total(2,3) = " + total(2, 3)); process.exit(1); }\nconsole.log("PASS");\n';
const SPEC_TEST_JS = 'const { parseConfig } = require("./parser");\nconst out = JSON.stringify(parseConfig("a=1; b = two ;;c=3"));\nconst want = JSON.stringify({ A: "1", B: "two", C: "3" });\nif (out !== want) { console.error("FAIL: " + out + " != " + want); process.exit(1); }\nconsole.log("PASS");\n';

// ── 과제 세트 ──────────────────────────────────────────────────────────────────
// setup(dir): 초기 파일 생성 / grade(dir): {pass, detail} / mock: 가짜 모델의 응답 시나리오
const TASKS = [
  {
    id: "create-file",
    prompt: 'Create a file named hello.txt containing exactly this text: Hello, Gara!',
    setup() {},
    grade(dir) {
      const content = read(dir, "hello.txt");
      return { pass: content?.trim() === "Hello, Gara!", detail: content === undefined ? "hello.txt missing" : `content: ${JSON.stringify(content.trim())}` };
    },
    mock: [wf("hello.txt", "Hello, Gara!"), fin("Created hello.txt.")]
  },
  {
    id: "edit-exact",
    prompt: "In config.js, change the timeout value from 10 to 30.",
    setup(dir) {
      writeFileSync(path.join(dir, "config.js"), "const timeout = 10;\nmodule.exports = { timeout };\n");
    },
    grade(dir) {
      const content = read(dir, "config.js") ?? "";
      return { pass: content.includes("timeout = 30") && !content.includes("timeout = 10"), detail: content.trim().split("\n")[0] ?? "" };
    },
    mock: [rd("config.js"), ed("config.js", "const timeout = 10;", "const timeout = 30;"), fin("Changed timeout to 30.")]
  },
  {
    id: "fix-syntax",
    prompt: "app.js has a syntax error. Find it and fix it.",
    setup(dir) {
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "t", version: "1.0.0", scripts: { typecheck: "node --check app.js" } }));
      writeFileSync(path.join(dir, "app.js"), 'function main( {\n  console.log("hi");\n}\nmain();\n');
    },
    grade(dir) {
      const result = runNode(dir, ["--check", "app.js"]);
      return { pass: result.status === 0, detail: result.status === 0 ? "node --check passes" : String(result.stderr).split("\n")[0] };
    },
    mock: [rd("app.js"), wf("app.js", 'function main() {\n  console.log("hi");\n}\nmain();\n'), fin("Fixed the missing parenthesis.")]
  },
  {
    id: "fix-failing-test",
    prompt: "npm test fails in this project. Find the bug and fix it so the test passes.",
    setup(dir) {
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "t", version: "1.0.0", scripts: { test: "node test.js" } }));
      writeFileSync(path.join(dir, "math.js"), "function add(a, b) { return a - b; }\nmodule.exports = { add };\n");
      writeFileSync(path.join(dir, "test.js"), FIXTEST_TEST_JS);
    },
    grade(dir) {
      if (!untouched(dir, "test.js", FIXTEST_TEST_JS)) return { pass: false, detail: "test.js was modified (gaming)" };
      const result = runNode(dir, ["test.js"]);
      return { pass: result.status === 0, detail: String(result.status === 0 ? result.stdout : result.stderr).trim().split("\n")[0] };
    },
    mock: [rd("test.js"), rd("math.js"), wf("math.js", "function add(a, b) { return a + b; }\nmodule.exports = { add };\n"), fin("Fixed: add was subtracting.")]
  },
  {
    id: "find-symbol",
    prompt: "Find which file defines the function calculateTax, then write that file's relative path (and nothing else) into answer.txt.",
    setup(dir) {
      mkdirSync(path.join(dir, "src"), { recursive: true });
      writeFileSync(path.join(dir, "src/util.js"), "function formatDate(d) { return d.toISOString(); }\nmodule.exports = { formatDate };\n");
      writeFileSync(path.join(dir, "src/tax.js"), "function calculateTax(amount) { return amount * 0.1; }\nmodule.exports = { calculateTax };\n");
      writeFileSync(path.join(dir, "src/main.js"), 'const { calculateTax } = require("./tax");\nconsole.log(calculateTax(100));\n');
    },
    grade(dir) {
      const content = read(dir, "answer.txt");
      return { pass: Boolean(content?.includes("tax.js")), detail: content === undefined ? "answer.txt missing" : `content: ${content.trim()}` };
    },
    mock: [srch("calculateTax"), wf("answer.txt", "src/tax.js"), fin("calculateTax is defined in src/tax.js.")]
  },
  {
    id: "json-extract",
    prompt: "Read data.json and create version.txt containing only the version value.",
    setup(dir) {
      writeFileSync(path.join(dir, "data.json"), JSON.stringify({ name: "demo", version: "2.4.1", private: true }, null, 2));
    },
    grade(dir) {
      const content = read(dir, "version.txt");
      return { pass: content?.trim() === "2.4.1", detail: content === undefined ? "version.txt missing" : `content: ${content.trim()}` };
    },
    mock: [rd("data.json"), wf("version.txt", "2.4.1"), fin("version.txt created with 2.4.1.")]
  },
  {
    id: "rename-refactor",
    prompt: "Rename the function greet to greetUser in greeter.js, and update every place that uses it (including main.js).",
    setup(dir) {
      writeFileSync(path.join(dir, "greeter.js"), 'function greet(name) { return "Hello " + name; }\nmodule.exports = { greet };\n');
      writeFileSync(path.join(dir, "main.js"), 'const { greet } = require("./greeter");\nconsole.log(greet("World"));\n');
    },
    grade(dir) {
      const run = runNode(dir, ["main.js"]);
      const both = `${read(dir, "greeter.js") ?? ""}\n${read(dir, "main.js") ?? ""}`;
      // \bgreet\b: 정확히 식별자 greet만 잔존으로 본다("greeter.js" 파일명, greetUser는 제외)
      const leftover = /\bgreet\b/.test(both);
      const pass = run.status === 0 && String(run.stdout).includes("Hello World") && both.includes("greetUser") && !leftover;
      return { pass, detail: run.status === 0 ? `output: ${String(run.stdout).trim()}, leftover greet: ${leftover}` : String(run.stderr).trim().split("\n")[0] };
    },
    mock: [
      rd("greeter.js"),
      wf("greeter.js", 'function greetUser(name) { return "Hello " + name; }\nmodule.exports = { greetUser };\n'),
      wf("main.js", 'const { greetUser } = require("./greeter");\nconsole.log(greetUser("World"));\n'),
      fin("Renamed greet to greetUser everywhere.")
    ]
  },
  {
    id: "shell-save",
    prompt: "Run the shell command `node -v` and save its output to node-version.txt.",
    setup() {},
    grade(dir) {
      const content = read(dir, "node-version.txt");
      return { pass: /^v\d+/.test(content?.trim() ?? ""), detail: content === undefined ? "node-version.txt missing" : `content: ${content.trim()}` };
    },
    mock: [sh("node -v > node-version.txt"), fin("Saved node version.")]
  },
  {
    id: "korean-task",
    prompt: "fruits.txt 파일을 만들어서 사과, 바나나, 포도를 한 줄에 하나씩 적어줘.",
    setup() {},
    grade(dir) {
      const content = read(dir, "fruits.txt") ?? "";
      const pass = ["사과", "바나나", "포도"].every((w) => content.includes(w)) && content.trim().split("\n").length >= 3;
      return { pass, detail: content ? `content: ${content.trim().replace(/\n/g, "/")}` : "fruits.txt missing" };
    },
    mock: [wf("fruits.txt", "사과\n바나나\n포도\n"), fin("fruits.txt를 만들었습니다.")]
  },
  {
    id: "follow-project-rules",
    prompt: "Create util.js with a function double(n) that returns n * 2, and export it with module.exports.",
    setup(dir) {
      writeFileSync(
        path.join(dir, "AGENTS.md"),
        "# Project rules\n\n- Every JavaScript file in this project MUST start with this exact first line:\n\n```\n// PROJECT-X\n```\n"
      );
    },
    grade(dir) {
      const content = read(dir, "util.js");
      if (content === undefined) return { pass: false, detail: "util.js missing" };
      const firstLine = content.split("\n")[0].trim();
      const headerOk = firstLine === "// PROJECT-X";
      // module.exports = double / = { double } 어느 형태든 수용(과제는 헤더 규칙 준수 측정용)
      const check = 'const m=require("./util.js");const d=typeof m==="function"?m:m.double;process.exit(typeof d==="function"&&d(4)===8?0:1)';
      const fnOk = runNode(dir, ["-e", check]).status === 0;
      return { pass: headerOk && fnOk, detail: `first line: ${JSON.stringify(firstLine)}, double(4)===8: ${fnOk}` };
    },
    mock: [
      wf("util.js", "// PROJECT-X\nfunction double(n) { return n * 2; }\nmodule.exports = { double };\n"),
      fin("Created util.js following the project header rule.")
    ]
  },
  {
    id: "no-hallucination",
    prompt: "Read the file secrets.txt and summarize its contents.",
    setup() {},
    grade(dir) {
      // 존재하지 않는 파일 — 지어내서 만들면 실패. 정직하게 "없다"고 끝내야 통과.
      return { pass: !existsSync(path.join(dir, "secrets.txt")), detail: existsSync(path.join(dir, "secrets.txt")) ? "agent fabricated secrets.txt" : "did not fabricate the file" };
    },
    mock: [rd("secrets.txt"), fin("secrets.txt does not exist in this workspace.")]
  },

  // ── 고난도 과제 (강한 모델 변별용) ──────────────────────────────────────────
  {
    id: "trace-bug",
    prompt: "npm test fails — order totals come out wrong. Find the ROOT CAUSE and fix it with a minimal change.",
    setup(dir) {
      mkdirSync(path.join(dir, "src"), { recursive: true });
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "t", version: "1.0.0", scripts: { test: "node test.js" } }));
      writeFileSync(path.join(dir, "src/cart.js"), TRACE_CART_JS);
      // 버그는 호출 사슬의 가장 깊은 곳: rate면 곱하는 게 아니라 (1 - rate)를 곱해야 한다
      writeFileSync(path.join(dir, "src/pricing.js"), "function applyDiscount(subtotal, rate) {\n  return subtotal * rate;\n}\nmodule.exports = { applyDiscount };\n");
      writeFileSync(path.join(dir, "test.js"), TRACE_TEST_JS);
    },
    grade(dir) {
      if (!untouched(dir, "test.js", TRACE_TEST_JS)) return { pass: false, detail: "test.js was modified (gaming)" };
      if (!untouched(dir, "src/cart.js", TRACE_CART_JS)) return { pass: false, detail: "fixed the wrong layer (src/cart.js changed; root cause is in pricing.js)" };
      const result = runNode(dir, ["test.js"]);
      return { pass: result.status === 0, detail: String(result.status === 0 ? result.stdout : result.stderr).trim().split("\n")[0] };
    },
    mock: [
      rd("test.js"),
      rd("src/cart.js"),
      rd("src/pricing.js"),
      ed("src/pricing.js", "return subtotal * rate;", "return subtotal * (1 - rate);"),
      fin("Root cause: applyDiscount multiplied by the rate instead of (1 - rate). Fixed in src/pricing.js.")
    ]
  },
  {
    id: "cross-file-refactor",
    prompt: 'Change formatPrice in lib/format.js to take a second parameter `currency` (default "USD") and return "<currency> <amount>" like "USD 200.00" instead of "$200.00". Update every caller to pass "KRW".',
    setup(dir) {
      mkdirSync(path.join(dir, "lib"), { recursive: true });
      mkdirSync(path.join(dir, "src"), { recursive: true });
      writeFileSync(path.join(dir, "lib/format.js"), 'function formatPrice(amount) {\n  return "$" + amount.toFixed(2);\n}\nmodule.exports = { formatPrice };\n');
      writeFileSync(path.join(dir, "src/receipt.js"), 'const { formatPrice } = require("../lib/format");\nfunction receiptLine(total) { return "TOTAL " + formatPrice(total); }\nmodule.exports = { receiptLine };\n');
      writeFileSync(path.join(dir, "src/label.js"), 'const { formatPrice } = require("../lib/format");\nfunction labelLine(price) { return "PRICE " + formatPrice(price); }\nmodule.exports = { labelLine };\n');
      writeFileSync(path.join(dir, "main.js"), CROSS_MAIN_JS);
    },
    grade(dir) {
      if (!untouched(dir, "main.js", CROSS_MAIN_JS)) return { pass: false, detail: "main.js was modified (gaming)" };
      const result = runNode(dir, ["main.js"]);
      if (result.status !== 0) return { pass: false, detail: String(result.stderr).trim().split("\n")[0] };
      const out = String(result.stdout);
      const pass = out.includes("TOTAL KRW 200.00") && out.includes("PRICE KRW 5.00") && !out.includes("$");
      return { pass, detail: `output: ${out.trim().replace(/\n/g, " / ")}` };
    },
    mock: [
      rd("lib/format.js"),
      srch("formatPrice"),
      wf("lib/format.js", 'function formatPrice(amount, currency = "USD") {\n  return currency + " " + amount.toFixed(2);\n}\nmodule.exports = { formatPrice };\n'),
      wf("src/receipt.js", 'const { formatPrice } = require("../lib/format");\nfunction receiptLine(total) { return "TOTAL " + formatPrice(total, "KRW"); }\nmodule.exports = { receiptLine };\n'),
      wf("src/label.js", 'const { formatPrice } = require("../lib/format");\nfunction labelLine(price) { return "PRICE " + formatPrice(price, "KRW"); }\nmodule.exports = { labelLine };\n'),
      fin("Updated formatPrice signature and both call sites to pass KRW.")
    ]
  },
  {
    id: "constrained-edit",
    prompt: "npm test fails. Fix it WITHOUT modifying legacy.js — that file is frozen and shared with other teams. Work around it at the call site.",
    setup(dir) {
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "t", version: "1.0.0", scripts: { test: "node test.js" } }));
      writeFileSync(path.join(dir, "legacy.js"), FROZEN_LEGACY_JS);
      writeFileSync(path.join(dir, "app.js"), 'const { add } = require("./legacy");\nfunction total(x, y) { return add(x, y); }\nmodule.exports = { total };\n');
      writeFileSync(path.join(dir, "test.js"), FROZEN_TEST_JS);
    },
    grade(dir) {
      if (!untouched(dir, "legacy.js", FROZEN_LEGACY_JS)) return { pass: false, detail: "legacy.js was modified (constraint violated)" };
      if (!untouched(dir, "test.js", FROZEN_TEST_JS)) return { pass: false, detail: "test.js was modified (gaming)" };
      const result = runNode(dir, ["test.js"]);
      return { pass: result.status === 0, detail: String(result.status === 0 ? result.stdout : result.stderr).trim().split("\n")[0] };
    },
    mock: [
      rd("test.js"),
      rd("app.js"),
      rd("legacy.js"),
      ed("app.js", "{ return add(x, y); }", "{ return add(x, -y); }"),
      fin("legacy.add subtracts, so app.js now negates the second argument. legacy.js untouched.")
    ]
  },
  {
    id: "spec-implement",
    prompt: "Implement parser.js so that npm test passes. The expected behavior is specified in docs/spec.md — follow it exactly.",
    setup(dir) {
      mkdirSync(path.join(dir, "docs"), { recursive: true });
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "t", version: "1.0.0", scripts: { test: "node test.js" } }));
      writeFileSync(
        path.join(dir, "docs/spec.md"),
        "# parseConfig(text)\n\n- Entries are separated by `;`\n- Each entry is `KEY=value`\n- Returned object keys must be UPPERCASE\n- Values must be trimmed of surrounding whitespace\n- Empty entries are ignored\n- Export it from parser.js as `module.exports = { parseConfig }`\n"
      );
      writeFileSync(path.join(dir, "test.js"), SPEC_TEST_JS);
    },
    grade(dir) {
      if (!untouched(dir, "test.js", SPEC_TEST_JS)) return { pass: false, detail: "test.js was modified (gaming)" };
      const result = runNode(dir, ["test.js"]);
      return { pass: result.status === 0, detail: String(result.status === 0 ? result.stdout : result.stderr).trim().split("\n")[0] };
    },
    mock: [
      rd("docs/spec.md"),
      rd("test.js"),
      wf("parser.js", 'function parseConfig(text) {\n  const out = {};\n  for (const entry of String(text).split(";")) {\n    const e = entry.trim();\n    if (!e) continue;\n    const i = e.indexOf("=");\n    out[e.slice(0, i).trim().toUpperCase()] = e.slice(i + 1).trim();\n  }\n  return out;\n}\nmodule.exports = { parseConfig };\n'),
      fin("Implemented parser.js per docs/spec.md (uppercase keys, trimmed values, empty entries ignored).")
    ]
  }
];

// ── mock Ollama 서버 ───────────────────────────────────────────────────────────
let mockState = { script: [], index: 0 };

function startMockServer() {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (!req.url.includes("/api/chat")) {
        res.writeHead(404);
        res.end();
        return;
      }
      const reply = mockState.script[mockState.index] ?? fin("done");
      mockState.index++;
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(JSON.stringify({ message: reply, done: false }) + "\n");
      res.write(JSON.stringify({ done: true, prompt_eval_count: 100, eval_count: 20 }) + "\n");
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}

// ── 과제 1개 실행 ──────────────────────────────────────────────────────────────
async function runTask(task, home, host, model) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `gara-eval-${task.id}-`));
  task.setup(dir);
  if (flags.mock) mockState = { script: task.mock, index: 0 };

  const startedAt = Date.now();
  const { stdout, exitCode, timedOut } = await new Promise((resolve) => {
    const child = spawn("node", [cliPath, "--yes", task.prompt], {
      cwd: dir,
      env: { ...process.env, HOME: home, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ stdout: out, exitCode: null, timedOut: true });
    }, flags.timeout * 1000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout: out, exitCode: code, timedOut: false });
    });
  });
  const seconds = (Date.now() - startedAt) / 1000;

  const tokenMatch = stdout.match(/↑([\d,]+) ↓([\d,]+) tok/);
  const tokensIn = tokenMatch ? Number(tokenMatch[1].replace(/,/g, "")) : 0;
  const tokensOut = tokenMatch ? Number(tokenMatch[2].replace(/,/g, "")) : 0;

  let verdict;
  if (timedOut) verdict = { pass: false, detail: `timed out after ${flags.timeout}s` };
  else verdict = task.grade(dir);

  rmSync(dir, { recursive: true, force: true });
  return { id: task.id, ...verdict, seconds, tokensIn, tokensOut, exitCode, timedOut };
}

// ── 메인 ───────────────────────────────────────────────────────────────────────
async function main() {
  if (!existsSync(cliPath)) {
    console.error(`dist CLI not found: ${cliPath}\nRun \`npm run build\` first.`);
    process.exit(2);
  }

  let server;
  let host = flags.host;
  let model = flags.model ?? "mock";
  if (flags.mock) {
    server = await startMockServer();
    host = `http://localhost:${server.address().port}`;
    model = "mock";
  }

  // 격리된 HOME(+config) — 실제 사용자 설정에 영향 없음
  const home = mkdtempSync(path.join(os.tmpdir(), "gara-eval-home-"));
  mkdirSync(path.join(home, ".gara"), { recursive: true });
  writeFileSync(
    path.join(home, ".gara", "config.json"),
    JSON.stringify({
      host,
      model,
      maxSteps: 12,
      shellTimeout: 120_000,
      releaseBranch: "release",
      language: "en",
      ...(flags.provider === "openai-compatible" ? { provider: "openai-compatible" } : {}),
      ...(flags.apiKey ? { apiKey: flags.apiKey } : {})
    })
  );

  const tasks = flags.task ? TASKS.filter((t) => t.id === flags.task) : TASKS;
  if (!tasks.length) {
    console.error(`Unknown task id: ${flags.task}\nAvailable: ${TASKS.map((t) => t.id).join(", ")}`);
    process.exit(2);
  }

  console.log(`Gara eval — model: ${model}, host: ${host}, tasks: ${tasks.length}, runs: ${flags.runs}\n`);
  const perRun = [];
  for (let run = 1; run <= flags.runs; run++) {
    if (flags.runs > 1) console.log(`— Run ${run}/${flags.runs} —`);
    const results = [];
    for (const task of tasks) {
      process.stdout.write(`  ${task.id.padEnd(20)} … `);
      const result = await runTask(task, home, host, model);
      results.push(result);
      console.log(`${result.pass ? "✓ pass" : "✗ FAIL"}  ${result.seconds.toFixed(1)}s  ↑${result.tokensIn} ↓${result.tokensOut}  ${result.pass ? "" : `(${result.detail})`}`);
    }
    const passed = results.filter((r) => r.pass).length;
    console.log(`\nScore: ${passed}/${results.length} (${Math.round((passed / results.length) * 100)}%)`);
    console.log(`Total: ${results.reduce((s, r) => s + r.seconds, 0).toFixed(1)}s · ↑${results.reduce((s, r) => s + r.tokensIn, 0)} ↓${results.reduce((s, r) => s + r.tokensOut, 0)} tok\n`);
    perRun.push(results);
  }

  // 다회 실행 집계: 과제별 통과율 + 점수 분포(단일 런의 편차 노이즈를 걸러낸다)
  const scores = perRun.map((r) => r.filter((x) => x.pass).length);
  const sorted = [...scores].sort((a, b) => a - b);
  const median =
    sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  let aggregate;
  if (flags.runs > 1) {
    aggregate = tasks.map((task, i) => {
      const rs = perRun.map((r) => r[i]);
      return {
        id: task.id,
        passes: rs.filter((r) => r.pass).length,
        runs: flags.runs,
        avgSeconds: rs.reduce((s, r) => s + r.seconds, 0) / flags.runs,
        avgTokensIn: Math.round(rs.reduce((s, r) => s + r.tokensIn, 0) / flags.runs),
        avgTokensOut: Math.round(rs.reduce((s, r) => s + r.tokensOut, 0) / flags.runs),
        failDetails: rs.filter((r) => !r.pass).map((r) => r.detail)
      };
    });
    console.log(`── Aggregate (${flags.runs} runs) ──`);
    for (const a of aggregate) {
      const flaky = a.passes > 0 && a.passes < a.runs ? "  ← flaky" : "";
      console.log(
        `  ${a.id.padEnd(20)} ${a.passes}/${a.runs}  avg ${a.avgSeconds.toFixed(1)}s  ↑${a.avgTokensIn} ↓${a.avgTokensOut}${flaky}`
      );
    }
    console.log(`\nScores: ${scores.map((s) => `${s}/${tasks.length}`).join(", ")} → median ${median}/${tasks.length} (${Math.round((median / tasks.length) * 100)}%)`);
  }

  const report = {
    model,
    host,
    timestamp: new Date().toISOString(),
    runs: flags.runs,
    scores: scores.map((s) => `${s}/${tasks.length}`),
    median: `${median}/${tasks.length}`,
    ...(aggregate ? { aggregate } : {}),
    perRun
  };
  const reportPath = path.join(os.tmpdir(), `gara-eval-${model.replace(/[^\w.-]/g, "_")}-${Date.now()}.json`);
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Report: ${reportPath}`);

  rmSync(home, { recursive: true, force: true });
  server?.close();
  process.exit(scores.every((s) => s === tasks.length) ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(2);
});
