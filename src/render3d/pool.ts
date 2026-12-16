import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { buildAsset, sharedMaterial, type BuiltAsset } from "../asset-lab/renderer.ts";
import type { InkAsset } from "../asset-lab/primitives.ts";
import { surfaceState, type SurfaceState } from "./surface-state.ts";

/// Numbers `ModelPool.stateOf` records per instance: the world matrix, alpha,
/// tint, the four surface states, the four hazards and the effect bounds.
/// The matrix is the world matrix, not the local one: walkers move their
/// parent group, and a local-position stamp would freeze them.
const STATE_WORDS = 32;
/// Local pose plus parent pose. Comparing these avoids composing a world
/// matrix for every house on every frame.
const POSE_WORDS = 33;

/// One program per fill/ink and opaque/transparent class. WebGPU compiles a
/// distinct shader per `InstancedMesh` (the instance buffer is captured in the
/// node graph), so the town is drawn from these merged meshes instead.
const drawMaterials = new Map<string, THREE.MeshBasicMaterial>();
function drawMaterial(transparent: boolean): THREE.MeshBasicMaterial {
  const key = transparent ? "t" : "o";
  let material = drawMaterials.get(key);
  if (!material) {
    material = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      vertexColors: true,
      transparent,
      depthWrite: !transparent,
      opacity: 1,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: 6,
      polygonOffsetUnits: 2,
    });
    drawMaterials.set(key, material);
  }
  return material;
}

interface Part {
  source: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  material: THREE.MeshBasicMaterial;
  mesh: THREE.InstancedMesh | null;
  color: number;
}
interface StaticSlot {
  start: number;
  count: number;
  serial: number;
}
interface StaticBucket {
  mesh: THREE.Mesh;
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  used: number;
  slots: Map<string, StaticSlot>;
  dirtyFrom: number;
  dirtyTo: number;
  grown: boolean;
}
interface Template {
  key: string;
  readonly model: BuiltAsset;
  readonly group: THREE.Group;
  readonly parts: Array<Part>;
  handles: Set<ModelHandle>;
  capacity: number;
  alpha: Float32Array;
  effects: Float32Array;
  hazards: Float32Array;
  bounds: Float32Array;
  used: number;
  /// Drawn handles this frame, reused so a frame allocates nothing.
  live: Array<ModelHandle>;
  /// The transform, tint and surface state each instance had when its
  /// attributes were last written, `STATE_WORDS` numbers per slot. An instance
  /// whose state is unchanged skips the matrix, colour and attribute write, and
  /// an entry with no changed instance skips its uploads entirely.
  state: Float64Array;
  /// The per-part colour map each instance last used (`null` = the part's own).
  maps: Array<ReadonlyMap<number, number> | null>;
  /// Local and parent pose last composed into `state`, `POSE_WORDS` per slot.
  pose: Float64Array;
  /// Instances drawn last frame, so a count change forces an upload.
  count: number;
}

/** One logical model. Its root owns transforms; shared GPU instances draw it. */
export class ModelHandle {
  readonly root = new THREE.Group();
  readonly tint = new THREE.Color(0xffffff);
  alpha = 1;
  colors: ReadonlyMap<number, number> | null = null;
  effects: SurfaceState = surfaceState();
  effectBounds = new THREE.Vector4();
  template: Template | null = null;
  readonly pool: ModelPool;
  readonly entity: number | null;
  readonly pickCell: { x: number; y: number } | null;
  constructor(
    pool: ModelPool,
    entity: number | null = null,
    pickCell: { x: number; y: number } | null = null,
  ) {
    this.pool = pool;
    this.entity = entity;
    this.pickCell = pickCell;
  }
  use(key: string, create: () => InkAsset) {
    if (this.template?.key === key) return;
    this.pool.release(this);
    this.template = this.pool.acquire(key, create);
    this.template.handles.add(this);
  }
  dispose() {
    this.pool.release(this);
    this.root.removeFromParent();
  }
}

/** Geometry, outlines and materials are built once per visual state. Repeated
 * homes, trees and walkers share instanced draw calls, with entity IDs retained
 * for picking. Unused construction/animation states have a bounded cache. */
