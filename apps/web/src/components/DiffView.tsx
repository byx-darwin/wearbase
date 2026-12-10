import type { ConfirmationDiff } from "../api/errors";

function diffArrays(before: unknown[], after: unknown[]): { removed: string[]; added: string[] } {
  const beforeSet = new Set(before.map((value) => JSON.stringify(value)));
  const afterSet = new Set(after.map((value) => JSON.stringify(value)));
  const removed = [...beforeSet].filter((value) => !afterSet.has(value));
  const added = [...afterSet].filter((value) => !beforeSet.has(value));
  return { removed, added };
}

/** 展示二次确认的变更差异（新增/移除项），对象与数组按可读形式呈现。 */
export function DiffView({ diff }: { diff: ConfirmationDiff }) {
  const keys = new Set([...Object.keys(diff.before), ...Object.keys(diff.after)]);

  return (
    <div className="diff-block">
      <div className="card-row__label">变更对象</div>
      <div className="card-row__value mono" style={{ marginBottom: 8 }}>
        {diff.target}
      </div>

      {[...keys].map((key) => {
        const beforeValue = diff.before[key];
        const afterValue = diff.after[key];
        if (Array.isArray(beforeValue) && Array.isArray(afterValue)) {
          const { removed, added } = diffArrays(beforeValue, afterValue);
          return (
            <div key={key}>
              <div className="card-row__label">{key}</div>
              {removed.map((value) => (
                <div key={`-${value}`} className="diff-line diff-line--remove">
                  <span aria-hidden="true">−</span>
                  <span className="mono">{value}</span>
                </div>
              ))}
              {added.map((value) => (
                <div key={`+${value}`} className="diff-line diff-line--add">
                  <span aria-hidden="true">+</span>
                  <span className="mono">{value}</span>
                </div>
              ))}
              {removed.length === 0 && added.length === 0 ? (
                <div className="diff-line">
                  <span className="mono">无变化</span>
                </div>
              ) : null}
            </div>
          );
        }
        return (
          <div key={key}>
            <div className="card-row__label">{key}</div>
            <div className="diff-line">
              <span className="mono">{JSON.stringify(beforeValue)}</span>
              <span aria-hidden="true">→</span>
              <span className="mono">{JSON.stringify(afterValue)}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
