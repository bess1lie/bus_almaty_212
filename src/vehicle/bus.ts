/**
 * bus.ts — автобус: стабильная аркадная физика + визуальная GLTF-модель.
 * Плавный разгон, инерция руля, визуальный крен, FOV-эффект.
 */

import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { getRapier, getPhysicsWorld } from '../core/rapier';
import type { RigidBody } from '@dimforge/rapier3d-compat';
import type { InputState } from '../core/input';
import { createBusVisual, type BusVisualLike } from './bus-visual';
import { createModernBusVisual, type ModernBusLivery } from './bus-visual-modern';
import { VehicleModel, DEFAULT_DRIVE_CONFIG } from './driveModel';

const BUS_LENGTH = 12;
const BUS_WIDTH = 2.5;
const BODY_H = 3.05;
const BODY_HALF = BODY_H / 2;

// Старт: реальная дорога primary (w=13) в 2.3 км юго-западнее центра.
// Точка взята из полилинии OSM road; тангент direction=(+0.1053,-0.9944).
// В конусе 200 м вперёд нет зданий выше 33 м, по бокам — застройка.
const START_X = 188.4;
const START_Z = 0.4;
const START_YAW = -0.1054; // тангенс дороги (+0.1053,-0.9944): forward -Z → yaw=-atan(0.1053)

export type CameraMode = 'driver' | 'chase';
export type DriveMode = 'arcade' | 'sim';

export class Bus {
  readonly body: RigidBody;
  private readonly scene: THREE.Scene;
  private readonly rapi: typeof RAPIER;

  private visual: BusVisualLike | null = null;
  private fallback: THREE.Group | null = null;
  private fallbackWheels: THREE.Mesh[] = [];

  private cameraMode: CameraMode = 'driver';
  private driveMode: DriveMode = 'arcade';
  private camera: THREE.PerspectiveCamera;
  private readonly model: VehicleModel;
  doorsOpen = false;

  private ridePhase = 0;
  private rideHeave = 0;
  private readonly forwardTmp = new THREE.Vector3();
  private readonly rightTmp = new THREE.Vector3();
  private readonly planarVelocity = new THREE.Vector3();
  private readonly rotationTmp = new THREE.Quaternion();
  private visualRoll = 0;    // визуальный крен
  private visualPitch = 0;   // визуальный наклон при торможении
  private lookYaw = 0;
  private lookPitch = 0;

  constructor(scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
    this.scene = scene;
    this.camera = camera;
    this.rapi = getRapier();
    const RAPIER = this.rapi;
    const world = getPhysicsWorld();
    this.model = new VehicleModel(DEFAULT_DRIVE_CONFIG);

    // Физическое тело: только поворот вокруг Y, без крена (стабильно).
    // Угловое демпфирование минимально: устойчивость обеспечивает модель шин.
    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setLinearDamping(0.0)
      .setAngularDamping(0.05)
      .enabledRotations(false, true, false);
    this.body = world.createRigidBody(bodyDesc);

    // GLB вытянут по Z: длина 12 м — ось Z, ширина 2.5 м — ось X.
    const colliderDesc = RAPIER.ColliderDesc.cuboid(BUS_WIDTH / 2, BODY_HALF, BUS_LENGTH / 2);
    colliderDesc.setMass(12000);
    colliderDesc.setFriction(0.5);
    world.createCollider(colliderDesc, this.body);

    // Старт на реальной улице с открытым видом вперёд
    this.body.setTranslation({ x: START_X, y: BODY_HALF + 0.02, z: START_Z }, true);
    this.body.setRotation(
      { x: 0, y: Math.sin(START_YAW / 2), z: 0, w: Math.cos(START_YAW / 2) },
      true,
    );
    this.body.setEnabledTranslations(true, false, true, true); // Y зафиксирован

    this.buildFallback();
  }

  async loadModel(
    modelUrl: string,
    cam: THREE.PerspectiveCamera,
    renderer: THREE.WebGLRenderer,
    fallbackUrl: string,
    livery: ModernBusLivery = 'golden_hour',
  ): Promise<boolean> {
    // Основная модель — CC0 автобус Tevy. Старый GLB остаётся fallback-ом.
    try {
      this.visual = await createModernBusVisual(this.scene, cam, modelUrl, { renderer, livery });
    } catch (err) {
      console.warn('[bus] современный GLB не загружен, пробуем legacy.', err);
      try {
        this.visual = await createBusVisual(this.scene, cam, fallbackUrl, { enableShadows: true });
      } catch (legacyErr) {
        console.warn('[bus] GLB не загружен, fallback на примитивы.', legacyErr);
        this.visual = null;
        return false;
      }
    }
    if (this.fallback) {
      this.scene.remove(this.fallback);
      this.disposeObject(this.fallback);
      this.fallback = null;
    }
    return true;
  }