export class ModelPool {
  readonly root = new THREE.Group();
  private templates = new Map<string, Template>();
  private stamp = 0;
  private scratch = new Float64Array(STATE_WORDS);
  private poseScratch = new Float64Array(POSE_WORDS);
  private matrix = new THREE.Matrix4();
  private color = new THREE.Color();
  /// Handles whose world matrix, tint or alpha changed this frame.
  private moved = new Set<ModelHandle>();
  /// Handles that moved last frame. A handle that has since stopped is copied
  /// into the static buffer once; still houses are not visited again.
  private settled = new Set<ModelHandle>();
  /// World-space geometry last baked for a handle, reused while it is still.
  private baked = new Map<ModelHandle, Map<Part, THREE.BufferGeometry>>();
  private serial = new WeakMap<ModelHandle, number>();
  private serialClock = 1;
  /// Merged meshes for the few models that moved this frame.
  private drawMeshes = new Map<string, THREE.Mesh>();
  /// Retained vertex buffers for models that did not move.
  private staticBuckets = new Map<string, StaticBucket>();
  private uploadPending = new Set<StaticBucket>();
  private handleIds = new WeakMap<ModelHandle, number>();
  private nextHandleId = 0;
  readonly viewDirection = new THREE.Vector3(1, 1, 1).normalize();
  readonly time = { value: 0 };
  acquire(key: string, create: () => InkAsset): Template {
    let entry = this.templates.get(key);
    if (!entry) {
      const model = buildAsset(create(), {
        batchFaces: true,
        meshInk: true,
        meshContours: true,
        surfaceEffects: false,
      });
      const parts: Array<Part> = [];
      model.group.updateMatrixWorld(true);
      for (const child of model.group.children) {
        if (!(child instanceof THREE.Mesh))
          throw new Error("Live model ink must be portable mesh geometry");
        const source = child as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
        const color = source.material.color.getHex(THREE.SRGBColorSpace);
        // Instance colour and the handle's alpha carry what the WebGL path
        // injected per material. One shared program stays inside the host's
        // 256 shader-module table.
        const material = sharedMaterial(
          0xffffff,
          source.material.opacity,
          source.material.depthWrite,
        );
        parts.push({ source, material, mesh: null, color });
      }
      entry = {
        key,
        model,
        parts,
        group: new THREE.Group(),
        handles: new Set(),
        capacity: 0,
        alpha: new Float32Array(),
        effects: new Float32Array(),
        hazards: new Float32Array(),
        bounds: new Float32Array(),
        used: ++this.stamp,
        live: [],
        state: new Float64Array(),
        maps: [],
        pose: new Float64Array(),
        count: 0,
      };
      this.templates.set(key, entry);
    }
    entry.used = ++this.stamp;
    return entry;
  }
  release(handle: ModelHandle) {
    if (!handle.template) return;
    handle.template.handles.delete(handle);
    handle.template.used = ++this.stamp;
    handle.template = null;
    this.forget(handle);
  }
  flush() {
    this.moved.clear();
    for (const entry of this.templates.values()) {
      const live = entry.live;
      live.length = 0;
      for (const handle of entry.handles) {
        if (handle.alpha <= 0) continue;
        let visible = true;
        for (let p: THREE.Object3D | null = handle.root; p; p = p.parent)
          if (!p.visible) {
            visible = false;
            break;
          }
        if (visible) live.push(handle);
      }
      if (!live.length) {
        entry.group.removeFromParent();
        continue;
      }
      // Instanced meshes stay off the scene. three's WebGPU backend compiles
      // one shader per InstancedMesh, which fills the host shader table before
      // the town is fully drawn. They exist for raycast picking only.
      let changed = live.length !== entry.count;
      let rewrite = false;
      if (entry.capacity < live.length) {
        const previous = entry.state;
        entry.capacity = 2 ** Math.ceil(Math.log2(Math.max(4, live.length)));
        entry.alpha = new Float32Array(entry.capacity);
        entry.effects = new Float32Array(entry.capacity * 4);
        entry.hazards = new Float32Array(entry.capacity * 4);
        entry.bounds = new Float32Array(entry.capacity * 4);
        entry.state = new Float64Array(entry.capacity * STATE_WORDS);
        entry.state.set(previous);
        entry.pose = new Float64Array(entry.capacity * POSE_WORDS);
        entry.maps = entry.maps.concat(
          Array.from({ length: entry.capacity - entry.maps.length }, () => null),
        );
        for (const part of entry.parts) {
          if (part.mesh) {
            part.mesh.removeFromParent();
            part.mesh.geometry.dispose();
            part.mesh.dispose();
          }
          const geometry = new THREE.BufferGeometry();
          geometry.setIndex(part.source.geometry.index);
          for (const [key, attribute] of Object.entries(part.source.geometry.attributes))
            geometry.setAttribute(key, attribute);
          geometry.setAttribute("inkOpacity", new THREE.InstancedBufferAttribute(entry.alpha, 1));
          geometry.setAttribute(
            "structureState",
            new THREE.InstancedBufferAttribute(entry.effects, 4),
          );
          geometry.setAttribute(
            "structureHazards",
            new THREE.InstancedBufferAttribute(entry.hazards, 4),
          );
          geometry.setAttribute(
            "structureBounds",
            new THREE.InstancedBufferAttribute(entry.bounds, 4),
          );
          geometry.boundingBox = part.source.geometry.boundingBox?.clone() ?? null;
          geometry.boundingSphere = part.source.geometry.boundingSphere?.clone() ?? null;
          part.mesh = new THREE.InstancedMesh(geometry, part.material, entry.capacity);
          part.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
          part.mesh.renderOrder = part.source.renderOrder;
          part.mesh.userData.handles = live;
          part.mesh.matrixAutoUpdate = false;
          part.mesh.updateMatrixWorld();
          entry.group.add(part.mesh);
        }
        changed = true;
        rewrite = true;
      }
      for (let i = 0; i < live.length; i++) {
        const handle = live[i]!;
        if (!rewrite && this.poseStill(handle, entry, i)) continue;
        const state = this.stateOf(handle);
        const at = i * STATE_WORDS;
        let same = !rewrite && entry.maps[i] === handle.colors;
        if (same) {
          for (let k = 0; k < STATE_WORDS; k++) {
            if (entry.state[at + k] !== state[k]!) {
              same = false;
              break;
            }
          }
        }
        if (same) continue;
        entry.state.set(state, at);
        entry.maps[i] = handle.colors;
        changed = true;
        this.moved.add(handle);
        this.serial.set(handle, ++this.serialClock);
        this.rememberPose(handle, entry, i);
        entry.alpha[i] = Math.min(1, Math.max(0, handle.alpha));
        const e = handle.effects;
        entry.effects.set([e.wear, e.care, e.snow, e.burning], i * 4);
        entry.hazards.set([e.fireRisk, e.health, e.order, e.sick], i * 4);
        handle.effectBounds.toArray(entry.bounds, i * 4);
        for (const part of entry.parts) {
          this.matrix.multiplyMatrices(handle.root.matrixWorld, part.source.matrixWorld);
          part.mesh!.setMatrixAt(i, this.matrix);
          this.color.setHex(handle.colors?.get(part.color) ?? part.color).multiply(handle.tint);
          part.mesh!.setColorAt(i, this.color);
        }
      }
      entry.count = live.length;
      if (!changed) continue;
      for (const part of entry.parts) {
        const mesh = part.mesh!;
        mesh.count = live.length;
        mesh.userData.handles = live;
        mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
        mesh.geometry.getAttribute("inkOpacity").needsUpdate = true;
        for (const key of ["structureState", "structureHazards", "structureBounds"])
          mesh.geometry.getAttribute(key).needsUpdate = true;
        mesh.computeBoundingSphere();
      }
    }
    const idle = [...this.templates.values()]
      .filter((e) => !e.handles.size)
      .sort((a, b) => a.used - b.used);
    for (const entry of idle.slice(0, Math.max(0, idle.length - 64))) {
      this.disposeEntry(entry);
      this.templates.delete(entry.key);
    }
    this.syncDraw();
  }

