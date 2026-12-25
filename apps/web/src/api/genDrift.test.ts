import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./protoContract";

// 生成物与 IDL 的只读漂移检查（对应 AC-14）。
//
// 契约/Rust 唯一写入 `apps/web/src/generated/`（生成器 proto/gen-web-types.mjs），本节点
// 只消费、不覆写。这里把生成器与 proto 源复制到临时目录并在临时目录内运行，再与提交的
// 生成物逐字节比对，最后断言共享目录未被改动——真正的只读检查，不写回共享目录，也不依赖
// 任何「先覆写再还原」的顺序。

const GENERATED_FILES = ["enums.ts", "errors.ts", "identity.ts", "iam.ts", "integrations.ts", "observability.ts", "index.ts"];

describe("generated types drift (read-only, temp-dir output)", () => {
  it("should match the IDL-derived output without writing to src/generated", () => {
    const root = repoRoot();
    const generatedDir = path.join(root, "apps", "web", "src", "generated");
    const before = new Map(
      GENERATED_FILES.map((file) => [file, readFileSync(path.join(generatedDir, file), "utf8")]),
    );

    // 生成器以「自身所在目录的上一级」为仓库根，据此推断 proto 与输出目录，因此必须
    // 镜像仓库布局：临时仓库根/proto/gen-web-types.mjs → 临时仓库根/apps/web/src/generated。
    const tmp = mkdtempSync(path.join(os.tmpdir(), "wearbase-web-gen-"));
    try {
      const tmpProtoDir = path.join(tmp, "proto", "wearbase", "admin", "v1");
      const tmpGenerated = path.join(tmp, "apps", "web", "src", "generated");
      mkdirSync(tmpProtoDir, { recursive: true });
      mkdirSync(tmpGenerated, { recursive: true });
      cpSync(
        path.join(root, "proto", "gen-web-types.mjs"),
        path.join(tmp, "proto", "gen-web-types.mjs"),
      );
      cpSync(
        path.join(root, "proto", "admin-navigation-paths.txt"),
        path.join(tmp, "proto", "admin-navigation-paths.txt"),
      );
      for (const file of ["identity.proto", "iam.proto", "integrations.proto", "observability.proto"]) {
        cpSync(
          path.join(root, "proto", "wearbase", "admin", "v1", file),
          path.join(tmpProtoDir, file),
        );
      }

      const result = spawnSync("node", ["proto/gen-web-types.mjs"], {
        cwd: tmp,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);

      for (const file of GENERATED_FILES) {
        const generated = readFileSync(path.join(tmpGenerated, file), "utf8");
        expect(generated, `${file} 与 IDL 派生结果漂移`).toBe(before.get(file));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // 共享目录不得被改动（只读检查）。
    for (const file of GENERATED_FILES) {
      expect(readFileSync(path.join(generatedDir, file), "utf8"), `${file} 被覆写`).toBe(
        before.get(file),
      );
    }
  });
});
