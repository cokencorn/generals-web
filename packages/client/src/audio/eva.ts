/**
 * EVA announcement throttling, after Eva::update / processPlayingMessages:
 * - a triggered event is ignored while an earlier trigger of it is pending or cooling down
 *   (TimeBetweenChecksMS after it played);
 * - pending triggers expire after ExpirationTimeMS if they never got to play;
 * - only one EVA line plays at a time; the highest Priority pending one goes next (Priority 0 never plays).
 */
import type { AudioData, EvaInfo } from './data.ts';

interface EvaCheck {
  info: EvaInfo;
  side: string;
  triggeredAt: number;
  nextCheckAt: number;
  played: boolean;
}

/** Engine side names by faction for sides without their own SideSounds block (e.g. 'USA'). */
const SIDE_ALIASES: Record<string, string> = { usa: 'america', america: 'america', china: 'china', gla: 'gla' };

export class EvaQueue {
  private readonly checks: EvaCheck[] = [];
  private readonly data: AudioData;

  constructor(data: AudioData) {
    this.data = data;
  }

  /** Returns false when the event is unknown. */
  trigger(eventName: string, side: string, nowMs: number): boolean {
    const info = this.data.eva(eventName);
    if (!info) {
      return false;
    }
    if (this.checks.some((c) => c.info.name.toLowerCase() === info.name.toLowerCase())) {
      return true;
    }
    this.checks.push({ info, side, triggeredAt: nowMs, nextCheckAt: nowMs + info.timeBetweenChecksMs, played: false });
    return true;
  }

  /** Picks the next line to speak, or undefined. `busy` = an EVA line is still playing. */
  update(nowMs: number, busy: boolean): { eventName: string; sound: string | undefined } | undefined {
    for (let i = this.checks.length - 1; i >= 0; i--) {
      const c = this.checks[i]!;
      if ((c.played && c.nextCheckAt <= nowMs) || (!c.played && c.triggeredAt + c.info.expirationMs <= nowMs)) {
        this.checks.splice(i, 1);
      }
    }
    if (busy) {
      return undefined;
    }
    let best: EvaCheck | undefined;
    for (const c of this.checks) {
      if (!c.played && c.info.priority > (best?.info.priority ?? 0)) {
        best = c;
      }
    }
    if (!best) {
      return undefined;
    }
    best.played = true;
    best.nextCheckAt = nowMs + best.info.timeBetweenChecksMs;
    const sounds = sideSounds(best.info, best.side);
    const sound = sounds.length > 0 ? sounds[Math.floor(Math.random() * sounds.length)] : undefined;
    return { eventName: best.info.name, sound };
  }

  clear(): void {
    this.checks.length = 0;
  }
}

/** SideSounds for a side: exact side name, else its base faction (AmericaLaserGeneral → America, USA → America). */
export function sideSounds(info: EvaInfo, side: string): string[] {
  const lower = side.toLowerCase();
  const exact = info.sides.get(lower);
  if (exact) {
    return exact;
  }
  const base = SIDE_ALIASES[lower] ?? Object.values(SIDE_ALIASES).find((s) => lower.startsWith(s));
  return (base && info.sides.get(base)) || [];
}
