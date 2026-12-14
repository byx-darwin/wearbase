import { useState } from 'react';
import { Action, Drawer, IconAction } from '../components/ui';
import { useDirectory } from '../data/store';
import { mockRequest } from '../mock/client';
import { useInitialRead, useOperation } from '../operations/request';
import { integrationResourceId, integrationResources } from '../rbac/seeds';
import { ConfigurationDrawer, ConfigurationLink, ConfigurationList, useConfigurationCreateShortcut } from './ConfigurationList';
import { defaultSmsPolicy, otpDigits, smsPolicyLimits, supportsOtp, variableNames } from './smsModel';
import type { SmsConfig, SmsConfigChange, SmsScenario, SmsScenarioFields, SmsTemplate, SmsTemplateFields } from './smsModel';

function replaceItem<T extends { id: string }>(items: T[], updated: T) {
  return items.some(item => item.id === updated.id)
    ? items.map(item => item.id === updated.id ? updated : item)
    : [...items, updated];
}

function useSmsConfig() {
  const { account, catalog, can, canApi } = useDirectory();
  const actor = account?.user.id ?? '';
  const { rule, api } = integrationResources.sms;
  const id = (code: string) => integrationResourceId(catalog, code);
  const mayWrite = can(id(rule.write)) && canApi(id(api.save));
  const mayTest = can(id(rule.test));
  const mayPreview = mayTest && canApi(id(api.readTest));
  const maySend = mayTest && canApi(id(api.writeTest));
  const mayVerify = mayTest && canApi(id(api.verify));
  const [view, setView] = useState<SmsConfig>();
  const [loadCount, setLoadCount] = useState(0);
  const request = useOperation();

  function reload() {
    void request.run(() => mockRequest('readSmsConfig', actor), config => {
      setView(config);
      setLoadCount(count => count + 1);
    });
  }

  useInitialRead(reload);

  async function save(change: SmsConfigChange, expectedRevision: number) {
    const record = await mockRequest('saveSmsConfig', actor, change, expectedRevision);
    setView(previous => {
      if (previous?.revision !== expectedRevision) return previous;
      const revision = expectedRevision + 1;
      if ('channelId' in record) return { ...previous, revision, templates: replaceItem(previous.templates, record) };
      return { ...previous, revision, scenarios: replaceItem(previous.scenarios, record) };
    });
  }

  return { actor, mayWrite, mayPreview, maySend, mayVerify,
    view, loadCount, reload, save, pending: request.pending, feedback: request.notice };
}

type SmsEditor<T> = { revision: number; record?: T };
type SaveSms = ReturnType<typeof useSmsConfig>['save'];

export function SmsTemplatesPage() {
  const { actor, mayWrite, mayPreview, view, reload, save, pending, feedback } = useSmsConfig();
  const [editor, setEditor] = useState<SmsEditor<SmsTemplate>>();
  const [preview, setPreview] = useState<SmsTemplate>();
  const [saved, setSaved] = useState(false);
  const channels = view?.channels ?? [];
  const templates = view?.templates ?? [];
  const add = mayWrite && view && channels.length ? () => setEditor({ revision: view.revision }) : undefined;
  const addId = useConfigurationCreateShortcut('smsTemplates', !!view && !pending, add);

  return <>
    <ConfigurationList section="sms" name="短信模板" loaded={!!view} pending={pending}
      columns={['模板名称', '所属短信通道', '短信签名', '云端模板 ID', '操作']}
      reload={() => { setSaved(false); reload(); }}
      feedback={<>{feedback}{saved && <p role="status">配置已保存。</p>}</>}
      add={add} addId={addId}
      empty={!templates.length && <>
        <h2>暂无短信模板</h2>
        {mayWrite && !channels.length && <p>暂无可用短信通道，请检查后端启动配置。</p>}
      </>}
      items={templates} renderRow={template => <tr key={template.id}>
        <td><b>{template.name}</b></td>
        <td data-label="短信通道">{channels.find(channel => channel.id === template.channelId)?.name ?? '短信通道不可用'}</td>
        <td data-label="短信签名">{template.signName}</td>
        <td data-label="云端模板 ID">{template.templateId}</td>
        <td className="integration-row-actions stacked-actions">
          {mayWrite && view && <IconAction kind="edit" label="编辑" isDisabled={pending}
            onClick={() => setEditor({ revision: view.revision, record: template })} />}
          <IconAction kind="view" label={mayPreview ? '预览' : '查看'} isDisabled={pending} onClick={() => setPreview(template)} />
        </td>
      </tr>} />
    {mayWrite && editor && <TemplateEditor channels={channels} editor={editor} save={save}
      close={() => setEditor(undefined)} saved={() => { setEditor(undefined); setSaved(true); }} />}
    {preview && <Drawer title={mayPreview ? '预览模板' : '短信模板详情'} subtitle={preview.name}
      onClose={() => setPreview(undefined)} footer={<Action label="关闭" onClick={() => setPreview(undefined)} />}>
      <div className="integration-form">
        <pre className="integration-output" aria-label="短信正文">{preview.templateText}</pre>
        {mayPreview && <TemplatePreview actor={actor} template={preview} />}
      </div>
    </Drawer>}
  </>;
}

