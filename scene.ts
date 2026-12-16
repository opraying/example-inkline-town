// The town's orthographic world on the Holt GPU canvas.
//
// `GameScene` in the ported source owns a `WebGLRenderer` and a DOM mount.
// This scene owns the same camera, ground ray, and node registries, and draws
// with `WebGPURenderer` into the canvas the host already created. The
// simulation still does not know which renderer is underneath.

import { NodeRegistry } from "@typeonce/bevy-ts-render";
import * as THREE from "three/webgpu";
import type { GpuCanvas } from "@verx/webgpu";
import { buildAsset, floorScale, vertex3, type BuiltAsset } from "./src/asset-lab/renderer.ts";
import { house } from "./src/asset-lab/homes.ts";
import { makeBuilding } from "./src/asset-lab/buildings.ts";
import type { InkAsset } from "./src/asset-lab/primitives.ts";
import { parkAsset } from "./src/asset-lab/town-props.ts";
import type { ParkCell } from "./src/appeal.ts";
import { GRID, type Point } from "./src/iso.ts";
import { key } from "./src/grid.ts";
import { kinds } from "./src/content.ts";
import type { Preview } from "./src/ui.ts";
import { ModelHandle, ModelPool } from "./src/render3d/pool.ts";
import {
  groundAsset,
  landAsset,
  overlayAsset,
  previewAsset,
  type OverlayCell,
} from "./src/render3d/models.ts";

export interface CameraView {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
  readonly heading: number;
  readonly elevation: number;
}

export interface SceneNode {
  readonly group: THREE.Group;
  orient(): void;
  destroy(): void;
}

export class TownScene {
  readonly scene = new THREE.Scene();
  readonly objects = new THREE.Group();
  readonly pool = new ModelPool();
  readonly camera = new THREE.OrthographicCamera(-500, 500, 400, -400, 0.1, 14000);
  readonly renderer: THREE.WebGPURenderer;
  readonly nodes = new Set<SceneNode>();
  readonly target = new THREE.Vector3((GRID / 2) * floorScale, 0, (GRID / 2) * floorScale);
  heading = Math.PI / 4;
  elevation = Math.PI / 6;
  generation = 0;
  groundDirty = true;
  frost = false;
  private readonly canvas: GpuCanvas;
  private overlayKey = "";
  private overlay: BuiltAsset | null = null;
  private landKey: string | null = null;
  private groundKey = "";
  private previewKey = "";
  private land: BuiltAsset | null = null;
  private ground: BuiltAsset | null = null;
  private parks: BuiltAsset | null = null;
  private parksKey = "";
  private parkPreview: BuiltAsset | null = null;
  private overlays: BuiltAsset | null = null;
  private roadPreview: BuiltAsset | null = null;
  private ghostHandles: Array<ModelHandle> = [];
  private raycaster = new THREE.Raycaster();
  private plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private width = 1;
  private height = 1;
  private logicalWidth = 1;
  private logicalHeight = 1;
  frames = 0;

  constructor(canvas: GpuCanvas, renderer: THREE.WebGPURenderer) {
    this.canvas = canvas;
    this.renderer = renderer;
    this.renderer.setClearColor(0xe2e9e6);
    this.scene.add(this.objects, this.pool.root);
    // three walks the whole graph at the start of every render. The town's
    // meshes are the pool and the static land; view groups are picked from
    // instance matrices we maintain ourselves. Updating those groups here
    // was several milliseconds of Hermes per frame.
    this.scene.matrixWorldAutoUpdate = false;
    this.objects.matrixWorldAutoUpdate = false;
    this.pool.root.matrixWorldAutoUpdate = false;
    this.camera.zoom = 0.85;
    this.resize();
    this.placeCamera();
  }

  resize(): void {
    const logicalWidth = Math.max(1, this.canvas.clientWidth);
    const logicalHeight = Math.max(1, this.canvas.clientHeight);
    const width = Math.max(1, this.canvas.width);
    const height = Math.max(1, this.canvas.height);
    // `setSize` deletes the backend's canvas target, so the depth texture is
    // allocated again on the next render. Doing that every frame is most of
    // the missing 60 fps, and during a drag it races the region texture.
    if (width !== this.width || height !== this.height) {
      this.width = width;
      this.height = height;
      this.renderer.setPixelRatio(1);
      this.renderer.setSize(width, height, false);
    }
    if (logicalWidth === this.logicalWidth && logicalHeight === this.logicalHeight) return;
    this.logicalWidth = logicalWidth;
    this.logicalHeight = logicalHeight;
    // The color target can be a bucket larger than the node. Draw into the
    // node's device pixels; the compositor crops that corner 1:1.
    const regionWidth = Math.max(1, this.canvas.region.width);
    const regionHeight = Math.max(1, this.canvas.region.height);
    this.renderer.setViewport(
      0,
      0,
      Math.max(1, Math.round(logicalWidth * (width / regionWidth))),
      Math.max(1, Math.round(logicalHeight * (height / regionHeight))),
    );
    this.camera.left = -logicalWidth / 2;
    this.camera.right = logicalWidth / 2;
    this.camera.top = logicalHeight / 2;
    this.camera.bottom = -logicalHeight / 2;
    this.camera.updateProjectionMatrix();
  }

