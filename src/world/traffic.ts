/**
 * traffic.ts — дешёвый «живой» трафик и пешеходы вокруг игрока.
 *
 * Машины и пешеходы движутся только по реальному OSM-графу города:
 * - машины держатся правой полосы, соблюдают ограничение скорости ребра
 *   и тормозят перед автобусом и друг другом;
 * - пешеходы идут по тротуару вдоль рёбер, разворачиваются на тупиках
 *   и покачиваются в такт шагу.
 *
 * Бюджет (desktop, 16 машин / 30 пешеходов):
 *   кузов 24 tris × 16 = 384
 *   фары/фонари 8 tris × 16 = 128
 *   пешеход 40 tris × 30 = 1200
 *   ИТОГО ~1712 треугольников, 3 draw call'а (2 днём — фары скрыты).
 *
 * update() не создаёт новые объекты на каждом кадре: состояние лежит
 * в типизированных массивах, матрицы собираются одним Object3D.
 */

import * as THREE from 'three';
import type { RoadGraph } from './cityWorld';

export interface TrafficController {
  update(
    dt: number,
    playerPos: THREE.Vector3,
    playerForward: THREE.Vector3,
    isNight: boolean,
  ): void;
  dispose(): void;
  getStats(): { cars: number; pedestrians: number };
}

// --- Мировая раскладка ---
const LANE_WIDTH = 3.25;      // ширина полосы по умолчанию, м
const CAR_Y = 0.06;            // высота колёс над нулём, м
const PED_Y = 0.07;            // высота подошв (уровень тротуара), м
const CAR_HIDE_SQ = 500 * 500; // дальше — не рисуем
const CAR_RESPAWN_SQ = 620 * 620;
const PED_HIDE_SQ = 300 * 300;
const PED_RESPAWN_SQ = 345 * 345;
const CAR_COLORS = [0xd4503c, 0x2f6fb8, 0xe8c33a, 0x49976a, 0xd8d8d2] as const;
const PED_COLORS = [0x4a5568, 0x8b5e4b, 0x3f6b62, 0x7a6a8a, 0xa8926f] as const;

type RGB = readonly [number, number, number];

/** Склеивает несколько Box/других геометрий в одну с вершинными цветами. */
function mergeParts(
  parts: ReadonlyArray<{ geometry: THREE.BufferGeometry; color: RGB }>,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];

  for (const part of parts) {
    const source = part.geometry;
    const flat = source.index ? source.toNonIndexed() : source;
    const pos = flat.getAttribute('position') as THREE.BufferAttribute;
    const nor = flat.getAttribute('normal') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      positions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
      normals.push(nor.getX(i), nor.getY(i), nor.getZ(i));
      colors.push(part.color[0], part.color[1], part.color[2]);
    }
    if (flat !== source) flat.dispose();
    source.dispose();
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeBoundingSphere();
  return geometry;
}

/** Кузов + салон с тёмными стёклами: 24 треугольника, 1 геометрия. */
function buildCarBody(): THREE.BufferGeometry {
  const body = new THREE.BoxGeometry(1.8, 0.72, 4.2);
  body.translate(0, 0.42, 0);
  const cabin = new THREE.BoxGeometry(1.6, 0.56, 2.3);
  cabin.translate(0, 1.02, -0.15);
  return mergeParts([
    { geometry: body, color: [1, 1, 1] },
    { geometry: cabin, color: [0.28, 0.35, 0.42] },
  ]);
}

/** Фургон: выше и длиннее легковушки. */
function buildVanBody(): THREE.BufferGeometry {
  const body = new THREE.BoxGeometry(2.0, 1.5, 5.4);
  body.translate(0, 0.9, 0);
  const windowBand = new THREE.BoxGeometry(2.02, 0.45, 2.2);
  windowBand.translate(0, 1.35, -0.9);
  return mergeParts([
    { geometry: body, color: [1, 1, 1] },
    { geometry: windowBand, color: [0.25, 0.32, 0.38] },
  ]);
}

