import type { ListApiResourcesResponse } from "../generated";
import { request } from "./client";
import { ApiError } from "./errors";

function isResource(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const { rpc, jsonMethod, jsonPath, protobufPath, roleScoped } = item as Record<string, unknown>;
  if (typeof rpc !== "string" || !/^[A-Z][A-Za-z0-9]{0,63}\/[A-Z][A-Za-z0-9]{0,63}$/.test(rpc)) return false;
  const session = rpc === "AuthService/GetSession";
  return jsonMethod === (session ? "GET" : "POST")
    && jsonPath === (session ? "/api/admin/v1/session" : "/api/admin/v1/" + rpc)
    && protobufPath === "/pb/admin/v1/" + rpc
    && (roleScoped === undefined || typeof roleScoped === "boolean");
}

export function listApiResources({ manual = false } = {}): Promise<ListApiResourcesResponse> {
  return request<ListApiResourcesResponse>("/IamService/ListApiResources", {
    body: {},
    csrf: false,
    manual,
    validate(data) {
      if (!data || typeof data !== "object" || !("items" in data) || !Array.isArray(data.items)
        || data.items.length > 256 || !data.items.every(isResource)
        || new Set(data.items.map((item) => item.rpc)).size !== data.items.length) {
        throw new ApiError(200, -1, "invalid_response");
      }
    },
  });
}
