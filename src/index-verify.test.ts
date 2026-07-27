import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import {
  capShellOutput,
  claimsFileWrite,
  detectInstalledTools,
  detectVerifyCommand,
  execShellWithCode,
  isVerificationShellCommand,
  mentionsFilename,
  mergeRemoteUpdateState,
  needsRequirementAudit,
  requirementAuditMessage,
  shellFailureRecoveryMessage,
  syntaxCheckWritten,
  taskWantsFileWrite,
  verificationFailureMessage,
  verifyCommandFromScripts,
  writeNudgeMessage
} from "./index.js";

describe("capShellOutput", () => {
  it("leaves small output untouched", () => {
    const text = "line1\nline2\nline3";
    assert.equal(capShellOutput(text), text);
  });

  it("caps runaway output to head+tail with an omitted marker", () => {
    const text = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
    const capped = capShellOutput(text);
    assert.ok(capped.split("\n").length < 300, "should be well under the cap");
    assert.match(capped, /lines omitted/);
    assert.match(capped, /^line 0\n/); // keeps the head
    assert.match(capped, /line 4999$/); // keeps the tail
  });
});

describe("syntaxCheckWritten", () => {
  // syntaxCheckWritten는 워크스페이스(cwd) 기준 경로만 받고 node 설치 감지가 필요하므로
  // cwd에 임시 파일을 만들어 검사한 뒤 정리한다.
  const at = (rel: string) => path.join(process.cwd(), rel);

  it("flags a JS file with a syntax error and reports node --check", async () => {
    await detectInstalledTools();
    const rel = "__gara_syn_bad__.js";
    writeFileSync(at(rel), "console.log('oops);\n"); // unterminated string
    try {
      const problem = await syntaxCheckWritten([rel]);
      assert.ok(problem, "should report a problem");
      assert.match(problem.command, /node --check/);
    } finally {
      rmSync(at(rel), { force: true });
    }
  });

  it("passes a syntactically valid JS file", async () => {
    await detectInstalledTools();
    const rel = "__gara_syn_ok__.js";
    writeFileSync(at(rel), "const x = 1;\nconsole.log(x);\n");
    try {
      assert.equal(await syntaxCheckWritten([rel]), undefined);
    } finally {
      rmSync(at(rel), { force: true });
    }
  });

  it("skips files with no available syntax checker", async () => {
    await detectInstalledTools();
    assert.equal(await syntaxCheckWritten(["__gara_syn_notes__.md"]), undefined);
  });
});

describe("mentionsFilename (language-independent write detection)", () => {
  it("detects a filename regardless of the surrounding language", () => {
    assert.equal(mentionsFilename("j'ai créé rps.js avec succès"), true);       // French
    assert.equal(mentionsFilename("rock_paper_scissors.js を作成しました"), true); // Japanese
    assert.equal(mentionsFilename("已创建 game.py 文件"), true);                  // Chinese
    assert.equal(mentionsFilename("created src/utils/helper.ts"), true);
  });

  it("avoids common false positives", () => {
    assert.equal(mentionsFilename("run it in a Node.js environment"), false);
    assert.equal(mentionsFilename("see the docs, e.g. the guide"), false);
    assert.equal(mentionsFilename("version 20.20.2 is installed"), false);
    assert.equal(mentionsFilename("just explaining the approach, no files"), false);
  });
});