/** Грузовик: кабина спереди, грузовой кузов сзади. */
function buildTruckBody(): THREE.BufferGeometry {
  const cab = new THREE.BoxGeometry(2.2, 1.6, 2.2);
  cab.translate(0, 1.0, -2.5);
  const cargo = new THREE.BoxGeometry(2.3, 2.2, 4.6);
  cargo.translate(0, 1.25, 1.4);
  const windowBand = new THREE.BoxGeometry(2.22, 0.5, 1.2);
  windowBand.translate(0, 1.45, -2.9);
  return mergeParts([
    { geometry: cab, color: [1, 1, 1] },
    { geometry: cargo, color: [0.82, 0.82, 0.8] },
    { geometry: windowBand, color: [0.25, 0.32, 0.38] },
  ]);
}

/** Две фары (тёплый белый) и два фонаря (красный): 8 треугольников. */
function buildCarLights(
  frontZ: number,
  frontY: number,
  rearZ: number,
  rearY: number,
  halfX: number,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];

  const quad = (cx: number, cy: number, cz: number, w: number, h: number, color: RGB): void => {
    const x0 = cx - w * 0.5;
    const x1 = cx + w * 0.5;
    const y0 = cy - h * 0.5;
    const y1 = cy + h * 0.5;
    positions.push(
      x0, y0, cz, x1, y0, cz, x1, y1, cz,
      x0, y0, cz, x1, y1, cz, x0, y1, cz,
    );
    for (let v = 0; v < 6; v++) colors.push(color[0], color[1], color[2]);
  };

  quad(-halfX, frontY, frontZ, 0.34, 0.16, [1.0, 0.93, 0.72]);
  quad(halfX, frontY, frontZ, 0.34, 0.16, [1.0, 0.93, 0.72]);
  quad(-halfX, rearY, rearZ, 0.30, 0.14, [1.0, 0.14, 0.09]);
  quad(halfX, rearY, rearZ, 0.30, 0.14, [1.0, 0.14, 0.09]);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeBoundingSphere();
  return geometry;
}

const CAR_LIGHT_LAYOUTS = [
  { frontZ: -2.13, frontY: 0.52, rearZ: 2.13, rearY: 0.58, halfX: 0.58 },
  { frontZ: -2.70, frontY: 0.62, rearZ: 2.70, rearY: 0.72, halfX: 0.72 },
  { frontZ: -3.60, frontY: 0.70, rearZ: 3.60, rearY: 0.82, halfX: 0.80 },
] as const;
const CAR_TYPE_COUNT = CAR_LIGHT_LAYOUTS.length;

/** Тело-цилиндр + голова: 40 треугольников, 1 геометрия. */
function buildPedestrian(): THREE.BufferGeometry {
  const body = new THREE.CylinderGeometry(0.2, 0.22, 1.35, 5, 1);
  body.translate(0, 0.675, 0);
  const head = new THREE.IcosahedronGeometry(0.2, 0);
  head.translate(0, 1.52, 0);
  return mergeParts([
    { geometry: body, color: [1, 1, 1] },
    { geometry: head, color: [0.86, 0.72, 0.58] },
  ]);
}

type GraphCar = {
  ax: number;
  az: number;
  ux: number;
  uz: number;
  off: number;
  t: number;
  length: number;
  edgeId: number;
  oneWay: boolean;
  speedLimit: number;
};

function damp(current: number, target: number, lambda: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-lambda * dt));
}

/** Кратчайшая разница углов в диапазоне -π..π. */
function angleDelta(target: number, current: number): number {
  return Math.atan2(Math.sin(target - current), Math.cos(target - current));
}

/** Плавный поворот с учётом перехода через ±π. */
function dampAngle(current: number, target: number, lambda: number, dt: number): number {
  return current + angleDelta(target, current) * (1 - Math.exp(-lambda * dt));
}

