import { useId, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Action, Drawer, IconAction, PanelActions } from '../components/ui';
import { TablePagination, useTablePagination } from '../components/TablePagination';
import { RetryNotice } from '../components/RetryNotice';
import { permissionGroups } from '../data/model';
import { useDirectory } from '../data/store';
import { ruleTree } from '../rbac/catalog';
import type { Catalog, Rule } from '../rbac/catalog';
import { dictionaryWriteApi } from '../rbac/catalogRepository';
import { mockRequest } from '../mock/client';
import type { DictionaryAction, PermissionFields } from '../rbac/catalogRepository';
import { builtinRule, dictionaryRuleId, rulePermissionTitle } from '../rbac/seeds';
import { systemAdmin } from '../rbac/authorization';
import '../rbac/catalog.css';

const descriptions = new Map<string, string>(permissionGroups.flatMap(group => group.items.map(item => [item.id, item.description] as const)));
const emptyFields: PermissionFields = { id: '', name: '', parentId: null, description: '' };

function description(catalog: Catalog, rule: Rule) {
  return rule.description ?? descriptions.get(builtinRule(catalog, rule.id)?.id ?? '') ?? (rule.type === 'button' ? '控制此操作的使用权限' : '控制页面访问权限');
}

function menuName(rule: Rule, parent: Rule | undefined) {
  return rule.type === 'menu' ? rule.title : parent?.title ?? '未关联菜单';
}

type Editor = { action: DictionaryAction; rule?: Rule; revision: number };

function PermissionDrawer({ editor, close, done }: { editor: Editor; close: () => void; done: (id: string) => void }) {
  const { account, can, canApi, catalog, roles } = useDirectory();
  const { rule, action, revision } = editor;
  const creating = action === 'create';
  const removing = action === 'delete';
  const [fields, setFields] = useState<PermissionFields>(() => rule
    ? { id: rule.id, name: rulePermissionTitle(rule), description: description(catalog, rule), parentId: rule.parentId } : emptyFields);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const guard = useRef(false);
  const formId = useId();
  const allowed = can(dictionaryRuleId(catalog, action)) && canApi(dictionaryWriteApi(action));
  const canReadRoles = can('roles.read') && canApi('roles.list');
  const affected = removing && canReadRoles ? roles.filter(role => !systemAdmin(role) && role.permissions.includes(fields.id)) : [];
  const title = { create: '新增权限', edit: '编辑权限', delete: '删除权限' }[action];
  const menu = rule && menuName(rule, catalog.rules.find(item => item.id === rule.parentId));
  async function submit() {
    if (guard.current || !account || !allowed) return;
    guard.current = true;
    setBusy(true);
    setError(null);
    try {
      if (removing) await mockRequest('deletePermission', account.user.id, fields.id, revision);
      else await mockRequest('savePermission', account.user.id, fields, revision, rule?.id ?? null);
      done(fields.id.trim());
    } catch (cause) { setError(cause); }
    finally { guard.current = false; setBusy(false); }
  }
  return <Drawer title={title} subtitle={creating ? '为菜单登记可单独分配给角色的操作。' : fields.id}
    onClose={() => { if (!busy) close(); }}
    footer={<><Action label="取消" isDisabled={busy} onClick={close} />
      <Action label={removing ? '确认删除' : '保存权限'} variant="primary" type="submit" form={formId} isDisabled={busy || !allowed} /></>}>
    <form id={formId} onSubmit={event => { event.preventDefault(); void submit(); }}>
      {removing ? <>
        <p>删除“{fields.name}”后，角色中对应的授权也会移除。</p>
        {canReadRoles && <p>{affected.length ? '受影响的角色：' + affected.map(role => role.name).join('、') : '当前没有普通角色获授此权限。'}</p>}
      </> : <fieldset className="catalog-fields" disabled={busy || !allowed}>
        {creating ? <label>所属菜单<select required value={fields.parentId ?? ''} onChange={e => setFields({ ...fields, parentId: e.target.value })}>
          <option value="">请选择菜单</option>
          {catalog.rules.filter(item => item.type === 'menu').map(item => <option value={item.id} key={item.id}>{item.title}</option>)}
        </select></label> : <label>所属菜单<input readOnly value={menu ?? ''} />
          <small>菜单层级在「菜单规则」中维护。</small></label>}
        <label>权限名称<input required value={fields.name} placeholder="例如：导入成员"
          onChange={e => setFields({ ...fields, name: e.target.value })} /></label>
        <label>权限码<input required disabled={!creating} value={fields.id} placeholder="例如：users.import"
          onChange={e => setFields({ ...fields, id: e.target.value })} /></label>
        <label>用途说明<input value={fields.description} onChange={e => setFields({ ...fields, description: e.target.value })} /></label>
        {rule?.type === 'button' && builtinRule(catalog, rule.id) && <small>内置操作可编辑名称和用途。删除仅适用于自定义操作。</small>}
      </fieldset>}
    </form>
    <RetryNotice error={error} onRetry={submit} />
  </Drawer>;
}

