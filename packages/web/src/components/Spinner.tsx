export default function Spinner(props: { class?: string }) {
  return (
    <span
      role="status"
      aria-label="Loading"
      class={`inline-block animate-spin rounded-full border-2 border-outline-variant border-t-on-surface ${props.class ?? "h-5 w-5"}`}
    />
  );
}