export function SmsScenariosPage() {
  const { actor, mayWrite, maySend, mayVerify, view, loadCount, reload, save, pending, feedback } = useSmsConfig();
  const [editor, setEditor] = useState<SmsEditor<SmsScenario>>();
  const [saved, setSaved] = useState(false);
  const templates = view?.templates ?? [];
  const scenarios = view?.scenarios ?? [];
  const eligible = templates.filter(template => supportsOtp(template.templateText));
  const columns = ['场景名称', '验证码模板', '有效期', '重发间隔', '最多错误次数'];

  return <div className="integration-workspace">
    <ConfigurationList section="sms" name="验证码场景" loaded={!!view} pending={pending}
      columns={mayWrite ? [...columns, '操作'] : columns}
      reload={() => { setSaved(false); reload(); }}
      feedback={<>{feedback}{saved && <p role="status">配置已保存。</p>}</>}
      actions={maySend && scenarios.length > 0 && <a className="integration-jump-link" href="#sms-test">前往验证码试发</a>}
      add={mayWrite && view && eligible.length ? () => setEditor({ revision: view.revision }) : undefined}
      empty={!scenarios.length && <>
        <h2>暂无验证码场景</h2>
        {mayWrite && eligible.length > 0 && maySend && <p>新增场景后可模拟试发。</p>}
        {mayWrite && !eligible.length && (view?.channels.length ? <>
          <p>先保存一个仅使用 <code>{'{{code}}'}</code> 变量的短信模板。</p>
          <ConfigurationLink section="sms" component="smsTemplates">前往短信模板</ConfigurationLink>
        </> : <p>暂无可用短信通道，请检查后端启动配置。</p>)}
      </>}
      items={scenarios} renderRow={scenario => <tr key={scenario.id}>
        <td><b>{scenario.name}</b></td>
        <td data-label="验证码模板">{templates.find(template => template.id === scenario.templateId)?.name ?? '模板不可用'}</td>
        <td data-label="有效期">{scenario.ttlSeconds} 秒</td>
        <td data-label="重发间隔">{scenario.resendSeconds} 秒</td>
        <td data-label="最多错误次数">{scenario.maxAttempts} 次</td>
        {mayWrite && view && <td className="integration-row-actions stacked-actions">
          <IconAction kind="edit" label="编辑" isDisabled={pending}
            onClick={() => setEditor({ revision: view.revision, record: scenario })} />
        </td>}
      </tr>} />
    {view && scenarios.length > 0 && (maySend || mayVerify) && <SmsChallengeTest key={loadCount} actor={actor}
      scenarios={scenarios} maySend={maySend} mayVerify={mayVerify} />}
    {mayWrite && editor && <ScenarioEditor templates={eligible} editor={editor} save={save}
      close={() => setEditor(undefined)} saved={() => { setEditor(undefined); setSaved(true); }} />}
  </div>;
}

