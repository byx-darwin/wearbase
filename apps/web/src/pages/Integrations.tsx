import { Fragment, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import {
  integrationApi, isNotificationProvider, type IntegrationSection, type NotificationProvider, type StorageProvider,
} from "../api/integrations";
import { useSessionQueryKey } from "../auth/queryKeys";
import { useSession } from "../auth/session";
import { EmptyState } from "../components/EmptyState";
import { ListState } from "../components/ListState";
import { RateLimitAlert } from "../components/RateLimitNotice";
import { ForbiddenPage } from "./errors/ForbiddenPage";
import { ConfigurationPanel } from "./integrations/ConfigurationList";
import { NotificationTest } from "./integrations/NotificationTest";
import { ProviderConfig } from "./integrations/ProviderConfig";
import { providerNames, ResultLookup } from "./integrations/ResultLookup";
import { SmsScenes } from "./integrations/SmsScenes";
import { StorageCatalog } from "./integrations/StorageCatalog";
import { StorageTest } from "./integrations/StorageTest";
import "./integrations/operations.css";

type Tab = { id: string; label: string };

export function Integrations({ section }: { section: IntegrationSection }) {
  const { session } = useSession();
  const [params] = useSearchParams();
  const [storage, setStorage] = useState<StorageProvider>();
  const [notification, setNotification] = useState<NotificationProvider>();
  const [recordId, setRecordId] = useState("");
  const permits = (permission: string) => session?.permissions.includes(permission) ?? false;
  const canConfigure = permits(`${section}:configure`);
  const canTest = permits(`${section}:test`);
  const canRead = permits(`${section}:read`);
  const canManage = section === "notification" && permits("notification:template");
  const isStorage = section === "storage";
  const title = isStorage ? "存储配置" : "短信配置";
  const tabs: Tab[] = [];

  if (isStorage) {
    if (canRead && !canConfigure) tabs.push({ id: "results", label: "结果查询" });
    if (canRead || canConfigure) tabs.push({ id: "buckets", label: "存储桶" }, { id: "locations", label: "存储位置" });
    if (canConfigure) tabs.push({ id: "provider", label: "连接凭据" });
  } else {
    if (canManage || canTest) tabs.push({ id: "templates", label: "短信模板" }, { id: "scenarios", label: "验证码场景" });
    if (canConfigure) tabs.push({ id: "channels", label: "通道配置" });
  }
  if (canRead && (!isStorage || canConfigure)) tabs.push({ id: "results", label: "结果查询" });

  const wanted = params.get("tab");
  const diagnostics = isStorage && canTest && (wanted === "test" || tabs.length === 0);
  const active = diagnostics ? "test" : (tabs.find(({ id }) => id === wanted) ?? tabs[0])?.id;
  const showConfig = active === "provider" || active === "channels";
  const showTemplates = active === "templates";
  const needsProviders = showConfig || showTemplates || diagnostics;
  const providersKey = useSessionQueryKey(["integration-providers", section]);
  const providers = useQuery({
    queryKey: providersKey,
    queryFn: () => integrationApi.listProviders(section),
    enabled: needsProviders,
    retry: false,
  });
  const programs = providers.data?.providers ?? [];
  const savedProvider = isStorage ? storage : notification;
  const provider = programs.find((entry) => entry === savedProvider) ?? programs[0];
  if (!active) return <ForbiddenPage />;

  const navigation = tabs.length > 0 ? (
    <nav className="wearbase-config-tabs" aria-label={`${title}切换`}>
      {tabs.map(({ id, label }) => (
        <Link key={id} to={{ search: `?tab=${id}` }} aria-current={id === active ? "page" : undefined}>{label}</Link>
      ))}
    </nav>
  ) : null;
  const providerControl = provider ? (
    <select id="integration-provider" className="select" aria-label={isStorage ? "存储提供方" : "通知渠道"}
      value={provider} onChange={(event) => {
        const value = event.target.value;
        if (value === "OSS" || value === "COS") setStorage(value);
        if (isNotificationProvider(value)) setNotification(value);
      }}>
      {programs.map((entry) => <option key={entry} value={entry}>{providerNames[entry]}</option>)}
    </select>
  ) : null;
  const results = canRead ? <ResultLookup section={section} recordId={recordId} onRecordId={setRecordId} /> : null;

  function content() {
    if (active === "buckets" || active === "locations") {
      return <StorageCatalog key={active} kind={active} canWrite={canConfigure} tabs={navigation} />;
    }
    if (active === "scenarios") return <SmsScenes canWrite={canManage} tabs={navigation} />;
    if (showTemplates && isNotificationProvider(provider) && !providers.error) {
      return <NotificationTest key={provider} provider={provider} canManage={canManage} canSend={canTest}
        tabs={navigation} providerControl={providerControl} resultLookup={results}
        onRecord={canRead ? setRecordId : undefined} />;
    }
    return (
      <ConfigurationPanel label={title} tabs={navigation} actions={needsProviders ? providerControl : undefined}>
        <div className="wearbase-config-body">
          {needsProviders ? (
            <ListState loading={providers.isLoading} error={providers.error} onRetry={() => { void providers.refetch(); }}>
              {provider ? (
                <Fragment key={provider}>
                  {showConfig ? <ProviderConfig provider={provider} /> : null}
                  {diagnostics && (provider === "OSS" || provider === "COS") ? (
                    <StorageTest provider={provider} onRecord={canRead ? setRecordId : undefined} />
                  ) : null}
                </Fragment>
              ) : <EmptyState title="当前服务未返回可用提供方" />}
            </ListState>
          ) : null}
          {active === "results" || diagnostics ? results : null}
        </div>
      </ConfigurationPanel>
    );
  }

  return (
    <div className="wearbase-config-page">
      <h1 className="sr-only" tabIndex={-1}>{title}</h1>
      <RateLimitAlert />
      {content()}
    </div>
  );
}
