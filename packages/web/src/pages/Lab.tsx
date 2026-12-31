import { defineControls, spring, springCss } from "@kitlangton/knobs";
import { KnobsPanel, useControls } from "@kitlangton/knobs/solid";
import { Show, type JSX } from "solid-js";
import {
  RelayVisualizerView,
  type RelayStatus,
  type RelayTool,
} from "../components/RelayVisualizer";
import { craftStyle } from "../lib/craft";
import { ConsentView, type ConsentInfo } from "./Consent";
import { DeviceVerifyView, type DeviceInfo } from "./DeviceVerify";

const lab = defineControls(
  "shellbri-lab",
  {
    spring: spring(
      { duration: 0.52, bounce: 0.2 },
      { label: "Spring timing", group: "Motion" }
    ),
  },
  { theme: "dark", density: "compact" }
);

const DEVICE_INFO: DeviceInfo = {
  code: "K7M4-P2QX",
  deviceName: "workstation",
  platform: "linux",
  expiresAt: "2026-12-31T12:00:00Z",
  user: { login: "kshg", provider: "github" },
};

const CONSENT_PENDING: ConsentInfo = {
  handle: "preview-pending",
  clientName: "Claude Desktop",
  clientDomain: "claude.ai",
  redirectHost: "claude.ai",
  redirectIsLoopback: false,
  scope: ["mcp:tools"],
  user: { login: "kshg", provider: "github" },
  providers: ["github", "google"],
};

const CONSENT_LOOPBACK: ConsentInfo = {
  handle: "preview-loopback",
  clientName: "Local MCP Client",
  clientDomain: null,
  redirectHost: "localhost:3847",
  redirectIsLoopback: true,
  scope: ["mcp:tools"],
  user: null,
  providers: ["github", "google"],
};

const LABEL_CLASS =
  "font-mono text-[11px] leading-4 font-medium tracking-[0.14em] text-ink-secondary uppercase";

function Stage(props: { label: string; children: JSX.Element }) {
  return (
    <div class="flex min-w-0 flex-col gap-2">
      <span class={LABEL_CLASS}>{props.label}</span>
      <div class="flex min-h-[430px] w-full items-start justify-center rounded-[8px] border border-white/[0.07] bg-canvas p-3 sm:p-5">
        <div class="w-full max-w-[360px]">{props.children}</div>
      </div>
    </div>
  );
}

function RelayStage(props: {
  label: string;
  tool: RelayTool | null;
  readOnly: boolean;
  status: RelayStatus;
  progress: number;
}) {
  return (
    <div class="flex min-w-0 flex-col gap-2">
      <span class={LABEL_CLASS}>{props.label}</span>
      <div class="rounded-[8px] border border-white/[0.07] bg-canvas p-4">
        <RelayVisualizerView
          tool={props.tool}
          readOnly={props.readOnly}
          status={props.status}
          progress={props.progress}
        />
      </div>
    </div>
  );
}

export default function Lab() {
  const values = useControls(lab);

  const styleString = () => {
    const value = values();
    const motion = springCss(value.spring);
    const vars = craftStyle({
      springEasing: motion.easing,
      springDuration: `${Math.round(motion.duration)}ms`,
    });
    return Object.entries(vars)
      .map(([key, entry]) => `${key}:${entry}`)
      .join(";");
  };

  const motionKey = () => `${values().spring.duration}:${values().spring.bounce}`;

  return (
    <div
      class="min-h-dvh bg-canvas px-4 py-6 text-ink-primary sm:px-6 lg:px-8"
      style={styleString()}
    >
      <div class="mx-auto flex max-w-[1500px] flex-col gap-8">
        <header class="flex flex-wrap items-start justify-between gap-4 border-b border-white/[0.08] pb-5">
          <div>
            <p class={LABEL_CLASS}>Dev only</p>
            <h1 class="mt-1 font-display text-[24px] leading-8 font-medium tracking-[-0.3px] text-ink-primary">
              Craft lab
            </h1>
            <p class="mt-1 max-w-prose text-[13px] leading-5 text-ink-body">
              All auth, consent, and relay states side by side. Tune spring motion tokens live.
            </p>
          </div>
        </header>

        <section
          aria-label="Tuning panel"
          class="flex flex-col gap-2 rounded-[8px] border border-white/[0.07] bg-[#111114] p-3"
        >
          <span class={`px-1 ${LABEL_CLASS}`}>Tuning</span>
          <KnobsPanel controls={lab} theme="dark" density="compact" />
        </section>

        <section aria-label="Device verification states" class="flex flex-col gap-3">
          <h2 class="font-display text-[18px] leading-6 font-medium text-ink-primary">
            Device verification
          </h2>
          <div class="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
            <Stage label="Ready">
              <Show when={motionKey()} keyed>
                <DeviceVerifyView
                  state={{ status: "ready", info: DEVICE_INFO }}
                  switchHref="/login?next=%2Fdevice"
                />
              </Show>
            </Stage>
            <Stage label="Approved">
              <Show when={motionKey()} keyed>
                <DeviceVerifyView
                  state={{ status: "done", decision: "approve", info: DEVICE_INFO }}
                />
              </Show>
            </Stage>
            <Stage label="Denied">
              <Show when={motionKey()} keyed>
                <DeviceVerifyView
                  state={{ status: "done", decision: "deny", info: DEVICE_INFO }}
                />
              </Show>
            </Stage>
            <Stage label="Error">
              <Show when={motionKey()} keyed>
                <DeviceVerifyView
                  state={{
                    status: "error",
                    message: "This verification code has expired.",
                    info: DEVICE_INFO,
                  }}
                />
              </Show>
            </Stage>
          </div>
        </section>

        <section aria-label="Consent states" class="flex flex-col gap-3">
          <h2 class="font-display text-[18px] leading-6 font-medium text-ink-primary">
            Authorization
          </h2>
          <div class="grid gap-4 md:grid-cols-2">
            <Stage label="Pending">
              <ConsentView
                info={CONSENT_PENDING}
                selected={CONSENT_PENDING.scope}
                error={null}
                busy={false}
                onToggleScope={() => {}}
                onDecide={() => {}}
              />
            </Stage>
            <Stage label="Loopback warning">
              <ConsentView
                info={CONSENT_LOOPBACK}
                selected={CONSENT_LOOPBACK.scope}
                error={null}
                busy={false}
                onToggleScope={() => {}}
                onDecide={() => {}}
              />
            </Stage>
          </div>
        </section>

        <section aria-label="Landing relay states" class="flex flex-col gap-3">
          <h2 class="font-display text-[18px] leading-6 font-medium text-ink-primary">
            Landing relay
          </h2>
          <div class="grid gap-4 lg:grid-cols-2 2xl:grid-cols-4">
            <RelayStage label="Idle" tool={null} readOnly={false} status="idle" progress={0} />
            <RelayStage label="Read complete" tool="read" readOnly={false} status="done" progress={0} />
            <RelayStage label="Grep in flight" tool="grep" readOnly={false} status="routing" progress={1.5} />
            <RelayStage label="Write bounced" tool="write" readOnly status="blocked" progress={0} />
          </div>
        </section>
      </div>
    </div>
  );
}
