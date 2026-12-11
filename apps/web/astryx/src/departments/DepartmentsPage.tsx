import { TextInput } from '@astryxdesign/core/TextInput';
import { CornerDownRight } from 'lucide-react';
import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { TablePagination, useTablePagination } from '../components/TablePagination';
import { Action, Drawer, IconAction, PanelActions } from '../components/ui';
import { useDirectory } from '../data/store';
import { mockRequest } from '../mock/client';
import { canReadPage, hasPageGrant } from '../navigation';
import { useInitialRead, useOperation } from '../operations/request';
import { pageDefinition } from '../rbac/authorization';
import { departmentOperations, departmentResourceId, departmentRules } from '../rbac/seeds';
import { departmentLineage, departmentPath, departmentRows } from './model';
import type { Department } from './model';
import './departments.css';

type Editor = { mode: 'create' } | { mode: 'edit' | 'delete'; department: Department };

export function DepartmentsPage() {
  const { account, departments, departmentMemberCounts, catalog, can, canApi } = useDirectory();
  const [editor, setEditor] = useState<Editor>();
  const [notice, setNotice] = useState('');
  const request = useOperation();
  const [loaded, setLoaded] = useState(false);
  const { rows, total, page, pageSize, setPage, setPageSize } = useTablePagination(departmentRows(departments));
  const actor = account!.user.id;
  const load = () => request.run(() => mockRequest('listDepartments', actor), () => setLoaded(true));
  useInitialRead(() => void load());

  const mayCreate = can(departmentResourceId(catalog, departmentRules.create)) && canApi(departmentResourceId(catalog, departmentOperations.create));
  const mayEdit = can(departmentResourceId(catalog, departmentRules.edit)) && canApi(departmentResourceId(catalog, departmentOperations.update));
  const mayDelete = can(departmentResourceId(catalog, departmentRules.delete)) && canApi(departmentResourceId(catalog, departmentOperations.remove));
  const memberPath = catalog.rules.find(rule => {
    const page = pageDefinition(rule, catalog);
    return rule.path && page?.component === 'users' && hasPageGrant(rule, can, catalog) && canReadPage(page.component, page.readApi, canApi);
  })?.path;
  const activeEditor = editor && (editor.mode === 'create' ? mayCreate : editor.mode === 'edit' ? mayEdit : mayDelete);

  return <>
    <section className="panel department-panel" aria-label="部门列表">
      <div className="panel-toolbar">
        <PanelActions>
          <IconAction kind="refresh" label="刷新" isDisabled={request.pending} onClick={() => void load()} />
          {mayCreate && loaded && <IconAction kind="add" label="新增部门"
            onClick={() => setEditor({ mode: 'create' })} />}
        </PanelActions>
      </div>
      <div className="panel-feedback">
        {request.notice}
        {notice && <p role="status">{notice}</p>}
        {!loaded && request.pending && <p role="status">正在读取部门…</p>}
      </div>
      {loaded && (departments.length ? <div className="table-scroll" tabIndex={0}>
        <table className="department-table stacked-table" role="table">
          <thead><tr><th scope="col">部门名称</th><th scope="col">上级部门</th><th scope="col">直属成员</th>
            {(mayEdit || mayDelete) && <th scope="col">操作</th>}</tr></thead>
          <tbody>{rows.map(({ department, depth }) => {
            const count = departmentMemberCounts[department.id] ?? 0;
            return <tr key={department.id}>
              <td><span className="department-name" style={{ paddingInlineStart: `min(${Math.min(depth, 7) * 14}px, 12vw)` }}>
                {depth > 0 && <CornerDownRight size={14} aria-hidden="true" />}<b>{department.name}</b>
              </span></td>
              <td data-label="上级部门">{department.parentId ? departments.find(item => item.id === department.parentId)?.name : '—'}</td>
              <td data-label="直属成员">{count && memberPath
                ? <Link to={{ pathname: memberPath, search: '?' + new URLSearchParams({ department: department.id }) }}>{count} 人</Link>
                : `${count} 人`}</td>
              {(mayEdit || mayDelete) && <td className="department-actions stacked-actions">
                {mayEdit && <IconAction kind="edit" label="编辑" onClick={() => setEditor({ mode: 'edit', department })} />}
                {mayDelete && <IconAction kind="remove" label="删除" onClick={() => setEditor({ mode: 'delete', department })} />}
              </td>}
            </tr>;
          })}</tbody>
        </table>
      </div> : <div className="empty"><h2>暂无部门</h2>{mayCreate && <p>新增第一个部门后即可分配成员。</p>}</div>)}
      {loaded && <TablePagination label="部门" total={total} page={page} pageSize={pageSize}
        onPageChange={setPage} onPageSizeChange={setPageSize} />}
    </section>
    {activeEditor && editor && <DepartmentEditor editor={editor} close={() => setEditor(undefined)}
      saved={() => { setEditor(undefined); setNotice(editor.mode === 'delete' ? '部门已删除' : '部门已保存'); }} />}
  </>;
}

