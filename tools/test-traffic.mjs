/**
 * Тесты трафика и пешеходов без браузера.
 * Запуск: node --experimental-strip-types tools/test-traffic.mjs
 */
import * as THREE from 'three';
import { createTraffic } from '../src/world/traffic.ts';

let failures = 0;
function check(name, ok, detail = '') {
  if (ok) console.log('PASS', name, detail);
  else { console.error('FAIL', name, detail); failures++; }
}

// Одна длинная двусторонняя дорога вдоль X.
const nodes = [[0, 0], [500, 0]];
const edges = [{ id: 1, a: 0, b: 1, oneWay: false, speed: 50, lanes: 4, width: 13 }];
const graph = {
  nodes,
  edges,
  neighbors(node) { return edges.filter((e) => e.a === node || e.b === node); },
  nearest(x, z) {
    let best = -1;
    let bd = Infinity;
    for (let i = 0; i < nodes.length; i++) {
      const d = (nodes[i][0] - x) ** 2 + (nodes[i][1] - z) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  },
};

const scene = new THREE.Scene();
const traffic = createTraffic(scene, graph);
const player = new THREE.Vector3(250, 1.5, 4.4);
const playerForward = new THREE.Vector3(1, 0, 0);
const matrix = new THREE.Matrix4();
const position = new THREE.Vector3();
const quaternion = new THREE.Quaternion();
const scale = new THREE.Vector3();
const euler = new THREE.Euler();

const carMeshes = [0, 1, 2].map((type) => scene.getObjectByName(`traffic-cars-${type}`));

function carPositions() {
  const out = [];
  for (let type = 0; type < carMeshes.length; type++) {
    const mesh = carMeshes[type];
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, matrix);
      matrix.decompose(position, quaternion, scale);
      const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(quaternion);
      euler.setFromQuaternion(quaternion, 'YXZ');
      out.push({
        x: position.x, z: position.z,
        fx: forward.x, fz: forward.z,
        yaw: euler.y, slot: `${type}-${i}`,
      });
    }
  }
  return out;
}

function pedPositions() {
  const mesh = scene.getObjectByName('traffic-pedestrians');
  const out = [];
  for (let i = 0; i < mesh.count; i++) {
    mesh.getMatrixAt(i, matrix);
    matrix.decompose(position, quaternion, scale);
    out.push({ x: position.x, y: position.y, z: position.z });
  }
  return out;
}

let minBusDistance = Infinity;
let laneOk = true;
let roadOk = true;
let finite = true;
let pedsBefore = null;
let pedTravel = 0;
let maxYawStep = 0;
const previousYaw = new Map();
let minAbsZ = Infinity;
let maxAbsZ = 0;
const dt = 1 / 60;

for (let step = 0; step < 60 * 60; step++) {
  traffic.update(dt, player, playerForward, false);
  const cars = carPositions();
  for (let i = 0; i < cars.length; i++) {
    const car = cars[i];
    if (!Number.isFinite(car.x) || !Number.isFinite(car.z)) finite = false;
    if (Math.abs(car.z) > 6.5) roadOk = false;
    if (Math.abs(car.fx) > 0.8) {
      // Машина всегда справа от направления движения.
      if (car.z * car.fx <= 0) laneOk = false;
      minAbsZ = Math.min(minAbsZ, Math.abs(car.z));
      maxAbsZ = Math.max(maxAbsZ, Math.abs(car.z));
    }
    if (step < 1800 && previousYaw.has(car.slot)) {
      const previous = previousYaw.get(car.slot);
      const delta = Math.atan2(Math.sin(car.yaw - previous), Math.cos(car.yaw - previous));
      maxYawStep = Math.max(maxYawStep, Math.abs(delta));
    }
    previousYaw.set(car.slot, car.yaw);
    minBusDistance = Math.min(minBusDistance, Math.hypot(car.x - player.x, car.z - player.z));
  }
  if (step === 120) pedsBefore = pedPositions();
  if (step === 240 && pedsBefore) {
    const now = pedPositions();
    for (let i = 0; i < Math.min(now.length, pedsBefore.length); i++) {
      pedTravel = Math.max(pedTravel, Math.hypot(now[i].x - pedsBefore[i].x, now[i].z - pedsBefore[i].z));
    }
  }
}

const stats = traffic.getStats();
check('машины заспавнились', stats.cars > 0, `cars=${stats.cars}`);
check('в трафике несколько типов машин', carMeshes.filter((mesh) => mesh.count > 0).length >= 2,
  carMeshes.map((mesh) => mesh.count).join('/'));
check('пешеходы заспавнились', stats.pedestrians > 0, `peds=${stats.pedestrians}`);
check('машины на проезжей части', roadOk);
check('машины держат правую полосу', laneOk);
check('на широкой дороге используются разные полосы', minAbsZ < 2.5 && maxAbsZ > 3.5,
  `z=${minAbsZ.toFixed(2)}..${maxAbsZ.toFixed(2)}`);
check('поворот кузова плавный', maxYawStep < 0.3, `max=${maxYawStep.toFixed(3)} рад/кадр`);
check('машины не врезаются в автобус', minBusDistance > 2.2, `min=${minBusDistance.toFixed(2)} м`);
check('пешеходы идут, а не стоят', pedTravel > 0.5, `max=${pedTravel.toFixed(2)} м за 2 с`);
check('нет NaN в матрицах', finite);

traffic.dispose();
if (failures > 0) process.exitCode = 1;
else console.log('ALL TRAFFIC TESTS PASSED');
