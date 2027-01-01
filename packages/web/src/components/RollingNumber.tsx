import { createEffect, onCleanup } from "solid-js";
import {
  createRollingNumber,
  formatValue,
  type RollingNumberController,
  type RollingNumberOptions,
} from "@kitlangton/rolling-number";

export function RollingNumber(props: RollingNumberOptions & { class?: string }) {
  let root!: HTMLSpanElement;
  let mount!: HTMLSpanElement;
  let controller: RollingNumberController | undefined;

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
    delete root.dataset.rnHydrated;
  });

  return (
    <span ref={root} class={["rn-solid", props.class]}>
      <span class="rn-semantic">{formatValue(props.value, props)}</span>
      <span ref={mount} class="rn-mount" aria-hidden="true" />
    </span>
  );
}
