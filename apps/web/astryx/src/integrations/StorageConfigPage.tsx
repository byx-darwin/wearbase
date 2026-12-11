import { useState } from 'react';
import type { ReactNode } from 'react';
import { IconAction } from '../components/ui';
import { useDirectory } from '../data/store';
import { mockRequest } from '../mock/client';
import { useInitialRead, useOperation } from '../operations/request';
import { integrationResourceId, integrationResources } from '../rbac/seeds';
import { ConfigurationDrawer, ConfigurationLink, ConfigurationList, useConfigurationCreateShortcut } from './ConfigurationList';
import { maxLocationPrefixLength } from './storageModel';
import type { StorageChange, StorageConfigView } from './storageModel';

export function StorageBucketsPage() {
  return <StorageConfigPage section="buckets" />;
}

export function StorageLocationsPage() {
  return <StorageConfigPage section="locations" />;
}

function StorageConfigPage({ section }: { section: 'buckets' | 'locations' }) {
  const { account, catalog, can, canApi } = useDirectory();
  const actor = account!.user.id;
  const resource = integrationResources.storage;
  const id = (code: string) => integrationResourceId(catalog, code);
  const mayWrite = can(id(resource.rule.write)) && canApi(id(resource.api.save));
  const [view, setView] = useState<StorageConfigView>();
  const request = useOperation();
  const reload = () => { void request.run(() => mockRequest('readStorageConfig', actor), setView); };
  useInitialRead(reload);

  async function commit(revision: number, change: StorageChange) {
    const result = await mockRequest('saveStorageConfig', actor, revision, change);
    setView(result);
  }

  const props = { view, mayWrite, pending: request.pending, reload, feedback: request.notice, commit };
  return section === 'buckets' ? <BucketSettings {...props} /> : <LocationSettings {...props} />;
}

interface SectionProps {
  view?: StorageConfigView;
  mayWrite: boolean;
  pending: boolean;
  reload: () => void;
  feedback: ReactNode;
  commit: (revision: number, change: StorageChange) => Promise<void>;
}

interface RecordItem<T> { id: string; name: string; fields: T; cells: ReactNode[] }

type StorageEdit<T> =
  | { mode: 'create' | 'edit'; revision: number; item?: RecordItem<T>; draft: T }
  | { mode: 'delete'; revision: number; item: RecordItem<T> };

interface StorageListProps<T> extends SectionProps {
  noun: string;
  columns: string[];
  items: RecordItem<T>[];
  initial?: T;
  addHint: ReactNode;
  createShortcut?: 'storageBuckets';
  fields: (draft: T, edit: (value: T) => void, currentId?: string) => ReactNode;
  save: (draft: T, id?: string) => StorageChange;
  remove: (id: string) => StorageChange;
}

function StorageList<T>({ noun, columns, items, initial, addHint, createShortcut, fields, save, remove, view, mayWrite, pending, reload, feedback, commit }: StorageListProps<T>) {
  const [editor, setEditor] = useState<StorageEdit<T>>();
  const [notice, setNotice] = useState('');
  const deleting = editor?.mode === 'delete';
  const close = () => setEditor(undefined);
  const add = mayWrite && view && initial !== undefined
    ? () => setEditor({ mode: 'create', revision: view.revision, draft: initial }) : undefined;
  const addId = useConfigurationCreateShortcut(createShortcut, !!view && !pending, add);

  return <>
    <ConfigurationList section="storage" name={noun} loaded={!!view} pending={pending}
      columns={mayWrite ? [...columns, '操作'] : columns}
      reload={() => { setNotice(''); reload(); }}
      feedback={<>{feedback}{notice && <p role="status">{notice}</p>}</>}
      add={add} addId={addId}
      empty={!items.length && <>
        <h2>暂无{noun}</h2>
        {mayWrite && !initial && addHint}
      </>}
      items={items} renderRow={item => <tr key={item.id}>
        <td><b>{item.name}</b></td>
        {item.cells.map((cell, index) => <td key={columns[index + 1]} data-label={columns[index + 1]}>{cell}</td>)}
        {mayWrite && view && <td className="integration-row-actions stacked-actions">
          <IconAction kind="edit" label="编辑" isDisabled={pending}
            onClick={() => setEditor({ mode: 'edit', revision: view.revision, item, draft: item.fields })} />
          <IconAction kind="remove" label="删除" isDisabled={pending}
            onClick={() => setEditor({ mode: 'delete', revision: view.revision, item })} />
        </td>}
      </tr>} />
    {mayWrite && editor && <ConfigurationDrawer title={`${deleting ? '删除' : editor.mode === 'create' ? '新增' : '编辑'}${noun}`}
      subtitle={editor.item?.name ?? `填写${noun}信息。`}
      submitLabel={deleting ? '确认删除' : `保存${noun}`} close={close}
      submit={() => commit(editor.revision, editor.mode === 'delete' ? remove(editor.item.id) : save(editor.draft, editor.item?.id))}
      saved={() => { close(); setNotice(deleting ? '配置已删除。' : '配置已保存。'); }}>
      {editor.mode === 'delete' ? <p>确认删除这条配置？</p>
        : fields(editor.draft, draft => setEditor({ ...editor, draft }), editor.item?.id)}
    </ConfigurationDrawer>}
  </>;
}

