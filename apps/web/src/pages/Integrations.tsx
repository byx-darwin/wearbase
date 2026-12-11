import { Fragment, useState } from "react";
import {
  isNotificationProvider, notificationProviders, type IntegrationSection, type NotificationProvider, type StorageProvider,
} from "../api/integrations";
import { useSession } from "../auth/session";
import { Field } from "../components/Field";
import { PageHeader } from "../components/PageHeader";
import { RateLimitAlert } from "../components/RateLimitNotice";
import { ForbiddenPage } from "./errors/ForbiddenPage";
import { NotificationTest } from "./integrations/NotificationTest";
import { ProviderConfig } from "./integrations/ProviderConfig";
import { providerNames, ResultLookup } from "./integrations/ResultLookup";
import { StorageTest } from "./integrations/StorageTest";

export function Integrations({ section }: { section: IntegrationSection }) {
  const { session } = useSession();
  const [storage, setStorage] = useState<StorageProvider>("OSS");
  const [notification, setNotification] = useState<NotificationProvider>(notificationProviders[0]);
  const [recordId, setRecordId] = useState("");
  const permits = (permission: string) => session?.permissions.includes(permission) ?? false;
  const canConfigure = permits(`${section}:configure`);
  const canTest = permits(`${section}:test`);
  const canRead = permits(`${section}:read`);
  const canManage = section === "notification" && permits("notification:template");
  const isStorage = section === "storage";
  const provider = isStorage ? storage : notification;
  const canOperate = canConfigure || canTest || canManage;
  const programs = isStorage ? (["OSS", "COS"] as const) : notificationProviders;
  const title = isStorage ? "对象存储" : "通知渠道";

  if (!canOperate && !canRead) return <ForbiddenPage />;

  return (
    <div className="integrations-page">
      <PageHeader title={title} />
      <RateLimitAlert />
      {canOperate ? (
        <>
          <Field label={isStorage ? "存储提供方" : "通知渠道"} htmlFor="integration-provider">
            <select id="integration-provider" className="select" value={provider} onChange={(event) => {
              const value = event.target.value;
              if (value === "OSS" || value === "COS") setStorage(value);
              if (isNotificationProvider(value)) setNotification(value);
            }}>
              {programs.map((entry) => <option key={entry} value={entry}>{providerNames[entry]}</option>)}
            </select>
          </Field>
          <Fragment key={provider}>
            {canConfigure ? <ProviderConfig provider={provider} /> : null}
            {isStorage && canTest ? <StorageTest provider={storage} onRecord={canRead ? setRecordId : undefined} /> : null}
            {!isStorage && (canTest || canManage) ?
              <NotificationTest provider={notification} canManage={canManage} canSend={canTest}
                onRecord={canRead ? setRecordId : undefined} /> : null}
          </Fragment>
        </>
      ) : null}
      {canRead ? <ResultLookup section={section} recordId={recordId} onRecordId={setRecordId} /> : null}
    </div>
  );
}
