import type { ReactNode } from 'react';
import { NavLink } from 'react-router-dom';
import { PanelActions } from '../components/ui';
import { useDirectory } from '../data/store';
import { integrationTabs } from '../navigation';

export function IntegrationTabs({ section, children }: { section: 'storage' | 'sms'; children: ReactNode }) {
  const { catalog, can, canApi } = useDirectory();
  const tabs = integrationTabs(catalog, section, can, canApi);
  const title = section === 'storage' ? '存储配置' : '短信配置';

  return <div className="panel-toolbar integration-toolbar" role="group" aria-label={title + '工具栏'}>
    {tabs.length > 0 && <nav className="tab-row integration-tabs" aria-label={title + '切换'}>
      {tabs.map(tab => <NavLink key={tab.id} to={tab.path!} end className="tab">{tab.title}</NavLink>)}
    </nav>}
    <PanelActions>{children}</PanelActions>
  </div>;
}
