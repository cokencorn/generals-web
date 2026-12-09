import assert from 'node:assert/strict';
import { test } from 'node:test';
import { columnPaths, type GroupMember } from './group-movement.ts';

test('infantry columns retain original front/middle/back offsets and face the route', () => {
  const members: GroupMember[] = [
    { id: 1, x: 0, y: 20, priority: 0 },
    { id: 2, x: 0, y: 0, priority: -1 },
    { id: 3, x: 0, y: -20, priority: -2 },
  ];
  const east = columnPaths(members, [{ x: 0, y: 0 }, { x: 1000, y: 0 }], true);
  assert.deepEqual([...east.values()], [[{ x: 1000, y: 22 }], [{ x: 990, y: 0 }], [{ x: 980, y: -22 }]]);
  const north = columnPaths(members.map((m) => ({ ...m, x: -m.y, y: m.x })), [{ x: 0, y: 0 }, { x: 0, y: 1000 }], true);
  for (const [id, path] of east) assert.deepEqual(north.get(id), path.map((p) => ({ x: -p.y || 0, y: p.x })));
  assert.deepEqual(columnPaths([...members].reverse(), [{ x: 0, y: 0 }, { x: 1000, y: 0 }], true), east);
});

test('large infantry and vehicle groups use their original widths and staggered rows', () => {
  const members = (n: number): GroupMember[] => Array.from({ length: n }, (_, i) => ({ id: i + 1, x: i * 3, y: i * 10, priority: -1 }));
  for (const [n, infantry, expectedSpacing] of [[16, true, 22], [4, false, 15], [5, false, 32]] as const) {
    const paths = columnPaths(members(n), [{ x: 0, y: -200 }, { x: 0, y: 0 }, { x: 1000, y: 0 }], infantry);
    assert.equal(paths.size, n);
    const goals = [...paths.values()].map((p) => p.at(-1)!);
    assert.equal(new Set(goals.map((p) => `${p.x},${p.y}`)).size, n);
    const xs = [...new Set(goals.map((p) => p.x))].sort((a, b) => b - a);
    assert.equal(xs[0]! - xs[1]!, expectedSpacing);
    assert.ok(goals.some((p) => Math.abs(p.y) >= expectedSpacing));
  }
});

test('column corner routes use the arrival direction and do not overshoot their final rows', () => {
  const members: GroupMember[] = [{ id: 1, x: 0, y: 20, priority: 0 }, { id: 2, x: 0, y: 0, priority: 0 }, { id: 3, x: 0, y: -20, priority: 0 }];
  const paths = columnPaths(members, [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 300 }], true);
  for (const path of paths.values()) {
    assert.equal(path.length, 2);
    assert.ok(path[0]!.x > 150 && path[0]!.x < 250);
    assert.equal(path.at(-1)!.y, 300);
    assert.ok(path[0]!.y < path.at(-1)!.y);
  }
});


test('vehicles preserve individual offsets on straight optimized routes', () => {
  const members: GroupMember[] = [0, 1, 2].map((i) => ({ id: i, x: 0, y: i * 20, priority: -1 }));
  assert.equal(columnPaths(members, [{ x: 0, y: 0 }, { x: 1000, y: 0 }], false).size, 0);
});
