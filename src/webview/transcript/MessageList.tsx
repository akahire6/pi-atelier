// PLACEHOLDER (lane 4). Lane 5 replaces this file; keep the export name. See src/webview/README.md, "Placeholders".
// Region: the scrolling transcript. Owns its scroll container, paging, follow / jump to latest and the scroll anchor.
import { useSnapshot } from "../platform";

export function MessageList() {
  const rows = useSnapshot((s) => s.rows);
  return (
    <div data-placeholder="transcript" style={{ flex: 1, overflow: "auto", padding: "8px 12px", opacity: 0.7 }}>
      {rows.map((row) => (
        <div key={row.id} className="pia-mono">{`${row.kind} · ${row.id}`}</div>
      ))}
    </div>
  );
}
