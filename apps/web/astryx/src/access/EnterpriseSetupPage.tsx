import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Action } from '../components/ui';
import { RetryNotice } from '../components/RetryNotice';
import { useDirectory } from '../data/store';
import { mockRequest } from '../mock/client';
import { canReadPage, hasPageGrant } from '../navigation';
import { pageDefinition, systemAdmin } from '../rbac/authorization';
import { enterpriseProviderName, enterpriseProviders } from './identity';
import type { EnterpriseProvider } from './identity';
import { useRequest } from './useRequest';
import './style.css';

export function EnterpriseSetupPage() {
  const { account, enterpriseMode, catalog, can, canApi } = useDirectory();
  const [selected, select] = useState<EnterpriseProvider>();
  const request = useRequest();
  if (!account || !systemAdmin(account.role)) {
    return <section className="panel empty"><h2>无权访问</h2><p>仅系统管理员可以初始化企业登录。</p></section>;
  }

  const actor = account.user.id;
  const approvalPath = catalog.rules.find(rule => {
    const page = pageDefinition(rule, catalog);
    return rule.path && !rule.hidden && page?.component === 'review'
      && hasPageGrant(rule, can, catalog) && canReadPage(page.component, page.readApi, canApi);
  })?.path;
  function save() {
    if (selected) return request.run(async () => { await mockRequest('initializeEnterpriseMode', actor, selected); });
  }

  return (
    <section className="panel enterprise-setup">
      {enterpriseMode ? <>
        <dl className="enterprise-setup-mode"><dt>当前登录平台</dt><dd>{enterpriseProviderName(enterpriseMode)}</dd></dl>
        <p>本系统已完成初始化。</p>
        <div className="actions">
          <Link className="text-button" to="/enterprise">打开企业员工登录</Link>
          {approvalPath && <Link className="text-button" to={approvalPath}>前往申请审批</Link>}
        </div>
      </> : <form onSubmit={event => {
        event.preventDefault();
        void save();
      }}>
        <fieldset className="enterprise-providers" disabled={request.busy}>
          <legend>企业平台</legend>
          {enterpriseProviders.map(provider => <label key={provider.id} className={selected === provider.id ? 'selected' : ''}>
            <input type="radio" name="enterprise-mode" checked={selected === provider.id}
              onChange={() => { select(provider.id); request.clear(); }} />
            {provider.name}
          </label>)}
        </fieldset>
        <p className="enterprise-setup-help" aria-live="polite">{selected
          && `将启用${enterpriseProviderName(selected)}作为本实例唯一的员工登录平台。 `}
          每个实例只配置一次。已有其他平台的申请可在审批页查阅。</p>
        <Action label="确认初始化" type="submit" variant="primary" isDisabled={!selected || request.busy} />
        <RetryNotice error={request.error} onRetry={() => save()} />
      </form>}
    </section>
  );
}