export function createTraffic(scene: THREE.Scene, graph?: RoadGraph): TrafficController {
  const isMobile = typeof navigator !== 'undefined'
    && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  const maxCars = isMobile ? 14 : 40;
  const maxPeds = isMobile ? 16 : 30;

  // Детерминированный xorshift: одинаковая раскладка при одинаковом старте.
  let rngState = 0x9e3779b9 >>> 0;
  const rand = (): number => {
    rngState ^= rngState << 13;
    rngState ^= rngState >>> 17;
    rngState ^= rngState << 5;
    return (rngState >>> 0) / 4294967296;
  };

  // --- Машины ---
  const graphCars: Array<GraphCar | null> = new Array(maxCars).fill(null);
  const carSpeed = new Float32Array(maxCars);
  const carType = new Uint8Array(maxCars);
  const carX = new Float32Array(maxCars);
  const carZ = new Float32Array(maxCars);
  const carUx = new Float32Array(maxCars);
  const carUz = new Float32Array(maxCars);
  const carNx = new Float32Array(maxCars);
  const carNz = new Float32Array(maxCars);
  const carYaw = new Float32Array(maxCars);
  const carValid = new Uint8Array(maxCars);

  // --- Пешеходы ---
  const pedEdge = new Int32Array(maxPeds).fill(-1);
  const pedFrom = new Int32Array(maxPeds);
  const pedTo = new Int32Array(maxPeds);
  const pedT = new Float32Array(maxPeds);
  const pedLen = new Float32Array(maxPeds);
  const pedSpeed = new Float32Array(maxPeds);
  const pedOffset = new Float32Array(maxPeds);
  const pedSide = new Int8Array(maxPeds);
  const pedPhase = new Float32Array(maxPeds);
  const pedYaw = new Float32Array(maxPeds);

  // Направление и скорость игрока, обновляются один раз за кадр.
  let forwardX = 0;
  let forwardZ = -1;
  let playerSpeed = 0;
  let lastPlayerX = 0;
  let lastPlayerZ = 0;

  const carBodyGeometries = [buildCarBody(), buildVanBody(), buildTruckBody()];
  const carLightGeometries = CAR_LIGHT_LAYOUTS.map((layout) => buildCarLights(
    layout.frontZ, layout.frontY, layout.rearZ, layout.rearY, layout.halfX,
  ));
  const pedGeometry = buildPedestrian();

  const carMaterial = new THREE.MeshLambertMaterial({ vertexColors: true });
  const lightMaterial = new THREE.MeshBasicMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
    toneMapped: false,
    depthWrite: false,
  });
  const pedMaterial = new THREE.MeshLambertMaterial({ vertexColors: true });

  const carBodies: THREE.InstancedMesh[] = [];
  const carLights: THREE.InstancedMesh[] = [];
  for (let type = 0; type < CAR_TYPE_COUNT; type++) {
    const body = new THREE.InstancedMesh(carBodyGeometries[type], carMaterial, maxCars);
    const lights = new THREE.InstancedMesh(carLightGeometries[type], lightMaterial, maxCars);
    body.name = `traffic-cars-${type}`;
    lights.name = `traffic-lights-${type}`;
    for (const mesh of [body, lights]) {
      mesh.count = 0;
      mesh.frustumCulled = false; // матрицы в мировых координатах, индексы компактуются
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      scene.add(mesh);
    }
    lights.visible = false; // днём фар нет
    carBodies.push(body);
    carLights.push(lights);
  }

  const pedMesh = new THREE.InstancedMesh(pedGeometry, pedMaterial, maxPeds);
  pedMesh.name = 'traffic-pedestrians';
  pedMesh.count = 0;
  pedMesh.frustumCulled = false;
  pedMesh.castShadow = false;
  pedMesh.receiveShadow = false;
  pedMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  scene.add(pedMesh);

  // Цвета задаём один раз: instanceColor живёт в буфере и в update не трогается.
  const carColors = CAR_COLORS.map((hex) => new THREE.Color(hex));
  const pedColors = PED_COLORS.map((hex) => new THREE.Color(hex));
  for (let type = 0; type < CAR_TYPE_COUNT; type++) {
    for (let i = 0; i < maxCars; i++) {
      carBodies[type].setColorAt(i, carColors[(i + type) % carColors.length]);
    }
    const bodyColor = carBodies[type].instanceColor;
    if (bodyColor) bodyColor.needsUpdate = true;
  }
  for (let i = 0; i < maxPeds; i++) pedMesh.setColorAt(i, pedColors[i % pedColors.length]);
  const pedColor = pedMesh.instanceColor;
  if (pedColor) pedColor.needsUpdate = true;

  const scratch = new THREE.Object3D();
  let initialized = false;
  let lastNight: boolean | null = null;
  let disposed = false;

  /** Ограничение скорости ребра: OSM maxspeed в км/ч, иначе городские 40 км/ч. */
  function edgeSpeedLimit(edge: { speed: number }): number {
    return edge.speed > 0
      ? THREE.MathUtils.clamp(edge.speed / 3.6, 5, 20)
      : 11;
  }

  /** Смещение тротуара от оси дороги с учётом числа полос. */
  function edgeSidewalk(edge: { lanes: number }): number {
    return THREE.MathUtils.clamp(edge.lanes * 3.25 * 0.5 + 2, 4, 10);
  }

  /** Полос в одну сторону: на односторонней — все, иначе половина. */
  function lanesForDirection(edge: { oneWay: boolean; lanes: number }): number {
    const total = Math.max(1, Math.round(edge.lanes || 2));
    return edge.oneWay ? total : Math.max(1, Math.floor(total / 2));
  }

  /**
   * Центр полосы от оси дороги. Ширина OSM ограничивает смещение, поэтому
   * на узкой двухполосной улице машина не уезжает на тротуар.
   */
  function laneOffset(
    edge: { oneWay: boolean; lanes: number; width: number },
    laneIndex: number,
  ): number {
    const lanes = lanesForDirection(edge);
    const half = edge.width > 0 ? edge.width * 0.5 : lanes * LANE_WIDTH * 0.5;
    const usable = Math.max(1.5, (edge.oneWay ? half * 2 : half) - 0.6);
    const lane = Math.min(LANE_WIDTH, usable / lanes);
    const index = Math.max(0, Math.min(lanes - 1, laneIndex));
    return Math.min(usable - lane * 0.5, lane * (index + 0.5));
  }

  function randomLaneOffset(edge: { oneWay: boolean; lanes: number; width: number }): number {
    return laneOffset(edge, Math.floor(rand() * lanesForDirection(edge)));
  }

  /** Случайное ребро в кольце расстояний от игрока — трафик не спавнится за горизонтом. */
  function pickEdgeNear(px: number, pz: number, minD: number, maxD: number) {
    if (!graph || graph.edges.length === 0) return null;
    for (let attempt = 0; attempt < 40; attempt++) {
      const edge = graph.edges[Math.floor(rand() * graph.edges.length)];
      const a = graph.nodes[edge.a];
      const b = graph.nodes[edge.b];
      if (!a || !b) continue;
      const mx = (a[0] + b[0]) * 0.5;
      const mz = (a[1] + b[1]) * 0.5;
      const d2 = (mx - px) ** 2 + (mz - pz) ** 2;
      if (d2 >= minD * minD && d2 <= maxD * maxD) return edge;
    }
    return null;
  }

  function spawnCar(i: number, initial: boolean, px: number, pz: number): boolean {
    if (!graph) return false;
    const edge = pickEdgeNear(px, pz, initial ? 0 : 120, initial ? 350 : 650);
    if (!edge) return false;
    const a = graph.nodes[edge.a];
    const b = graph.nodes[edge.b];
    if (!a || !b) return false;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!Number.isFinite(len) || len < 2) return false;

    const dir = edge.oneWay ? 1 : (rand() < 0.5 ? 1 : -1);
    const start = dir > 0 ? a : b;
    graphCars[i] = {
      ax: start[0],
      az: start[1],
      ux: ((b[0] - a[0]) / len) * dir,
      uz: ((b[1] - a[1]) / len) * dir,
      off: randomLaneOffset(edge),
      t: rand() * 0.8,
      length: len,
      edgeId: edge.id,
      oneWay: edge.oneWay,
      speedLimit: edgeSpeedLimit(edge),
    };
    carSpeed[i] = graphCars[i]!.speedLimit * (0.5 + rand() * 0.4);
    carType[i] = Math.floor(rand() * CAR_TYPE_COUNT);
    carYaw[i] = Math.atan2(-graphCars[i]!.ux, -graphCars[i]!.uz);
    carNx[i] = -graphCars[i]!.uz;
    carNz[i] = graphCars[i]!.ux;
    carValid[i] = 0;
    return true;
  }

  /** Продолжение маршрута от конечного узла; при тупике — разворот или респавн. */
  function continueCar(i: number, px: number, pz: number): boolean {
    const gc = graphCars[i];
    if (!gc || !graph) return false;
    const endX = gc.ax + gc.ux * gc.length;
    const endZ = gc.az + gc.uz * gc.length;
    const endNode = graph.nearest(endX, endZ);

    let best: { edge: (typeof graph.edges)[number]; other: number; dx: number; dz: number; len: number } | null = null;
    let bestDot = -2;
    if (endNode >= 0) {
      for (const edge of graph.neighbors(endNode)) {
        if (edge.id === gc.edgeId) continue;
        const other = edge.a === endNode ? edge.b : edge.a;
        const node = graph.nodes[other];
        if (!node) continue;
        const dx = node[0] - endX;
        const dz = node[1] - endZ;
        const len = Math.hypot(dx, dz);
        if (len < 1) continue;
        const dot = (dx / len) * gc.ux + (dz / len) * gc.uz;
        if (dot > bestDot) {
          bestDot = dot;
          best = { edge, other, dx, dz, len };
        }
      }
    }

    if (best && bestDot > -0.6) {
      graphCars[i] = {
        ax: endX, az: endZ,
        ux: best.dx / best.len, uz: best.dz / best.len,
        off: randomLaneOffset(best.edge), t: 0, length: best.len,
        edgeId: best.edge.id,
        oneWay: best.edge.oneWay,
        speedLimit: edgeSpeedLimit(best.edge),
      };
      return true;
    }
    if (!gc.oneWay) {
      graphCars[i] = {
        ...gc, ax: endX, az: endZ,
        ux: -gc.ux, uz: -gc.uz, t: 0,
      };
      return true;
    }
    return spawnCar(i, false, px, pz);
  }

  function assignPed(i: number, initial: boolean, px: number, pz: number): boolean {
    if (!graph || graph.edges.length === 0) return false;
    const radius = initial ? 160 : 130;
    const node = graph.nearest(
      px + (rand() - 0.5) * radius * 2,
      pz + (rand() - 0.5) * radius * 2,
    );
    if (node < 0) return false;
    const options = graph.neighbors(node);
    if (options.length === 0) return false;
    const edge = options[Math.floor(rand() * options.length)];
    const to = edge.a === node ? edge.b : edge.a;
    const a = graph.nodes[node];
    const b = graph.nodes[to];
    if (!a || !b) return false;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 1) return false;

    pedEdge[i] = edge.id;
    pedFrom[i] = node;
    pedTo[i] = to;
    pedT[i] = rand();
    pedLen[i] = len;
    pedSpeed[i] = 1.1 + rand() * 0.7;
    pedOffset[i] = edgeSidewalk(edge);
    pedSide[i] = rand() < 0.5 ? -1 : 1;
    pedPhase[i] = rand() * Math.PI * 2;
    pedYaw[i] = 0;
    return true;
  }

  /** Пешеход дошёл до узла: идём дальше по возможности прямо, иначе разворот. */
  function advancePed(i: number): void {
    if (!graph) return;
    const at = pedTo[i];
    const previous = pedFrom[i];
    const a = graph.nodes[previous];
    const b = graph.nodes[at];
    if (!a || !b) return;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const ux = (b[0] - a[0]) / len;
    const uz = (b[1] - a[1]) / len;

    let best: { edge: (typeof graph.edges)[number]; other: number; len: number } | null = null;
    let bestDot = -2;
    for (const edge of graph.neighbors(at)) {
      if (edge.id === pedEdge[i]) continue;
      const other = edge.a === at ? edge.b : edge.a;
      const node = graph.nodes[other];
      if (!node) continue;
      const dx = node[0] - b[0];
      const dz = node[1] - b[1];
      const l = Math.hypot(dx, dz);
      if (l < 1) continue;
      const dot = (dx / l) * ux + (dz / l) * uz;
      if (dot > bestDot) {
        bestDot = dot;
        best = { edge, other, len: l };
      }
    }

    if (best && bestDot > -0.5) {
      pedEdge[i] = best.edge.id;
      pedFrom[i] = at;
      pedTo[i] = best.other;
      pedLen[i] = best.len;
      pedOffset[i] = edgeSidewalk(best.edge);
    } else {
      pedFrom[i] = at;
      pedTo[i] = previous;
      pedLen[i] = len;
    }
    pedT[i] = 0;
  }

  function update(
    dt: number,
    playerPos: THREE.Vector3,
    playerForward: THREE.Vector3,
    night: boolean,
  ): void {
    if (disposed) return;

    const step = Number.isFinite(dt) ? Math.min(Math.max(dt, 0), 0.1) : 0;
    const fx = playerForward.x;
    const fz = playerForward.z;
    const len = Math.sqrt(fx * fx + fz * fz);
    if (len > 1e-5) {
      forwardX = fx / len;
      forwardZ = fz / len;
    }
    if (step > 0) {
      const measured = Math.hypot(playerPos.x - lastPlayerX, playerPos.z - lastPlayerZ) / step;
      playerSpeed = damp(playerSpeed, Math.min(25, measured), 6, step);
    }
    lastPlayerX = playerPos.x;
    lastPlayerZ = playerPos.z;

    if (night !== lastNight) {
      lastNight = night;
      for (const lights of carLights) lights.visible = night;
      pedMaterial.color.setHex(night ? 0xbcc3cc : 0xffffff); // ночью чуть темнее
    }

    if (!initialized) {
      for (let i = 0; i < maxPeds; i++) assignPed(i, true, playerPos.x, playerPos.z);
      initialized = true;
    }

    // --- Машины ---
    if (graph && graph.edges.length > 0) {
      for (let i = 0; i < maxCars; i++) {
        if (!graphCars[i]) spawnCar(i, true, playerPos.x, playerPos.z);
      }
    }

    const typeCounts = new Array<number>(CAR_TYPE_COUNT).fill(0);
    for (let i = 0; i < maxCars; i++) {
      let gc = graphCars[i];
      if (!gc) continue;
      gc.t += (carSpeed[i] * step) / gc.length;
      if (gc.t >= 1) {
        if (!continueCar(i, playerPos.x, playerPos.z)) {
          graphCars[i] = null;
          continue;
        }
        gc = graphCars[i];
        if (!gc) continue;
      }

      const distance = gc.t * gc.length;
      // Нормаль полосы доворачиваем плавно: иначе на развороте/повороте
      // машина мгновенно перескакивает на другую сторону дороги.
      carNx[i] = damp(carNx[i], -gc.uz, 3, step);
      carNz[i] = damp(carNz[i], gc.ux, 3, step);
      const nLen = Math.hypot(carNx[i], carNz[i]) || 1;
      const nx = carNx[i] / nLen;
      const nz = carNz[i] / nLen;
      const x = gc.ax + gc.ux * distance + nx * gc.off;
      const z = gc.az + gc.uz * distance + nz * gc.off;
      carX[i] = x;
      carZ[i] = z;
      carUx[i] = gc.ux;
      carUz[i] = gc.uz;
      const targetYaw = Math.atan2(-gc.ux, -gc.uz);
      const turnDelta = Math.abs(angleDelta(targetYaw, carYaw[i]));
      carYaw[i] = dampAngle(carYaw[i], targetYaw, 5, step);
      carValid[i] = 1;

      const dx = x - playerPos.x;
      const dz = z - playerPos.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > CAR_RESPAWN_SQ) {
        if (!spawnCar(i, false, playerPos.x, playerPos.z)) graphCars[i] = null;
        continue;
      }
      if (d2 > CAR_HIDE_SQ) continue;

      // Простое следование: тормозим перед автобусом и попутными машинами.
      const car = gc;
      let target = car.speedLimit;
      // На перекрёстке машина сбрасывает скорость, пока доворачивает кузов.
      target *= 1 - 0.55 * Math.min(1, turnDelta / (Math.PI * 0.5));
      const consider = (ox: number, oz: number, ovx: number, ovz: number, ospeed: number) => {
        const ddx = ox - x;
        const ddz = oz - z;
        const ahead = ddx * car.ux + ddz * car.uz;
        const side = Math.abs(ddx * -car.uz + ddz * car.ux);
        if (ahead <= 0.5 || ahead > 30 || side > 3.2) return;
        if (ovx * car.ux + ovz * car.uz < 0.25) return;
        const safe = Math.max(0, (ahead - 5) * 1.2 + ospeed * 0.5);
        if (safe < target) target = safe;
      };
      consider(playerPos.x, playerPos.z, forwardX, forwardZ, playerSpeed);
      for (let j = 0; j < maxCars; j++) {
        if (j === i || !graphCars[j] || !carValid[j]) continue;
        consider(carX[j], carZ[j], carUx[j], carUz[j], carSpeed[j]);
      }
      carSpeed[i] = damp(carSpeed[i], target, target < carSpeed[i] ? 4 : 1.2, step);

      scratch.position.set(x, CAR_Y, z);
      scratch.rotation.set(0, carYaw[i], 0);
      scratch.scale.set(1, 1, 1);
      scratch.updateMatrix();
      const type = carType[i] % CAR_TYPE_COUNT;
      carBodies[type].setMatrixAt(typeCounts[type], scratch.matrix);
      carLights[type].setMatrixAt(typeCounts[type], scratch.matrix); // фары едут с кузовом
      typeCounts[type]++;
    }
    for (let type = 0; type < CAR_TYPE_COUNT; type++) {
      carBodies[type].count = typeCounts[type];
      carLights[type].count = typeCounts[type];
      carBodies[type].instanceMatrix.needsUpdate = true;
      if (night) carLights[type].instanceMatrix.needsUpdate = true;
    }

    // --- Пешеходы: тротуар вдоль OSM-рёбер, шаг с покачиванием ---
    let pedCount = 0;
    for (let i = 0; i < maxPeds; i++) {
      if (!graph || pedLen[i] <= 0) {
        if (!assignPed(i, true, playerPos.x, playerPos.z)) continue;
      }
      pedT[i] += (pedSpeed[i] * step) / pedLen[i];
      if (pedT[i] >= 1) advancePed(i);

      const a = graph?.nodes[pedFrom[i]];
      const b = graph?.nodes[pedTo[i]];
      if (!a || !b) continue;
      const ux = (b[0] - a[0]) / pedLen[i];
      const uz = (b[1] - a[1]) / pedLen[i];
      const walked = pedT[i] * pedLen[i];
      const x = a[0] + ux * walked + -uz * pedOffset[i] * pedSide[i];
      const z = a[1] + uz * walked + ux * pedOffset[i] * pedSide[i];
      pedYaw[i] = Math.atan2(-ux, -uz);

      const dx = x - playerPos.x;
      const dz = z - playerPos.z;
      if (dx * dx + dz * dz > PED_RESPAWN_SQ) {
        assignPed(i, false, playerPos.x, playerPos.z);
        continue;
      }
      if ((x - playerPos.x) ** 2 + (z - playerPos.z) ** 2 > PED_HIDE_SQ) continue;

      pedPhase[i] += step * pedSpeed[i] * 5.5;
      const bob = Math.abs(Math.sin(pedPhase[i])) * 0.045;
      const sway = Math.sin(pedPhase[i]) * 0.035;
      scratch.position.set(x, PED_Y + bob, z);
      scratch.rotation.set(0, pedYaw[i], sway);
      scratch.scale.set(1, 1, 1);
      scratch.updateMatrix();
      pedMesh.setMatrixAt(pedCount, scratch.matrix);
      pedCount++;
    }
    pedMesh.count = pedCount;
    pedMesh.instanceMatrix.needsUpdate = true;
  }

  function getStats(): { cars: number; pedestrians: number } {
    return { cars: carBodies.reduce((sum, mesh) => sum + mesh.count, 0), pedestrians: pedMesh.count };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;

    for (let type = 0; type < CAR_TYPE_COUNT; type++) {
      scene.remove(carBodies[type]);
      scene.remove(carLights[type]);
      carBodies[type].dispose();
      carLights[type].dispose();
      carBodyGeometries[type].dispose();
      carLightGeometries[type].dispose();
    }
    scene.remove(pedMesh);
    pedMesh.dispose();

    pedGeometry.dispose();
    carMaterial.dispose();
    lightMaterial.dispose();
    pedMaterial.dispose();
  }

  return { update, dispose, getStats };
}
