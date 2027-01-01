import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js";

const CRAFT_DEFAULTS = {
  springEasing: "cubic-bezier(0.22, 1.2, 0.36, 1)",
  springDuration: "520ms",
} as const;

export interface CraftVars {
  springEasing?: string;
  springDuration?: string;
}

/** Inline custom properties consumed by the craft layer CSS. */
export function craftStyle(vars?: CraftVars): Record<string, string> {
  const values = { ...CRAFT_DEFAULTS, ...vars };
  return {
    "--sb-spring-easing": values.springEasing,
    "--sb-spring-duration": values.springDuration,
  };
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Reactive `prefers-reduced-motion` accessor. */
export function useReducedMotion(): Accessor<boolean> {
  const [reduced, setReduced] = createSignal(prefersReducedMotion());

  createEffect(
    () => undefined,
    () => {
      if (typeof window.matchMedia !== "function") return;
      const query = window.matchMedia("(prefers-reduced-motion: reduce)");
      const update = () => setReduced(query.matches);
      update();
      query.addEventListener("change", update);
      onCleanup(() => query.removeEventListener("change", update));
    },
  );

  return reduced;
}
