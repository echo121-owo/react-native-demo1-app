import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { transpileModule, ModuleKind, ScriptTarget } from 'typescript';

// Exercise the actual app task and SQL with a temporary SQLite database.
// No Expo host, network access or phone is required.
function load(name, imports) {
  const file = new URL('../src/' + name + '.ts', import.meta.url);
  const js = transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: {
      module: ModuleKind.CommonJS,
      target: ScriptTarget.ES2022,
    },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', js)(exports, (key) => imports[key]);
  return exports;
}
function setup(inGo) {
  const db = new DatabaseSync(':memory:');
  const sqlite = {
    openDatabaseAsync: async () => ({
      getFirstAsync: (sql, ...params) => db.prepare(sql).get(...params),
      withTransactionAsync: async (fn) => {
        db.exec('BEGIN');
        try {
          await fn();
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      },
      execAsync: (sql) => db.exec(sql),
      runAsync: (sql, ...params) => db.prepare(sql).run(...params),
      getAllAsync: (sql, ...params) => db.prepare(sql).all(...params),
    }),
  };
  let task,
    foreground,
    started = false;
  const location = {
    Accuracy: { Highest: 5 },
    ActivityType: { Fitness: 2 },
    requestForegroundPermissionsAsync: async () => ({ granted: true }),
    getBackgroundPermissionsAsync: async () => ({ granted: true }),
    startLocationUpdatesAsync: async () => {
      started = true;
    },
    stopLocationUpdatesAsync: async () => {
      started = false;
    },
    watchPositionAsync: async (options, cb) => {
      assert.equal(options.accuracy, 5);
      assert.equal(options.distanceInterval, 0);
      foreground = cb;
      return {
        remove() {
          foreground = null;
        },
      };
    },
  };
  const background = load('background', {
    expo: { isRunningInExpoGo: () => inGo },
    'expo-sqlite': sqlite,
    'expo-location': location,
    'expo-task-manager': {
      defineTask: (_, fn) => {
        task = fn;
      },
      isTaskRegisteredAsync: async () => started,
    },
  });
  const AppState = {
    currentState: 'active',
    addEventListener(_, cb) {
      this.changed = cb;
      return { remove() {} };
    },
  };
  const { createTracker } = load('tracking', {
    'expo-location': location,
    './background': background,
    'react-native': { AppState },
  });
  const messages = [];
  const tracker = createTracker(
    (m) => messages.push(m),
    () => {},
  );
  return {
    AppState,
    background,
    messages,
    started: () => started,
    send: (m) => tracker.receive(JSON.stringify(m)),
    inject: (locations) => task({ data: { locations } }),
    point: (fix) => foreground(fix),
    reset: tracker.reset,
  };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fix = (timestamp) => ({
  timestamp,
  coords: { latitude: -37, longitude: 145, heading: -1, speed: 1 },
});
test('Expo Go uses a foreground subscription', async (t) => {
  const app = setup(true);
  t.after(app.reset);
  app.send({ type: 'watch', id: 1, recording: true });
  await wait(10);
  const now = Date.now();
  app.point(fix(now));
  await wait(20);
  assert.equal(app.started(), false);
  assert.equal(app.messages[0].route.latest.timestamp, now);
  app.reset();
});
test('lock: native totals, batch delivery on wake, pause and stale task rejection', async (t) => {
  const app = setup(false);
  t.after(app.reset);
  const n = Date.now() - 5000;
  app.send({
    type: 'watch',
    id: 9,
    recording: true,
    started: n,
    meters: 42,
    elapsed: 2000,
  });
  await wait(30);
  assert.ok(app.started());
  app.AppState.currentState = 'background';
  const a = fix(n + 1000),
    b = fix(n + 2000);
  b.coords.latitude += 0.001;
  await app.inject([b, a, b, fix(1)]);
  assert.equal(app.messages.length, 0);
  const stored = await app.background.snapshot(0, n + 4000);
  assert.equal(stored.elapsed, 6000);
  assert.ok(Math.abs(stored.meters - 153.195) < 0.01);
  app.AppState.currentState = 'active';
  app.AppState.changed('active');
  await wait(25);
  assert.equal(app.messages[0].route.latest.timestamp, n + 2000);
  assert.deepEqual(app.messages[0].route.coordinates, stored.coordinates);
  app.send({ type: 'ack', id: 9, cursor: 2 });
  await app.inject([fix(n + 3000)]);
  app.send({ type: 'finish', id: 9 });
  await wait(20);
  const final = app.messages.at(-1);
  assert.equal(final.finished, true);
  assert.equal(final.route.offset, 2);
  assert.equal(final.route.coordinates.length, 1);
  assert.ok(final.route.elapsed >= 7000);
  app.send({ type: 'watch', id: 10, recording: false });
  await wait(20);
  assert.equal(app.started(), false);
  await app.inject([fix(n + 4000)]);
  assert.equal(await app.background.snapshot(0), null);
  app.point(fix(n + 5000));
  assert.equal(app.messages.at(-1).id, 10);
});

test('3600 full-precision fixes have identical geometry and distance as single fixes or background batches', async () => {
  const app = setup(false),
    bg = app.background;
  const origin = { started: 1000, meters: 0, elapsed: 0 };
  const points = Array.from({ length: 3600 }, (_, i) => ({
    timestamp: 1000 + 1000 * i,
    coords: {
      latitude: -37.123456789123,
      longitude: 145.001234567891 + i * 0.00001,
    },
  }));
  await bg.beginLeg(origin);
  for (const p of points) await bg.record([p]);
  const front = await bg.snapshot(0, 3601000);
  await bg.beginLeg(origin);
  await bg.record(points);
  const back = await bg.snapshot(0, 3601000);
  assert.deepEqual(front, back);
  assert.equal(back.elapsed, 3600000);
  assert.equal(back.coordinates.length, 3600);
  assert.equal(back.coordinates.at(-1)[0], points.at(-1).coords.longitude);
  await bg.beginLeg({
    started: 4000000,
    meters: back.meters,
    elapsed: back.elapsed,
  });
  await bg.record([fix(4001000)]);
  assert.equal((await bg.snapshot(0)).meters, back.meters);
});

test('a delayed lock batch repairs an already displayed unlock point without losing the turn', async () => {
  const app = setup(false),
    bg = app.background;
  await bg.beginLeg({ started: 1000, meters: 0, elapsed: 0 });
  await bg.record([fix(1000)]);
  await bg.appVisibility(false, 1200);
  await bg.appVisibility(true, 8500);
  const end = fix(9000);
  end.coords.longitude += 0.001;
  await bg.record([end]);
  const gap = await bg.snapshot(0);
  assert.deepEqual(gap.breaks, [1]);
  assert.equal(gap.meters, 0);
  const turn = fix(5000);
  turn.coords.latitude += 0.001;
  await bg.record([turn, turn]);
  const repaired = await bg.snapshot(2, 9200, 9000);
  assert.equal(repaired.replace, true);
  assert.equal(repaired.offset, 0);
  assert.deepEqual(repaired.breaks, []);
  assert.deepEqual(repaired.coordinates, [
    [145, -37],
    [145, -36.999],
    [145.001, -37],
  ]);
  assert.ok(repaired.meters > 200);
  assert.equal(repaired.latest.timestamp, 9000);
  await bg.record([turn]);
  assert.equal((await bg.snapshot(3, 9400, 9000)).coordinates.length, 0);
});

test('no loss for a regular stream while backgrounded', async () => {
  const app = setup(false),
    bg = app.background;
  await bg.beginLeg({ started: 1000, meters: 0, elapsed: 0 });
  await bg.appVisibility(false, 1100);
  await bg.record([
    fix(1000),
    fix(2000),
    fix(3000),
    fix(4000),
    fix(5000),
    fix(6000),
    fix(7000),
  ]);
  await bg.appVisibility(true, 7100);
  const route = await bg.snapshot(0);
  assert.equal(route.coordinates.length, 7);
  assert.deepEqual(route.breaks, []);
});
