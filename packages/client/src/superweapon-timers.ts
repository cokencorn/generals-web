import type { Game } from '@gw/sim/game.ts';
import { SIM_HZ } from '@gw/sim/templates.ts';
import type { UiData } from './ui-data.ts';

/** PublicTimer is intentionally visible to every player, even through fog. */
export function publicTimers(game: Game): Array<{ id: number; power: string; owner: number; seconds: number; ready: boolean }> {
  const timers = [];
  const shared = new Set<string>();
  for (const o of game.objects) {
    if (o.dead || o.built < 1 || o.owner < 0) continue;
    const seen = new Set<string>();
    for (const m of o.template.powerModules) {
      const p = game.templates.specialPower(m.power);
      if (!p?.publicTimer || seen.has(p.name)) continue;
      const key = `${o.owner}:${p.name}`;
      if (p.shared && shared.has(key)) continue;
      if (p.requiredScience && !game.players[o.owner]!.sciences.has(p.requiredScience)) continue;
      seen.add(p.name);
      shared.add(key);
      const readyFrame = game.powers.peekReadyFrame(o, p) ?? game.frame + p.reloadFrames;
      const seconds = Math.max(0, Math.floor((readyFrame - game.frame) / SIM_HZ));
      timers.push({ id: o.id, power: p.name, owner: o.owner, seconds, ready: readyFrame <= game.frame && game.powers.available(o, p.name) });
    }
  }
  return timers.sort((a, b) => a.owner - b.owner || a.power.localeCompare(b.power) || a.id - b.id);
}

export class SuperweaponTimers {
  private root = document.createElement('div');
  private signature = '';
  private game: Game;
  private ui: UiData;

  constructor(game: Game, ui: UiData) {
    this.game = game;
    this.ui = ui;
    this.root.className = 'superweapon-timers';
    const ini = game.templates.rules.get('InGameUI', '');
    const pos = /X:\s*([\d.]+)\s+Y:\s*([\d.]+)/i.exec(ini?.get('SuperweaponCountdownPosition') ?? '');
    this.root.style.right = `${(1 - Number(pos?.[1] ?? 0.9)) * 100}%`;
    this.root.style.top = `${Number(pos?.[2] ?? 0.01) * 100}%`;
    this.root.style.fontFamily = ini?.get('SuperweaponCountdownNormalFont') ?? 'Arial';
    this.root.style.fontSize = `${ini?.num('SuperweaponCountdownNormalPointSize', 10) ?? 10}pt`;
    this.root.style.setProperty('--timer-flash', `${2 * (ini?.num('SuperweaponCountdownFlashDuration', 500) ?? 500)}ms`);
    document.body.append(this.root);
  }

  update(): void {
    const timers = publicTimers(this.game);
    const signature = JSON.stringify(timers);
    if (signature === this.signature) return;
    this.signature = signature;
    this.root.replaceChildren(...timers.map((t) => {
      const row = document.createElement('div');
      row.classList.toggle('ready', t.ready);
      row.style.color = `#${this.game.players[t.owner]!.color.toString(16).padStart(6, '0')}`;
      row.textContent = `${this.ui.text(`GUI:${t.power}`, t.power)}: ${Math.floor(t.seconds / 60)}:${String(t.seconds % 60).padStart(2, '0')}`;
      return row;
    }));
  }
}
