import type { Directory } from '../data/model';
import { currentDirectory, transaction } from '../data/repository';
import { canUseApi } from '../rbac/authorization';
import { departmentOperations, departmentResourceId, departmentRules } from '../rbac/seeds';
import { countDepartmentMembers, departmentLineage } from './model';
import type { DepartmentFields } from './model';

function canManage(
  data: Directory, actor: string, can: (id: string) => boolean, action: keyof typeof departmentRules,
) {
  const { catalog } = data;
  const roleId = data.users.find(user => user.id === actor)?.roleId;
  const role = data.roles.find(item => item.id === roleId);
  if (!can(departmentResourceId(catalog, departmentRules.read)) ||
      !can(departmentResourceId(catalog, departmentRules[action])) ||
      !canUseApi(catalog, role, departmentResourceId(catalog, departmentOperations.list))) {
    throw new Error('当前账号缺少此部门操作的权限。');
  }
}

export function listDepartments(actor: string) {
  const operation = departmentResourceId(currentDirectory().catalog, departmentOperations.list);
  return transaction(operation, actor, (data, can) => {
    canManage(data, actor, can, 'read');
    return { departments: data.departments, memberCounts: countDepartmentMembers(data.users) };
  });
}

function validateFields(data: Directory, fields: DepartmentFields, id: string) {
  const name = typeof fields?.name === 'string' ? fields.name.trim() : '';
  const parentId = fields?.parentId;
  if (!name || name.length > 60) throw new Error('请输入 1 至 60 字的部门名称。');
  if (parentId !== null) {
    const lineage = departmentLineage(data.departments, parentId);
    if (!lineage.length) throw new Error('上级部门已变更，请重新选择。');
    if (lineage.some(item => item.id === id)) throw new Error('上级部门不能是本部门或其下级。');
  }
  if (data.departments.some(item => item.id !== id && item.parentId === parentId && item.name === name)) {
    throw new Error('同一上级下已经有同名部门。');
  }
  return { name, parentId };
}

export function createDepartment(actor: string, fields: DepartmentFields) {
  const operation = departmentResourceId(currentDirectory().catalog, departmentOperations.create);
  const id = 'dept-' + crypto.randomUUID();
  return transaction(operation, actor, (data, can) => {
    canManage(data, actor, can, 'create');
    const department = { ...validateFields(data, fields, id), id, revision: 1 };
    data.departments.push(department);
    return department;
  }, id);
}

function currentDepartment(data: Directory, id: string, revision: number) {
  const department = data.departments.find(item => item.id === id);
  if (!department || department.revision !== revision) throw new Error('部门已变更，请关闭侧栏后重新打开。');
  return department;
}

export function updateDepartment(actor: string, id: string, revision: number, fields: DepartmentFields) {
  const operation = departmentResourceId(currentDirectory().catalog, departmentOperations.update);
  return transaction(operation, actor, (data, can) => {
    canManage(data, actor, can, 'edit');
    const department = currentDepartment(data, id, revision);
    Object.assign(department, validateFields(data, fields, id), { revision: revision + 1 });
    return department;
  }, id);
}

export function removeDepartment(actor: string, id: string, revision: number) {
  const operation = departmentResourceId(currentDirectory().catalog, departmentOperations.remove);
  return transaction(operation, actor, (data, can) => {
    canManage(data, actor, can, 'delete');
    currentDepartment(data, id, revision);
    if (data.departments.some(item => item.parentId === id)) throw new Error('该部门仍有下级，请先调整下级部门。');
    if (data.users.some(user => user.departmentId === id)) throw new Error('该部门仍有成员，请先调整成员归属。');
    if (data.applications.some(application => application.status === 'pending' && application.departmentId === id)) {
      throw new Error('该部门仍有关联的待审批申请，请先处理申请。');
    }
    data.departments = data.departments.filter(item => item.id !== id);
  }, id);
}
