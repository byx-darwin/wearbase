// 只读的共享 IDL 解析与契约断言辅助（package wearbase.admin.v1）。
//
// Web 运行路径使用 HTTP/JSON（ProtoJSON lowerCamelCase）映射，唯一契约源是
// `proto/wearbase/admin/v1/{identity,iam,integrations}.proto`。本模块只解析 IDL 供契约测试断言
// 服务/RPC/消息/枚举与错误详情，不生成、不覆写任何派生类型。派生类型由契约/Rust
// 唯一写入的 `apps/web/src/generated/`（生成器 `proto/gen-web-types.mjs`）提供，
// Web 直接消费，不手写 DTO、不维护自有派生。

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const PROTO_FILES = ["identity.proto", "iam.proto", "integrations.proto"];

function moduleDir(): string {
  // import.meta.url 指向本文件位置；向上逐级寻找仓库根（同时含 proto/ 与 apps/）。
  let dir = path.dirname(new URL(import.meta.url).pathname);
  for (let i = 0; i < 10; i += 1) {
    if (existsSync(path.join(dir, "proto")) && existsSync(path.join(dir, "apps"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  throw new Error("无法定位 wearbase 仓库根目录（应同时包含 proto/ 与 apps/）");
}

function readProtoSources(): string {
  const root = moduleDir();
  const protoDir = path.join(root, "proto", "wearbase", "admin", "v1");
  return PROTO_FILES.map((file) => readFileSync(path.join(protoDir, file), "utf8")).join("\n");
}

/** 标准 ProtoJSON：snake_case → lowerCamelCase（首段全小写，其后每段首字母大写）。 */
export function lowerCamelCase(snake: string): string {
  return snake
    .split("_")
    .map((part, index) => {
      if (part.length === 0) {
        return part;
      }
      if (index === 0) {
        return part;
      }
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join("");
}

export interface ProtoField {
  name: string;
  type: string;
  repeated: boolean;
  optional: boolean;
}

export interface ParsedProto {
  messages: Map<string, ProtoField[]>;
  enums: Map<string, string[]>;
  services: Map<string, Map<string, { request: string; response: string }>>;
}

interface Block {
  name: string;
  body: string;
}

/** 提取 `keyword Name { ... }` 顶层块（按花括号配对，兼容多行方法声明）。 */
function extractBlocks(source: string, keyword: string): Block[] {
  const result: Block[] = [];
  const re = new RegExp(`\\b${keyword}\\s+([A-Za-z][A-Za-z0-9_]*)\\s*\\{`, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const name = match[1];
    const open = source.indexOf("{", match.index);
    let depth = 0;
    let end = open;
    for (let i = open; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    result.push({ name, body: source.slice(open + 1, end) });
    re.lastIndex = end + 1;
  }
  return result;
}

const FIELD_RE = /^\s*(repeated\s+)?(optional\s+)?([A-Za-z][A-Za-z0-9_.]*)\s+([a-z][a-z0-9_]*)\s*=\s*\d+\s*;/;
const ENUM_VALUE_RE = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*\d+\s*;/;
const RPC_RE = /rpc\s+([A-Za-z][A-Za-z0-9_]*)\s*\(\s*([A-Za-z][A-Za-z0-9_]*)\s*\)\s*returns\s*\(\s*([A-Za-z][A-Za-z0-9_]*)\s*\)\s*;/g;

function stripComment(line: string): string {
  return line.split("//")[0];
}

function parseFields(body: string): ProtoField[] {
  const fields: ProtoField[] = [];
  for (const rawLine of body.split("\n")) {
    const line = stripComment(rawLine);
    const match = line.match(FIELD_RE);
    if (!match) {
      continue;
    }
    fields.push({
      name: match[4],
      type: match[3],
      repeated: match[1] !== undefined,
      optional: match[2] !== undefined,
    });
  }
  return fields;
}

function parseEnumValues(body: string): string[] {
  const values: string[] = [];
  for (const rawLine of body.split("\n")) {
    const line = stripComment(rawLine);
    const match = line.match(ENUM_VALUE_RE);
    if (match) {
      values.push(match[1]);
    }
  }
  return values;
}

function parseRpc(body: string): Map<string, { request: string; response: string }> {
  const methods = new Map<string, { request: string; response: string }>();
  const collapsed = body.replace(/\s+/g, " ");
  let match: RegExpExecArray | null;
  while ((match = RPC_RE.exec(collapsed)) !== null) {
    methods.set(match[1], { request: match[2], response: match[3] });
  }
  return methods;
}

/** 读取并解析 IDL 的 service / rpc / message / enum（结果缓存）。 */
export function parseProto(source: string): ParsedProto {
  const messages = new Map<string, ProtoField[]>();
  for (const block of extractBlocks(source, "message")) {
    messages.set(block.name, parseFields(block.body));
  }
  const enums = new Map<string, string[]>();
  for (const block of extractBlocks(source, "enum")) {
    enums.set(block.name, parseEnumValues(block.body));
  }
  const services = new Map<string, Map<string, { request: string; response: string }>>();
  for (const block of extractBlocks(source, "service")) {
    services.set(block.name, parseRpc(block.body));
  }
  return { messages, enums, services };
}

let cached: ParsedProto | null = null;

/** 读取并解析 IDL（结果缓存）。 */
export function protoContract(): ParsedProto {
  if (!cached) {
    cached = parseProto(readProtoSources());
  }
  return cached;
}

/** 仓库根目录（同时含 proto/ 与 apps/），供契约测试定位生成物与生成器。 */
export function repoRoot(): string {
  return moduleDir();
}
