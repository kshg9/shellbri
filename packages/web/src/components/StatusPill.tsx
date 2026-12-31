export default function StatusPill(props: { online: boolean }) {
  return (
    <span
      role="status"
      class={`inline-flex items-center gap-1.5 rounded-sm border border-border bg-surface-card px-2 py-0.5 font-mono text-mono-xs ${
        props.online ? "text-ink-primary" : "text-ink-secondary"
      }`}
    >
      <span
        class={`h-1.5 w-1.5 rounded-full ${props.online ? "bg-status-online" : "bg-ink-dim"}`}
        aria-hidden="true"
      />
      {props.online ? "online" : "offline"}
    </span>
  );
}
