// One town on the Holt frame clock.
//
// The simulation and the present schedule are the ported game. This file
// replaces the browser host: a fixed step from virtual frame time, a
// `WebGPURenderer` on the GPU canvas, and pointer gestures written into the
// same `Ui` service the present systems already read.

import { FixedLoop } from "@typeonce/bevy-ts-browser";
import * as Result from "@typeonce/bevy-ts/Result";
import * as THREE from "three/webgpu";
import { virtualNow, onKey, type KeyEvent } from "verx/lifecycle";
import type { GpuCanvas } from "@verx/webgpu";
import { defaultCharter } from "./src/content.ts";
import { present } from "./src/present.ts";
import { resolveRules } from "./src/rules/config.ts";
import {
  BuildingNodes,
  Clock,
  FieldNodes,
  Game,
  HouseNodes,
  RockNodes,
  RuinNodes,
  Rules,
  StageService,
  TreeNodes,
  Ui,
  WalkerNodes,
} from "./src/schema.ts";
import { STEP_SECONDS } from "./src/content.ts";
import { blankResources, simulate } from "./src/sim/index.ts";
import { emptyPreview, type UiValue } from "./src/ui.ts";
import type {
  BuildingView,
  FieldView,
  HouseView,
  RockView,
  RuinView,
  TreeView,
  WalkerView,
} from "./src/render3d/views.ts";
import { TownScene } from "./scene.ts";

export interface TownStatus {
  readonly title: string;
  readonly detail: string;
  readonly tool: string;
  readonly speed: number;
  readonly founding: boolean;
}

export interface TownSession {
  readonly status: () => TownStatus;
  readonly frames: () => number;
  found(seed: number): void;
  setTool(tool: UiValue["tool"]): void;
  setSpeed(speed: number): void;
  stop(): void;
}

const DRAG_TOOLS = new Set<UiValue["tool"]>(["road", "home", "pave", "ground"]);

