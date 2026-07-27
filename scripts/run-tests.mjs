// zero-dep 테스트 러너. src/ 아래 *.test.ts를 모아 node:test로 실행한다.
// Node 20의 --test glob 인자 제약을 피하려고 파일 목록을 직접 만들어 넘긴다.
// 기존 devDep인 tsx를 로더로 써서 .ts를 컴파일 없이 실행한다(새 의존성 없음).
import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

function collectTests(dir) {
  const found = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...collectTests(full));
    else if (entry.endsWith(".test.ts")) found.push(full);
  }
  return found;
}

const files = collectTests(srcDir);
if (files.length === 0) {
  console.error("No *.test.ts files found under src/");
  process.exit(1);
}

const child = spawn(process.execPath, ["--import", "tsx", "--test", ...files], {
  stdio: "inherit"
});
child.on("exit", (code) => process.exit(code ?? 1));
