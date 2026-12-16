/**
 * driveModel.ts — модель движения автобуса, независимая от Three.js и DOM.
 *
 * Продольная динамика: кривая момента двигателя, автоматическая коробка,
 * сервисный и стояночный тормоз, аэродинамическое и катящее сопротивление.
 * Поперечная динамика: велосипедная модель с уводом шин, переносом веса
 * и ограничением сцепления. На малой скорости и задним ходом используется
 * кинематическая модель, чтобы автобус не «рыскал» на месте.
 *
 * Соглашения: скорость в м/с (>0 вперёд), углы в радианах, руль >0 вправо,
 * yaw rate >0 по часовой стрелке (вправо). В Three.js ось Y направлена
 * против часовой, поэтому знак инвертируется на границе.
 */

export interface TorquePoint {
  rpm: number;
  torque: number;
}

export interface EngineConfig {
  idleRpm: number;
  maxRpm: number;
  stallRpm: number;
  torqueCurve: readonly TorquePoint[];
  engineBrakeTorque: number;
}

export interface GearboxConfig {
  ratios: readonly number[];
  reverseRatio: number;
  finalDrive: number;
  efficiency: number;
  upshiftRpm: number;
  downshiftRpm: number;
  shiftTime: number;
}

export interface ChassisConfig {
  mass: number;
  wheelBase: number;
  cgToFront: number;
  cgToRear: number;
  wheelRadius: number;
  yawInertia: number;
  frontalArea: number;
  dragCoefficient: number;
  rollingResistance: number;
  maxSteer: number;
  steerRate: number;
  steerReturnRate: number;
  frontCornering: number;
  rearCornering: number;
  friction: number;
  brakeForce: number;
  handbrakeForce: number;
  maxSpeed: number;
  reverseMaxSpeed: number;
  cgHeight: number;
  airDensity: number;
  gravity: number;
}

export interface DriveConfig {
  engine: EngineConfig;
  gearbox: GearboxConfig;
  chassis: ChassisConfig;
}

export interface DriveInput {
  throttle: number;
  brake: number;
  steering: number;
  handbrake: boolean;
}

export interface DriveState {
  vLong: number;
  vLat: number;
  yawRate: number;
  rpm: number;
  gear: number;
  shiftTimer: number;
  steer: number;
  longAccel: number;
  latAccel: number;
  driveForce: number;
  brakeForce: number;
}

export const DEFAULT_DRIVE_CONFIG: DriveConfig = {
  engine: {
    idleRpm: 650,
    maxRpm: 2600,
    stallRpm: 1800,
    torqueCurve: [
      { rpm: 600, torque: 580 },
      { rpm: 1000, torque: 810 },
      { rpm: 1400, torque: 950 },
      { rpm: 1800, torque: 920 },
      { rpm: 2200, torque: 790 },
      { rpm: 2600, torque: 580 },
    ],
    engineBrakeTorque: 180,
  },
  gearbox: {
    ratios: [3.36, 1.91, 1.42, 1.0, 0.72, 0.62],
    reverseRatio: 3.5,
    finalDrive: 5.29,
    efficiency: 0.9,
    upshiftRpm: 2000,
    downshiftRpm: 1000,
    shiftTime: 0.35,
  },
  chassis: {
    mass: 12000,
    wheelBase: 6.2,
    cgToFront: 3.1,
    cgToRear: 3.1,
    wheelRadius: 0.51,
    yawInertia: 150000,
    frontalArea: 6.5,
    dragCoefficient: 0.65,
    rollingResistance: 0.01,
    maxSteer: 0.65,
    steerRate: 3.2,
    steerReturnRate: 4.2,
    frontCornering: 340000,
    rearCornering: 520000,
    friction: 0.9,
    brakeForce: 54000,
    handbrakeForce: 26000,
    maxSpeed: 25,
    reverseMaxSpeed: 7,
    cgHeight: 1.15,
    airDensity: 1.2,
    gravity: 9.81,
  },
};

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function damp(current: number, target: number, lambda: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-lambda * dt));
}

function moveTowards(current: number, target: number, maxDelta: number): number {
  const delta = target - current;
  if (Math.abs(delta) <= maxDelta) return target;
  return current + Math.sign(delta) * maxDelta;
}

function torqueAt(curve: readonly TorquePoint[], rpm: number): number {
  if (curve.length === 0) return 0;
  if (rpm <= curve[0].rpm) return curve[0].torque;
  for (let i = 1; i < curve.length; i++) {
    const prev = curve[i - 1];
    const next = curve[i];
    if (rpm <= next.rpm) {
      const t = (rpm - prev.rpm) / (next.rpm - prev.rpm);
      return prev.torque + (next.torque - prev.torque) * t;
    }
  }
  return curve[curve.length - 1].torque;
}

