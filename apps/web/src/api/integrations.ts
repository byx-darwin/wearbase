import type {
  GetTestObjectRequest,
  IntegrationConfig,
  IntegrationProvider,
  IntegrationResult,
  IntegrationTemplate,
  ListNotificationTemplatesResponse,
  ManagedSmtpConfig,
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
export const notificationProviders = ["ALIYUN_SMS", "TENCENT_SMS", "SMTP"] as const satisfies readonly IntegrationProvider[];
export type NotificationProvider = (typeof notificationProviders)[number];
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

export function isNotificationProvider(value: unknown): value is NotificationProvider {
  return notificationProviders.some((provider) => provider === value);
}

function isResultProvider(value: unknown): value is ActiveProvider | "AWS_SMS" | "AMAZON_SES" {
  return isStorageProvider(value) || isNotificationProvider(value) || value === "AWS_SMS" || value === "AMAZON_SES";
}

export function validProviderTemplateId(provider: NotificationProvider, value: unknown): boolean {
  if (provider === "SMTP") return value === undefined;
  if (typeof value !== "string") return false;
  return provider === "ALIYUN_SMS" ? /^SMS_[0-9]{1,24}$/.test(value) : /^[0-9]{1,24}$/.test(value);
}

function isStorageProvider(value: unknown): value is StorageProvider {
  return value === "OSS" || value === "COS";
}

function isRevision(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9]\d{0,18})$/.test(value);
}

function isManagedStorage(value: unknown): boolean {
  return value === undefined || (record(value) && typeof value.region === "string" && value.region !== "" &&
    typeof value.bucket === "string" && value.bucket !== "" && typeof value.objectPrefix === "string" && value.objectPrefix !== "");
}

function isManagedSmtp(value: unknown): value is ManagedSmtpConfig {
  return record(value) && typeof value.host === "string" && value.host !== "" &&
    typeof value.port === "number" && Number.isInteger(value.port) && value.port > 0 && value.port <= 65535 &&
    typeof value.sender === "string" && value.sender !== "" && optionalText(value.senderName) &&
    Array.isArray(value.allowedTestEmails) && value.allowedTestEmails.length > 0 &&
    value.allowedTestEmails.length <= 64 && optionalStrings(value.allowedTestEmails);
}

async function config(provider: ActiveProvider, change?: SetIntegrationConfigRequest, manual = false): Promise<IntegrationConfig> {
  const storage = isStorageProvider(provider);
  const path = storage
    ? "/StorageService/" + (change ? "SetProviderConfig" : "GetProviderConfig")
    : "/NotificationService/" + (change ? "SetChannelConfig" : "GetChannelConfig");
  const result = await request<IntegrationConfig>(path, {
    body: change ?? { provider },
    manual,
    validate: (data) => {
      if (!record(data) || data.provider !== provider || !optionalText(data.credentialRef) ||
          (data.revision !== undefined && !isRevision(data.revision)) || !optionalStrings(data.credentialRefs) ||
          (data.managedStorageAllowed !== undefined && typeof data.managedStorageAllowed !== "boolean") ||
          !isManagedStorage(data.managedStorage) ||
          (data.managedStorage !== undefined && (!storage || data.managedStorageAllowed !== true || data.credentialRef !== "console-managed")) ||
          (data.managedSmtpAllowed !== undefined && typeof data.managedSmtpAllowed !== "boolean") ||
          (data.managedSmtp !== undefined && (provider !== "SMTP" || data.managedSmtpAllowed !== true ||
            data.credentialRef !== "console-managed" || !isManagedSmtp(data.managedSmtp))) ||
          (change?.storageConnection && data.managedStorage === undefined) ||
          (change?.smtpConnection && data.managedSmtp === undefined) ||
          (change && (data.credentialRef !== change.credentialRef || !isRevision(data.revision)))) {
        invalidResponse();
      }
    },
  });
  const target = result.managedStorage;
  const smtp = result.managedSmtp;
  return {
    provider: result.provider,
    credentialRef: result.credentialRef,
    revision: result.revision,
    credentialRefs: result.credentialRefs ?? [],
    managedStorageAllowed: result.managedStorageAllowed === true,
    managedStorage: target && { region: target.region, bucket: target.bucket, objectPrefix: target.objectPrefix },
    managedSmtpAllowed: result.managedSmtpAllowed === true,
    managedSmtp: smtp && {
      host: smtp.host, port: smtp.port, sender: smtp.sender, senderName: smtp.senderName,
      allowedTestEmails: smtp.allowedTestEmails,
    },
  };
}

function isResult(data: unknown): data is IntegrationResult {
  return record(data) && typeof data.recordId === "string" && data.recordId !== "" && isResultProvider(data.provider) &&
    (isStorageProvider(data.provider) ? data.operation === "GET" || data.operation === "PUT" : data.operation === "SEND") &&
    (data.status === "PENDING" || data.status === "FAILED" ||
      (data.provider === "SMTP" ? data.status === "ACCEPTED" && data.failureReason === undefined : data.status === "SUCCEEDED")) &&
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
    optionalText(value.html) && optionalStrings(value.variables) && isRevision(value.revision) &&
    validProviderTemplateId(provider, value.providerTemplateId);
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
        if (!isTemplate(data, provider) || data.templateId !== body.template.templateId ||
            data.providerTemplateId !== body.template.providerTemplateId) invalidResponse();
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
