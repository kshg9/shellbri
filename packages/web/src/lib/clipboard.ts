import { createSignal, onCleanup } from "solid-js";

/** Copies text and tracks which key was last copied, resetting after a short delay. */
export function useCopyFeedback<T extends string | boolean>(delay = 1600) {
  const [copied, setCopied] = createSignal<T | null>(null);
  let timer: number | undefined;

  onCleanup(() => window.clearTimeout(timer));

  const copy = async (text: string, key: T): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(() => key);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        setCopied((current) => (current === key ? null : current));
      }, delay);
      return true;
    } catch {
      // Clipboard may be unavailable on insecure origins.
      return false;
    }
  };

  return { copied, copy };
}
