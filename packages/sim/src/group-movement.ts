import { dhypot, dist2 } from './dmath.ts';
import type { Point } from './pathfind.ts';

export interface GroupMember extends Point {
  id: number;
  /** Original LOCO_MOVES_FRONT/MIDDLE/BACK ordering. */
  priority: 0 | -1 | -2;
}

/** AIGroup.cpp infantry/vehicle columns, including lateral preference and staggered rows. */
export function columnPaths(members: GroupMember[], groundPath: Point[], infantry: boolean): Map<number, Point[]> {
  const result = new Map<number, Point[]>();
  if (groundPath.length < 2 || !members.length) return result;
  const start = groundPath[0]!, end = groundPath.at(-1)!;
  const startIndex = groundPath.findIndex((p) => dist2(p.x, p.y, start.x, start.y) > 60 ** 2);
  let endIndex = -1;
  groundPath.forEach((p, i) => { if (dist2(p.x, p.y, end.x, end.y) > 60 ** 2) endIndex = i; });
  // Vehicle groups fall back to individual offsets when the only arrival anchor is the
  // first optimized node (a completely straight route). Infantry still uses columns.
  if (startIndex < 0 || endIndex < 0 || (!infantry && endIndex === 0)) return result;
  const vector = (a: Point, b: Point): Point => {
    const length = dhypot(b.x - a.x, b.y - a.y) || 1;
    return { x: (b.x - a.x) / length, y: (b.y - a.y) / length };
  };
  const endVector = vector(groundPath[endIndex]!, end);
  const startVector = members.some((m) => dist2(m.x, m.y, start.x, start.y) > dist2(m.x, m.y, end.x, end.y))
    ? endVector : vector(start, groundPath[startIndex]!);
  const side = (m: Point): number => -m.x * startVector.y + m.y * startVector.x;
  const forward = (m: GroupMember): number => m.x * startVector.x + m.y * startVector.y + (infantry ? m.priority * 1000 : 0);
  const n = members.length;
  const preference = new Map<number, { narrow: number; wide: number }>();
  [...members].sort((a, b) => side(b) - side(a) || a.id - b.id).forEach((m, i) => {
    let narrow = 1 - Math.floor(i / Math.max(1, Math.floor((n + 1) / (infantry ? 3 : 2))));
    if (infantry) narrow = Math.max(-1, narrow);
    else if (!narrow) narrow = -1;
    const wide = infantry
      ? Math.max(-2, 2 - Math.floor(i / Math.max(1, Math.floor((n + 3) / 5))))
      : Math.max(-1, 1 - Math.floor(i / Math.max(1, Math.floor((n + 1) / 3))));
    preference.set(m.id, { narrow, wide: n < (infantry ? 16 : 5) ? narrow : wide });
  });
  const ordered = [...members].sort((a, b) => forward(b) - forward(a) || a.id - b.id);
  const narrowCounts = [0, 0, 0], wideCounts = infantry ? [0, 0, 0, 0, 0] : [0, 0, 0];
  const balance = (counts: number[], preferred: number, center: number, stride: number): number => {
    let best = -1;
    for (let i = 0; i < counts.length; i += stride) {
      if (best < 0 || counts[i]! < counts[best]! || (counts[i] === counts[best] && Math.abs(preferred + center - i) < Math.abs(preferred + center - best))) best = i;
    }
    counts[best] = counts[best]! + 1;
    return best - center;
  };
  // The vehicle source deliberately disables priority filtering, retaining all three passes.
  for (const priority of [0, -1, -2]) for (const m of ordered) {
    if (infantry && m.priority !== priority) continue;
    const p = preference.get(m.id)!;
    p.narrow = balance(narrowCounts, p.narrow, 1, infantry ? 1 : 2);
    p.wide = balance(wideCounts, p.wide, infantry ? 2 : 1, 1);
    if (n < (infantry ? 16 : 5)) p.wide = p.narrow;
  }
  const rowCounts = new Map<number, number>();
  for (const m of ordered) {
    const p = preference.get(m.id)!;
    const row = rowCounts.get(p.wide) ?? 0;
    rowCounts.set(p.wide, row + 1);
    const path: Point[] = [];
    let previousIndex = 0, previous: Point = m;
    for (let i = startIndex; i < groundPath.length; i++) {
      const corner = groundPath[i]!;
      const next = groundPath.findIndex((point, j) => j > i && dist2(point.x, point.y, corner.x, corner.y) > 60 ** 2);
      if (next < 0) break;
      const v = vector(groundPath[previousIndex]!, groundPath[next]!);
      const offset = (infantry ? 21 : 15) * p.narrow + (row & 1 ? 5 : -5);
      const point = { x: corner.x - v.y * offset, y: corner.y + v.x * offset };
      if ((point.x - previous.x) * v.x + (point.y - previous.y) * v.y > 0) {
        path.push(point); previous = point;
      }
      for (let j = previousIndex + 1; j < i + 1; j++) {
        if (groundPath[i + 1] && dist2(groundPath[j]!.x, groundPath[j]!.y, groundPath[i + 1]!.x, groundPath[i + 1]!.y) > 60 ** 2) previousIndex = j;
      }
    }
    const spacing = infantry ? 22 : n < 5 ? 15 : 32;
    const lateral = spacing * p.wide + (row & 1 ? 10 : 0);
    const longitudinal = (infantry ? m.priority * 10 : 0) - row * spacing;
    const destination = { x: end.x - endVector.y * lateral + endVector.x * longitudinal, y: end.y + endVector.x * lateral + endVector.y * longitudinal };
    while (path.length && (destination.x - path.at(-1)!.x) * endVector.x + (destination.y - path.at(-1)!.y) * endVector.y <= 0) path.pop();
    path.push(destination);
    result.set(m.id, path);
  }
  return result;
}