export function PermissionsPage() {
  const { catalog, can, canApi } = useDirectory();
  const [query, setQuery] = useState('');
  const [editor, setEditor] = useState<Editor>();
  const [notice, setNotice] = useState('');
  const needle = query.trim().toLowerCase();
  const byId = new Map(catalog.rules.map(rule => [rule.id, rule]));
  const rows = ruleTree(catalog.rules).flatMap(({ rule }) => {
    if (rule.type === 'directory') return [];
    const name = rulePermissionTitle(rule);
    const parent = byId.get(rule.parentId ?? '');
    const menu = menuName(rule, parent);
    const directory = rule.type === 'menu' && parent?.type === 'directory' ? parent.title : undefined;
    const usage = description(catalog, rule);
    const customAction = rule.type === 'button' && !builtinRule(catalog, rule.id);
    const kind = rule.type === 'menu' ? '页面访问' : customAction ? '自定义操作' : '内置操作';
    return [name, rule.id, menu, parent?.title ?? '顶级', usage, kind].some(text => text.toLowerCase().includes(needle))
      ? [{ rule, name, menu, directory, usage, kind, customAction }] : [];
  });
  const { rows: visible, total, page, pageSize, setPage, setPageSize } = useTablePagination(rows);
  const allowed = (action: DictionaryAction) => can(dictionaryRuleId(catalog, action)) && canApi(dictionaryWriteApi(action));
  const edit = allowed('edit');
  const remove = allowed('delete');
  function open(action: DictionaryAction, rule?: Rule) {
    setNotice('');
    setEditor({ action, rule, revision: catalog.revision });
  }
  return <>
    <section className="panel" aria-label="权限清单">
      <div className="filter">
        <TextInput label="搜索权限" isLabelHidden type="search" containerClassName="search-field"
          startIcon={<Search size={15} />} size="lg" placeholder="搜索名称、权限码或菜单" value={query} onChange={value => { setQuery(value); setPage(1); }} />
        {notice && <span className="filter-count" role="status">{notice}</span>}
        <PanelActions>
          {allowed('create') && <IconAction kind="add" label="新增权限" size="lg" onClick={() => open('create')} />}
        </PanelActions>
      </div>
      {rows.length ? <table className="dictionary stacked-table" role="table">
        <thead><tr><th scope="col">权限名称</th><th scope="col">权限码</th><th scope="col">所属菜单</th><th scope="col">用途</th>
          {(edit || remove) && <th scope="col">操作</th>}</tr></thead>
        <tbody>{visible.map(({ rule, name, menu, directory, usage, kind, customAction }) => <tr key={rule.id}>
          <td><strong>{name}</strong><small className="dictionary-kind">{kind}</small></td>
          <td data-label="权限码"><code>{rule.id}</code></td>
          <td data-label="所属菜单"><div><span>{menu}</span>{directory && <small className="dictionary-kind">{directory}</small>}</div></td>
          <td data-label="用途">{usage}</td>
          {(edit || remove) && <td className="stacked-actions"><div className="catalog-actions">
            {edit && <IconAction kind="edit" label="编辑" onClick={() => open('edit', rule)} />}
            {remove && <IconAction kind="remove" label="删除" isDisabled={!customAction}
              hint={rule.type === 'menu' ? '页面由菜单规则管理' : !customAction ? '内置操作由模板功能使用，保留其权限码' : undefined}
              onClick={() => open('delete', rule)} />}
          </div></td>}
        </tr>)}</tbody>
      </table> : <div className="empty"><h2>没有匹配的权限</h2><IconAction kind="reset" variant="secondary" label="清除搜索" onClick={() => { setQuery(''); setPage(1); }} /></div>}
      <TablePagination label="权限清单" total={total} page={page} pageSize={pageSize}
        onPageChange={setPage} onPageSizeChange={setPageSize} />
    </section>
    {editor && <PermissionDrawer editor={editor} close={() => setEditor(undefined)} done={id => {
      const verb = { create: '新增', edit: '更新', delete: '删除' }[editor.action];
      setNotice('已' + verb + ' ' + id);
      if (editor.action === 'create') { setQuery(''); setPage(1); }
      setEditor(undefined);
    }} />}
  </>;
}
