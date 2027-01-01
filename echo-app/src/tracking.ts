import * as Location from 'expo-location';
import { Alert, AppState } from 'react-native';
import {
  appVisibility,
  beginLeg,
  clearLeg,
  record,
  snapshot,
  type Origin,
  inGo,
  options,
  position,
  startBackground,
  stopBackground,
} from './background';

let operations = Promise.resolve();
function serialize(
  work: () => Promise<void>,
  onError: (error: unknown) => void,
) {
  operations = operations.then(work).catch(onError);
}

async function allowBackground() {
  const permission = await Location.getBackgroundPermissionsAsync();
  if (permission.granted) return true;
  if (!permission.canAskAgain) return false;
  const request = await new Promise<boolean>((resolve) =>
    Alert.alert(
      '锁屏后继续记录？',
      '请在系统定位权限中选择“始终允许”。仅在记录路线时使用后台定位，暂停或离开地图后停止。坐标暂存在本机。',
      [
        { text: '仅前台', onPress: () => resolve(false) },
        { text: '设置权限', onPress: () => resolve(true) },
      ],
    ),
  );
  return (
    request && (await Location.requestBackgroundPermissionsAsync()).granted
  );
}

export function createTracker(
  send: (data: object) => void,
  status: (text: string) => void,
) {
  let generation = 0;
  let subscription: Location.LocationSubscription | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let detach: (() => void) | undefined;
  let handoff: ((time: number) => void) | undefined;
  let cursor = 0,
    watchId = 0;

  function reset() {
    generation++;
    subscription?.remove();
    subscription = undefined;
    clearInterval(interval);
    detach?.();
    detach = handoff = undefined;
    cursor = 0;
    status('');
    serialize(
      async () => {
        await stopBackground();
        await clearLeg();
      },
      () => status('定位清理失败，请检查系统通知'),
    );
  }

  function watch(id: number, recording: boolean, origin: Origin) {
    reset();
    watchId = id;
    const version = generation;
    const valid = () => generation === version;
    let ending = false,
      reading = false,
      ready = false,
      delivered = 0;
    let acknowledgedStamp: number | undefined;
    let deliveredStamp: number | undefined;
    const fail = (code: number) => {
      if (valid())
        send({
          id,
          error: { code, message: code === 1 ? '未授权定位' : '定位暂不可用' },
        });
    };
    async function pump() {
      if (
        !valid() ||
        ending ||
        !ready ||
        reading ||
        AppState.currentState !== 'active'
      )
        return;
      reading = true;
      try {
        const route = await snapshot(cursor, Date.now(), acknowledgedStamp);
        if (!valid() || ending || !route || !route.coordinates.length) return;
        delivered = route.offset + route.coordinates.length;
        deliveredStamp = route.latest?.timestamp;
        if (route.breaks.length) status('锁屏或后台定位中断 · 路线已分段');
        else if (route.replace) status('已补回延迟定位点');
        send({ id, route });
      } catch {
        if (valid()) status('读取轨迹失败，正在重试');
      } finally {
        reading = false;
      }
    }
    if (recording) {
      // Final sync precedes the page's pause pin and switching to a new watch.
      handoff = (time) => {
        if (ending) return;
        ending = true;
        serialize(
          async () => {
            if (!valid()) return;
            subscription?.remove();
            subscription = undefined;
            await stopBackground();
            const route = await snapshot(cursor, time, acknowledgedStamp);
            if (valid()) send({ id, route, finished: true });
          },
          () => {
            if (valid()) {
              status('同步失败，请重试暂停');
              ending = false;
              send({ id, retry: true });
            }
          },
        );
      };
    }
    status('等待定位权限');
    serialize(
      async () => {
        if (!valid()) return;
        if (recording) await beginLeg(origin);
        if (ending || !valid()) return;
        if (!(await Location.requestForegroundPermissionsAsync()).granted) {
          if (valid()) status('未授权定位');
          fail(1);
          return;
        }
        if (!valid() || ending) return;
        if (recording) {
          ready = true;
          const events = AppState.addEventListener('change', (state) => {
            if (!valid() || ending) return;
            void appVisibility(state === 'active').catch(() => fail(2));
            if (state === 'active') void pump();
          });
          detach = () => events.remove();
          interval = setInterval(pump, 750);
        }
        if (recording && !inGo) {
          try {
            if ((await allowBackground()) && valid() && !ending) {
              await startBackground();
              if (valid()) status('已开启后台定位');
              return;
            }
          } catch (error) {
            console.warn('Background GPS unavailable', error);
            await stopBackground();
          }
        }
        if (!valid() || ending) return;
        status(
          !recording
            ? '暂停 · 仅前台定位'
            : inGo
              ? 'Expo Go · 仅前台记录'
              : '仅前台记录 · 后台未启用',
        );
        const sub = await Location.watchPositionAsync(
          options,
          (fix) => {
            if (!valid() || ending) return;
            if (!recording) {
              send({ id, point: position(fix) });
              return;
            }
            record([fix])
              .then(pump)
              .catch(() => fail(2));
          },
          () => fail(2),
        );
        if (valid() && !ending) subscription = sub;
        else sub.remove();
      },
      () => {
        if (valid()) {
          status('无法启动定位');
          fail(1);
        }
      },
    );
    return (value: number) => {
      if (valid() && value > cursor && value === delivered) {
        cursor = value;
        acknowledgedStamp = deliveredStamp;
      }
    };
  }

  async function once(id: number) {
    const version = generation;
    try {
      if (!(await Location.requestForegroundPermissionsAsync()).granted) {
        if (version === generation)
          send({ id, error: { code: 1, message: '未授权定位' } });
        return;
      }
      const fix = await Location.getCurrentPositionAsync(options);
      if (version === generation) send({ id, point: position(fix) });
    } catch {
      if (version === generation)
        send({ id, error: { code: 2, message: '定位失败' } });
    }
  }

  let ack: ((value: number) => void) | undefined;
  function receive(raw: string) {
    if (raw.length > 512) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg?.type === 'stop') {
      reset();
      return;
    }
    if (!Number.isSafeInteger(msg?.id)) return;
    if (msg.type === 'once') void once(msg.id);
    if (msg.type === 'watch' && typeof msg.recording === 'boolean') {
      const origin = { started: Date.now(), meters: 0, elapsed: 0 };
      if (
        Number.isFinite(msg.started) &&
        Math.abs(msg.started - origin.started) < 60000
      )
        origin.started = msg.started;
      if (Number.isFinite(msg.meters) && msg.meters >= 0)
        origin.meters = msg.meters;
      if (Number.isFinite(msg.elapsed) && msg.elapsed >= 0)
        origin.elapsed = msg.elapsed;
      ack = watch(msg.id, msg.recording, origin);
    }
    if (msg.id !== watchId) return;
    if (msg.type === 'ack' && Number.isSafeInteger(msg.cursor))
      ack?.(msg.cursor);
    if (msg.type === 'finish') handoff?.(Date.now());
  }
  return { receive, reset };
}