  private readonly cameraOffset = new THREE.Vector3();
  private placeCamera(): void {
    const distance = 6000;
    this.cameraOffset.set(
      Math.sin(this.heading) * Math.cos(this.elevation) * distance,
      Math.sin(this.elevation) * distance,
      Math.cos(this.heading) * Math.cos(this.elevation) * distance,
    );
    this.camera.position.copy(this.target).add(this.cameraOffset);
    this.camera.lookAt(this.target);
    this.camera.updateMatrixWorld(true);
  }

  /** `sx`/`sy` are viewport logical pixels, the same space as the canvas rect. */
  groundAt(sx: number, sy: number): Point {
    const rect = this.canvas.getBoundingClientRect();
    this.raycaster.setFromCamera(
      new THREE.Vector2(
        ((sx - rect.left) / Math.max(1, rect.width)) * 2 - 1,
        1 - ((sy - rect.top) / Math.max(1, rect.height)) * 2,
      ),
      this.camera,
    );
    const point = this.raycaster.ray.intersectPlane(this.plane, new THREE.Vector3()) ?? this.target;
    return { x: point.x / floorScale, y: point.z / floorScale };
  }

  inputAt(sx: number, sy: number, tool: string): { at: Point; hit: number | null } {
    const at = this.groundAt(sx, sy);
    let hit: number | null = null;
    const intersects = this.raycaster.intersectObjects(this.pool.pickables(), false);
    for (const intersection of intersects) {
      const handles = intersection.object.userData.handles as Array<ModelHandle> | undefined;
      const handle = handles?.[intersection.instanceId ?? 0];
      if (!handle || handle.entity === null || handle.alpha <= 0) continue;
      hit = handle.entity;
      if ((tool === "select" || tool === "bulldoze") && handle.pickCell) {
        return { at: { ...handle.pickCell }, hit };
      }
      break;
    }
    return { at, hit };
  }

  pan(dx: number, dy: number): void {
    const cx = this.logicalWidth / 2;
    const cy = this.logicalHeight / 2;
    const rect = this.canvas.getBoundingClientRect();
    const a = this.groundAt(rect.left + cx, rect.top + cy);
    const b = this.groundAt(rect.left + cx + dx, rect.top + cy + dy);
    this.target.x += (a.x - b.x) * floorScale;
    this.target.z += (a.y - b.y) * floorScale;
    this.placeCamera();
  }

  rotate(dx: number, dy = 0): void {
    this.heading += dx;
    this.elevation = THREE.MathUtils.clamp(this.elevation + dy, Math.PI / 12, (Math.PI / 180) * 65);
    this.placeCamera();
  }

  zoomAt(sx: number, sy: number, factor: number): void {
    const before = this.groundAt(sx, sy);
    this.camera.zoom = THREE.MathUtils.clamp(this.camera.zoom * factor, 0.35, 4);
    this.camera.updateProjectionMatrix();
    const after = this.groundAt(sx, sy);
    this.target.x += (before.x - after.x) * floorScale;
    this.target.z += (before.y - after.y) * floorScale;
    this.placeCamera();
  }

  zoomBy(factor: number): void {
    const rect = this.canvas.getBoundingClientRect();
    this.zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
  }

  resetCamera(): void {
    this.heading = Math.PI / 4;
    this.elevation = Math.PI / 6;
    this.target.set((GRID / 2) * floorScale, 0, (GRID / 2) * floorScale);
    this.camera.zoom = 0.85;
    this.camera.updateProjectionMatrix();
    this.placeCamera();
  }

  focus(x: number, y: number): void {
    this.target.set(x * floorScale, 0, y * floorScale);
    this.placeCamera();
  }

  add(node: SceneNode): void {
    this.nodes.add(node);
    this.objects.add(node.group);
  }

  remove(node: SceneNode): void {
    this.nodes.delete(node);
    node.group.removeFromParent();
  }

  registry<T extends SceneNode>(): NodeRegistry.NodeRegistry<T> {
    return NodeRegistry.make<T>({
      attach: (node) => {
        this.nodes.add(node);
        this.objects.add(node.group);
      },
      detach: (node) => {
        this.nodes.delete(node);
        node.destroy();
      },
    });
  }

  private replace(old: BuiltAsset | null, asset: InkAsset): BuiltAsset | null {
    if (old) {
      old.group.removeFromParent();
      old.dispose();
    }
    if (!asset.faces.length && !asset.strokes.length) return null;
    const model = buildAsset(asset, {
      batchFaces: true,
      meshInk: true,
      meshContours: true,
      surfaceEffects: false,
    });
    this.scene.add(model.group);
    return model;
  }