describe("taskWantsFileWrite", () => {
  it("arms for create-a-script style prompts even without the word 파일/code", () => {
    assert.equal(taskWantsFileWrite("간단한 가위바위보 게임 js로 만들어줄래?"), true);
    assert.equal(taskWantsFileWrite("가위바위보 게임 만들어줘"), true);
    assert.equal(taskWantsFileWrite("rps 스크립트 작성해줘"), true);
    assert.equal(taskWantsFileWrite("make a todo app"), true);
  });

  it("stays off for non-creation requests", () => {
    assert.equal(taskWantsFileWrite("이 코드 설명해줘"), false);
    assert.equal(taskWantsFileWrite("오늘 날씨 어때?"), false);
    assert.equal(taskWantsFileWrite("package.json을 읽어줘. 어떤 파일도 수정하지 마."), false);
    assert.equal(taskWantsFileWrite("read package.json but do not modify any files"), false);
    assert.equal(taskWantsFileWrite("explain it without changing files"), false);
  });

  it("keeps positive work in mixed requests", () => {
    assert.equal(taskWantsFileWrite("코드는 고치되 테스트 파일은 수정하지 마"), true);
    assert.equal(taskWantsFileWrite("fix the code but do not edit tests"), true);
  });
});

describe("claimsFileWrite", () => {
  it("requires both a filename and a completed write claim", () => {
    assert.equal(claimsFileWrite("created src/utils/helper.ts"), true);
    assert.equal(claimsFileWrite("package.json 파일을 수정했습니다"), true);
    assert.equal(claimsFileWrite("rock_paper_scissors.js を作成しました"), true);
    assert.equal(claimsFileWrite("已创建 game.py 文件"), true);
  });

  it("does not treat reads, summaries, or negated writes as claims", () => {
    assert.equal(claimsFileWrite("package.json을 읽은 결과 이름은 gara입니다"), false);
    assert.equal(claimsFileWrite("package.json을 수정하지 않았습니다"), false);
    assert.equal(claimsFileWrite("Read package.json; no files were modified"), false);
    assert.equal(claimsFileWrite("scripts are defined in package.json"), false);
  });
});

describe("isVerificationShellCommand", () => {
  it("accepts project checks and execution of a written file", () => {
    assert.equal(isVerificationShellCommand("npm test", ["src/sum.js"]), true);
    assert.equal(isVerificationShellCommand("npm run typecheck", ["src/sum.js"]), true);
    assert.equal(isVerificationShellCommand("node test.js", ["sum.js", "test.js"]), true);
    assert.equal(isVerificationShellCommand("python3 app.py", ["app.py"]), true);
  });

  it("rejects unrelated successful shell commands", () => {
    assert.equal(isVerificationShellCommand("pwd", ["sum.js"]), false);
    assert.equal(isVerificationShellCommand("ls -la", ["sum.js"]), false);
    assert.equal(isVerificationShellCommand("node unrelated.js", ["sum.js"]), false);
  });
});

describe("verifyCommandFromScripts", () => {
  it("prefers typecheck over build over test", () => {
    assert.equal(
      verifyCommandFromScripts({ typecheck: "tsc --noEmit", build: "tsc", test: "x" }),
      "npm run typecheck"
    );
    assert.equal(verifyCommandFromScripts({ build: "tsc", test: "x" }), "npm run build");
    assert.equal(verifyCommandFromScripts({ test: "node --test" }), "npm test");
  });

  it("returns undefined when no usable script exists", () => {
    assert.equal(verifyCommandFromScripts({ dev: "tsx src" }), undefined);
    assert.equal(verifyCommandFromScripts({}), undefined);
  });

  it("ignores non-string script values and non-object input", () => {
    assert.equal(verifyCommandFromScripts({ typecheck: 42 }), undefined);
    assert.equal(verifyCommandFromScripts(undefined), undefined);
    assert.equal(verifyCommandFromScripts("tsc"), undefined);
    assert.equal(verifyCommandFromScripts([1]), undefined);
  });
});

describe("detectVerifyCommand", () => {
  it("detects this repo's typecheck script via package.json", async () => {
    const detected = await detectVerifyCommand();
    assert.equal(detected?.command, "npm run typecheck");
    assert.equal(detected?.source, "package.json");
  });

  it("caches the detection result", async () => {
    const first = await detectVerifyCommand();
    const second = await detectVerifyCommand();
    assert.equal(first, second);
  });
});

