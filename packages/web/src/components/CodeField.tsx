import { createSignal } from "solid-js";
import { Button } from "./Button";
import Icon from "./Icon";

export default function CodeField(props: { value: string; label: string }) {
  const [copied, setCopied] = createSignal(false);
  let timer: number | undefined;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.value);
      setCopied(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard may be unavailable on insecure origins.
    }
  };

  return (
    <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
      <input
        type="text"
        readOnly
        value={props.value}
        aria-label={props.label}
        class="min-w-0 flex-1 rounded border border-outline-variant bg-surface-lowest px-4 py-2 font-mono text-sm leading-6 text-on-surface focus:border-outline focus:outline-none"
        onFocus={(event) => event.currentTarget.select()}
      />
      <Button variant="secondary" size="md" class="shrink-0" onClick={() => void copy()}>
        <Icon name={copied() ? "check" : "copy"} />
        {copied() ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}