  setLand(mask: string, frost = false): void {
    const id = `${frost}|${mask}`;
    if (id === this.landKey) return;
    this.landKey = id;
    this.frost = frost;
    this.renderer.setClearColor(frost ? 0xe6edf1 : 0xe2e9e6);
    this.land = this.replace(this.land, landAsset(mask, frost));
  }

  setGround(
    roads: ReadonlySet<number>,
    water: ReadonlySet<number>,
    paved: ReadonlySet<number> = new Set(),
  ): void {
    const id = `${[...roads].join(",")}|${[...water].join(",")}|${[...paved].join(",")}`;
    if (!this.groundDirty && id === this.groundKey) return;
    this.groundDirty = false;
    this.groundKey = id;
    this.ground = this.replace(this.ground, groundAsset(roads, water, false, paved));
  }

  setParks(cells: ReadonlyMap<number, ParkCell>, roads: ReadonlySet<number>): void {
    const id = `${[...cells].map(([k, c]) => `${k}:${c.ground}:${c.prop}`).join(",")}|${[...roads].join(",")}`;
    if (id === this.parksKey) return;
    this.parksKey = id;
    this.parks = this.replace(this.parks, parkAsset(cells, roads));
  }

  setOverlay(id: string, cells: ReadonlyArray<OverlayCell>): void {
    if (id === this.overlayKey) return;
    this.overlayKey = id;
    this.overlay = this.replace(this.overlay, overlayAsset(cells));
  }

  setPreview(preview: Preview, time: number): void {
    const beat = preview.plots.some((p) => p.look === "picked" || p.look === "blocked")
      ? Math.floor(time * 8)
      : 0;
    const id = JSON.stringify([preview.plots, preview.ghosts, preview.roads, preview.parks, beat]);
    if (id === this.previewKey) return;
    this.previewKey = id;
    this.overlays = this.replace(this.overlays, previewAsset(preview, time));
    this.roadPreview = this.replace(
      this.roadPreview,
      groundAsset(new Set(preview.roads.map((p) => key(p.x, p.y))), new Set(), true),
    );
    this.parkPreview = this.replace(
      this.parkPreview,
      parkAsset(new Map(preview.parks.map((c) => [key(c.x, c.y), c])), new Set(), true),
    );
    for (const handle of this.ghostHandles) handle.dispose();
    this.ghostHandles = [];
    for (const ghost of preview.ghosts) {
      const handle = new ModelHandle(this.pool);
      const size = ghost.what === "home" ? 1 : kinds[ghost.what].size;
      handle.alpha = 0.45;
      handle.use("ghost/" + ghost.what, () =>
        ghost.what === "home" ? house(1, 0.03) : makeBuilding(ghost.what, { motion: false }),
      );
      handle.root.position.copy(vertex3([ghost.cell.x + size / 2, ghost.cell.y + size / 2, 0.2]));
      this.objects.add(handle.root);
      this.ghostHandles.push(handle);
    }
  }

  resetPresentation(): void {
    this.generation++;
    this.landKey = null;
    this.groundDirty = true;
    this.parksKey = "";
    this.previewKey = "";
    for (const node of this.nodes) node.destroy();
    this.nodes.clear();
    for (const handle of this.ghostHandles) handle.dispose();
    this.ghostHandles = [];
    const empty: InkAsset = { id: "empty", title: "", note: "", faces: [], strokes: [] };
    this.overlays = this.replace(this.overlays, empty);
    this.overlayKey = "";
    this.overlay = this.replace(this.overlay, empty);
    this.roadPreview = this.replace(this.roadPreview, empty);
    this.parkPreview = this.replace(this.parkPreview, empty);
  }

  /** One presented frame. The caller already advanced the simulation. */
  draw(nowSeconds: number): void {
    this.resize();
    this.placeCamera();
    for (const node of this.nodes) {
      node.orient();
      // A placed building dirties its group once. Walkers move through the
      // pool, not through a rendered child, so a still group is not walked.
      if (node.group.matrixWorldNeedsUpdate) node.group.updateMatrixWorld(false);
    }
    this.camera.getWorldDirection(this.pool.viewDirection).negate();
    this.pool.time.value = nowSeconds;
    for (const built of [
      this.land,
      this.ground,
      this.parks,
      this.overlays,
      this.overlay,
      this.roadPreview,
      this.parkPreview,
    ]) {
      built?.updateContours(this.camera);
      built?.updateEffects(nowSeconds);
    }
    this.pool.flush();
    this.renderer.render(this.scene, this.camera);
    this.frames++;
  }

  view(): CameraView {
    return {
      x: this.target.x / floorScale,
      y: this.target.z / floorScale,
      zoom: this.camera.zoom,
      heading: this.heading,
      elevation: this.elevation,
    };
  }

  dispose(): void {
    this.resetPresentation();
    for (const model of [
      this.land,
      this.ground,
      this.parks,
      this.overlays,
      this.overlay,
      this.roadPreview,
      this.parkPreview,
    ]) {
      model?.dispose();
    }
    this.pool.dispose();
    this.renderer.dispose();
  }
}
