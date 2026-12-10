import { useEffect, useState } from "react";
import QRCode from "qrcode";

export function QrCode({ value, alt }: { value: string; alt: string }) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(value, { margin: 1, width: 200, errorCorrectionLevel: "M" })
      .then((url) => {
        if (!cancelled) {
          setDataUrl(url);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [value]);

  if (failed) {
    return (
      <div className="state" style={{ padding: 24 }}>
        <p>二维码加载失败，请使用下方手动密钥完成绑定。</p>
      </div>
    );
  }
  if (!dataUrl) {
    return <div className="skeleton" style={{ width: 200, height: 200 }} aria-hidden="true" />;
  }
  return <img src={dataUrl} alt={alt} width={200} height={200} style={{ borderRadius: 8 }} />;
}
