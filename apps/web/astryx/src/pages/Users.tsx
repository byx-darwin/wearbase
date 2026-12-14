import { departmentRows } from '../departments/model';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Search, Users as UsersIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Action, Avatar, Drawer, IconAction, PanelActions, StatusBadge } from '../components/ui';
import { formatLastSeen, statusLabels } from '../data/model';
import type { Role, User, UserFields, UserStatus } from '../data/model';
import { enterpriseAccountLabel } from '../access/identity';
import { useDirectory } from '../data/store';
import { validateUserFields } from '../data/repository';
import { mockRequest } from '../mock/client';
import { canGrantRole, canReassignMember } from '../rbac/roles';
import { RetryNotice } from '../components/RetryNotice';
import { TablePagination, useTablePagination } from '../components/TablePagination';

const tabs = ['all', 'active', 'pending', 'disabled'] as const;
const pageSize = 7;
const userForm = 'user-editor';
const loginIdentity = (user: User) => user.enterprise ? enterpriseAccountLabel(user.enterprise) : '本地账号';

function csvCell(value: string) {
  // Quote cells and neutralize formulas when the export is opened in a spreadsheet.
  const safe = /^[=+@\-\t\r\n]/.test(value.trimStart()) || /^[\t\r\n]/.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

function downloadUsers(users: User[], roles: Role[]) {
  const rows = [['用户 ID', '姓名', '部门', '登录身份', '角色', '状态', '最近登录'], ...users.map(user => [
    user.id, user.name, user.department ?? '', loginIdentity(user),
    roles.find(role => role.id === user.roleId)?.name ?? '—', statusLabels[user.status], formatLastSeen(user.lastSeen),
  ])];
  const href = URL.createObjectURL(new Blob(['\uFEFF', rows.map(row => row.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = 'users.csv';
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(href), 1000);
}

export function UsersPage() {
  const { users, roles, departments, can, canApi, account } = useDirectory();
  const canExport = can('users.export') && canApi('users.export');
  const [exportError,setExportError] = useState<unknown>(null);
  const [params, setParams] = useSearchParams();
  const [query, setQuery] = useState('');
  const [roleId, setRoleId] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [editor, setEditor] = useState<User | 'new' | null>(null);
  const [notice, setNotice] = useState('');
  const bulk = useRef<HTMLInputElement>(null);

  const active = tabs.find(status => status === params.get('status')) ?? 'all';
  const departmentChoices = departmentRows(departments);
  const departmentFilter = params.get('department') ?? '';
  const selectedDepartment = departmentChoices.some(item => item.department.id === departmentFilter) ? departmentFilter : '';
  const needle = query.trim().toLowerCase();
  const filtered = users.filter(user => (active === 'all' || user.status === active)
    && (!selectedDepartment || user.departmentId === selectedDepartment)
    && (!roleId || user.roleId === roleId)
    && (!needle || [user.name, user.id, user.department, loginIdentity(user)].some(value => value?.toLowerCase().includes(needle))));
  const { rows: visible, total, page, pageSize: size, setPage, setPageSize } = useTablePagination(filtered, pageSize);
  const visibleIds = visible.map(user => user.id);
  const allOnPage = visible.length > 0 && visibleIds.every(id => selected.includes(id));
  const someOnPage = visibleIds.some(id => selected.includes(id)) && !allOnPage;
  const scopedSelection = filtered.filter(user => selected.includes(user.id));

  useEffect(() => { if (bulk.current) bulk.current.indeterminate = someOnPage; }, [someOnPage]);

  async function exportSelection() {
    setExportError(null);
    try {
      const ids = (scopedSelection.length ? scopedSelection : filtered).map(user => user.id);
      const result = await mockRequest('exportUsers', account!.user.id, ids);
      downloadUsers(result.users,result.roles);
    } catch(error) {setExportError(error);}
  }

  function clearSelection() { setPage(1); setSelected([]); setNotice(''); }
  function changeStatus(status: typeof active, clearDepartment = false) {
    const next = new URLSearchParams(params);
    if (clearDepartment) next.delete('department');
    if (status === 'all') next.delete('status');
    else next.set('status', status);
    setParams(next);
    clearSelection();
  }

  return <>
    <div role="status" className="sr-only">{notice}</div>
    <section className="panel user-panel" aria-label="用户列表">
      <div className="panel-toolbar">
        <div className="tab-row" aria-label="按账号状态筛选">
          {tabs.map(status => <button className={`tab ${active === status ? 'current' : ''}`} key={status}
            aria-pressed={active === status} onClick={() => changeStatus(status)}>
            {status === 'all' ? '全部' : statusLabels[status]}
            <span>{status === 'all' ? users.length : users.filter(user => user.status === status).length}</span>
          </button>)}
        </div>
        <PanelActions>
          {canExport && scopedSelection.length > 0 && <span className="filter-count">已选 {scopedSelection.length} 人</span>}
          {canExport && <IconAction kind="export" size="lg" label={scopedSelection.length ? `导出 (${scopedSelection.length})` : '导出'}
            isDisabled={!filtered.length} onClick={exportSelection} />}
          {can('users.write') && can('users.assign') && canApi('users.assign') && roles.some(role => canGrantRole(account?.role, role)) &&
            <IconAction kind="add" label="新增用户" size="lg" onClick={() => setEditor('new')} />}
        </PanelActions>
      </div>
      <div className="panel-feedback"><RetryNotice error={exportError} onRetry={exportSelection} /></div>
      <div className="filter">
        <TextInput label="搜索用户" isLabelHidden type="search" value={query} size="lg" containerClassName="search-field"
          startIcon={<Search size={15} />} placeholder="搜索姓名、部门或用户 ID"
          onChange={value => { setQuery(value); clearSelection(); }} />
        <label className="select-control">
          <span className="sr-only">按角色筛选</span>
          <select value={roleId} onChange={event => { setRoleId(event.target.value); clearSelection(); }}>
            <option value="">全部角色</option>
            {roles.map(role => <option value={role.id} key={role.id}>{role.name}</option>)}
          </select>
        </label>
        <label className="select-control department-filter">
          <span className="sr-only">按部门筛选</span>
          <select value={selectedDepartment} onChange={event => {
            const next = new URLSearchParams(params);
            if (event.target.value) next.set('department', event.target.value);
            else next.delete('department');
            setParams(next);
            clearSelection();
          }}>
            <option value="">全部部门</option>
            {departmentChoices.map(({ department, path }) => <option key={department.id} value={department.id}>{path}</option>)}
          </select>
        </label>
        <span className="filter-count">共 {filtered.length} 名用户</span>
      </div>
      <div className="table-scroll" role="region" aria-label="用户表格" tabIndex={0}>
        <table className={canExport ? 'user-table' : 'user-table no-selection'}>
          <thead><tr><th scope="col"><input type="checkbox" ref={bulk} aria-label="选择本页用户" disabled={!canExport || !visible.length} checked={allOnPage}
            onChange={event => setSelected(event.target.checked ? [...new Set([...selected, ...visibleIds])] : selected.filter(id => !visibleIds.includes(id)))} /></th>
            {['用户', '角色', '状态', '最近登录', '操作'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
          <tbody>
            {visible.map(user => <tr key={user.id} data-selected={selected.includes(user.id)}>
              <td><input type="checkbox" disabled={!canExport} aria-label={`选择 ${user.name}`} checked={selected.includes(user.id)}
                onChange={event => setSelected(event.target.checked ? [...selected, user.id] : selected.filter(id => id !== user.id))} /></td>
              <td><div className="person"><Avatar name={user.name} tone={user.tone} /><div><b>{user.name}</b>
                <small>{user.enterprise ? loginIdentity(user) : '用户 ID ' + user.id}{user.department && ' · ' + user.department}</small>
                <small className="mobile-user-role">{roles.find(role => role.id === user.roleId)?.name ?? '未分配角色'}</small></div></div></td>
              <td>{roles.find(role => role.id === user.roleId)?.name ?? '—'}<small>{roles.find(role => role.id === user.roleId)?.code}</small></td>
              <td><StatusBadge status={user.status} /></td>
              <td>{formatLastSeen(user.lastSeen)}</td>
              <td><IconAction kind="view" className="table-action" label="详情" onClick={() => setEditor(user)} /></td>
            </tr>)}
            {!visible.length && <tr><td colSpan={6}><div className="empty">
              <UsersIcon size={25} aria-hidden="true" /><h2>没有匹配的用户</h2><p>换个关键词，或清除筛选条件。</p>
              <IconAction kind="reset" variant="secondary" label="清除筛选" onClick={() => { setQuery(''); setRoleId(''); changeStatus('all', true); }} />
            </div></td></tr>}
          </tbody>
        </table>
      </div>
      <TablePagination label="用户列表" total={total} page={page} pageSize={size} initialPageSize={pageSize}
        onPageChange={setPage} onPageSizeChange={setPageSize} />
    </section>
    {editor && <UserEditor user={editor === 'new' ? undefined : editor} close={() => setEditor(null)} done={created => {
      setEditor(null);
      if (created) { setQuery(''); setRoleId(''); changeStatus('all', true); }
      setNotice(created ? '用户已创建' : '用户已更新');
    }} />}
  </>;
}

function UserEditor({ user, close, done }: { user?: User; close: () => void; done: (created: boolean) => void }) {
  const { roles, departments, saveUser, can, canApi, account } = useDirectory();
  const editProfile = can('users.write') && canApi(user ? 'users.save' : 'users.assign');
  const choices = roles.filter(role => canGrantRole(account?.role, role));
  const assign = can('users.assign') && canApi('users.assign') && choices.length > 0
    && canReassignMember(account?.role, account?.user.id ?? '', user, roles);
  const setStatus = can('users.disable') && canApi('users.save');
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fields, setFields] = useState<UserFields>(() => user ? { name: user.name, roleId: user.roleId, status: user.status } : { name: '', roleId: '', status: 'pending' });
  const [error, setError] = useState<unknown>(null);
  const assigning = !user || fields.roleId !== user.roleId;
  const allowed = assign && choices.some(role => role.id === fields.roleId);
  const revoked = assigning && !!fields.roleId && !allowed;
  const roleHint = useId();
  const statusHint = useId();
  function update<K extends keyof UserFields>(key: K, value: UserFields[K]) {
    setReview(false);
    setFields(prev => ({ ...prev, [key]: value }));
    setError('');
  }
  const userId = user && <div className="member-id"><span>用户 ID</span><code aria-label="用户 ID">{user.id}</code></div>;
  const roleName = (id: string) => roles.find(role => role.id === id)?.name ?? '—';
  if (user && !editProfile && !assign && !setStatus) {
    return <Drawer title="用户详情" subtitle={loginIdentity(user)} onClose={close} footer={<Action label="关闭" onClick={close} />}>
      {userId}
      <dl className="detail-list">{[['姓名', user.name], ['部门', user.department || '未提供'], ['角色', roleName(user.roleId)], ['账号状态', statusLabels[user.status]], ['最近登录', formatLastSeen(user.lastSeen)]].map(([label, value]) =>
        <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    </Drawer>;
  }
  async function submit() {
    if (busy) return;
    setError(null);
    try {
      if (assigning && !review) {
        validateUserFields({ roles }, fields, user);
        if (!allowed) throw new Error('无法为此成员分配所选角色。');
        setReview(true);
        return;
      }
      setBusy(true);
      await saveUser(fields, user);
      done(!user);
    } catch (cause) { setError(cause); }
    finally { setBusy(false); }
  }
  return <Drawer title={user ? '编辑用户' : '新增用户'} subtitle={user ? '修改基本信息、角色或账号状态。' : '填写账号信息并分配角色。'}
    onClose={() => { if (!busy) close(); }} footer={<><Action label="取消" onClick={close} isDisabled={busy} /><Action label={review ? '确认分配' : user ? '保存修改' : '保存用户'} isDisabled={busy || (review && revoked)} variant="primary" type="submit" form={userForm} /></>}>
    {user && <div className="drawer-person"><Avatar name={user.name} tone={user.tone} /><div><b>{user.name}</b><small>{loginIdentity(user)}{user.department && ' · ' + user.department}</small><small>最近登录 · {formatLastSeen(user.lastSeen)}</small></div><StatusBadge status={user.status} /></div>}
    {userId}
    <form className="editor-form" id={userForm} onSubmit={event => { event.preventDefault(); void submit(); }} noValidate>
      <TextInput label="姓名" isDisabled={!editProfile || busy} isRequired hasAutoFocus value={fields.name} onChange={value => update('name', value)} size="lg" width="100%" />
      <label className="form-select">所属部门<select disabled={!editProfile || busy}
        value={(fields.departmentId === undefined ? user?.departmentId : fields.departmentId) ?? ''}
        onChange={event => update('departmentId', event.target.value || null)}>
        <option value="">未分配</option>
        {departmentRows(departments).map(({ department, path }) => <option key={department.id} value={department.id}>{path}</option>)}
      </select></label>
      <label className="form-select">角色<select disabled={!assign || busy} value={fields.roleId} onChange={event => update('roleId', event.target.value)} aria-describedby={roleHint}>
        {!user && <option value="" disabled>请选择角色</option>}
        {user && !choices.some(role => role.id === user.roleId) && <option value={user.roleId} disabled>{roleName(user.roleId)}</option>}
        {revoked && <option value={fields.roleId} disabled>所选角色已不可授予</option>}
        {choices.map(role => <option value={role.id} key={role.id}>{role.name}</option>)}
      </select></label>
      <small className="field-hint" id={roleHint}>角色决定成员可访问的页面和操作。</small>
      <label className="form-select">账号状态<select disabled={!setStatus || busy} value={fields.status} onChange={event => update('status', event.target.value as UserStatus)} aria-describedby={statusHint}>
        {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <small className="field-hint" id={statusHint}>停用后，该成员将无法登录工作空间。</small>
      {revoked && <p role="alert">授予范围已变更，请重新选择角色。</p>}
      {review && !revoked && <div className="change-preview" role="status"><b>确认分配角色</b>
        <p>{fields.name} · {user ? roleName(user.roleId) + ' → ' : ''}{roleName(fields.roleId)}</p></div>}
      <RetryNotice error={error} onRetry={submit} />
    </form>
  </Drawer>;
}
