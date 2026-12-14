import { useEffect, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import type { Group } from '../rbac/appActions';
import type { GrantTab } from '../rbac/RoleGrantTree';
import type { Role } from './model';
import { useDirectory } from './store';

export type AppDraft = Partial<Record<Group, string>>;
export type GrantSelections = Record<GrantTab | 'scope', string[]>;
export type GrantDraft = {
  base: Role;
  catalogRevision: number;
  values: GrantSelections;
  automatic: { rules: string[]; apps: string[] };
};

function retainDrafts<T>(drafts: Map<string, T>, ids: Set<string>) {
  if ([...drafts.keys()].every(id => ids.has(id))) return drafts;
  return new Map([...drafts].filter(([id]) => ids.has(id)));
}

// The signed-in shell outlives its child routes. Drafts live only in that shell.
export function useWorkspaceDraftState() {
  const { roles, catalog } = useDirectory();
  const apps = catalog.appCatalog.apps;
  const [roleDrafts, setRoleDrafts] = useState<Map<string, GrantDraft>>(() => new Map());
  const [appDrafts, setAppDrafts] = useState<Map<string, AppDraft>>(() => new Map());
  const [selectedRole, selectRole] = useState('operator');
  const [selectedApp, selectApp] = useState('');

  useEffect(() => {
    const ids = new Set(roles.map(role => role.id));
    setRoleDrafts(drafts => retainDrafts(drafts, ids));
  }, [roles]);
  useEffect(() => {
    const ids = new Set(apps.map(app => app.id));
    setAppDrafts(drafts => retainDrafts(drafts, ids));
  }, [apps]);

  return { roleDrafts, setRoleDrafts, appDrafts, setAppDrafts, selectedRole, selectRole, selectedApp, selectApp };
}

export function useWorkspaceDrafts() {
  return useOutletContext<ReturnType<typeof useWorkspaceDraftState>>();
}
