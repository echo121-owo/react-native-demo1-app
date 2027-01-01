import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { installBridge, MAP, HOME, dispatch } from '../src/bridge.ts';

function page(url) {
  const sent = [];
  const geo = {};
  let active = false,
    mutation;
  const button = { classList: { contains: () => active } };
  const window = {
    ReactNativeWebView: { postMessage: (text) => sent.push(JSON.parse(text)) },
  };
  window.top = window;
  const env = {
    navigator: { geolocation: geo },
    window,
    location: new URL(url),
    document: { getElementById: () => button },
    setTimeout,
    MutationObserver: class {
      constructor(cb) {
        mutation = cb;
      }
      observe() {}
    },
  };
  const run = (script) => runInNewContext(script, env);
  run(installBridge);
  run(installBridge);
  return {
    geo,
    window,
    sent,
    button,
    setActive(value) {
      active = value;
      mutation();
    },
    deliver(msg) {
      run(dispatch(msg));
    },
  };
}

test('no GPS bridge on home or third-party pages', () => {
  for (const url of [
    HOME,
    MAP.replace('echo121-owo.github.io', 'example.com'),
  ]) {
    assert.equal(page(url).geo.watchPosition, undefined);
  }
});
test('one shot, active watch, pause and resume use independent tokens', async () => {
  const p = page(MAP);
  const points = [];
  const collect = (point) => points.push(point.timestamp);
  p.geo.getCurrentPosition(collect);
  p.deliver({ id: p.sent.at(-1).id, point: { timestamp: 1 } });
  const key = p.geo.watchPosition(collect);
  p.setActive(true);
  await Promise.resolve();
  const start = p.sent.at(-1);
  assert.equal(start.recording, true);
  p.deliver({ id: start.id, point: { timestamp: 2 } });
  p.setActive(false);
  assert.equal(p.sent.at(-1).recording, false);
  p.deliver({ id: start.id, point: { timestamp: 3 } });
  p.deliver({ id: p.sent.at(-1).id, point: { timestamp: 4 } });
  p.setActive(true);
  assert.equal(p.sent.at(-1).recording, true);
  p.geo.clearWatch(key);
  assert.equal(p.sent.at(-1).type, 'stop');
  assert.deepEqual(points, [1, 2, 4]);
});
test('a route snapshot is forwarded immediately without replaying GPS callbacks', async () => {
  const p = page(MAP),
    received = [];
  p.window.__echoTrack = (route, finished) => {
    received.push({ route, finished });
    return route.coordinates.length;
  };
  p.geo.watchPosition(() => assert.fail('unexpected single-point callback'));
  p.setActive(true);
  await Promise.resolve();
  const id = p.sent.at(-1).id;
  const route = {
    coordinates: Array.from({ length: 3600 }, (_, i) => [145 + i / 1e6, -37]),
  };
  p.deliver({ id, route });
  assert.equal(received[0].route.coordinates.length, 3600);
  assert.deepEqual(p.sent.at(-1), { type: 'ack', id, cursor: 3600 });
  assert.ok(p.window.__echoFinish());
  assert.deepEqual(p.sent.at(-1), { type: 'finish', id });
});