describe("execShellWithCode", () => {
  it("returns code 0 and stdout on success", async () => {
    const result = await execShellWithCode(`node -e "console.log('ok')"`, undefined, 30_000);
    assert.equal(result.code, 0);
    assert.equal(result.output, "ok");
  });

  it("returns the real exit code and stderr on failure", async () => {
    const result = await execShellWithCode(
      `node -e "console.error('boom'); process.exit(3)"`,
      undefined,
      30_000
    );
    assert.equal(result.code, 3);
    assert.match(result.output, /boom/);
  });

  it("combines stdout and stderr", async () => {
    const result = await execShellWithCode(
      `node -e "console.log('out'); console.error('err'); process.exit(1)"`,
      undefined,
      30_000
    );
    assert.equal(result.code, 1);
    assert.match(result.output, /out/);
    assert.match(result.output, /err/);
  });
});

describe("verificationFailureMessage", () => {
  it("includes the command, the output, and a fix instruction", () => {
    const message = verificationFailureMessage("npm run typecheck", "src/x.ts(3,1): error TS2304");
    assert.match(message, /npm run typecheck/);
    assert.match(message, /TS2304/);
    assert.match(message, /Fix the reported problems/);
  });

  it("clamps very long output", () => {
    const message = verificationFailureMessage("cmd", "e".repeat(10000));
    assert.ok(message.length < 5000);
    assert.match(message, /chars omitted/);
  });
});

describe("shellFailureRecoveryMessage", () => {
  it("forces diagnosis before rerunning and names edited files", () => {
    const message = shellFailureRecoveryMessage(
      "node test.js",
      "AssertionError: Missing expected exception",
      ["divide.js"]
    );
    assert.match(message, /Do not run the same command again/);
    assert.match(message, /divide\.js/);
    assert.match(message, /BEFORE return/);
    assert.match(message, /never weaken or rewrite the tests/);
  });

  it("diagnoses stripped edge hyphens from assertion values", () => {
    const message = shellFailureRecoveryMessage(
      "node test.js",
      "actual: 'a-b',\nexpected: '-a-b-'",
      ["slug.js"]
    );
    assert.match(message, /CONCRETE DIAGNOSIS/);
    assert.match(message, /Remove or adjust any trim step/);
    assert.match(message, /do not strip required edge separators/);
  });
});

describe("requirements audit", () => {
  it("detects prompts with exact contracts", () => {
    assert.equal(needsRequirementAudit("결과는 정확히 -a-b-여야 해"), true);
    assert.equal(needsRequirementAudit("must export a named function"), true);
    assert.equal(needsRequirementAudit("간단한 함수를 만들어줘"), false);
  });

  it("requires comparison with the original request without weakening tests", () => {
    const message = requirementAuditMessage("expected -a-b-");
    assert.match(message, /Original request/);
    assert.match(message, /expected -a-b-/);
    assert.match(message, /Do not alter expected values/);
  });
});

describe("update state", () => {
  it("does not assume a first-seen remote SHA is already installed", () => {
    assert.deepEqual(mergeRemoteUpdateState(undefined, "remote", "now"), {
      checkedAt: "now",
      installedSha: undefined,
      remoteSha: "remote"
    });
  });

  it("preserves a known installed SHA while refreshing the remote SHA", () => {
    assert.deepEqual(
      mergeRemoteUpdateState(
        { checkedAt: "old", installedSha: "installed", remoteSha: "old-remote" },
        "new-remote",
        "now"
      ),
      { checkedAt: "now", installedSha: "installed", remoteSha: "new-remote" }
    );
  });
});

describe("writeNudgeMessage", () => {
  it("demands a write_file tool call with an explicit JSON example and echoes the request", () => {
    const message = writeNudgeMessage("save the answer to answer.txt");
    assert.match(message, /MUST call the write_file tool/);
    assert.match(message, /"action":"write_file"/);
    assert.match(message, /save the answer to answer\.txt/);
  });
});
