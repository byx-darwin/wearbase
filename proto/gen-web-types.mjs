#!/usr/bin/env node
// Contract-owned generator for the Web's ProtoJSON (lowerCamelCase) types.
//
// Reads the single source of truth `proto/wearbase/admin/v1/{identity,iam,integrations,observability}.proto`
// and emits per-interface request/response TypeScript types into
// `apps/web/src/generated/`. The Web HTTP client consumes these types; the Rust
// backend derives its types from the same IDL, so field drift is caught at build
// time by both sides.
//
// Run from the repository root:
//   node proto/gen-web-types.mjs
//
// The `buf` configuration in `proto/buf.yaml` + `proto/buf.gen.yaml` is the
// official-toolchain equivalent for teams that want the full binary protobuf
// client (`@bufbuild/protobuf`); this script is the zero-dependency generator
// for the HTTP/JSON (ProtoJSON) mapping the Web actually ships.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const protoDir = path.join(repoRoot, "proto", "wearbase", "admin", "v1");
const outDir = path.join(repoRoot, "apps", "web", "src", "generated");

mkdirSync(outDir, { recursive: true });

const PROTO_FILES = ["identity.proto", "iam.proto", "integrations.proto", "observability.proto"];

function lowerCamelCase(snake) {
  return snake
    .split("_")
    .map((part, index) => {
      if (part.length === 0) return part;
      if (index === 0) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join("");
}

function extractBlocks(source, keyword) {
  const result = [];
  const re = new RegExp(`\\b${keyword}\\s+([A-Za-z][A-Za-z0-9_]*)\\s*\\{`, "g");
  let match;
  while ((match = re.exec(source)) !== null) {
    const name = match[1];
    const open = source.indexOf("{", match.index);
    let depth = 0;
    let end = open;
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === "{") depth += 1;
      else if (source[i] === "}") {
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

function stripComment(line) {
  return line.split("//")[0];
}

function parseFields(body) {
  const fields = [];
  for (const rawLine of body.split("\n")) {
    const line = stripComment(rawLine);
    const map = line.match(/^\s*map<string,\s*string>\s+([a-z][a-z0-9_]*)\s*=\s*\d+\s*;/);
    if (map) {
      fields.push({ name: map[1], type: "stringMap", repeated: false, optional: false });
      continue;
    }
    const match = line.match(FIELD_RE);
    if (match) {
      fields.push({
        name: match[4],
        type: match[3],
        repeated: match[1] !== undefined,
        optional: match[2] !== undefined,
      });
    }
  }
  return fields;
}

function parseEnumValues(body) {
  const values = [];
  for (const rawLine of body.split("\n")) {
    const match = stripComment(rawLine).match(ENUM_VALUE_RE);
    if (match) values.push(match[1]);
  }
  return values;
}

function parseRpc(body) {
  const methods = new Map();
  const collapsed = body.replace(/\s+/g, " ");
  let match;
  while ((match = RPC_RE.exec(collapsed)) !== null) {
    methods.set(match[1], { request: match[2], response: match[3] });
  }
  return methods;
}

function parseProto(source) {
  const messages = new Map();
  for (const block of extractBlocks(source, "message")) {
    messages.set(block.name, parseFields(block.body));
  }
  const enums = new Map();
  for (const block of extractBlocks(source, "enum")) {
    enums.set(block.name, parseEnumValues(block.body));
  }
  const services = new Map();
  for (const block of extractBlocks(source, "service")) {
    services.set(block.name, parseRpc(block.body));
  }
  return { messages, enums, services };
}

function tsType(field, enums, messages) {
  let base;
  if (field.type === "string" || field.type === "bytes") base = "string";
  else if (field.type === "stringMap") base = "Record<string, string>";
  else if (field.type === "bool") base = "boolean";
  else if (
    ["int32", "uint32", "sint32", "fixed32", "sfixed32"].includes(field.type)
  ) {
    base = "number";
  } else if (
    ["int64", "uint64", "sint64", "fixed64", "sfixed64"].includes(field.type)
  ) {
    // ProtoJSON serialises 64-bit integers as strings.
    base = "string";
  } else if (field.type === "double" || field.type === "float") base = "number";
  else if (enums.has(field.type) || messages.has(field.type)) base = field.type;
  else base = "unknown";

  if (field.repeated) return `${base}[]`;
  if (field.optional) return `${base} | undefined`;
  return base;
}

function messageLines(name, fields, enums, messages) {
  const lines = [`export interface ${name} {`];
  for (const field of fields) {
    lines.push(`  ${lowerCamelCase(field.name)}: ${tsType(field, enums, messages)};`);
  }
  lines.push("}");
  return lines;
}

// Merge the proto files into one contract view.
const source = PROTO_FILES.map((file) => readFileSync(path.join(protoDir, file), "utf8")).join("\n");
const { messages, enums, services } = parseProto(source);

const header = [
  "// Auto-generated from proto/wearbase/admin/v1/{identity,iam,integrations,observability}.proto.",
  "// Generated by proto/gen-web-types.mjs; do not edit by hand.",
  "// package wearbase.admin.v1 · ProtoJSON (lowerCamelCase) · int64 as string.",
  "",
];

function enumBlock(name, values) {
  return [`export type ${name} = ${values.map((v) => `"${v}"`).join(" | ")};`, ""];
}

// enums.ts
const enumLines = [...header];
for (const [name, values] of enums) enumLines.push(...enumBlock(name, values));
writeFileSync(path.join(outDir, "enums.ts"), `${enumLines.join("\n").trimEnd()}\n`);

// errors.ts — the typed business-error detail carried by 400/409/429 responses.
const errorMessages = ["BusinessError", "FieldViolation", "ConfirmationDetail", "DiffDetail", "RateLimitDetail"];
const errorLines = [...header];
for (const name of errorMessages) {
  errorLines.push(...messageLines(name, messages.get(name) ?? [], enums, messages), "");
}
writeFileSync(path.join(outDir, "errors.ts"), `${errorLines.join("\n").trimEnd()}\n`);

// identity.ts — AccessService + AuthService request/response types.
const identityServices = ["AccessService", "AuthService", "ProfileService"];
const identityMessages = new Set(["SessionView", "AccessApplicationSummary", "DepartmentItem"]);
for (const serviceName of identityServices) {
  const service = services.get(serviceName) ?? new Map();
  for (const rpc of service.values()) {
    identityMessages.add(rpc.request);
    identityMessages.add(rpc.response);
  }
}
const identityLines = [
  ...header,
  'import type { ApplicationStatus, EnterpriseProvider, LoginPurpose, ReviewDecision } from "./enums";',
  "",
];
for (const name of identityMessages) {
  identityLines.push(...messageLines(name, messages.get(name) ?? [], enums, messages), "");
}
writeFileSync(path.join(outDir, "identity.ts"), `${identityLines.join("\n").trimEnd()}\n`);

// iam.ts — IAM and security request/response types and item views.
const iamMessages = new Set(["UserItem", "RoleItem", "RoleGrantScope", "RoleRpcScope", "PermissionItem", "ApiResourceItem", "RoleAssignmentOperation", "RolePermissionsOperation", "AuditEventItem", "RateLimitRuleItem"]);
for (const serviceName of ["IamService", "SecurityService", "AuditService", "RateLimitService"]) {
  for (const rpc of services.get(serviceName)?.values() ?? []) {
    iamMessages.add(rpc.request);
    iamMessages.add(rpc.response);
  }
}
const iamLines = [...header, 'import type { AuditMethod, AuditOutcome, StepUpOperation } from "./enums";', 'import type { IntegrationConfigChange } from "./integrations";', ""];
for (const name of iamMessages) {
  iamLines.push(...messageLines(name, messages.get(name) ?? [], enums, messages), "");
}
// The mock uses the same endpoint catalog as the published RPC contract.
const endpointNames = [...services.entries()]
  .flatMap(([service, methods]) => [...methods.keys()].map((method) => `${service}/${method}`))
  .sort();
iamLines.push("export const ADMIN_ENDPOINTS = [", ...endpointNames.map((name) => `  "${name}",`), "] as const;", "");
const navigationPaths = readFileSync(path.join(repoRoot, "proto", "admin-navigation-paths.txt"), "utf8").trim().split(/\r?\n/);
iamLines.push("export const ADMIN_MENU_PATHS = [", ...navigationPaths.map((entry) => `  ${JSON.stringify(entry)},`), "] as const;", "");
writeFileSync(path.join(outDir, "iam.ts"), `${iamLines.join("\n").trimEnd()}\n`);

const integrationMessages = new Set([
  "IntegrationConfigChange", "ManagedStorageConfig", "StorageConnectionInput", "StorageCredentials",
  "ManagedSmtpConfig", "SmtpConnectionInput", "SmtpCredentials", "StorageBucket", "StorageLocation",
]);
for (const serviceName of ["StorageService", "NotificationService"]) {
  for (const rpc of services.get(serviceName)?.values() ?? []) {
    integrationMessages.add(rpc.request);
    integrationMessages.add(rpc.response);
  }
}
const integrationLines = [...header, 'import type { IntegrationProvider } from "./enums";', ""];
for (const name of integrationMessages) {
  integrationLines.push(...messageLines(name, messages.get(name) ?? [], enums, messages), "");
}
writeFileSync(path.join(outDir, "integrations.ts"), `${integrationLines.join("\n").trimEnd()}\n`);

const monitorLines = [...header];
for (const [name, fields] of messages) {
  if (name.startsWith("Monitor") || name.startsWith("Alert")) {
    monitorLines.push(...messageLines(name, fields, enums, messages), "");
  }
}
writeFileSync(path.join(outDir, "observability.ts"), monitorLines.join("\n"));

// index.ts — barrel re-export.
const indexLines = [
  "// Barrel for the Web's generated ProtoJSON request/response types.",
  'export * from "./enums";',
  'export * from "./errors";',
  'export * from "./identity";',
  'export * from "./iam";',
  'export * from "./integrations";',
  'export * from "./observability";',
  "",
];
writeFileSync(path.join(outDir, "index.ts"), indexLines.join("\n"));
