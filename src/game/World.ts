import * as THREE from 'three';
import { Effects } from './Effects';
import { ARENA, FOOTPRINT_SCALE, HEAVY, HEIGHT_SCALE } from './config';
import {
  LOW_COVER_BANDS,
  LOW_COVER_CLEARANCE,
  MONOLITHS,
  PLAZA_RADIUS,
  WEDGE,
  type Tone,
} from './layout';
import { assessFiringLane, type FiringLane } from './AttackSight';
import { PROJECTILES, projectileOf, type AttackId } from './combat';

/** How far short of the target (m) a projectile may meet the ground and still count as a hit. */
const GROUND_MISS = { fire: 0.8, missile: 1, hammer: 3.2, vortex: 3.2, player: 0 } as const;
/** Broad-phase cell size for the collider grid: near the width of a voxel column run. */
const OBSTACLE_CELL = 4;
import { DestructibleVolume, TerrainDeformation, type Cell } from './destruction';

interface FallingSection {
  root: THREE.Group;
  geometry: THREE.BoxGeometry;
  delay: number;
  age: number;
  cellCount: number;
  velocity: THREE.Vector3;
  angular: THREE.Vector3;
  minY: number;
  landed: boolean;
}
import { seededRandom, firstSolidSpan, type Obstacle, type Point3 } from './math';
import { gridCell, warpAxis } from './terrainGrid';
import { concreteSurface, stoneSurface, triplanarMaterial } from './materials';

function skyTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 2048;
  canvas.height = 1024;
  const c = canvas.getContext('2d')!;
  const gradient = c.createLinearGradient(0, 0, 0, 850);
  gradient.addColorStop(0, '#3264a5');
  gradient.addColorStop(0.4, '#4e89c4');
  gradient.addColorStop(0.59, '#85b2d3');
  gradient.addColorStop(0.69, '#c4d6df');
  gradient.addColorStop(1, '#a8b8c0');
  c.fillStyle = gradient;
  c.fillRect(0, 0, 2048, 1024);
  const random = seededRandom(38);
  for (let cloud = 0; cloud < 45; cloud++) {
    const x = random() * 2048,
      y = 230 + random() * 230,
      span = 45 + random() * 130;
    for (let j = 0; j < 12; j++) {
      const px = x + (random() - 0.5) * span * 2.2,
        py = y + (random() - 0.5) * span * 0.4;
      const r = 12 + random() * span * 0.42;
      const glow = c.createRadialGradient(px, py, 0, px, py, r);
      glow.addColorStop(0, 'rgba(250,250,242,0.42)');
      glow.addColorStop(0.5, 'rgba(244,247,243,0.25)');
      glow.addColorStop(1, 'rgba(242,247,246,0)');
      c.fillStyle = glow;
      c.fillRect(px - r, py - r, r * 2, r * 2);
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function labelTexture(title: string, subtitle: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const c = canvas.getContext('2d')!;
  c.fillStyle = '#d1d4cf';
  c.globalAlpha = 0.65;
  c.font = 'bold 145px sans-serif';
  c.fillText(title, 24, 155);
  c.font = '17px monospace';
  c.fillText(subtitle, 30, 207);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

let contactMap: THREE.CanvasTexture | undefined;
export function contactShadowTexture(): THREE.CanvasTexture {
  if (contactMap) return contactMap;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const c = canvas.getContext('2d')!;
  const gradient = c.createRadialGradient(64, 64, 12, 64, 64, 64);
  gradient.addColorStop(0, 'rgba(0,0,0,0.5)');
  gradient.addColorStop(0.42, 'rgba(0,0,0,0.32)');
  gradient.addColorStop(1, 'rgba(0,0,0,0)');
  c.fillStyle = gradient;
  c.fillRect(0, 0, 128, 128);
  contactMap = new THREE.CanvasTexture(canvas);
  return contactMap;
}

export class World {
  obstacles: Obstacle[] = [];
  /**
   * Uniform XZ broad-phase over `obstacles`. Destruction can grow the collider list from
   * dozens to many hundreds mid-duel; without this, every projectile substep, body resolve
   * and ground probe scanned the whole list every tick, so a long round got slower the more
   * of the city had been smashed (a fresh duel always felt fine). Rebuilt with the colliders.
   */
  private obstacleCells = new Map<number, Obstacle[]>();
  private obstacleQueryMark = 0;
  private fallingSections: FallingSection[] = [];
  readonly sun: THREE.DirectionalLight;
  readonly terrain = new TerrainDeformation();
  private buildings: {
    mesh: THREE.Mesh;
    volume: DestructibleVolume;
    fragments?: THREE.InstancedMesh;
  }[] = [];
  private fixedObstacles: Obstacle[] = [];
  /** Parapets and floor bands, with the buildings they belong to and the pose of each piece: a
   *  broken host scales its pieces away, and an arena reset stamps them back. */
  private trimBatches: {
    mesh: THREE.InstancedMesh;
    ids: number[];
    poses: THREE.Matrix4[];
    hidden: boolean;
  }[] = [];
  private sky: THREE.Mesh;
  private ground: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial>;
  private fragmentStamp = new THREE.Object3D();
  private contactShadows: THREE.InstancedMesh;
  private intactBatches: { mesh: THREE.InstancedMesh; ids: number[] }[] = [];
  private wallLabel: THREE.Mesh;
  private labelBuilding = 0;
  constructor(
    private scene: THREE.Scene,
    private fx: Effects,
  ) {
    scene.background = new THREE.Color('#b4cbd6');
    scene.fog = new THREE.Fog('#b6c5cf', 230, 720);
    this.sky = new THREE.Mesh(
      new THREE.SphereGeometry(540, 32, 20),
      new THREE.MeshBasicMaterial({
        map: skyTexture(),
        side: THREE.BackSide,
        fog: false,
        depthWrite: false,
      }),
    );
    scene.add(this.sky);
    scene.add(new THREE.HemisphereLight('#d5ebff', '#646365', 2.1));
    this.sun = new THREE.DirectionalLight('#fff3d8', 2.8);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    // The shadow frustum follows the player (see focusShadow) instead of covering the whole
    // 284 m arena: ~8 cm per texel around the action instead of ~15 cm, so the ground contact
    // of walls no longer breaks into a jagged dark staircase.
    const shadowSpan = ARENA.shadowSpan;
    this.sun.shadow.camera.left = this.sun.shadow.camera.bottom = -shadowSpan;
    this.sun.shadow.camera.right = this.sun.shadow.camera.top = shadowSpan;
    this.sun.shadow.camera.near = 1;
    this.sun.shadow.camera.far = 300;
    this.sun.shadow.normalBias = 0.02;
    this.sun.shadow.bias = -0.0001;
    this.sun.shadow.radius = 2.5;
    scene.add(this.sun, this.sun.target);
    this.focusShadow(new THREE.Vector3());
    // The floor is one shared surface: a slab albedo with its joints carved into a normal map, so
    // the sun rakes across the plaza instead of washing it flat. The survey grid that has always
    // given this ground its scale is drawn inside the slab pattern.
    const plaza = stoneSurface();
    const floor = new THREE.MeshStandardMaterial({
      map: plaza.map.clone(),
      normalMap: plaza.normalMap,
      roughnessMap: plaza.roughnessMap,
      roughness: 1,
      metalness: 0,
      normalScale: new THREE.Vector2(0.65, 0.65),
    });
    floor.map!.repeat.set(162, 162);
    const outer = new THREE.Shape(),
      span = 900;
    outer.moveTo(-span, -span);
    outer.lineTo(span, -span);
    outer.lineTo(span, span);
    outer.lineTo(-span, span);
    outer.closePath();
    const hole = new THREE.Path();
    hole.moveTo(-ARENA.terrainHalf, -ARENA.terrainHalf);
    hole.lineTo(-ARENA.terrainHalf, ARENA.terrainHalf);
    hole.lineTo(ARENA.terrainHalf, ARENA.terrainHalf);
    hole.lineTo(ARENA.terrainHalf, -ARENA.terrainHalf);
    hole.closePath();
    outer.holes.push(hole);
    const outerGeometry = new THREE.ShapeGeometry(outer);
    const outerPositions = outerGeometry.attributes.position,
      outerUV = outerGeometry.attributes.uv;
    for (let i = 0; i < outerPositions.count; i++)
      outerUV.setXY(
        i,
        (outerPositions.getX(i) + span) / (span * 2),
        (outerPositions.getY(i) + span) / (span * 2),
      );
    const outerGround = new THREE.Mesh(outerGeometry, floor);
    outerGround.rotation.x = -Math.PI / 2;
    outerGround.receiveShadow = true;
    scene.add(outerGround);
    const innerMap = plaza.map.clone();
    innerMap.repeat.set(ARENA.terrainHalf / 4, ARENA.terrainHalf / 4);
    innerMap.needsUpdate = true;
    const terrainGeometry = new THREE.PlaneGeometry(
      ARENA.terrainHalf * 2,
      ARENA.terrainHalf * 2,
      ARENA.terrainSegments,
      ARENA.terrainSegments,
    );
    // Adaptive tessellation: dense where craters and skids happen, coarse towards the rim.
    {
      const position = terrainGeometry.attributes.position,
        uv = terrainGeometry.attributes.uv,
        half = ARENA.terrainHalf;
      for (let i = 0; i < position.count; i++) {
        const x = warpAxis(position.getX(i) / half) * half,
          y = warpAxis(position.getY(i) / half) * half;
        position.setXY(i, x, y);
        // Half a heavy joint off the origin: the floor is textured in world space, and with no
        // offset a joint lands exactly on x = 0 and z = 0 — which, from the spawn point, runs
        // away from the eye as one hard line straight through the middle of the screen.
        uv.setXY(i, (x + half) / (half * 2) + 0.25, (y + half) / (half * 2) + 0.25);
      }
      position.needsUpdate = uv.needsUpdate = true;
    }
    this.ground = new THREE.Mesh(
      terrainGeometry,
      new THREE.MeshStandardMaterial({
        map: innerMap,
        normalMap: plaza.normalMap,
        roughnessMap: plaza.roughnessMap,
        normalScale: new THREE.Vector2(0.7, 0.7),
        roughness: 1,
        vertexColors: true,
      }),
    );
    const colors = new Float32Array(this.ground.geometry.attributes.position.count * 3).fill(1);
    this.ground.geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.receiveShadow = true;
    scene.add(this.ground);
    // Three tones, one surface: board-formed concrete sampled in world space, so a 6 m cover wall
    // and a 44 m tower carry the same grain and the same dirt at their feet.
    const concrete = concreteSurface();
    const material = triplanarMaterial({
      surface: concrete,
      color: '#929695',
      roughness: 0.9,
      metalness: 0.035,
      grime: 0.5,
      grimeHeight: 3.4,
    });
    const dark = triplanarMaterial({
      surface: concrete,
      color: '#515d69',
      roughness: 0.93,
      metalness: 0.02,
      grime: 0.42,
      grimeHeight: 2.8,
    });
    const light = triplanarMaterial({
      surface: concrete,
      color: '#a7aaa8',
      roughness: 0.89,
      metalness: 0.03,
      grime: 0.55,
      grimeHeight: 3.8,
    });
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const block = (
      x: number,
      z: number,
      w: number,
      h: number,
      d: number,
      m = material,
      lean = 0,
    ) => {
      const mesh = new THREE.Mesh(geometry, m);
      mesh.position.set(x, h * 0.5, z);
      mesh.scale.set(w, h, d);
      mesh.rotation.z = lean;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      // Intact blocks share three instanced draws; this mesh stores only their transforms.
      mesh.updateMatrixWorld();
      const box = new THREE.Box3().setFromObject(mesh);
      const bounds: Obstacle = {
        minX: box.min.x,
        maxX: box.max.x,
        minZ: box.min.z,
        maxZ: box.max.z,
        bottom: 0,
        top: box.max.y,
        owner: this.buildings.length,
      };
      // Bigger monoliths use slightly larger voxels so a single block stays near 2k cells.
      const cell = Math.max(1.6, Math.min(2.4, Math.cbrt((w * h * d) / 1800)));
      const volume = new DestructibleVolume(bounds, this.buildings.length, cell);
      this.buildings.push({ mesh, volume });
      this.obstacles.push(bounds);
      return mesh;
    };
    // The city is defined in layout.ts: a clear plaza, a hand-placed inner ring and two
    // seeded outer rings of broad, destructible monoliths with wide corridors between them.
    const tones: Record<Tone, THREE.MeshStandardMaterial> = { stone: material, dark, light };
    MONOLITHS.forEach((m, i) => {
      if (m.name === 'slab') this.labelBuilding = i;
      block(m.x, m.z, m.w, m.h, m.d, tones[m.tone], m.lean ?? 0);
    });
    // The tilted prism keeps the intentionally simple greybox silhouette of the reference.
    const wedge = new THREE.Mesh(new THREE.ConeGeometry(WEDGE.radius, WEDGE.height, 4), light);
    wedge.position.set(WEDGE.x, WEDGE.height / 2, WEDGE.z);
    wedge.rotation.y = Math.PI / 4;
    wedge.castShadow = true;
    wedge.receiveShadow = true;
    scene.add(wedge);
    const half = WEDGE.radius * 0.7071;
    this.fixedObstacles.push({
      minX: WEDGE.x - half,
      maxX: WEDGE.x + half,
      minZ: WEDGE.z - half,
      maxZ: WEDGE.z + half,
      top: WEDGE.height * 0.94,
    });
    // Low cover in the gaps between the rings: 1.5–2.6 m walls to duck behind on foot, low
    // enough for every flight route to pass over, each slid along its spoke until it sits well
    // clear of the monoliths and the main lanes — never into the plaza.
    const coverLayout = seededRandom(2201);
    const lowCover = (angle: number, radius: number, index: number) => {
      const long = (6 + coverLayout() * 4) * 1.6,
        height = 1.5 + coverLayout() * 1.1,
        thin = (1.2 + coverLayout() * 0.6) * 1.6,
        eastWest = Math.abs(Math.cos(angle)) > Math.abs(Math.sin(angle)),
        [w, d] = eastWest ? [thin, long] : [long, thin];
      const offsets = [0, 3, -3, 6, -6, 9, -9, 12, 15, 18, 21, 24, 27, 30];
      for (const offset of offsets) {
        const r = radius + offset,
          x = Math.cos(angle) * r,
          z = Math.sin(angle) * r,
          c = LOW_COVER_CLEARANCE;
        if (r < PLAZA_RADIUS + 6 || Math.max(Math.abs(x), Math.abs(z)) > ARENA.halfSize - 14)
          continue;
        const clear = [...this.obstacles, ...this.fixedObstacles].every(
          (o) =>
            x + w / 2 + c < o.minX ||
            x - w / 2 - c > o.maxX ||
            z + d / 2 + c < o.minZ ||
            z - d / 2 - c > o.maxZ,
        );
        if (!clear || Math.abs(x) < 8 || Math.abs(z) < 8) continue;
        block(x, z, w, height, d, index % 2 ? light : material);
        return;
      }
    };
    for (const band of LOW_COVER_BANDS)
      for (let i = 0; i < band.count; i++)
        lowCover((i / band.count) * Math.PI * 2 + band.phase, band.radius, i);
    for (const m of [material, dark, light]) {
      const ids = this.buildings.flatMap((b, i) => (b.mesh.material === m ? [i] : []));
      const mesh = new THREE.InstancedMesh(geometry, m, ids.length);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      this.intactBatches.push({ mesh, ids });
      scene.add(mesh);
    }
    this.updateIntactBatches();
    this.obstacles.push(...this.fixedObstacles);
    const random = seededRandom(137);
    const skyline = new THREE.InstancedMesh(geometry, material, 30),
      tower = new THREE.Object3D();
    for (let i = 0; i < 30; i++) {
      const a = (i / 30) * Math.PI * 2,
        r = ARENA.halfSize + 24 + random() * 46,
        h = (28 + random() * 34) * HEIGHT_SCALE;
      tower.scale.set(
        (12 + random() * 12) * FOOTPRINT_SCALE,
        h,
        (10 + random() * 10) * FOOTPRINT_SCALE,
      );
      tower.position.set(Math.cos(a) * r, h * 0.5, Math.sin(a) * r);
      tower.updateMatrix();
      skyline.setMatrixAt(i, tower.matrix);
    }
    scene.add(skyline);
    this.addTrims(scene, material, light);
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(ARENA.halfSize - 0.4, ARENA.halfSize - 0.25, 192),
      new THREE.MeshBasicMaterial({
        color: '#d4dfd9',
        transparent: true,
        opacity: 0.65,
        side: THREE.DoubleSide,
      }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.015;
    scene.add(ring);
    const innerRing = new THREE.Mesh(
      new THREE.RingGeometry(9.4, 9.43, 96),
      new THREE.MeshBasicMaterial({
        color: '#e0e3d9',
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.6,
      }),
    );
    innerRing.rotation.x = -Math.PI / 2;
    innerRing.position.set(-2, 0.025, -2);
    scene.add(innerRing);
    const marker = new THREE.Mesh(
      new THREE.PlaneGeometry(4.8, 2.4),
      new THREE.MeshBasicMaterial({
        map: labelTexture('01', 'H E A   /   T E S T   S I T E'),
        transparent: true,
        depthWrite: false,
      }),
    );
    marker.position.set(
      MONOLITHS[this.labelBuilding].x,
      3.5,
      this.buildings[this.labelBuilding].volume.bounds.maxZ + 0.02,
    );
    this.wallLabel = marker;
    scene.add(marker);
    const groundMark = new THREE.Mesh(
      new THREE.PlaneGeometry(4.8, 2.4),
      new THREE.MeshBasicMaterial({
        map: labelTexture('HEA', 'M O T I O N   I S   E V E R Y T H I N G'),
        transparent: true,
        depthWrite: false,
        opacity: 0.3,
      }),
    );
    groundMark.rotation.x = -Math.PI / 2;
    groundMark.position.set(1, 0.022, 13);
    scene.add(groundMark);
    this.addScars(random);
    // One instanced draw retains ground contact even with real-time shadows disabled on mobile.
    this.contactShadows = new THREE.InstancedMesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({
        map: contactShadowTexture(),
        color: '#26323a',
        transparent: true,
        opacity: 0.45,
        depthWrite: false,
      }),
      this.obstacles.length,
    );
    this.contactShadows.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.contactShadows.frustumCulled = false;
    scene.add(this.contactShadows);
    this.updateContactShadows();
    this.buildObstacleGrid();
  }
  /**
   * A parapet on every monolith and a floor band on every other one: two instanced draws of thin
   * boxes that give the blocks a storey rhythm and, more usefully, something of known size to read
   * the arena against from across the plaza.
   */
  private addTrims(
    scene: THREE.Scene,
    material: THREE.MeshStandardMaterial,
    light: THREE.MeshStandardMaterial,
  ) {
    const geometry = new THREE.BoxGeometry(1, 1, 1),
      stamp = new THREE.Object3D();
    const bands = [
      { tone: material, height: 0.5, depth: 0.34, every: 1 },
      { tone: light, height: 0.22, depth: 0.2, every: 2 },
    ];
    for (const band of bands) {
      const ids = this.buildings.flatMap((_, i) => (i % band.every === 0 ? [i] : [])),
        mesh = new THREE.InstancedMesh(geometry, band.tone, ids.length),
        poses: THREE.Matrix4[] = [];
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      ids.forEach((id, i) => {
        const bounds = this.buildings[id].volume.bounds,
          w = bounds.maxX - bounds.minX + band.depth * 2,
          d = bounds.maxZ - bounds.minZ + band.depth * 2;
        stamp.position.set(
          (bounds.minX + bounds.maxX) / 2,
          bounds.top - band.height * 0.5,
          (bounds.minZ + bounds.maxZ) / 2,
        );
        stamp.rotation.set(0, 0, 0);
        stamp.scale.set(w, band.height, d);
        stamp.updateMatrix();
        mesh.setMatrixAt(i, stamp.matrix);
        poses.push(stamp.matrix.clone());
      });
      mesh.instanceMatrix.needsUpdate = true;
      scene.add(mesh);
      this.trimBatches.push({ mesh, ids, poses, hidden: false });
    }
  }
  private updateIntactBatches() {
    const hidden = new THREE.Matrix4().makeScale(0, 0, 0);
    for (const batch of this.intactBatches) {
      batch.ids.forEach((id, i) => {
        const b = this.buildings[id];
        batch.mesh.setMatrixAt(i, b.volume.damaged ? hidden : b.mesh.matrixWorld);
      });
      batch.mesh.instanceMatrix.needsUpdate = true;
    }
    for (const batch of this.trimBatches) {
      const damaged = batch.ids.some((id) => this.buildings[id].volume.damaged);
      if (damaged === batch.hidden) continue;
      batch.hidden = damaged;
      batch.ids.forEach((_, i) => batch.mesh.setMatrixAt(i, damaged ? hidden : batch.poses[i]));
      batch.mesh.instanceMatrix.needsUpdate = true;
    }
  }
  get buildingCount() {
    return this.buildings.length;
  }
  get fallingSectionCount() {
    return this.fallingSections.length;
  }
  get fallingCellCount() {
    return this.fallingSections.reduce((sum, section) => sum + section.cellCount, 0);
  }
  private updateContactShadows() {
    const original = [...this.buildings.map((b) => b.volume.bounds), ...this.fixedObstacles];
    original.forEach((obstacle, i) => {
      const body = this.buildings[i];
      const alive = body
        ? body.volume.cells.filter((c) => c.alive).length / body.volume.cells.length
        : 1;
      const stamp = this.fragmentStamp;
      stamp.position.set(
        (obstacle.minX + obstacle.maxX) / 2,
        0.019,
        (obstacle.minZ + obstacle.maxZ) / 2,
      );
      stamp.rotation.set(-Math.PI / 2, 0, 0);
      stamp.scale.set(
        (obstacle.maxX - obstacle.minX) * 2.1 * Math.sqrt(alive),
        (obstacle.maxZ - obstacle.minZ) * 2.1 * Math.sqrt(alive),
        1,
      );
      stamp.updateMatrix();
      this.contactShadows.setMatrixAt(i, stamp.matrix);
    });
    this.contactShadows.instanceMatrix.needsUpdate = true;
  }
  private addScars(random: () => number) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const c = canvas.getContext('2d')!;
    for (let i = 0; i < 34; i++) {
      const x = 55 + random() * 145,
        y = 55 + random() * 145,
        r = 14 + random() * 43;
      const g = c.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, 'rgba(37,41,43,0.15)');
      g.addColorStop(0.5, 'rgba(52,55,57,0.12)');
      g.addColorStop(1, 'rgba(52,55,57,0)');
      c.fillStyle = g;
      c.fillRect(x - r, y - r, r * 2, r * 2);
    }
    const texture = new THREE.CanvasTexture(canvas);
    const material = new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      depthWrite: false,
      color: '#60646a',
      opacity: 0.65,
    });
    for (const [x, z, s] of [
      [4, 8, 7],
      [-8, 4, 5],
      [10, -7, 6],
      [-1, -4, 5],
    ]) {
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(s, s), material);
      mesh.rotation.x = -Math.PI / 2;
      mesh.rotation.z = random() * 6;
      mesh.position.set(x, 0.026, z);
      this.scene.add(mesh);
    }
    // Decorative rubble strip across the centre. Kept close to the ground tone: from a
    // distance the old darker pieces merged into what read as a jagged shadow artefact.
    const rubble = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ color: '#868d91', roughness: 1 }),
      130,
    );
    const obj = new THREE.Object3D();
    for (let i = 0; i < 130; i++) {
      const t = (i / 130) * 20 - 10,
        s = 0.055 + random() * 0.19;
      obj.position.set(t, s * 0.5, Math.sin(t * 0.27) * 2 + 1.6 + (random() - 0.5) * 0.45);
      obj.scale.set(s, s * (0.4 + random()), s * 1.3);
      obj.rotation.set(random(), random() * 6, random());
      obj.updateMatrix();
      rubble.setMatrixAt(i, obj.matrix);
    }
    rubble.receiveShadow = true;
    this.scene.add(rubble);
  }
  setQuality(low: boolean) {
    this.sun.castShadow = !low;
  }
  get wallsBroken() {
    return this.buildings.filter((b) => b.volume.damaged).length;
  }
  /** Where the sun's shadow map is centred; call with the player every frame. */
  focusShadow(focus: THREE.Vector3) {
    const direction = new THREE.Vector3(56, 100, 35).normalize(),
      texel = (ARENA.shadowSpan * 2) / this.sun.shadow.mapSize.x;
    // Snap the focus to shadow-map texels in light space so edges do not swim as it moves.
    const up =
        Math.abs(direction.y) > 0.99 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0),
      right = new THREE.Vector3().crossVectors(up, direction).normalize(),
      lightUp = new THREE.Vector3().crossVectors(direction, right).normalize();
    const flat = new THREE.Vector3(focus.x, 0, focus.z),
      a = Math.round(flat.dot(right) / texel) * texel,
      b = Math.round(flat.dot(lightUp) / texel) * texel,
      c = flat.dot(direction);
    const snapped = new THREE.Vector3()
      .addScaledVector(right, a)
      .addScaledVector(lightUp, b)
      .addScaledVector(direction, c);
    this.sun.target.position.copy(snapped);
    this.sun.position.copy(snapped).addScaledVector(direction, 150);
    this.sun.target.updateMatrixWorld();
  }
  surfaceHeight(x: number, z: number) {
    // Sample the rendered triangles, not the ideal crater curve: feet and debris sit on the mesh.
    if (Math.abs(x) >= ARENA.terrainHalf || Math.abs(z) >= ARENA.terrainHalf) return 0;
    const cx = gridCell(x, ARENA.terrainHalf, ARENA.terrainSegments),
      cz = gridCell(z, ARENA.terrainHalf, ARENA.terrainSegments),
      ix = cx.index,
      iz = cz.index,
      u = cx.fraction,
      v = cz.fraction;
    const vertices = this.ground.geometry.attributes.position,
      stride = ARENA.terrainSegments + 1,
      a = iz * stride + ix;
    const h00 = vertices.getZ(a),
      h10 = vertices.getZ(a + 1),
      h01 = vertices.getZ(a + stride),
      h11 = vertices.getZ(a + stride + 1);
    return u + v <= 1
      ? h00 * (1 - u - v) + h10 * u + h01 * v
      : h11 * (u + v - 1) + h01 * (1 - u) + h10 * (1 - v);
  }
  reset() {
    for (const section of this.fallingSections) {
      this.scene.remove(section.root);
      section.geometry.dispose();
    }
    this.fallingSections = [];
    for (const b of this.buildings) {
      b.volume.reset();
      b.mesh.visible = true;
      if (b.fragments) b.fragments.visible = false;
    }
    this.terrain.reset();
    this.updateTerrain();
    this.rebuildColliders();
  }
  private rebuildColliders() {
    this.obstacles = [
      ...this.fixedObstacles,
      ...this.buildings.flatMap((b) => b.volume.colliders()),
    ];
    this.buildObstacleGrid();
    this.updateIntactBatches();
    this.updateContactShadows();
    this.wallLabel.visible = !this.buildings[this.labelBuilding].volume.damaged;
  }
  /** (Re)register every collider in the XZ broad-phase grid (4 m cells). */
  private buildObstacleGrid() {
    this.obstacleCells.clear();
    for (const o of this.obstacles) {
      const x0 = Math.floor(o.minX / OBSTACLE_CELL),
        x1 = Math.floor(o.maxX / OBSTACLE_CELL),
        z0 = Math.floor(o.minZ / OBSTACLE_CELL),
        z1 = Math.floor(o.maxZ / OBSTACLE_CELL);
      for (let cx = x0; cx <= x1; cx++)
        for (let cz = z0; cz <= z1; cz++) {
          const key = (cx + 64) * 256 + (cz + 64),
            list = this.obstacleCells.get(key);
          if (list) list.push(o);
          else this.obstacleCells.set(key, [o]);
        }
    }
  }
  /** Every collider whose footprint comes within `radius` of (x, z). Small, exact candidate set. */
  obstaclesNear(x: number, z: number, radius: number): Obstacle[] {
    return this.obstaclesInRect(x - radius, z - radius, x + radius, z + radius);
  }
  /** Every collider whose footprint overlaps the segment's XZ bounds, widened by `padding`. */
  segmentCandidates(start: Point3, end: Point3, padding: number): Obstacle[] {
    return this.obstaclesInRect(
      Math.min(start.x, end.x) - padding,
      Math.min(start.z, end.z) - padding,
      Math.max(start.x, end.x) + padding,
      Math.max(start.z, end.z) + padding,
    );
  }
  private obstaclesInRect(minX: number, minZ: number, maxX: number, maxZ: number): Obstacle[] {
    const mark = ++this.obstacleQueryMark,
      out: Obstacle[] = [],
      x0 = Math.floor(minX / OBSTACLE_CELL),
      x1 = Math.floor(maxX / OBSTACLE_CELL),
      z0 = Math.floor(minZ / OBSTACLE_CELL),
      z1 = Math.floor(maxZ / OBSTACLE_CELL);
    for (let cx = x0; cx <= x1; cx++)
      for (let cz = z0; cz <= z1; cz++) {
        const list = this.obstacleCells.get((cx + 64) * 256 + (cz + 64));
        if (!list) continue;
        for (const o of list)
          if (o.gridMark !== mark) {
            o.gridMark = mark;
            out.push(o);
          }
      }
    return out;
  }
  get wallBounds() {
    return this.buildings.map((b) => ({ ...b.volume.bounds }));
  }
  /**
   * Can `attack` be cast from `from` at `target`? Ground contact only blocks the lane when it
   * happens well short of the target: a heavy sphere that ploughs into the dirt at a grounded
   * player's feet still lands (its blast reaches them), and the vortex seed anchors short of
   * the body by design. Without that allowance a low boss could never fire at anyone on foot.
   */
  firingLane(from: THREE.Vector3, target: THREE.Vector3, attack: AttackId): FiringLane {
    const kind = projectileOf(attack),
      radius = PROJECTILES[kind].radius;
    const toward = target.clone().sub(from),
      distance = toward.length(),
      reach = Math.max(0, distance - radius - 0.72);
    const end = from.clone().addScaledVector(toward.normalize(), reach);
    const t = this.traceGround(from, end, radius);
    if (t !== null && (1 - t) * reach > GROUND_MISS[kind])
      return { mode: 'blocked', walls: [], thickness: Infinity };
    return assessFiringLane(from, target, attack, this.segmentCandidates(from, end, radius));
  }
  pierceThin(
    obstacle: Obstacle,
    from: THREE.Vector3,
    direction: THREE.Vector3,
    contact: THREE.Vector3,
  ) {
    if (obstacle.owner === undefined) return null;
    const b = this.buildings[obstacle.owner],
      span = firstSolidSpan(from, direction, b.volume.colliders());
    const thickness = span ? span.exit - span.enter : 0;
    if (thickness > HEAVY.thinDepth) return null;
    const entry = span ? from.clone().addScaledVector(direction, span.enter) : contact.clone();
    const exit = span
      ? from.clone().addScaledVector(direction, span.exit)
      : contact.clone().addScaledVector(direction, 0.25);
    const removed = b.volume.breakSegment(
      entry.clone().addScaledVector(direction, -0.12),
      exit.clone().addScaledVector(direction, 0.12),
      HEAVY.tunnelRadius,
    );
    if (!removed.length) return null;
    this.showDamage(b, removed, entry, direction.clone().multiplyScalar(30));
    return { thickness, entry, exit };
  }
  damageWall(obstacle: Obstacle, at: THREE.Vector3, force: THREE.Vector3, radius = 2.05): boolean {
    if (obstacle.owner === undefined) return false;
    const wall = this.buildings[obstacle.owner];
    if (!wall) return false;
    const removed = wall.volume.breakAt(at, radius);
    if (!removed.length) return false;
    this.showDamage(wall, removed, at, force);
    return true;
  }
  /**
   * A Cleave cut removes a narrow voxel seam and hands the material on its upper side to a
   * single falling assembly. The normal is perpendicular to the drawn stroke and its view
   * plane; orienting it upward makes a near-horizontal cut shed the cap like the reference.
   */
  cleave(
    start: THREE.Vector3,
    end: THREE.Vector3,
    view: THREE.Vector3,
    source: THREE.Vector3,
    reducedEffects = false,
    reach = 78,
  ): number {
    const stroke = end.clone().sub(start),
      length = stroke.length();
    if (length < 0.2) return 0;
    const along = stroke.normalize(),
      normal = new THREE.Vector3().crossVectors(along, view).normalize();
    if (normal.lengthSq() < 1e-6) normal.crossVectors(along, new THREE.Vector3(0, 0, 1)).normalize();
    if (normal.y < 0) normal.negate();
    const middle = start.clone().lerp(end, 0.5),
      halfSpan = length * 0.5 + 1.1;
    let cutCount = 0;

    for (const building of this.buildings) {
      const volume = building.volume;
      if (volume.aliveCount === 0) continue;
      const seam: Cell[] = [];
      for (const cell of volume.cells) {
        if (!cell.alive) continue;
        const dx = cell.x - middle.x,
          dy = cell.y - middle.y,
          dz = cell.z - middle.z,
          distance = dx * normal.x + dy * normal.y + dz * normal.z,
          alongDistance = dx * along.x + dy * along.y + dz * along.z,
          fromSource =
            (cell.x - source.x) * view.x +
            (cell.y - source.y) * view.y +
            (cell.z - source.z) * view.z,
          seamRadius = Math.max(cell.w, cell.h, cell.d) * 0.56;
        if (
          fromSource >= 0 &&
          fromSource <= reach &&
          Math.abs(distance) <= seamRadius &&
          Math.abs(alongDistance) <= halfSpan
        )
          seam.push(cell);
      }
      if (seam.length === 0) continue;

      const falling = volume.cells.filter(
        (cell) =>
          cell.alive &&
          (cell.x - middle.x) * normal.x +
            (cell.y - middle.y) * normal.y +
            (cell.z - middle.z) * normal.z >
            Math.max(cell.w, cell.h, cell.d) * 0.56,
      );
      const removed = [...seam, ...falling];
      for (const cell of removed) cell.alive = false;
      volume.damaged = true;
      cutCount += seam.length;
      this.refreshFragments(building);

      if (falling.length > 0) {
        let centerX = 0,
          centerY = 0,
          centerZ = 0;
        for (const cell of falling) {
          centerX += cell.x;
          centerY += cell.y;
          centerZ += cell.z;
        }
        const center = new THREE.Vector3(
          centerX / falling.length,
          centerY / falling.length,
          centerZ / falling.length,
        );
        const root = new THREE.Group(),
          geometry = new THREE.BoxGeometry(1, 1, 1),
          mesh = new THREE.InstancedMesh(geometry, building.mesh.material, falling.length),
          stamp = new THREE.Object3D();
        mesh.castShadow = mesh.receiveShadow = true;
        mesh.frustumCulled = false;
        let minY = Infinity;
        falling.forEach((cell, index) => {
          stamp.position.set(cell.x - center.x, cell.y - center.y, cell.z - center.z);
          stamp.rotation.set(0, 0, 0);
          stamp.scale.set(cell.w, cell.h, cell.d);
          stamp.updateMatrix();
          mesh.setMatrixAt(index, stamp.matrix);
          minY = Math.min(minY, cell.y - cell.h * 0.5 - center.y);
        });
        mesh.instanceMatrix.needsUpdate = true;
        root.position.copy(center);
        root.add(mesh);
        this.scene.add(root);
        this.fallingSections.push({
          root,
          geometry,
          delay: 0.34,
          age: 0,
          cellCount: falling.length,
          velocity: normal.clone().multiplyScalar(0.35),
          angular: new THREE.Vector3(normal.z * 0.42, 0.08, -normal.x * 0.42),
          minY,
          landed: false,
        });
      }

      const impact = middle.clone().addScaledVector(normal, 0.15);
      this.fx.debris(
        impact,
        reducedEffects ? 7 : Math.min(24, 7 + seam.length),
        6.5,
        2.2,
        normal,
      );
      this.fx.dust(impact, reducedEffects ? 8 : 18, 2.4, normal.clone().multiplyScalar(2));
    }
    if (cutCount > 0) this.rebuildColliders();
    return cutCount;
  }
  /** Advance detached sections in world time; they stay put during Cleave's time-stop. */
  update(dt: number) {
    if (dt <= 0) return;
    for (let index = this.fallingSections.length - 1; index >= 0; index--) {
      const section = this.fallingSections[index];
      section.age += dt;
      if (section.age > 20) {
        this.scene.remove(section.root);
        section.geometry.dispose();
        this.fallingSections.splice(index, 1);
        continue;
      }
      if (section.landed) continue;
      section.delay = Math.max(0, section.delay - dt);
      if (section.delay > 0) continue;
      section.velocity.y -= 28 * dt;
      section.root.position.addScaledVector(section.velocity, dt);
      section.root.rotation.x += section.angular.x * dt;
      section.root.rotation.y += section.angular.y * dt;
      section.root.rotation.z += section.angular.z * dt;
      const floor = this.surfaceHeight(section.root.position.x, section.root.position.z);
      if (section.root.position.y + section.minY <= floor) {
        section.root.position.y = floor - section.minY;
        section.velocity.set(0, 0, 0);
        section.angular.set(0, 0, 0);
        section.landed = true;
        this.fx.dust(section.root.position.clone().add(new THREE.Vector3(0, 0.4, 0)), 16, 2.6);
      }
    }
  }
  private refreshFragments(building: {
    mesh: THREE.Mesh;
    volume: DestructibleVolume;
    fragments?: THREE.InstancedMesh;
  }) {
    building.mesh.visible = false;
    if (!building.fragments) {
      building.fragments = new THREE.InstancedMesh(
        new THREE.BoxGeometry(1, 1, 1),
        building.mesh.material,
        building.volume.cells.length,
      );
      building.fragments.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      building.fragments.castShadow = true;
      building.fragments.receiveShadow = true;
      building.fragments.frustumCulled = false;
      this.scene.add(building.fragments);
    }
    building.fragments.visible = true;
    building.volume.cells.forEach((cell, index) => {
      this.fragmentStamp.position.set(cell.x, cell.y, cell.z);
      this.fragmentStamp.rotation.set(0, 0, 0);
      this.fragmentStamp.scale.set(cell.alive ? cell.w : 0, cell.alive ? cell.h : 0, cell.alive ? cell.d : 0);
      this.fragmentStamp.updateMatrix();
      building.fragments!.setMatrixAt(index, this.fragmentStamp.matrix);
    });
    building.fragments.instanceMatrix.needsUpdate = true;
  }
  private showDamage(
    b: { mesh: THREE.Mesh; volume: DestructibleVolume; fragments?: THREE.InstancedMesh },
    removed: Cell[],
    at: THREE.Vector3,
    force: THREE.Vector3,
  ) {
    this.refreshFragments(b);
    removed
      .slice(0, 28)
      .forEach((c) => this.fx.debris(new THREE.Vector3(c.x, c.y, c.z), 1, 7, 3.2, force));
    this.fx.dust(at, 15, 2.1, force);
    this.rebuildColliders();
  }
  crater(at: THREE.Vector3, speed: number) {
    this.terrain.add(
      at.x,
      at.z,
      Math.min(5, 2.3 + speed * 0.065),
      Math.min(1.35, 0.35 + speed * 0.026),
    );
    this.updateTerrain();
    this.fx.dust(at, 22, 2.5);
    this.fx.debris(at, 24, 7, 2.5);
  }
  private updateTerrain() {
    const p = this.ground.geometry.attributes.position,
      c = this.ground.geometry.attributes.color;
    for (let i = 0; i < p.count; i++) {
      const height = this.terrain.heightAt(p.getX(i), -p.getY(i));
      p.setZ(i, height);
      const shade = Math.max(0.5, 1 + height * 0.32);
      c.setXYZ(i, shade, shade, shade);
    }
    p.needsUpdate = c.needsUpdate = true;
    this.ground.geometry.computeVertexNormals();
    this.ground.geometry.computeBoundingSphere();
  }
  traceGround(start: THREE.Vector3, end: THREE.Vector3, radius = 0): number | null {
    const steps = Math.min(24, Math.max(1, Math.ceil(start.distanceTo(end) / 0.35)));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps,
        x = start.x + (end.x - start.x) * t,
        z = start.z + (end.z - start.z) * t;
      if (start.y + (end.y - start.y) * t <= this.surfaceHeight(x, z) + radius + 0.025) {
        let a = Math.max(0, (i - 1) / steps),
          b = t;
        for (let j = 0; j < 7; j++) {
          const mid = (a + b) / 2,
            mx = start.x + (end.x - start.x) * mid,
            mz = start.z + (end.z - start.z) * mid;
          if (start.y + (end.y - start.y) * mid <= this.surfaceHeight(mx, mz) + radius + 0.025)
            b = mid;
          else a = mid;
        }
        return b;
      }
    }
    return null;
  }
}
