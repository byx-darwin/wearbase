import type { AlertRule, AlertQuery, AlertResult, MonitorQuery, MonitorResult } from "../generated";
import { request } from "./client";
import { ApiError } from "./errors";

export type MonitorMethod = "GetOverview" | "ListEndpoints" | "GetEndpoint" | "GetDependency" |
  "ListTraces" | "GetTrace" | "ListSlowOperations" | "ListLogs";
type AlertMethod = "ListAlertRules" | "ListAlertEvents" | "PreviewAlertRule" | "SaveAlertRule" | "SetAlertRuleEnabled";
type Options = { manual?: boolean; signal?: AbortSignal };

function invalid(): never { throw new ApiError(200, -1, "invalid_response"); }
function record(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function validPoint(v: unknown) {
  return record(v) && Object.entries(v).every(([k, value]) =>
    ["at", "rpc", "audience"].includes(k) ? typeof value === "string" :
      typeof value === "number" && Number.isFinite(value) && value >= 0 && (!k.endsWith("Pct") || value <= 100));
}
function validSignal(v: unknown) {
  return record(v) && typeof v.at === "string" && Number.isFinite(Date.parse(v.at)) &&
    Object.values(v).every(value => typeof value === "string" || typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value) && value >= 0));
}
function validatePage(data: unknown): asserts data is Record<string, unknown> {
  if (!record(data) || (data.nextOffset !== undefined &&
    (typeof data.nextOffset !== "number" || !Number.isSafeInteger(data.nextOffset) || data.nextOffset < 0))) invalid();
}
function validateMonitor(data: unknown) {
  validatePage(data);
  if (typeof data.state !== "string" || (data.summary !== undefined && !validPoint(data.summary))) invalid();
  for (const key of ["series", "items", "spans", "logs"]) {
    const list = data[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || !list.every(key === "series" || key === "items" ? validPoint : validSignal)) invalid();
    if (key === "series" && !list.every(point => Number.isFinite(Date.parse(point.at)))) invalid();
  }
}

// Reserve capacity for non-monitor requests. Aborted queued reads never start a fetch.
let running = 0;
const pending: Array<() => void> = [];
async function queued<T>(signal: AbortSignal | undefined, run: () => Promise<T>) {
  if (running >= 2) await new Promise<void>(resolve => pending.push(resolve));
  else running++;
  try {
    await Promise.resolve();
    if (signal?.aborted) throw new DOMException("Request canceled", "AbortError");
    return await run();
  } finally {
    const next = pending.shift();
    if (next) next();
    else running--;
  }
}

export function readMonitor(method: MonitorMethod, body: Partial<MonitorQuery>, options: Options = {}) {
  return queued(options.signal, async () => {
    const data = await request<MonitorResult>("/ObservabilityService/" + method,
      { body, validate: validateMonitor, ...options });
    return { ...data, series: data.series ?? [], items: data.items ?? [], spans: data.spans ?? [],
      logs: data.logs ?? [], nextOffset: data.nextOffset ?? 0 };
  });
}

function validRule(value: unknown): value is AlertRule {
  if (!record(value) || typeof value.name !== "string" || typeof value.kind !== "string" ||
      !["http","postgres","redis"].includes(value.kind) || typeof value.metric !== "string" ||
      typeof value.comparator !== "string" || typeof value.threshold !== "number" || !Number.isFinite(value.threshold) ||
      (value.enabled !== undefined && typeof value.enabled !== "boolean")) return false;
  return ["windowMinutes","minSamples","triggerWindows","recoveryWindows"].every(key =>
    typeof value[key] === "number" && Number.isSafeInteger(value[key]) && value[key] > 0);
}

function sameDefinition(value: AlertRule, draft: AlertRule) {
  return (value.rpc ?? "") === (draft.rpc ?? "") && (value.audience ?? "") === (draft.audience ?? "") &&
    (["name","kind","metric","comparator","threshold","windowMinutes","minSamples","triggerWindows",
      "recoveryWindows"] as const).every(key => value[key] === draft[key]);
}

export async function alertRequest(method: AlertMethod, body: Partial<AlertQuery>, options: Options = {}, expectedRule = body.rule) {
  const data = await request<AlertResult>("/ObservabilityService/" + method, {
    body, ...options, validate(data) {
      validatePage(data);
      for (const key of ["rules", "events"]) {
        const list = data[key];
        if (list === undefined) continue;
        if (!Array.isArray(list) || !list.every(row =>
          record(row) && typeof row.id === "string" && !!row.id && typeof row.name === "string" &&
          (key === "rules" ? validRule(row) && Number.isSafeInteger(row.revision) && row.revision > 0 :
            typeof row.at === "string" && typeof row.state === "string" &&
            (row.detail === undefined || typeof row.detail === "string")))) invalid();
      }
      if (method === "ListAlertRules" || method === "ListAlertEvents") return;
      const rule = data.rule;
      const id = body.id || body.rule?.id || "";
      const preview = method === "PreviewAlertRule";
      // Protobuf JSON may omit the default false, zero and empty string values.
      if (!validRule(rule) || (id && rule.id !== id) || (expectedRule && !sameDefinition(rule, expectedRule)) ||
        (rule.enabled ?? false) !== (body.enabled ?? false) ||
        (rule.revision ?? 0) !== (body.expectedRevision ?? 0) + (preview ? 0 : 1)) invalid();
      if (preview) {
        if ((rule.id ?? "") !== id || typeof data.confirmationId !== "string" ||
          !data.confirmationId || typeof data.state !== "string") invalid();
      } else if (typeof rule.id !== "string" || !rule.id) invalid();
    },
  });
  return { ...data, rules: data.rules ?? [], events: data.events ?? [], nextOffset: data.nextOffset ?? 0 };
}