  /// True when the handle and its parent have the same pose, tint and
  /// surface state as the last composed frame. Skips the world-matrix walk.
  private poseStill(handle: ModelHandle, entry: Template, index: number): boolean {
    if (entry.maps[index] !== handle.colors) return false;
    const pose = this.poseOf(handle);
    const at = index * POSE_WORDS;
    for (let k = 0; k < POSE_WORDS; k++) if (entry.pose[at + k] !== pose[k]!) return false;
    return true;
  }

  private rememberPose(handle: ModelHandle, entry: Template, index: number) {
    entry.pose.set(this.poseOf(handle), index * POSE_WORDS);
  }

  private poseOf(handle: ModelHandle): Float64Array {
    const s = this.poseScratch;
    const p = handle.root.position;
    const q = handle.root.quaternion;
    const scale = handle.root.scale;
    const parent = handle.root.parent;
    const pp = parent?.position;
    const pq = parent?.quaternion;
    const e = handle.effects;
    s[0] = p.x;
    s[1] = p.y;
    s[2] = p.z;
    s[3] = q.x;
    s[4] = q.y;
    s[5] = q.z;
    s[6] = q.w;
    s[7] = scale.x;
    s[8] = scale.y;
    s[9] = scale.z;
    s[10] = pp?.x ?? 0;
    s[11] = pp?.y ?? 0;
    s[12] = pp?.z ?? 0;
    s[13] = pq?.x ?? 0;
    s[14] = pq?.y ?? 0;
    s[15] = pq?.z ?? 0;
    s[16] = pq?.w ?? 1;
    s[17] = handle.alpha;
    s[18] = handle.tint.r;
    s[19] = handle.tint.g;
    s[20] = handle.tint.b;
    s[21] = e.wear;
    s[22] = e.care;
    s[23] = e.snow;
    s[24] = e.burning;
    s[25] = e.fireRisk;
    s[26] = e.health;
    s[27] = e.order;
    s[28] = e.sick;
    s[29] = handle.effectBounds.x;
    s[30] = handle.effectBounds.y;
    s[31] = handle.effectBounds.z;
    s[32] = handle.effectBounds.w;
    return s;
  }

