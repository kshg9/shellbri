export default function StatusPill(props: { online: boolean }) {
  return (
    <span
      role="status"
      class={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[13px] leading-5 font-medium tracking-[0.4px] ${
        props.online
          ? "border-success/30 bg-success-container text-on-success-container"
          : "border-outline-variant bg-surface-container text-outline"
      }`}
    >
      <span
        class={`h-1.5 w-1.5 rounded-full ${props.online ? "bg-success" : "bg-outline"}`}
        aria-hidden="true"
      />
      {props.online ? "online" : "offline"}
    </span>
  );
}