type EditorProps<T> = { editor: SmsEditor<T>; save: SaveSms; close: () => void; saved: () => void };
const emptyTemplate: SmsTemplateFields = { channelId: '', name: '', signName: '', templateId: '', templateText: '' };

function TemplateEditor({ channels, editor, save, close, saved }: EditorProps<SmsTemplate> & Pick<SmsConfig, 'channels'>) {
  const template = editor.record;
  const [fields, setFields] = useState<SmsTemplateFields>(template ?? emptyTemplate);
  const provider = channels.find(item => item.id === fields.channelId)?.provider;

  function edit(field: keyof SmsTemplateFields, value: string) {
    setFields(previous => ({ ...previous, [field]: value }));
  }

  return <ConfigurationDrawer title={template ? '编辑短信模板' : '新增短信模板'}
    subtitle={template?.name ?? '填写云端短信模板信息。'} submitLabel="保存模板" close={close} saved={saved}
    submit={() => save({ kind: 'template', id: template?.id, fields }, editor.revision)}>
    <label>所属短信通道<select required value={fields.channelId} onChange={event => edit('channelId', event.target.value)}>
      <option value="">选择短信通道</option>
      {channels.map(channel => <option key={channel.id} value={channel.id}>{channel.name}</option>)}
    </select></label>
    <label>模板名称<input required maxLength={128} value={fields.name} onChange={event => edit('name', event.target.value)} /></label>
    <label>短信签名<input required maxLength={128} value={fields.signName} onChange={event => edit('signName', event.target.value)} /></label>
    <label>云端模板 ID<input required maxLength={28} value={fields.templateId}
      placeholder={provider === 'TENCENT_SMS' ? '123456' : 'SMS_123456'} onChange={event => edit('templateId', event.target.value)} /></label>
    <label>短信正文<textarea required rows={3} maxLength={1000} value={fields.templateText}
      placeholder="您的验证码是 {{code}}" onChange={event => edit('templateText', event.target.value)} />
      <small>供验证码场景使用的模板只需一个 <code>{'{{code}}'}</code> 变量。</small></label>
  </ConfigurationDrawer>;
}

function TemplatePreview({ actor, template }: { actor: string; template: SmsTemplate }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [content, setContent] = useState('');
  const request = useOperation();
  const names = variableNames(template.templateText);
  const ready = names.every(name => Object.hasOwn(values, name) && values[name].trim());

  return <form className="integration-form" onSubmit={event => {
    event.preventDefault();
    if (ready) void request.run(() => mockRequest('previewSms', actor, template.id, values), result => setContent(result.content));
  }}>
    <fieldset className="integration-form" disabled={request.pending}>
      {names.map(name => <label key={name}>变量 {name}<input maxLength={160}
        value={Object.hasOwn(values, name) ? values[name] : ''} onChange={event => {
          setValues(previous => ({ ...previous, [name]: event.target.value }));
          setContent('');
          request.clear();
        }} /></label>)}
      <div className="actions"><Action label="预览短信" type="submit" size="sm" isDisabled={!ready} /></div>
    </fieldset>
    {request.notice}
    {content && <pre className="integration-output" aria-label="预览内容" role="status">{content}</pre>}
  </form>;
}

const emptyScenario: SmsScenarioFields = { name: '', templateId: '', ...defaultSmsPolicy };

