import { isRunningInExpoGo } from 'expo';
import * as Location from 'expo-location';
import * as SQLite from 'expo-sqlite';
import * as TaskManager from 'expo-task-manager';

export const inGo = isRunningInExpoGo();
export const taskName = 'echo-walk-position-v1';
export const options = {
  accuracy: Location.Accuracy.Highest,
  timeInterval: 1000,
  distanceInterval: 0,
};

// One leg per unpaused interval. Each row carries the running route totals, so
// the headless task needs only the tail even after its JS runtime is recreated.
export type Origin = { started: number; meters: number; elapsed: number };
type Row = {
  seq: number;
  stamp: number;
  payload: string;
  meters: number;
  elapsed: number;
};
type Point = ReturnType<typeof position>;
let connection: Promise<SQLite.SQLiteDatabase> | undefined;
async function open() {
  const db = await SQLite.openDatabaseAsync('walk-buffer.db');
  await db.execAsync(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS leg (id INTEGER PRIMARY KEY, started INTEGER, meters REAL, elapsed INTEGER);
    CREATE TABLE IF NOT EXISTS hidden (start INTEGER PRIMARY KEY, end INTEGER);
    CREATE TABLE IF NOT EXISTS samples (
      seq INTEGER PRIMARY KEY, stamp REAL UNIQUE, payload TEXT, meters REAL, elapsed INTEGER
    );
  `);
  return db;
}

// Keep reads, handoffs and task writes in order on the shared SQLite connection.
let tail = Promise.resolve();
function serial<T>(work: (db: SQLite.SQLiteDatabase) => Promise<T>) {
  const job = tail.then(async () => {
    const db = await (connection ??= open().catch((error) => {
      connection = undefined;
      throw error;
    }));
    return work(db);
  });
  tail = job.then(
    () => {},
    () => {},
  );
  return job;
}
export function beginLeg(origin: Origin) {
  return serial((db) =>
    db.withTransactionAsync(async () => {
      await db.execAsync('DELETE FROM samples; DELETE FROM hidden;');
      await db.runAsync(
        'INSERT OR REPLACE INTO leg VALUES(1,?,?,?)',
        origin.started,
        origin.meters,
        origin.elapsed,
      );
    }),
  );
}
export function clearLeg() {
  return serial((db) =>
    db.execAsync('DELETE FROM leg; DELETE FROM samples; DELETE FROM hidden;'),
  );
}

function distance(a: Point, b: Point) {
  const rad = Math.PI / 180;
  const x = a.coords,
    y = b.coords;
  const h =
    Math.sin(((x.latitude - y.latitude) * rad) / 2) ** 2 +
    Math.cos(x.latitude * rad) *
      Math.cos(y.latitude * rad) *
      Math.sin(((x.longitude - y.longitude) * rad) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(Math.min(1, h)));
}

// Mark real lifecycle transitions only. A still-visible map does not create gaps.
export function appVisibility(visible: boolean, time = Date.now()) {
  return serial(async (db) => {
    if (visible)
      await db.runAsync('UPDATE hidden SET end=? WHERE end IS NULL', time);
    else
      await db.runAsync(
        'INSERT OR IGNORE INTO hidden SELECT ?, NULL WHERE NOT EXISTS(SELECT 1 FROM hidden WHERE end IS NULL)',
        time,
      );
  });
}

export function record(locations: Location.LocationObject[]) {
  return serial((db) =>
    db.withTransactionAsync(async () => {
      const origin = await db.getFirstAsync<Origin>(
        'SELECT * FROM leg WHERE id=1',
      );
      if (!origin) return;
      let points = locations
        .map(position)
        .filter(
          (p) =>
            Number.isFinite(p.timestamp) &&
            p.timestamp >= origin.started &&
            Number.isFinite(p.coords.latitude) &&
            Number.isFinite(p.coords.longitude),
        )
        .sort((a, b) => a.timestamp - b.timestamp);
      if (!points.length) return;
      let last = await db.getFirstAsync<Row>(
        'SELECT * FROM samples ORDER BY seq DESC LIMIT 1',
      );
      // A fresh foreground fix can reach JS before an older OS batch. Rebuild
      // just the affected suffix, including the distance to its predecessor.
      if (last && points[0].timestamp < last.stamp) {
        const suffix = await db.getAllAsync<Row>(
          'SELECT * FROM samples WHERE stamp>=? ORDER BY stamp',
          points[0].timestamp,
        );
        const merged = new Map<number, Point>();
        for (const row of suffix)
          merged.set(row.stamp, JSON.parse(row.payload));
        for (const p of points)
          if (!merged.has(p.timestamp)) merged.set(p.timestamp, p);
        if (merged.size === suffix.length) return;
        points = [...merged.values()].sort((a, b) => a.timestamp - b.timestamp);
        await db.runAsync(
          'DELETE FROM samples WHERE stamp>=?',
          points[0].timestamp,
        );
        last = await db.getFirstAsync<Row>(
          'SELECT * FROM samples ORDER BY seq DESC LIMIT 1',
        );
      }
      let previous: Point | undefined = last && JSON.parse(last.payload);
      let meters = last?.meters ?? origin.meters;
      for (const point of points) {
        const t = point.timestamp;
        if (previous && t <= previous.timestamp) continue;
        // Never invent a straight walk across a long, unsampled lock interval.
        const gap = !!(
          previous &&
          t - previous.timestamp > 5000 &&
          (await db.getFirstAsync(
            'SELECT 1 FROM hidden WHERE start<? AND (end IS NULL OR end>?) LIMIT 1',
            t,
            previous.timestamp,
          ))
        );
        if (previous && !gap) meters += distance(previous, point);
        await db.runAsync(
          'INSERT INTO samples (stamp,payload,meters,elapsed) VALUES(?,?,?,?)',
          t,
          JSON.stringify({ ...point, gap }),
          meters,
          origin.elapsed + t - origin.started,
        );
        previous = point;
      }
    }),
  );
}

// Offsets refer to this leg only. The WebView can safely retry overlapping ranges.
export function snapshot(
  offset: number,
  now = Date.now(),
  acknowledgedStamp?: number,
) {
  return serial(async (db) => {
    const origin = await db.getFirstAsync<Origin>(
      'SELECT * FROM leg WHERE id=1',
    );
    if (!origin) return null;
    // An insertion before the acknowledged row invalidates its sequence number.
    const replace = !!(
      offset &&
      acknowledgedStamp !== undefined &&
      (
        await db.getFirstAsync<Row>(
          'SELECT stamp FROM samples WHERE seq=?',
          offset,
        )
      )?.stamp !== acknowledgedStamp
    );
    if (replace) offset = 0;
    const rows = await db.getAllAsync<Row>(
      'SELECT * FROM samples WHERE seq>? ORDER BY seq',
      offset,
    );
    const last =
      rows.at(-1) ??
      (await db.getFirstAsync<Row>(
        'SELECT * FROM samples ORDER BY seq DESC LIMIT 1',
      ));
    const points: (Point & { gap: boolean })[] = rows.map((row) =>
      JSON.parse(row.payload),
    );
    return {
      offset,
      replace,
      breaks: points.flatMap((p, i) => (p.gap ? [i + offset] : [])),
      coordinates: points.map((p) => [p.coords.longitude, p.coords.latitude]),
      latest: points.at(-1),
      meters: last?.meters ?? origin.meters,
      elapsed: origin.elapsed + Math.max(0, now - origin.started),
      started: origin.started,
      baseTime: origin.elapsed,
    };
  });
}

export async function stopBackground() {
  if (!inGo && (await TaskManager.isTaskRegisteredAsync(taskName))) {
    await Location.stopLocationUpdatesAsync(taskName);
  }
}

export async function startBackground() {
  await Location.startLocationUpdatesAsync(taskName, {
    ...options,
    activityType: Location.ActivityType.Fitness,
    pausesUpdatesAutomatically: false,
    showsBackgroundLocationIndicator: true,
    foregroundService: {
      notificationTitle: 'ECHO · 正在记录步行路线',
      notificationBody: '点按返回地图，暂停记录即可停止后台定位。',
      killServiceOnDestroy: true,
    },
  });
}

export function position(fix: Location.LocationObject) {
  const {
    latitude,
    longitude,
    accuracy,
    altitude,
    altitudeAccuracy,
    heading,
    speed,
  } = fix.coords;
  return {
    timestamp: fix.timestamp,
    coords: {
      latitude,
      longitude,
      accuracy,
      altitude,
      altitudeAccuracy,
      heading: heading != null && heading >= 0 ? heading : null,
      speed: speed != null && speed >= 0 ? speed : null,
    },
  };
}

if (!inGo) {
  TaskManager.defineTask<{ locations: Location.LocationObject[] }>(
    taskName,
    async ({ data, error }) => {
      if (error) {
        console.warn('GPS task:', error.message);
        return;
      }
      await record(data.locations);
    },
  );
}
