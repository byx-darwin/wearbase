import { canUseApi, canUseRule } from '../rbac/authorization';
import { createContext, useContext, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type { Permission, User, UserFields } from './model';
import { getWorkspace, mockRequest, subscribeWorkspace } from '../mock/client';

function useDirectoryModel() {
  const data = useSyncExternalStore(subscribeWorkspace, getWorkspace);
  if (!data) throw new Error('工作区数据尚未读取。');
  const { account } = data;
  const actor = account?.user.id ?? '';
  return {
    ...data,
    can: (permission: Permission) => canUseRule(data.catalog, account?.role, permission),
    canApi: (operation: string) => canUseApi(data.catalog, account?.role, operation),
    login: (id: string, code?: string) => code === undefined ? mockRequest('login', id) : mockRequest('login', id, code),
    logout: () => mockRequest('logout'),
    saveUser: (fields: UserFields, original?: User) => mockRequest('saveUser', actor, fields, original),
  };
}

const DirectoryContext = createContext<ReturnType<typeof useDirectoryModel> | null>(null);
export function DirectoryProvider({ children }: { children: ReactNode }) {
  return <DirectoryContext.Provider value={useDirectoryModel()}>{children}</DirectoryContext.Provider>;
}
export function useDirectory() {
  const model = useContext(DirectoryContext);
  if (!model) throw new Error('DirectoryProvider is missing');
  return model;
}