function DepartmentEditor({ editor, close, saved }: { editor: Editor; close: () => void; saved: () => void }) {
  const { account, departments, departmentMemberCounts } = useDirectory();
  const baseline = editor.mode === 'create' ? undefined : editor.department;
  const [name, setName] = useState(baseline?.name ?? '');
  const [parent, setParent] = useState(baseline?.parentId ?? '');
  const formId = useId();
  const request = useOperation();
  const deleting = editor.mode === 'delete';
  const actor = account!.user.id;
  const stale = baseline && !departments.some(item => item.id === baseline.id && item.revision === baseline.revision);
  const occupied = deleting && ((departmentMemberCounts[editor.department.id] ?? 0) > 0 ||
    departments.some(item => item.parentId === editor.department.id));
  const parents = departmentRows(departments).filter(({ department }) =>
    !baseline || !departmentLineage(departments, department.id).some(item => item.id === baseline.id));

  function submit() {
    if (stale || occupied) return;
    const fields = { name, parentId: parent || null };
    void request.run<unknown>(() => {
      if (editor.mode === 'create') return mockRequest('createDepartment', actor, fields);
      const { id, revision } = editor.department;
      return editor.mode === 'delete' ? mockRequest('removeDepartment', actor, id, revision)
        : mockRequest('updateDepartment', actor, id, revision, fields);
    }, saved);
  }

  return <Drawer title={deleting ? '删除部门' : baseline ? '编辑部门' : '新增部门'}
    subtitle={baseline ? departmentPath(departments, baseline.id) || baseline.name : '选择上级部门可以建立层级。'}
    onClose={() => { if (!request.pending) close(); }}
    footer={<>
      <Action label="取消" isDisabled={request.pending} onClick={close} />
      <Action label={deleting ? '确认删除' : '保存部门'} type="submit" form={formId} variant="primary"
        isDisabled={request.pending || stale || occupied} />
    </>}>
    <form className="editor-form" id={formId} onSubmit={event => { event.preventDefault(); submit(); }}>
      {deleting ? <p>{occupied ? '该部门仍有成员或下级，请先调整归属。' : '确认删除此部门？'}</p> : <>
        <TextInput label="部门名称" value={name} onChange={setName} isRequired hasAutoFocus
          width="100%" isDisabled={request.pending || stale} />
        <label className="form-select">上级部门<select value={parent} disabled={request.pending || stale}
          onChange={event => setParent(event.target.value)}>
          <option value="">无（一级部门）</option>
          {parents.map(({ department, path }) => <option key={department.id} value={department.id}>{path}</option>)}
        </select></label>
      </>}
      {stale && <p role="alert">部门已变更，请关闭侧栏后重新打开。</p>}
      {request.notice}
    </form>
  </Drawer>;
}