function ScenarioEditor({ templates, editor, save, close, saved }: EditorProps<SmsScenario> & Pick<SmsConfig, 'templates'>) {
  const scenario = editor.record;
  const [fields, setFields] = useState<SmsScenarioFields>(scenario ?? emptyScenario);
  const { minTtlSeconds, maxTtlSeconds, minResendSeconds, maxAttempts } = smsPolicyLimits;

  function edit<K extends keyof SmsScenarioFields>(field: K, value: SmsScenarioFields[K]) {
    setFields(previous => ({ ...previous, [field]: value }));
  }

  return <ConfigurationDrawer title={scenario ? '编辑验证码场景' : '新增验证码场景'}
    subtitle={scenario?.name ?? '选择短信模板并设置发送和校验规则。'} submitLabel="保存场景" close={close} saved={saved}
    submit={() => save({ kind: 'scenario', id: scenario?.id, fields }, editor.revision)}>
    <label>场景名称<input required maxLength={128} value={fields.name} onChange={event => edit('name', event.target.value)} /></label>
    <label>验证码模板<select required value={fields.templateId} onChange={event => edit('templateId', event.target.value)}>
      <option value="">选择验证码模板</option>
      {templates.map(template => <option key={template.id} value={template.id}>{template.name}</option>)}
    </select></label>
    <label>有效期（秒）<input required type="number" value={fields.ttlSeconds || ''} min={minTtlSeconds} max={maxTtlSeconds}
      onChange={event => edit('ttlSeconds', event.target.valueAsNumber)} /></label>
    <label>重发间隔（秒）<input required type="number" value={fields.resendSeconds || ''} min={minResendSeconds} max={fields.ttlSeconds || undefined}
      onChange={event => edit('resendSeconds', event.target.valueAsNumber)} /></label>
    <label>最多错误次数<input required type="number" value={fields.maxAttempts || ''} min={1} max={maxAttempts}
      onChange={event => edit('maxAttempts', event.target.valueAsNumber)} /></label>
  </ConfigurationDrawer>;
}

type SendResult = { challengeId: string; demoCode: string; expiresAt: number; resendAt: number };

function SmsChallengeTest({ actor, scenarios, maySend, mayVerify }: {
  actor: string; scenarios: SmsScenario[]; maySend: boolean; mayVerify: boolean;
}) {
  const [scenarioId, setScenarioId] = useState('');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [issued, setIssued] = useState<SendResult>();
  const [verified, setVerified] = useState(false);
  const request = useOperation();
  const scenario = scenarios.find(item => item.id === scenarioId) ?? scenarios[0];
  if (!scenario) return null;

  function reset() {
    request.clear();
    setIssued(undefined);
    setCode('');
    setVerified(false);
  }

  function send() {
    setVerified(false);
    void request.run(() => mockRequest('testSms', actor, scenario.id, phone), result => {
      setIssued(result);
      setCode('');
    });
  }

  function verify() {
    if (!issued) return;
    void request.run(() => mockRequest('verifySmsCode', actor, scenario.id, phone, issued.challengeId, code), () => {
      setVerified(true);
      setIssued(undefined);
      setCode('');
    });
  }

  return <section className="panel integration-sandbox" aria-label="验证码试发与校验">
    <h2 id="sms-test" tabIndex={-1}>验证码试发与校验</h2>
    <p className="integration-hint">模拟试发会在页面显示演示验证码。</p>
    <div className="integration-test-grid">
      <fieldset className="integration-form" disabled={request.pending}>
        <label>选择验证码场景<select value={scenario.id} onChange={event => { reset(); setScenarioId(event.target.value); }}>
          {scenarios.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <label>接收手机号<input type="tel" autoComplete="off" placeholder="13800138000" maxLength={16}
          value={phone} onChange={event => { reset(); setPhone(event.target.value); }} /></label>
        {maySend && <div className="actions">
          <Action label={issued ? '模拟重发' : '模拟试发'} size="sm" variant="primary" isDisabled={!phone.trim()} onClick={send} />
        </div>}
      </fieldset>
      {(issued || verified) && <div className="integration-result">
        {issued && <p role="status" className="integration-code">演示验证码 <strong>{issued.demoCode}</strong></p>}
        {mayVerify && issued && <form onSubmit={event => { event.preventDefault(); verify(); }}>
          <fieldset className="integration-form" disabled={request.pending}>
            <label>手机验证码<input required inputMode="numeric" autoComplete="one-time-code" maxLength={otpDigits}
              pattern={`[0-9]{${otpDigits}}`} value={code} onChange={event => { request.clear(); setCode(event.target.value); }} /></label>
            <div className="actions"><Action type="submit" label="校验验证码" size="sm" variant="primary" /></div>
          </fieldset>
        </form>}
        {verified && <p role="status">验证码校验成功。</p>}
      </div>}
    </div>
    {request.notice}
  </section>;
}