export async function startTown(
  canvas: GpuCanvas,
  report: (status: TownStatus) => void,
): Promise<TownSession> {
  const renderer = new THREE.WebGPURenderer({
    canvas: canvas as unknown as HTMLCanvasElement,
    antialias: true,
    alpha: false,
  });
  await renderer.init();
  const backend = (renderer as unknown as { backend?: { isWebGLBackend?: boolean } }).backend;
  if (backend?.isWebGLBackend === true) {
    throw new Error("three.js fell back to WebGL; this host has no WebGL backend");
  }

  const stage = new TownScene(canvas, renderer);
  const clock = { deltaSeconds: STEP_SECONDS, elapsed: 0 };
  const ui: UiValue = {
    tool: "select",
    placing: "lumberjack",
    ground: "lawn",
    prop: "lamp",
    menu: null,
    pointer: null,
    pointerHit: null,
    dragFrom: null,
    selected: null,
    gestures: [],
    guide: [],
    edits: [{ type: "newTown", charter: defaultCharter(0x1e11) }],
    preview: emptyPreview(),
    hits: [],
    panel: null,
    centres: new Map(),
    stats: null,
    speed: 1,
    founding: false,
    view: "none",
    overlay: { key: "", cells: [] },
    tints: new Map(),
    legend: null,
    flash: null,
    toast: (message) => {
      console.log(`[inkline] ${message}`);
    },
  };

  const buildingNodes = stage.registry<BuildingView>();
  const houseNodes = stage.registry<HouseView>();
  const walkerNodes = stage.registry<WalkerView>();
  const treeNodes = stage.registry<TreeView>();
  const rockNodes = stage.registry<RockView>();
  const fieldNodes = stage.registry<FieldView>();
  const ruinNodes = stage.registry<RuinView>();
  const made = Game.Runtime.make({
    services: Game.Runtime.services(
      Game.Runtime.service(Ui, ui),
      Game.Runtime.service(Rules, resolveRules()),
      Game.Runtime.service(Clock, clock),
      Game.Runtime.service(StageService, stage),
      Game.Runtime.service(BuildingNodes, buildingNodes),
      Game.Runtime.service(HouseNodes, houseNodes),
      Game.Runtime.service(WalkerNodes, walkerNodes),
      Game.Runtime.service(TreeNodes, treeNodes),
      Game.Runtime.service(RockNodes, rockNodes),
      Game.Runtime.service(FieldNodes, fieldNodes),
      Game.Runtime.service(RuinNodes, ruinNodes),
    ),
    resources: blankResources(),
  });
  if (!made.ok) throw new Error(`town runtime: ${JSON.stringify(made.error)}`);
  const runtime = made.value;

  let mode: "pan" | "rotate" = "pan";
  let press: {
    x: number;
    y: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    mode: "edit" | "pan" | "rotate";
  } | null = null;

  const pointerAt = (event: { clientX: number; clientY: number }) => ({
    x: event.clientX,
    y: event.clientY,
  });
  canvas.addEventListener("pointerdown", (event) => {
    const p = pointerAt(event);
    const edit = mode === "pan" && DRAG_TOOLS.has(ui.tool);
    press = {
      x: p.x,
      y: p.y,
      lastX: p.x,
      lastY: p.y,
      moved: false,
      mode: mode === "rotate" ? "rotate" : edit ? "edit" : "pan",
    };
    ui.pointer = stage.groundAt(p.x, p.y);
    if (press.mode !== "rotate") ui.gestures.push({ type: "press", at: ui.pointer });
  });
  canvas.addEventListener("pointermove", (event) => {
    const p = pointerAt(event);
    ui.pointer = stage.groundAt(p.x, p.y);
    ui.pointerHit = stage.inputAt(p.x, p.y, ui.tool).hit;
    if (!press) return;
    if (Math.hypot(p.x - press.x, p.y - press.y) > 6) press.moved = true;
    if (press.mode === "rotate" && press.moved)
      stage.rotate((p.x - press.lastX) * 0.006, (p.y - press.lastY) * 0.004);
    if (press.mode === "pan" && press.moved) stage.pan(p.x - press.lastX, p.y - press.lastY);
    press.lastX = p.x;
    press.lastY = p.y;
  });
  canvas.addEventListener("pointerup", (event) => {
    const p = pointerAt(event);
    const held = press;
    press = null;
    const input = stage.inputAt(p.x, p.y, ui.tool);
    ui.pointer = input.at;
    ui.pointerHit = input.hit;
    const panned = !held || held.mode === "rotate" || (held.mode === "pan" && held.moved);
    ui.gestures.push({
      type: "release",
      at: held?.mode === "edit" ? stage.groundAt(p.x, p.y) : input.at,
      hit: input.hit,
      panned,
    });
    if (panned) ui.dragFrom = null;
  });
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    stage.zoomAt(event.clientX, event.clientY, Math.exp(-(event.deltaY ?? 0) * 0.0015));
  });

  const stopKeys = onKey((event: KeyEvent) => {
    if (event.type !== "keydown" || event.repeat) return;
    const key = event.key.toLowerCase();
    const moves: Record<string, [number, number]> = {
      arrowleft: [40, 0],
      arrowright: [-40, 0],
      arrowup: [0, 40],
      arrowdown: [0, -40],
    };
    const move = moves[key];
    if (move) stage.pan(move[0], move[1]);
    else if (key === "q") stage.rotate(-Math.PI / 4);
    else if (key === "e") stage.rotate(Math.PI / 4);
    else if (key === "r") mode = mode === "rotate" ? "pan" : "rotate";
    else if (key === "home") stage.resetCamera();
    else if (key === "+" || key === "=") stage.zoomBy(1.25);
    else if (key === "-") stage.zoomBy(0.8);
    else if (key === " ") ui.speed = ui.speed === 0 ? 1 : 0;
    else return;
    publish();
    return true;
  });

  const publish = (): void => {
    report(statusOf(ui, stage.frames));
  };

  const started = FixedLoop.start({
    stepSeconds: STEP_SECONDS,
    maxFrameSeconds: 0.25,
    maxStepsPerFrame: 4,
    source: FixedLoop.animationFrames({
      requestAnimationFrame: (callback) =>
        requestAnimationFrame((time) => callback(time || virtualNow() * 1000)),
      cancelAnimationFrame: (handle) => cancelAnimationFrame(handle),
    }),
    update: () => {
      if (ui.edits.some((edit) => edit.type === "newTown")) {
        for (const registry of [
          buildingNodes,
          houseNodes,
          walkerNodes,
          treeNodes,
          rockNodes,
          fieldNodes,
          ruinNodes,
        ]) {
          registry.clear();
        }
        stage.resetPresentation();
        stage.resetCamera();
      }
      const waiting = ui.speed === 0 || (ui.stats !== null && ui.stats.fate.state !== "playing");
      const steps = waiting ? (ui.edits.length > 0 ? 1 : 0) : ui.speed;
      for (let i = 0; i < steps; i++) {
        const stepped = runtime.tick(simulate);
        if (!stepped.ok) return stepped;
      }
      return Result.success(undefined);
    },
    render: ({ elapsedSeconds }) => {
      clock.deltaSeconds = elapsedSeconds;
      clock.elapsed += elapsedSeconds;
      const shown = runtime.tick(present);
      if (!shown.ok) throw new Error(`town view: ${JSON.stringify(shown.error)}`);
      stage.draw(virtualNow());
      // People, coins and the minute change slowly. Publishing every frame
      // rebuilt the status text and forced a widget sync on the host.
      if ((stage.frames & 15) === 0) publish();
    },
    onFailure: (failure) => {
      console.error(`[inkline] loop stopped: ${failure.kind}`);
    },
  });
  if (!started.ok) throw new Error(`town loop: ${started.error.field}`);

  return {
    status: () => statusOf(ui, stage.frames),
    frames: () => stage.frames,
    found(seed: number) {
      ui.edits.push({ type: "newTown", charter: defaultCharter(seed >>> 0) });
      ui.speed = 1;
    },
    setTool(tool: UiValue["tool"]) {
      ui.tool = tool;
      ui.dragFrom = null;
      mode = "pan";
    },
    setSpeed(speed: number) {
      ui.speed = speed;
    },
    stop() {
      stopKeys();
      started.value.stop();
      stage.dispose();
    },
  };
}

function statusOf(ui: UiValue, frames: number): TownStatus {
  const stats = ui.stats;
  const panel = ui.panel;
  const selected =
    panel?.type === "building"
      ? panel.kind
      : panel?.type === "house"
        ? `house t${panel.tier}`
        : panel?.type === "park"
          ? "park"
          : panel?.type === "ruin"
            ? panel.cause
            : "nothing selected";
  if (!stats) {
    return {
      title: "founding",
      detail: `${selected} · frame ${frames}`,
      tool: ui.tool,
      speed: ui.speed,
      founding: true,
    };
  }
  return {
    title: `${stats.settlers + stats.citizens} people · ${stats.coins} coins · year ${stats.season.year}`,
    detail: `${stats.fate.state} · ${ui.tool} · ${selected} · ${stats.minute.toFixed(1)} min · frame ${frames}`,
    tool: ui.tool,
    speed: ui.speed,
    founding: false,
  };
}
