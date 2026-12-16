/**
 * Тесты модели движения автобуса без браузера.
 * Запуск: node --experimental-strip-types tools/test-drive-model.mjs
 */
import { VehicleModel } from '../src/vehicle/driveModel.ts';

let failures = 0;
function check(name, ok, detail = '') {
  if (ok) console.log('PASS', name, detail);
  else { console.error('FAIL', name, detail); failures++; }
}

function simulate(model, seconds, input, dt = 1 / 60, onStep = null) {
  const steps = Math.round(seconds / dt);
  for (let i = 0; i < steps; i++) {
    const st = model.step(input, dt);
    if (onStep) onStep(st, i * dt);
  }
  return model.state;
}

// 1. Разгон 0-60 км/ч
{
  const model = new VehicleModel();
  let t60 = null;
  simulate(model, 40, { throttle: 1, brake: 0, steering: 0, handbrake: false }, 1 / 60,
    (st, t) => { if (t60 === null && st.vLong * 3.6 >= 60) t60 = t; });
  check('0-60 km/h за 8..30 с', t60 !== null && t60 >= 8 && t60 <= 30, `t=${t60?.toFixed(2)} с`);
}

// 2. Максимальная скорость
{
  const model = new VehicleModel();
  const st = simulate(model, 150, { throttle: 1, brake: 0, steering: 0, handbrake: false });
  check('максимальная скорость 80..90 км/ч', st.vLong * 3.6 >= 80 && st.vLong * 3.6 <= 90.01,
    `${(st.vLong * 3.6).toFixed(1)} км/ч`);
}

// 3. Торможение с 50 км/ч
{
  const model = new VehicleModel();
  const gas = { throttle: 1, brake: 0, steering: 0, handbrake: false };
  let guard = 0;
  while (model.state.vLong * 3.6 < 50 && guard++ < 60 * 60) model.step(gas, 1 / 60);
  const start = model.state.vLong;
  let distance = 0;
  let time = 0;
  while (model.state.vLong > 0.05 && time < 10) {
    distance += model.state.vLong / 60;
    model.step({ throttle: 0, brake: 1, steering: 0, handbrake: false }, 1 / 60);
    time += 1 / 60;
  }
  check('тормозной путь с ~50 км/ч 10..45 м', start * 3.6 >= 45 && start * 3.6 <= 60 && distance >= 10 && distance <= 45,
    `v0=${(start * 3.6).toFixed(1)} км/ч, путь=${distance.toFixed(1)} м, время=${time.toFixed(2)} с`);
}

// 4. Задний ход
{
  const model = new VehicleModel();
  const st = simulate(model, 12, { throttle: -1, brake: 0, steering: 0, handbrake: false });
  check('задний ход ограничен 25 км/ч', st.vLong < -0.5 && st.vLong >= -7.01,
    `${(st.vLong * 3.6).toFixed(1)} км/ч, gear=${st.gear}`);
}

// 5. Знак поворота
{
  const model = new VehicleModel();
  model.reset(10);
  const right = simulate(model, 1, { throttle: 0.3, brake: 0, steering: 1, handbrake: false });
  check('руль вправо -> положительный yaw', right.yawRate > 0.05, `yaw=${right.yawRate.toFixed(3)}`);
  model.reset(10);
  const left = simulate(model, 1, { throttle: 0.3, brake: 0, steering: -1, handbrake: false });
  check('руль влево -> отрицательный yaw', left.yawRate < -0.05, `yaw=${left.yawRate.toFixed(3)}`);
}

// 6. На месте не крутится
{
  const model = new VehicleModel();
  const st = simulate(model, 2, { throttle: 0, brake: 1, steering: 1, handbrake: true });
  check('на месте нет вращения', Math.abs(st.yawRate) < 0.05, `yaw=${st.yawRate.toFixed(4)}`);
}

// 7. Коробка переключается вверх
{
  const model = new VehicleModel();
  const st = simulate(model, 20, { throttle: 1, brake: 0, steering: 0, handbrake: false });
  check('АКПП переключилась выше 1-й', st.gear > 1, `gear=${st.gear}, rpm=${st.rpm.toFixed(0)}`);
}

// 8. Устойчивость: никаких NaN при смешанном вводе
{
  const model = new VehicleModel();
  let ok = true;
  let bad = '';
  const dt = 1 / 60;
  for (let i = 0; i < 60 * 90; i++) {
    const t = i * dt;
    const input = {
      throttle: Math.sin(t * 0.7) > 0.3 ? 1 : Math.cos(t * 0.4) > 0.5 ? -1 : 0,
      brake: Math.sin(t * 0.9) > 0.85 ? 1 : 0,
      steering: Math.sin(t * 0.5),
      handbrake: Math.sin(t * 0.33) > 0.9,
    };
    const st = model.step(input, dt);
    for (const key of ['vLong', 'vLat', 'yawRate', 'rpm', 'gear', 'steer', 'longAccel', 'latAccel']) {
      if (!Number.isFinite(st[key])) { ok = false; bad = `${key} на t=${t.toFixed(1)}`; }
    }
  }
  check('90 с смешанного ввода без NaN', ok, bad);
}

if (failures > 0) process.exitCode = 1;
else console.log('ALL DRIVE MODEL TESTS PASSED');
