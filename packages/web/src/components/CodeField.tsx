import { useCopyFeedback } from "../lib/clipboard";
import { Button } from "./Button";
import Icon from "./Icon";

export default function CodeField(props: { value: string; label: string }) {
  const { copied, copy } = useCopyFeedback<boolean>();

  return (
    <div class="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center">
      <input
        type="text"
        readOnly
        value={props.value}
        aria-label={props.label}
        class="h-10 min-w-0 flex-1 rounded-[6px] border border-border bg-surface-recessed px-4 font-mono text-mono-md text-ink-primary tabular-nums transition-colors duration-[120ms] ease-out focus:border-ink-secondary focus:outline-none"
        onFocus={(event) => event.currentTarget.select()}
      />
      <Button
        variant="primary"
        size="md"
        class="w-full shrink-0 sm:w-[6.5rem]"
        onClick={() => void copy(props.value, true)}
      >
        <Icon name={copied() ? "check" : "copy"} class="h-4 w-4 text-ink-secondary" />
        {copied() ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}
