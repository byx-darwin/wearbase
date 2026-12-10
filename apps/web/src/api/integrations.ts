import type {
  GetTestObjectRequest,
  IntegrationConfig,
  IntegrationProvider,
  IntegrationResult,
  IntegrationTemplate,
  ListNotificationTemplatesResponse,
  NotificationPreview,
  PreviewNotificationRequest,
  PutTestObjectRequest,
  SaveNotificationTemplateRequest,
  SendTestNotificationRequest,
  SetIntegrationConfigRequest,
  TestObjectResponse,
} from "../generated";
import { request } from "./client";
import { ApiError } from "./errors";

export type IntegrationSection = "storage" | "notification";
export type StorageProvider = Extract<IntegrationProvider, "OSS" | "COS">;
export type NotificationProvider = Extract<IntegrationProvider, "AWS_SMS" | "AMAZON_SES">;
export type ActiveProvider = StorageProvider | NotificationProvider;

export const integrationPermissions = {
  storage: ["storage:configure", "storage:test", "storage:read"],
  notification: ["notification:configure", "notification:template", "notification:test", "notification:read"],
} as const;

function service(section: IntegrationSection): string {
  return section === "storage" ? "StorageService" : "NotificationService";
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidResponse(): never {
  throw new ApiError(200, -1, "invalid_response");
}

function optionalText(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function optionalStrings(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((item) => typeof item === "string"));
}

function isProvider(value: unknown): value is ActiveProvider {
  return value === "OSS" || value === "COS" || value === "AWS_SMS" || value === "AMAZON_SES";
}

function isStorageProvider(value: unknown): value is StorageProvider {
  return value === "OSS" || value === "COS";
}

function isRevision(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9]\d{0,18})$/.test(value);
}

function config(provider: ActiveProvider, change?: SetIntegrationConfigRequest, manual = false): Promise<IntegrationConfig> {
  const storage = isStorageProvider(provider);
  const path = storage
    ? "/StorageService/" + (change ? "SetProviderConfig" : "GetProviderConfig")
    : "/NotificationService/" + (change ? "SetChannelConfig" : "GetChannelConfig");
  return request<IntegrationConfig>(path, {
    body: change ?? { provider },
    manual,
    validate: (data) => {
      if (!record(data) || data.provider !== provider || !optionalText(data.credentialRef) ||
          (data.revision !== undefined && !isRevision(data.revision)) || !optionalStrings(data.credentialRefs) ||
          (change && (data.credentialRef !== change.credentialRef || !isRevision(data.revision)))) {
        invalidResponse();
      }
    },
  });
}

function isResult(data: unknown): data is IntegrationResult {
  return record(data) && typeof data.recordId === "string" && data.recordId !== "" && isProvider(data.provider) &&
    (isStorageProvider(data.provider) ? data.operation === "GET" || data.operation === "PUT" : data.operation === "SEND") &&
    (data.status === "PENDING" || data.status === "SUCCEEDED" || data.status === "FAILED") &&
    optionalText(data.target) && optionalText(data.failureReason) && typeof data.occurredAt === "string" &&
    Number.isFinite(Date.parse(data.occurredAt));
}

function testObject(path: string, body: PutTestObjectRequest | GetTestObjectRequest): Promise<TestObjectResponse> {
  return request(path, {
    body,
    manual: true,
    validate: (data) => {
      if (!record(data) || !isResult(data.result) || data.result.provider !== body.provider ||
          !optionalText(data.content)) {
        invalidResponse();
      }
    },
  });
}

function isTemplate(value: unknown, provider: NotificationProvider): value is IntegrationTemplate {
  return record(value) && value.provider === provider && typeof value.templateId === "string" &&
    value.templateId !== "" && optionalText(value.subject) && optionalText(value.text) &&
    optionalText(value.html) && optionalStrings(value.variables) && isRevision(value.revision);
}

export const integrationApi = {
  getConfig: (provider: ActiveProvider, manual = false) => config(provider, undefined, manual),
  setConfig: (provider: ActiveProvider, change: SetIntegrationConfigRequest) => config(provider, change, true),
  putObject: (body: PutTestObjectRequest) => testObject("/StorageService/PutTestObject", body),
  getObject: (body: GetTestObjectRequest) => testObject("/StorageService/GetTestObject", body),
  getResult: (section: IntegrationSection, recordId: string) =>
    request<IntegrationResult>(`/${service(section)}/GetResult`, {
      body: { recordId },
      manual: true,
      validate: (data) => {
        if (!isResult(data) || data.recordId !== recordId || isStorageProvider(data.provider) !== (section === "storage")) {
          invalidResponse();
        }
      },
    }),
  listTemplates: (provider: NotificationProvider, manual = false) =>
    request<ListNotificationTemplatesResponse>("/NotificationService/ListTemplates", {
      body: { provider },
      manual,
      validate: (data) => {
        if (!record(data) || (data.items !== undefined &&
            (!Array.isArray(data.items) || !data.items.every((item) => isTemplate(item, provider))))) {
          invalidResponse();
        }
      },
    }),
  saveTemplate: (provider: NotificationProvider, body: SaveNotificationTemplateRequest) =>
    request<IntegrationTemplate>("/NotificationService/SaveTemplate", {
      body,
      manual: true,
      validate: (data) => {
        if (!isTemplate(data, provider) || data.templateId !== body.template.templateId) invalidResponse();
      },
    }),
  preview: (body: PreviewNotificationRequest) =>
    request<NotificationPreview>("/NotificationService/PreviewTemplate", {
      body,
      manual: true,
      validate: (data) => {
        if (!record(data) || !optionalText(data.subject) || !optionalText(data.text) ||
            !optionalText(data.html) || (!data.subject && !data.text && !data.html)) invalidResponse();
      },
    }),
  send: (body: SendTestNotificationRequest) =>
    request<IntegrationResult>("/NotificationService/SendTest", {
      body,
      manual: true,
      validate: (data) => {
        if (!isResult(data) || data.provider !== body.provider) invalidResponse();
      },
    }),
};