  private buildFallback() {
    const group = new THREE.Group();
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(BUS_WIDTH, BODY_H, BUS_LENGTH),
      new THREE.MeshStandardMaterial({ color: 0x1a5f7a })
    );
    body.position.y = 0;
    group.add(body);
    const wg = new THREE.CylinderGeometry(0.55, 0.55, 0.4, 12);
    wg.rotateZ(Math.PI / 2);
    const wm = new THREE.MeshStandardMaterial({ color: 0x111 });
    const positions: [number, number][] = [
      [-BUS_WIDTH / 2, -4.4], [BUS_WIDTH / 2, -4.4],
      [-BUS_WIDTH / 2, 4.4], [BUS_WIDTH / 2, 4.4],
    ];
    for (const [x, z] of positions) {
      const w = new THREE.Mesh(wg, wm);
      w.position.set(x, -BODY_HALF + 0.55, z);
      group.add(w);
      this.fallbackWheels.push(w);
    }
    this.fallback = group;
    this.scene.add(group);
  }

  setCameraMode(mode: CameraMode) { this.cameraMode = mode; }
  getCameraMode(): CameraMode { return this.cameraMode; }
  setDriveMode(mode: DriveMode) {
    this.driveMode = mode;
    this.model.gripScale = mode === 'arcade' ? 1.12 : 1;
    this.model.steerScale = mode === 'arcade' ? 1.2 : 1;
  }
  getDriveMode(): DriveMode { return this.driveMode; }
  toggleDoors() {
    this.doorsOpen = !this.doorsOpen;
    this.visual?.setDoorsOpen(this.doorsOpen);
  }
  setLook(yaw: number, pitch: number) {
    this.lookYaw = yaw;
    this.lookPitch = pitch;
    this.visual?.setLook(yaw, pitch);
  }

  /** ДО world.step(), фиксированный шаг. Модель двигателя, шин и тормозов. */
  update(dt: number, input: Readonly<InputState>) {
    const rot = this.body.rotation();
    this.rotationTmp.set(rot.x, rot.y, rot.z, rot.w);
    this.forwardTmp.set(0, 0, -1).applyQuaternion(this.rotationTmp);
    this.forwardTmp.y = 0;
    this.forwardTmp.normalize();
    this.rightTmp.set(1, 0, 0).applyQuaternion(this.rotationTmp);
    this.rightTmp.y = 0;
    this.rightTmp.normalize();

    // Синхронизируем модель с фактической скоростью тела: столкновения
    // и упоры уменьшают её так же, как и тягу.
    const vel = this.body.linvel();
    const st = this.model.state;
    st.vLong = vel.x * this.forwardTmp.x + vel.z * this.forwardTmp.z;
    st.vLat = vel.x * this.rightTmp.x + vel.z * this.rightTmp.z;
    st.yawRate = -this.body.angvel().y;

    this.model.step({
      throttle: this.doorsOpen ? 0 : input.throttle,
      brake: input.brake,
      steering: input.steering,
      handbrake: input.handbrake,
    }, dt);

    this.planarVelocity
      .copy(this.forwardTmp).multiplyScalar(st.vLong)
      .addScaledVector(this.rightTmp, st.vLat);
    this.body.setLinvel({ x: this.planarVelocity.x, y: 0, z: this.planarVelocity.z }, true);
    this.body.setAngvel({ x: 0, y: -st.yawRate, z: 0 }, true);

    // Реакция тяжёлого кузова: крен от бокового ускорения, клевок от продольного.
    const gravity = this.model.config.chassis.gravity;
    const targetRoll = THREE.MathUtils.clamp(
      Math.atan2(st.latAccel, gravity) * 0.18, -0.045, 0.045,
    );
    const targetPitch = THREE.MathUtils.clamp(st.longAccel * 0.006, -0.03, 0.018);
    this.visualRoll = THREE.MathUtils.damp(this.visualRoll, targetRoll, 3, dt);
    this.visualPitch = THREE.MathUtils.damp(this.visualPitch, targetPitch, 2.5, dt);

    // Низкочастотная вибрация кузова.
    const speed01 = THREE.MathUtils.clamp(Math.abs(st.vLong) / this.model.config.chassis.maxSpeed, 0, 1);
    this.ridePhase += dt * (2.2 + speed01 * 4.5);
    this.rideHeave = Math.sin(this.ridePhase) * (0.002 + speed01 * 0.004)
      + Math.sin(this.ridePhase * 2.7) * 0.001;
  }

  /** ПОСЛЕ world.step(). */
  syncVisual(dt: number, steering: number, chaseCam: THREE.PerspectiveCamera) {
    const pos = this.body.translation();
    const rot = this.body.rotation();
    const q = new THREE.Quaternion(rot.x, rot.y, rot.z, rot.w);
    const st = this.model.state;

    // Визуальный наклон поверх физического поворота
    const tilt = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(this.visualPitch, 0, this.visualRoll, 'YXZ')
    );
    const visualQ = q.clone().multiply(tilt);

    if (this.visual) {
      const maxSteer = this.model.config.chassis.maxSteer;
      this.visual.updateFromPhysics(dt, this.body, {
        steering: st.steer / maxSteer,
        speedKmh: st.vLong * 3.6,
        engineRpm: st.rpm,
        maxRpm: this.model.config.engine.maxRpm,
        gear: st.gear,
      });
      this.visual.root.position.y += this.rideHeave;
      // В driver mode крен кузова НЕ применяем — иначе камера внутри получает двойной крен
      if (this.cameraMode !== 'driver') this.visual.root.quaternion.copy(visualQ);
    } else if (this.fallback) {
      this.fallback.position.set(pos.x, pos.y + this.rideHeave, pos.z);
      this.fallback.quaternion.copy(visualQ);
      const spin = (st.vLong / 0.55) * dt;
      for (const w of this.fallbackWheels) w.rotation.x += spin;
    }

    // Кабина: фиксированный FOV 68° без искажения приборной панели
    if (this.cameraMode === 'driver' && this.camera.fov !== 68) {
      this.camera.fov = 68;
      this.camera.updateProjectionMatrix();
    }

    if (this.cameraMode === 'chase') {
      const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
      forward.y = 0;
      forward.normalize();
      const camPos = new THREE.Vector3(pos.x - forward.x * 18, pos.y + 7, pos.z - forward.z * 18);
      chaseCam.position.lerp(camPos, Math.min(1, dt * 5));
      chaseCam.lookAt(pos.x, pos.y + 1.5, pos.z);
    }
  }

  getPosition(): THREE.Vector3 {
    const p = this.body.translation();
    return new THREE.Vector3(p.x, p.y, p.z);
  }
  getSpeedKmh(): number { return Math.abs(this.model.state.vLong) * 3.6; }
  getGear(): string {
    const st = this.model.state;
    if (st.gear < 0) return 'R';
    if (Math.abs(st.vLong) < 0.3 && st.rpm < this.model.config.engine.idleRpm * 1.2) return 'N';
    return `D${st.gear}`;
  }
  getEngineRpm(): number { return this.model.state.rpm; }
  getEngineRpmNormalized(): number {
    return this.model.state.rpm / this.model.config.engine.maxRpm;
  }
  getEngineLoad(): number { return Math.max(0, Math.min(1, Math.abs(this.model.state.driveForce) / 30000)); }
  getLinearVelocity(): THREE.Vector3 {
    const v = this.body.linvel();
    return new THREE.Vector3(v.x, v.y, v.z);
  }
  getForward(): THREE.Vector3 {
    const rot = this.body.rotation();
    const q = new THREE.Quaternion(rot.x, rot.y, rot.z, rot.w);
    const f = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
    f.y = 0;
    return f.normalize();
  }

  dispose() {
    this.visual?.removeFromScene();
    if (this.fallback) {
      this.scene.remove(this.fallback);
      this.disposeObject(this.fallback);
    }
    getPhysicsWorld().removeRigidBody(this.body);
  }

  private disposeObject(obj: THREE.Object3D) {
    obj.traverse((c) => {
      if (c instanceof THREE.Mesh) {
        c.geometry.dispose();
        const mats = Array.isArray(c.material) ? c.material : [c.material];
        mats.forEach((m) => m.dispose());
      }
    });
  }
}
