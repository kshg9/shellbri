import type { JSX } from "@solidjs/web";
import { createEffect, omit, onCleanup } from "solid-js";
import {
  createRollingNumber,
  formatValue,
  type RollingNumberController,
  type RollingNumberOptions,
} from "@kitlangton/rolling-number";

const OPTION_KEYS = [
  "value",
  "animated",
  "duration",
  "flipDuration",
  "motionBlur",
  "direction",
  "pauseOffscreen",
  "stagger",
  "mode",
  "locales",
  "format",
] as const;

type RollingNumberProps = RollingNumberOptions &
  Omit<JSX.HTMLAttributes<HTMLSpanElement>, "children" | "ref">;

/** Solid 2 wrapper around the framework-agnostic rolling-number controller. */
export function RollingNumber(props: RollingNumberProps) {
  let root!: HTMLSpanElement;
  let mount!: HTMLSpanElement;
  let controller: RollingNumberController | undefined;

  const rest = omit(props, ...OPTION_KEYS, "class");

  createEffect(
    () => ({
      value: props.value,
      animated: props.animated,
      duration: props.duration,
      flipDuration: props.flipDuration,
      motionBlur: props.motionBlur,
      direction: props.direction,
      pauseOffscreen: props.pauseOffscreen,
      stagger: props.stagger,
      mode: props.mode,
      locales: props.locales,
      format: props.format,
    }),
    (opts) => {
      if (!controller) {
        controller = createRollingNumber(mount, opts);
        root.dataset.rnHydrated = "";
      } else {
        controller.update(opts);
      }
    },
  );

  onCleanup(() => {
    controller?.destroy();
    controller = undefined;
    delete root.dataset.rnHydrated;
  });

  return (
    <span {...rest} ref={root} class={["rn-solid", props.class]}>
      <span class="rn-semantic">
        {formatValue(props.value, { locales: props.locales, format: props.format })}
      </span>
      <span ref={mount} class="rn-mount" aria-hidden="true" />
    </span>
  );
}
