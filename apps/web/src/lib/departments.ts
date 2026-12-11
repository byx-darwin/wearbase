import type { DepartmentItem } from "../generated";

export function departmentPath(items: DepartmentItem[], id: string): string {
  const names: string[] = [];
  const seen = new Set<string>();
  let current = items.find(item => item.id === id);
  while (current && !seen.has(current.id)) {
    names.unshift(current.name);
    seen.add(current.id);
    const parentId = current.parentId;
    current = parentId ? items.find(item => item.id === parentId) : undefined;
  }
  return names.join(" / ");
}
