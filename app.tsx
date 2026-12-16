import { createSignal, onCleanup, onMount, For } from "verx/reactive";
import { Text, View } from "verx";
import { GPUView } from "@verx/webgpu";
import { onFrame, retainFrame } from "verx/lifecycle";
import { gpuRenderAvailable } from "@verx/webgpu";
import type { GpuCanvas } from "@verx/webgpu";
import type { Tool } from "./src/ui.ts";
import { startTown, type TownSession, type TownStatus } from "./town.ts";

const TOOLS: readonly { id: Tool; title: string; detail: string }[] = [
  { id: "select", title: "Look", detail: "Drag pans" },
  { id: "road", title: "Road", detail: "Drag a path" },
  { id: "home", title: "Homes", detail: "Drag a row" },
  { id: "place", title: "Yard", detail: "Lumberjack" },
  { id: "bulldoze", title: "Clear", detail: "Tap to remove" },
];

const ROW_ON = "px-3 py-2 bg-slate-700 rounded";
const ROW_OFF = "px-3 py-2 rounded";

export default function App() {
  const [status, setStatus] = createSignal<TownStatus>({
    title: "starting",
    detail: "",
    tool: "select",
    speed: 1,
    founding: true,
  });
  const [frames, setFrames] = createSignal(0);
  let session: TownSession | null = null;

  const fail = (message: string): void => {
    console.error(`[inkline] ${message}`);
    setStatus({
      title: `failed: ${message}`,
      detail: "",
      tool: "select",
      speed: 0,
      founding: false,
    });
  };

  onMount(() => {
    if (!gpuRenderAvailable()) fail("gpu.render is not granted");
  });

  retainFrame();
  onFrame(() => {
    retainFrame();
    // The frame counter used to rewrite a text node every vsync, so the
    // native tree was dirty even when the town had not changed. The HUD
    // already shows fps. Refresh this line a few times a second.
    const now = session?.frames() ?? 0;
    if (now - frames() >= 15) setFrames(now);
  });

  onCleanup(() => {
    session?.stop();
    session = null;
  });

  const mountCanvas = (canvas: GpuCanvas): void => {
    startTown(canvas, setStatus)
      .then((next) => {
        session = next;
        setStatus(next.status());
      })
      .catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
  };

  const choose = (tool: Tool): void => {
    session?.setTool(tool);
    setStatus((current) => ({ ...current, tool }));
  };

  return (
    <View class="w-full h-full flex-row bg-slate-950">
      <View class="h-full flex-col bg-slate-900 py-3 px-2 gap-1" style={{ width: 168 }}>
        <Text class="text-xs text-slate-400 px-3 pb-2">INKLINE</Text>
        <For each={TOOLS}>
          {(entry) => {
            const on = () => entry.id === status().tool;
            return (
              <View focusable onPress={() => choose(entry.id)} class={on() ? ROW_ON : ROW_OFF}>
                <Text class={on() ? "text-sm text-white" : "text-sm text-slate-200"}>
                  {entry.title}
                </Text>
                <Text class="text-xs text-slate-400">{entry.detail}</Text>
              </View>
            );
          }}
        </For>
        <View class="flex-1" />
        <View
          focusable
          onPress={() => session?.setSpeed(status().speed === 0 ? 1 : 0)}
          class={ROW_OFF}
        >
          <Text class="text-sm text-slate-200">{status().speed === 0 ? "Play" : "Pause"}</Text>
        </View>
        <View
          focusable
          onPress={() => session?.found((Math.random() * 0x7fffffff) >>> 0)}
          class={ROW_OFF}
        >
          <Text class="text-sm text-slate-200">New town</Text>
        </View>
      </View>
      <View class="flex-1 h-full flex-col">
        <GPUView class="w-full flex-1" onCanvas={mountCanvas} />
        <Text class="text-sm text-slate-200 px-4 pt-3">{status().title}</Text>
        <Text class="text-xs text-slate-400 px-4 pb-3">{`${status().detail} · frames ${frames()}`}</Text>
      </View>
    </View>
  );
}