function BucketSettings({ view, ...access }: SectionProps) {
  const providers = view?.providers ?? [];
  const initialProvider = providers[0];
  return <StorageList {...access} view={view} noun="存储桶" columns={['实际桶名', '桶所属供应商', '桶地域']}
    createShortcut="storageBuckets" addHint={<p>暂无可用供应商，请检查后端启动配置。</p>}
    items={(view?.buckets ?? []).map(({ id, ...fields }) => ({
      id, name: fields.name, fields,
      cells: [providers.find(item => item.provider === fields.provider)?.name ?? fields.provider, fields.region],
    }))}
    initial={initialProvider && { provider: initialProvider.provider, name: '', region: initialProvider.defaultRegion }}
    fields={(draft, edit, currentId) => <>
      <label>桶所属供应商<select required value={draft.provider} onChange={event => {
        const vendor = providers.find(item => item.provider === event.target.value);
        if (vendor) edit({ ...draft, provider: vendor.provider, region: currentId ? draft.region : vendor.defaultRegion });
      }}>
        {providers.map(({ provider, name }) => <option key={provider} value={provider}>{name}</option>)}
      </select></label>
      <label>实际桶名<input required maxLength={64} value={draft.name} onChange={event => edit({ ...draft, name: event.target.value })} /></label>
      <label>桶地域<input required maxLength={32} value={draft.region} onChange={event => edit({ ...draft, region: event.target.value })} /></label>
    </>}
    save={(draft, id) => ({ kind: 'bucket', ...draft, id })}
    remove={id => ({ kind: 'deleteBucket', id })} />;
}

function LocationSettings({ view, ...access }: SectionProps) {
  const buckets = view?.buckets ?? [];
  const initialBucket = buckets[0];
  return <StorageList {...access} view={view} noun="存储位置" columns={['位置名称', '目标存储桶', '对象前缀']}
    addHint={view?.providers.length ? <><p>先新增存储桶，再添加存储位置。</p>
      <ConfigurationLink section="storage" component="storageBuckets">前往存储桶</ConfigurationLink></>
      : <p>暂无可用供应商，请检查后端启动配置。</p>}
    items={(view?.locations ?? []).map(({ id, name, bucketId, prefix }) => {
      const bucket = buckets.find(item => item.id === bucketId);
      return { id, name, fields: { name, bucketId, prefix: prefix ?? '' },
        cells: [bucket ? `${bucket.name} · ${bucket.provider}` : '存储桶不可用', prefix || '桶根路径'] };
    })}
    initial={initialBucket && { name: '', bucketId: initialBucket.id, prefix: '' }}
    fields={(draft, edit) => <>
      <label>位置名称<input required maxLength={100} value={draft.name} onChange={event => edit({ ...draft, name: event.target.value })} /></label>
      <label>目标存储桶<select required value={draft.bucketId} onChange={event => edit({ ...draft, bucketId: event.target.value })}>
        {!buckets.some(bucket => bucket.id === draft.bucketId) && <option value={draft.bucketId} disabled>请选择有效的存储桶</option>}
        {buckets.map(bucket => <option key={bucket.id} value={bucket.id}>{bucket.name} · {bucket.provider}</option>)}
      </select></label>
      <label>对象前缀（可选）<input maxLength={maxLocationPrefixLength + 1} value={draft.prefix} placeholder="留空使用桶根路径"
        onChange={event => edit({ ...draft, prefix: event.target.value })} /></label>
    </>}
    save={(draft, id) => ({ kind: 'location', ...draft, id })}
    remove={id => ({ kind: 'deleteLocation', id })} />;
}
