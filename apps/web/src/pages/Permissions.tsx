import { api } from "../api";
import type { PermissionInfo } from "../api/types";
import { useSessionQueryKey } from "../auth/queryKeys";
import { useAllPages } from "../lib/useAllPages";
import { EmptyState } from "../components/EmptyState";
import { ListState } from "../components/ListState";
import { PageHeader } from "../components/PageHeader";

export function Permissions() {
  const key = useSessionQueryKey(["permissions"]);
  const permissionsQuery = useAllPages<PermissionInfo>(
    key,
    (token, size, manual) => api.listPermissions(token, size, { manual }),
  );

  const permissions = permissionsQuery.data ?? [];

  return (
    <>
      <PageHeader title="权限字典" subtitle="系统支持的权限及用途说明（只读）" />

      <ListState
        loading={permissionsQuery.isLoading}
        error={permissionsQuery.error}
        onRetry={() => void permissionsQuery.refetchManual()}
      >
        {permissions.length === 0 ? (
          <div className="card">
            <div className="card__body">
              <EmptyState title="暂无权限" />
            </div>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>权限名称</th>
                    <th>权限码</th>
                  </tr>
                </thead>
                <tbody>
                  {permissions.map((permission) => (
                    <tr key={permission.code}>
                      <td>{permission.name}</td>
                      <td className="mono">{permission.code}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="card-rows">
              {permissions.map((permission) => (
                <div className="card-row" key={permission.code}>
                  <div className="card-row__label">权限名称</div>
                  <div className="card-row__value">{permission.name}</div>
                  <div className="card-row__label">权限码</div>
                  <div className="card-row__value mono">{permission.code}</div>
                </div>
              ))}
            </div>
          </>
        )}
      </ListState>
    </>
  );
}
