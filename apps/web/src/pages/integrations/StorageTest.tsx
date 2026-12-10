import { useState } from "react";
import { integrationApi, type StorageProvider } from "../../api/integrations";
import { useRateLimit } from "../../auth/ratelimit";
import { Button } from "../../components/Button";
import { Field } from "../../components/Field";
import type { TestObjectResponse } from "../../generated";
import { IntegrationError, ResultSummary } from "./ResultLookup";

const maxObjectBytes = 64 * 1024;

function decodeContent(content: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(content), (character) => character.charCodeAt(0)));
  } catch {
    return `Base64\n${content}`;
  }
}

export function StorageTest({ provider, onRecord }: { provider: StorageProvider; onRecord?: (id: string) => void }) {
  const { blocked } = useRateLimit();
  const [objectKey, setKey] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [response, setResponse] = useState<TestObjectResponse | null>(null);
  const bytes = new TextEncoder().encode(text);
  const validBody = bytes.length > 0 && bytes.length <= maxObjectBytes;

  async function run(write: boolean) {
    if (busy || blocked || !objectKey.trim() || (write && !validBody)) return;
    setBusy(true);
    setError(null);
    setResponse(null);
    try {
      const input = { provider, objectKey: objectKey.trim() };
      const reply = write
        ? await integrationApi.putObject({ ...input, content: btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")) })
        : await integrationApi.getObject(input);
      setResponse(reply);
      onRecord?.(reply.result.recordId);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" aria-label="对象读写">
      <div className="card__body">
        <h2>测试对象读写</h2>
        <Field label="对象键" htmlFor="integration-object-key" hint="以测试空间为起点的相对键，例如 probe.txt。" required>
          <input id="integration-object-key" className="input" maxLength={255} disabled={busy}
            value={objectKey} onChange={(event) => setKey(event.target.value)} />
        </Field>
        <Field label="测试内容" htmlFor="integration-object-content" hint={`${bytes.length} / ${maxObjectBytes} 字节`}>
          <textarea id="integration-object-content" className="textarea" rows={4} onChange={(event) => setText(event.target.value)}
            value={text} maxLength={maxObjectBytes} disabled={busy} />
        </Field>
        <div className="page-actions">
          <Button disabled={busy || blocked || !objectKey.trim() || !validBody} onClick={() => void run(true)}>写入对象</Button>
          <Button variant="secondary" disabled={busy || blocked || !objectKey.trim()} onClick={() => void run(false)}>读回对象</Button>
        </div>
        <IntegrationError error={error} onRecord={onRecord} />
        {response ? <ResultSummary result={response.result} /> : null}
        {response?.content !== undefined ? <pre className="integration-payload" aria-label="读回内容">{decodeContent(response.content)}</pre> : null}
      </div>
    </section>
  );
}
