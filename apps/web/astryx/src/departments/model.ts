import type { Application } from '../access/model';
import type { User } from '../data/model';

export interface DepartmentFields {
  name: string;
  parentId: string | null;
}

export interface Department extends DepartmentFields {
  id: string;
  revision: number;
}

export function departmentLineage(departments: Department[], id: string) {
  const lineage: Department[] = [];
  const seen = new Set<string>();
  let current = departments.find(item => item.id === id);
  while (current && !seen.has(current.id)) {
    lineage.unshift(current);
    seen.add(current.id);
    const parentId = current.parentId;
    current = departments.find(item => item.id === parentId);
  }
  return lineage;
}

export function departmentPath(departments: Department[], id: string) {
  return departmentLineage(departments, id).map(item => item.name).join(' / ');
}

export function departmentRows(departments: Department[]) {
  const byParent = new Map<string | null, Department[]>();
  for (const department of departments) {
    const siblings = byParent.get(department.parentId) ?? [];
    siblings.push(department);
    byParent.set(department.parentId, siblings);
  }
  const rows: { department: Department; depth: number; path: string }[] = [];
  function visit(parentId: string | null, depth: number, prefix: string) {
    const siblings = byParent.get(parentId) ?? [];
    siblings.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    for (const department of siblings) {
      const path = prefix ? prefix + ' / ' + department.name : department.name;
      rows.push({ department, depth, path });
      visit(department.id, depth + 1, path);
    }
  }
  visit(null, 0, '');
  return rows;
}

export function matchDepartment(departments: Department[], label?: string) {
  if (!label?.trim()) return undefined;
  const name = label.trim();
  const matches = departmentRows(departments).filter(row => row.path === name || row.department.name === name);
  return matches.length === 1 ? matches[0].department.id : undefined;
}

export function seedDepartments(users: User[], applications: Application[]): Department[] {
  const exampleNames = ['平台管理部', '平台运营部', '审计部', '产品运营部', '客户服务部', '信息安全部', '项目交付部', '研发部', '质量保障部'];
  const records = [...users, ...applications];
  const names = new Set([...exampleNames, ...records.flatMap(record => record.department?.trim() || [])]);
  const departments = [...names].map((name, index) => ({ id: 'dept-' + (index + 1), name, parentId: null, revision: 1 }));
  const ids = new Map(departments.map(item => [item.name, item.id]));
  for (const record of records) {
    if (record.departmentId === undefined) record.departmentId = ids.get(record.department?.trim() ?? '');
  }
  return departments;
}

export function countDepartmentMembers(users: User[]) {
  const counts: Record<string, number> = Object.create(null);
  for (const user of users) {
    if (user.departmentId) counts[user.departmentId] = (counts[user.departmentId] ?? 0) + 1;
  }
  return counts;
}
