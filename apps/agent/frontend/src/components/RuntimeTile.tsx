export type RuntimeTileProps = {
  tone: "busy" | "running" | "error" | "unknown";
  label: string;
  value: number;
};

export function RuntimeTile(props: RuntimeTileProps) {
  return (
    <div className={`runtime-tile ${props.tone}`}>
      <span>{props.label}</span>
      <strong>{props.value}</strong>
    </div>
  );
}
