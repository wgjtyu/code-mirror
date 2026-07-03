import { projectName } from "../utils/status";
import type { ServeAttention } from "../types";

export type AttentionPanelProps = {
  items: ServeAttention[];
};

export function AttentionPanel({ items }: AttentionPanelProps) {
  if (items.length === 0) {
    return (
      <section className="attention-panel calm">
        <div>
          <span className="attention-kicker">No attention needed</span>
          <strong>Runtime signals look healthy.</strong>
        </div>
        <p>Busy sessions, event freshness, and serve process state will surface here when something drifts.</p>
      </section>
    );
  }

  return (
    <section className="attention-panel active">
      <div className="attention-headline">
        <span className="attention-kicker">Needs attention</span>
        <strong>{items.length} runtime {items.length === 1 ? "signal" : "signals"}</strong>
      </div>
      <div className="attention-list">
        {items.map((item) => (
          <div className={`attention-item ${item.tone}`} key={`${item.projectPath}:${item.reason}`}>
            <span>{projectName(item.projectPath)}</span>
            <p>{item.message}</p>
          </div>
        ))}
      </div>
    </section>
  );
}