export class VehicleModel {
  readonly config: DriveConfig;
  readonly state: DriveState;

  /** Множители для режимов «аркада»/«симулятор». */
  gripScale = 1;
  steerScale = 1;

  private throttle = 0;
  private brake = 0;
  private steerInput = 0;

  constructor(config: DriveConfig = DEFAULT_DRIVE_CONFIG) {
    this.config = config;
    this.state = {
      vLong: 0,
      vLat: 0,
      yawRate: 0,
      rpm: config.engine.idleRpm,
      gear: 1,
      shiftTimer: 0,
      steer: 0,
      longAccel: 0,
      latAccel: 0,
      driveForce: 0,
      brakeForce: 0,
    };
  }

  reset(vLong = 0): void {
    const st = this.state;
    st.vLong = vLong;
    st.vLat = 0;
    st.yawRate = 0;
    st.rpm = this.config.engine.idleRpm;
    st.gear = vLong < 0 ? -1 : 1;
    st.shiftTimer = 0;
    st.steer = 0;
    st.longAccel = 0;
    st.latAccel = 0;
    st.driveForce = 0;
    st.brakeForce = 0;
    this.throttle = 0;
    this.brake = 0;
    this.steerInput = 0;
  }

  /** Один фиксированный шаг. Возвращает живое состояние модели. */
  step(input: DriveInput, dt: number): DriveState {
    const c = this.config.chassis;
    const e = this.config.engine;
    const g = this.config.gearbox;
    const st = this.state;
    const stepDt = clamp(dt, 1 / 240, 1 / 30);

    this.throttle = damp(this.throttle, clamp(input.throttle, -1, 1), 7, stepDt);
    this.brake = damp(this.brake, clamp(input.brake, 0, 1), 12, stepDt);

    const speed = st.vLong;
    const absSpeed = Math.abs(speed);

    // 1. Руль: сначала сглаживаем ввод (на скорости плавнее), затем угол
    // ограничивается по скорости и доводится до цели с конечной скоростью.
    const speedFactor = 1 / (1 + absSpeed * 0.12);
    const steerLimit = c.maxSteer * (0.3 + 0.7 * speedFactor) * this.steerScale;
    const steerResponse = 14 / (1 + absSpeed * 0.1);
    this.steerInput = damp(this.steerInput, clamp(input.steering, -1, 1), steerResponse, stepDt);
    const steerTarget = this.steerInput * steerLimit;
    const steerRate = (Math.abs(this.steerInput) > 0.01 ? c.steerRate : c.steerReturnRate) * stepDt;
    st.steer = moveTowards(st.steer, steerTarget, steerRate);

    // 2. Направление: автоматический переход D <-> R.
    if (this.throttle < -0.05 && st.vLong < 0.5 && st.gear > 0) {
      st.gear = -1;
      st.shiftTimer = 0.25;
    } else if (this.throttle > 0.05 && st.vLong > -0.5 && st.gear < 0) {
      st.gear = 1;
      st.shiftTimer = 0.25;
    }

    // 3. Обороты: от колёс через передачу, плюс проскальзывание гидротрансформатора.
    const gearRatio = st.gear < 0 ? -g.reverseRatio : g.ratios[st.gear - 1];
    const wheelRpm = (absSpeed / c.wheelRadius) * (60 / (2 * Math.PI));
    const converterRpm = e.idleRpm
      + Math.max(0, this.throttle) * (e.stallRpm - e.idleRpm) * clamp(1 - absSpeed / 4, 0, 1);
    const rpmTarget = clamp(
      Math.max(wheelRpm * Math.abs(gearRatio) * g.finalDrive, converterRpm),
      e.idleRpm,
      e.maxRpm,
    );
    st.rpm = damp(st.rpm, rpmTarget, 10, stepDt);

    // 4. Автоматические переключения с паузой.
    st.shiftTimer = Math.max(0, st.shiftTimer - stepDt);
    if (st.gear > 0 && st.shiftTimer === 0) {
      if (st.rpm > g.upshiftRpm && st.gear < g.ratios.length && this.throttle > 0.1) {
        st.gear += 1;
        st.shiftTimer = g.shiftTime;
      } else if (st.rpm < g.downshiftRpm && st.gear > 1) {
        st.gear -= 1;
        st.shiftTimer = g.shiftTime;
      }
    }

    // 5. Сила тяги: момент -> коробка -> главная пара -> колёса.
    const throttleDemand = st.gear < 0 ? Math.abs(this.throttle) : Math.max(0, this.throttle);
    const torque = torqueAt(e.torqueCurve, st.rpm) * throttleDemand;
    const engineBrake = (1 - Math.abs(this.throttle))
      * e.engineBrakeTorque
      * clamp(absSpeed / 2, 0, 1);
    let driveForce = (torque - engineBrake) * gearRatio * g.finalDrive * g.efficiency / c.wheelRadius;
    if (st.shiftTimer > 0) driveForce = 0;

    const staticFront = c.mass * c.gravity * c.cgToRear / c.wheelBase;
    const staticRear = c.mass * c.gravity * c.cgToFront / c.wheelBase;
    const tractionLimit = c.friction * staticRear * 1.05;
    driveForce = clamp(driveForce, -tractionLimit, tractionLimit);

    // 6. Сопротивления и тормоза.
    const dir = Math.sign(speed);
    const drag = 0.5 * c.airDensity * c.dragCoefficient * c.frontalArea * speed * absSpeed;
    const rolling = dir * c.rollingResistance * c.mass * c.gravity * clamp(absSpeed / 0.5, 0, 1);
    const serviceBrake = dir * this.brake * c.brakeForce;
    const handbrake = input.handbrake ? dir * c.handbrakeForce : 0;
    const brakeForce = serviceBrake + handbrake;

    const netForce = driveForce - drag - rolling - brakeForce;
    let nextSpeed = speed + (netForce / c.mass) * stepDt;
    if (Math.abs(nextSpeed) < 0.08 && this.brake > 0.05) nextSpeed = 0;
    // Тормоз не должен за один шаг развернуть автобус в противоположную сторону.
    if (speed > 0 && nextSpeed < 0 && this.brake > 0) nextSpeed = 0;
    if (speed < 0 && nextSpeed > 0 && this.brake > 0) nextSpeed = 0;
    nextSpeed = clamp(nextSpeed, -c.reverseMaxSpeed, c.maxSpeed);

    st.longAccel = (nextSpeed - speed) / stepDt;
    st.driveForce = driveForce;
    st.brakeForce = brakeForce;
    st.vLong = nextSpeed;

    // 7. Поперечная динамика: на малой скорости — чистая кинематика,
    // дальше плавно переходим к модели шин.
    const kinematic = nextSpeed / c.wheelBase * Math.tan(st.steer);
    const blend = clamp((absSpeed - 1.5) / 3.5, 0, 1);
    if (nextSpeed <= 0.1 || blend <= 0) {
      st.yawRate = damp(st.yawRate, kinematic, 8, stepDt);
      st.vLat = damp(st.vLat, 0, 8, stepDt);
      st.latAccel = st.yawRate * nextSpeed;
    } else {
      const u = nextSpeed;
      const a = c.cgToFront;
      const b = c.cgToRear;
      const frontSlip = clamp(Math.atan2(st.vLat + a * st.yawRate, u) - st.steer, -0.6, 0.6);
      const rearSlip = clamp(Math.atan2(st.vLat - b * st.yawRate, u), -0.6, 0.6);

      const frontLoad = Math.max(
        c.mass * c.gravity * 0.2,
        staticFront - c.mass * st.longAccel * c.cgHeight / c.wheelBase,
      );
      const rearLoad = Math.max(
        c.mass * c.gravity * 0.2,
        staticRear + c.mass * st.longAccel * c.cgHeight / c.wheelBase,
      );
      const maxFront = c.friction * frontLoad * this.gripScale;
      const maxRear = c.friction * rearLoad * this.gripScale;

      const fyFront = clamp(-c.frontCornering * frontSlip, -maxFront, maxFront);
      let fyRear = clamp(-c.rearCornering * rearSlip, -maxRear, maxRear);
      if (input.handbrake) fyRear *= 0.35;

      const latAccel = (fyFront + fyRear) / c.mass;
      const yawAccel = (a * fyFront - b * fyRear) / c.yawInertia;
      st.yawRate = clamp(st.yawRate + yawAccel * stepDt, -1.5, 1.5);
      st.yawRate *= Math.exp(-stepDt * 0.7);
      st.vLat = clamp(st.vLat + (latAccel - st.yawRate * u) * stepDt, -6, 6);
      st.vLat *= Math.exp(-stepDt * 1.2);
      st.latAccel = latAccel;
      if (blend < 1) st.yawRate = kinematic * (1 - blend) + st.yawRate * blend;
    }

    return st;
  }
}