  /// The world matrix, tint and surface state of one handle as `STATE_WORDS`
  /// numbers, written into a reused scratch array. An instance whose numbers
  /// are unchanged does not need its attributes written again.
  private stateOf(handle: ModelHandle): Float64Array {
    const s = this.scratch;
    handle.root.updateWorldMatrix(true, false);
    const elements = handle.root.matrixWorld.elements;
    for (let i = 0; i < 16; i++) s[i] = elements[i]!;
    const e = handle.effects;
    s[16] = handle.alpha;
    s[17] = handle.tint.r;
    s[18] = handle.tint.g;
    s[19] = handle.tint.b;
    s[20] = e.wear;
    s[21] = e.care;
    s[22] = e.snow;
    s[23] = e.burning;
    s[24] = e.fireRisk;
    s[25] = e.health;
    s[26] = e.order;
    s[27] = e.sick;
    s[28] = handle.effectBounds.x;
    s[29] = handle.effectBounds.y;
    s[30] = handle.effectBounds.z;
    s[31] = handle.effectBounds.w;
    return s;
  }

  /// Bake one part into world space with a vertex colour, or reuse the bake
  /// from the last time this handle moved. Faces and ink cylinders do not share
  /// attributes, so everything is reduced to position, normal and colour before
  /// the batches are merged.
  private bake(handle: ModelHandle, part: Part): THREE.BufferGeometry {
    let byPart = this.baked.get(handle);
    if (!byPart) {
      byPart = new Map();
      this.baked.set(handle, byPart);
    }
    if (!this.moved.has(handle)) {
      const cached = byPart.get(part);
      if (cached) return cached;
    }
    byPart.get(part)?.dispose();
    const source = part.source.geometry;
    const geometry = source.index ? source.toNonIndexed() : source.clone();
    this.matrix.multiplyMatrices(handle.root.matrixWorld, part.source.matrixWorld);
    geometry.applyMatrix4(this.matrix);
    for (const name of Object.keys(geometry.attributes)) {
      if (name !== "position" && name !== "normal") geometry.deleteAttribute(name);
    }
    if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
    geometry.morphAttributes = {};
    const count = geometry.getAttribute("position").count;
    const colors = new Float32Array(count * 4);
    this.color.setHex(handle.colors?.get(part.color) ?? part.color).multiply(handle.tint);
    const alpha = Math.min(1, Math.max(0, handle.alpha)) * part.material.opacity;
    for (let i = 0; i < count; i++) {
      const at = i * 4;
      colors[at] = this.color.r;
      colors[at + 1] = this.color.g;
      colors[at + 2] = this.color.b;
      colors[at + 3] = alpha;
    }
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 4));
    byPart.set(part, geometry);
    return geometry;
  }

  /// Still models are appended into a retained vertex buffer. Rebuilding that
  /// buffer from every part on each new house was the frame hitch: one added
  /// building copied the whole town. Movers are few and stay on a small mesh
  /// that is merged only for them.
  private syncDraw() {
    const dynamic = new Map<
      string,
      { geos: Array<THREE.BufferGeometry>; transparent: boolean; ink: boolean }
    >();
    const instanced = new Set<Template>();
    for (const handle of this.moved) {
      const entry = handle.template;
      if (!entry) continue;
      // A template whose instances all moved (a walker, a flag) is already an
      // InstancedMesh. Drawing that is a matrix write. Baking it into a fresh
      // geometry every frame was the remaining 15 ms.
      let allMoved = true;
      for (const other of entry.live)
        if (!this.moved.has(other)) {
          allMoved = false;
          break;
        }
      if (allMoved) {
        instanced.add(entry);
        this.dropStatic(handle);
        if (entry.group.parent !== this.root) this.root.add(entry.group);
        continue;
      }
      this.dropStatic(handle);
      this.collect(handle, dynamic, true);
    }
    for (const entry of this.templates.values()) {
      if (instanced.has(entry)) continue;
      if (entry.group.parent === this.root) entry.group.removeFromParent();
    }
    for (const handle of this.settled) {
      if (this.moved.has(handle) || handle.template === null || instanced.has(handle.template))
        continue;
      this.collect(handle, dynamic, false);
    }
    this.settled.clear();
    for (const handle of this.moved) if (!instanced.has(handle.template!)) this.settled.add(handle);
    for (const bucket of this.uploadPending) this.upload(bucket);
    this.uploadPending.clear();
    for (const [key, bucket] of dynamic)
      this.publish(key, bucket.geos, bucket.transparent, bucket.ink);
    if (dynamic.size === 0) {
      for (const mesh of this.drawMeshes.values()) mesh.visible = false;
    }
  }

  /// `moving` bakes into the small per-frame mesh. Otherwise the part is
  /// appended to the retained buffer and not drawn again until it moves.
  private collect(
    handle: ModelHandle,
    dynamic: Map<string, { geos: Array<THREE.BufferGeometry>; transparent: boolean; ink: boolean }>,
    moving: boolean,
  ) {
    const entry = handle.template;
    if (!entry || !entry.live.includes(handle)) return;
    for (let pi = 0; pi < entry.parts.length; pi++) {
      const part = entry.parts[pi]!;
      const ink = part.source.renderOrder > 0 || part.material.depthWrite === false;
      const transparent = part.material.opacity < 1 || handle.alpha < 0.999;
      const kind = `${ink ? "ink" : "fill"}/${transparent ? "t" : "o"}`;
      if (moving) {
        const baked = this.bake(handle, part);
        if (baked.getAttribute("position").count === 0) continue;
        const key = `${kind}/d`;
        const bucket = dynamic.get(key) ?? { geos: [], transparent, ink };
        bucket.geos.push(baked);
        dynamic.set(key, bucket);
        continue;
      }
      this.patchStatic(
        `${kind}/s`,
        `${this.handleId(handle)}:${pi}`,
        handle,
        part,
        transparent,
        ink,
      );
    }
  }

  private dropStatic(handle: ModelHandle) {
    const entry = handle.template;
    if (!entry) return;
    const hid = this.handleIds.get(handle);
    if (hid === undefined) return;
    for (let pi = 0; pi < entry.parts.length; pi++) {
      const id = `${hid}:${pi}`;
      for (const bucket of this.staticBuckets.values()) {
        const slot = bucket.slots.get(id);
        if (!slot) continue;
        this.blank(bucket, slot);
        bucket.slots.delete(id);
        this.uploadPending.add(bucket);
      }
    }
  }

  private handleId(handle: ModelHandle): number {
    let id = this.handleIds.get(handle);
    if (id === undefined) {
      id = ++this.nextHandleId;
      this.handleIds.set(handle, id);
    }
    return id;
  }

  /// Copy one still part into the retained buffer. An unchanged slot is left
  /// alone, so a frame that only moves a walker does not touch the town mesh.
  private patchStatic(
    key: string,
    id: string,
    handle: ModelHandle,
    part: Part,
    transparent: boolean,
    ink: boolean,
  ) {
    let bucket = this.staticBuckets.get(key);
    if (!bucket) {
      const mesh = new THREE.Mesh(new THREE.BufferGeometry(), drawMaterial(transparent));
      mesh.name = key;
      mesh.renderOrder = ink ? 2 : 0;
      mesh.frustumCulled = false;
      this.root.add(mesh);
      bucket = {
        mesh,
        positions: new Float32Array(0),
        normals: new Float32Array(0),
        colors: new Float32Array(0),
        used: 0,
        slots: new Map(),
        dirtyFrom: 0,
        dirtyTo: 0,
        grown: false,
      };
      this.staticBuckets.set(key, bucket);
    }
    const serial = this.serial.get(handle) ?? 0;
    const existing = bucket.slots.get(id);
    if (existing && existing.serial === serial) {
      bucket.mesh.visible = true;
      return;
    }
    const geometry = this.bake(handle, part);
    const count = geometry.getAttribute("position").count;
    if (count === 0) return;
    let slot = existing;
    if (!slot || slot.count !== count) {
      if (slot) this.blank(bucket, slot);
      this.grow(bucket, count);
      slot = { start: bucket.used, count, serial };
      bucket.used += count;
      bucket.slots.set(id, slot);
    } else slot.serial = serial;
    const position = geometry.getAttribute("position").array as Float32Array;
    const normal = geometry.getAttribute("normal").array as Float32Array;
    const color = geometry.getAttribute("color").array as Float32Array;
    bucket.positions.set(position.subarray(0, count * 3), slot.start * 3);
    bucket.normals.set(normal.subarray(0, count * 3), slot.start * 3);
    bucket.colors.set(color.subarray(0, count * 4), slot.start * 4);
    bucket.dirtyFrom = Math.min(bucket.dirtyFrom, slot.start);
    bucket.dirtyTo = Math.max(bucket.dirtyTo, slot.start + count);
    this.uploadPending.add(bucket);
    bucket.mesh.visible = true;
  }

  private grow(bucket: StaticBucket, count: number) {
    const need = bucket.used + count;
    if (need <= bucket.positions.length / 3) return;
    const next = 2 ** Math.ceil(Math.log2(Math.max(256, need)));
    const positions = new Float32Array(next * 3);
    const normals = new Float32Array(next * 3);
    const colors = new Float32Array(next * 4);
    positions.set(bucket.positions.subarray(0, bucket.used * 3));
    normals.set(bucket.normals.subarray(0, bucket.used * 3));
    colors.set(bucket.colors.subarray(0, bucket.used * 4));
    bucket.positions = positions;
    bucket.normals = normals;
    bucket.colors = colors;
    bucket.grown = true;
  }

  private blank(bucket: StaticBucket, slot: StaticSlot) {
    bucket.positions.fill(0, slot.start * 3, (slot.start + slot.count) * 3);
    bucket.normals.fill(0, slot.start * 3, (slot.start + slot.count) * 3);
    bucket.colors.fill(0, slot.start * 4, (slot.start + slot.count) * 4);
    bucket.dirtyFrom = Math.min(bucket.dirtyFrom, slot.start);
    bucket.dirtyTo = Math.max(bucket.dirtyTo, slot.start + slot.count);
  }

  private upload(bucket: StaticBucket) {
    const geometry = bucket.mesh.geometry;
    if (bucket.grown || geometry.getAttribute("position") === undefined) {
      geometry.setAttribute("position", new THREE.BufferAttribute(bucket.positions, 3));
      geometry.setAttribute("normal", new THREE.BufferAttribute(bucket.normals, 3));
      geometry.setAttribute("color", new THREE.BufferAttribute(bucket.colors, 4));
      bucket.grown = false;
    } else {
      const start = bucket.dirtyFrom;
      const count = bucket.dirtyTo - bucket.dirtyFrom;
      for (const name of ["position", "normal", "color"] as const) {
        const attribute = geometry.getAttribute(name);
        if (!(attribute instanceof THREE.BufferAttribute)) continue;
        attribute.clearUpdateRanges();
        attribute.addUpdateRange(start * attribute.itemSize, count * attribute.itemSize);
        attribute.needsUpdate = true;
      }
    }
    geometry.setDrawRange(0, bucket.used);
    bucket.dirtyFrom = Number.POSITIVE_INFINITY;
    bucket.dirtyTo = 0;
  }

  private publish(
    key: string,
    geos: Array<THREE.BufferGeometry>,
    transparent: boolean,
    ink: boolean,
  ) {
    let mesh = this.drawMeshes.get(key);
    if (!mesh) {
      mesh = new THREE.Mesh(new THREE.BufferGeometry(), drawMaterial(transparent));
      mesh.name = key;
      mesh.renderOrder = ink ? 2 : 0;
      mesh.frustumCulled = false;
      this.root.add(mesh);
      this.drawMeshes.set(key, mesh);
    }
    if (!geos.length) {
      mesh.visible = false;
      return;
    }
    const merged = mergeGeometries(geos, false);
    if (!merged) {
      mesh.visible = false;
      return;
    }
    mesh.geometry.dispose();
    mesh.geometry = merged;
    mesh.visible = true;
    merged.computeBoundingSphere();
  }

  private forget(handle: ModelHandle) {
    const geos = this.baked.get(handle);
    if (!geos) return;
    for (const geometry of geos.values()) geometry.dispose();
    this.baked.delete(handle);
    this.serial.delete(handle);
  }

  pickables(): Array<THREE.Object3D> {
    const out: Array<THREE.Object3D> = [];
    for (const entry of this.templates.values()) {
      let pickable = false;
      for (const handle of entry.handles)
        if (handle.entity !== null) {
          pickable = true;
          break;
        }
      if (!pickable) continue;
      for (const part of entry.parts) if (part.mesh) out.push(part.mesh);
    }
    return out;
  }
  stats() {
    let models = 0;
    for (const entry of this.templates.values()) models += entry.handles.size;
    let batches = 0;
    for (const mesh of this.drawMeshes.values()) if (mesh.visible) batches++;
    for (const bucket of this.staticBuckets.values()) if (bucket.mesh.visible) batches++;
    return { templates: this.templates.size, models, batches };
  }
  private disposeEntry(entry: Template) {
    entry.group.removeFromParent();
    for (const part of entry.parts) {
      part.mesh?.geometry.dispose();
      part.mesh?.dispose();
      // `part.material` is shared (`sharedMaterial`): disposing it here would
      // clear the program every other batch using that colour compiles from.
    }
    entry.model.dispose();
  }
  dispose() {
    for (const entry of this.templates.values()) this.disposeEntry(entry);
    this.templates.clear();
    for (const handle of this.baked.keys()) this.forget(handle);
    for (const mesh of this.drawMeshes.values()) {
      mesh.geometry.dispose();
      mesh.removeFromParent();
    }
    this.drawMeshes.clear();
    for (const bucket of this.staticBuckets.values()) {
      bucket.mesh.geometry.dispose();
      bucket.mesh.removeFromParent();
    }
    this.staticBuckets.clear();
    this.uploadPending.clear();
  }
}
