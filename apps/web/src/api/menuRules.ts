import { ADMIN_MENU_PATHS, type ListMenuRulesResponse, type MenuRuleItem, type SaveMenuRuleRequest } from "../generated";
import { request } from "./client";
import { ApiError } from "./errors";

export type AdminMenuPath = (typeof ADMIN_MENU_PATHS)[number];

function isRule(value: unknown): value is MenuRuleItem {
  if (!value || typeof value !== "object") return false;
  const { path, title, sortOrder, hidden, revision } = value as Record<string, unknown>;
  return ADMIN_MENU_PATHS.some((entry) => entry === path)
    && (title === undefined || (typeof title === "string" && title.length > 0 && title === title.trim()
      && new TextEncoder().encode(title).length <= 120 && !/\p{Cc}/u.test(title)))
    && (sortOrder === undefined || (typeof sortOrder === "number" && Number.isInteger(sortOrder)
      && sortOrder >= 0 && sortOrder <= 10000))
    && (hidden === undefined || typeof hidden === "boolean")
    && (path !== "/admin/rules" || hidden !== true)
    && typeof revision === "string" && /^[1-9]\d{0,18}$/.test(revision);
}

export function listMenuRules({ manual = false } = {}): Promise<ListMenuRulesResponse> {
  return request<ListMenuRulesResponse>("/IamService/ListMenuRules", {
    body: {}, csrf: false, manual,
    validate(data) {
      if (!data || typeof data !== "object" || !("items" in data) || !Array.isArray(data.items)
        || data.items.length > ADMIN_MENU_PATHS.length || !data.items.every(isRule)
        || new Set(data.items.map((item) => item.path)).size !== data.items.length) {
        throw new ApiError(200, -1, "invalid_response");
      }
    },
  });
}

export function saveMenuRule(body: SaveMenuRuleRequest): Promise<MenuRuleItem> {
  return request<MenuRuleItem>("/IamService/SaveMenuRule", {
    body, manual: true,
    validate(data) {
      if (!isRule(data) || data.path !== body.path || data.revision === body.expectedRevision
        || data.title !== body.title || data.sortOrder !== body.sortOrder || data.hidden !== body.hidden) {
        throw new ApiError(200, -1, "invalid_response");
      }
    },
  });
}
