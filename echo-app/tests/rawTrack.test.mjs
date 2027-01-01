import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rawTrackPage } from '../src/rawTrack.ts';

test('the same corner stays in place in the live and restored paths', () => {
  const html =
    rawTrackPage(`function soften(a,b,c){return [(a[0]+c[0])/2,(a[1]+c[1])/2];}
map.addSource('track',{type:'geojson',data:tracks});`);
  const map = { addSource: (_, source) => assert.equal(source.tolerance, 0) };
  const soften = new Function('map', 'tracks', html + ';return soften;')(
    map,
    {},
  );
  const points = [
    [145, -37],
    [145.00002, -37],
    [145.00002, -37.00002],
  ];
  const live = points.slice();
  live[1] = soften(...points);
  const restored = points.map((p, i) =>
    i && i < points.length - 1 ? soften(points[i - 1], p, points[i + 1]) : p,
  );
  assert.deepEqual(live, points);
  assert.deepEqual(restored, points);
});
