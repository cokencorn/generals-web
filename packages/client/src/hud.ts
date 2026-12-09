import { SIM_HZ } from '@gw/sim/templates.ts';
import { isCameraPanKey, isTextEntry } from './keyboard.ts';
import type { Command } from '@gw/protocol/index.ts';
import type { Game, GameObject } from '@gw/sim/game.ts';
import type { CommandButtonInfo, ThingTemplate } from '@gw/sim/templates.ts';
import type { InputController } from './input.ts';
import type { Minimap } from './minimap.ts';
import type { BarScheme, Rect, UiData } from './ui-data.ts';

type Border = 'build' | 'action' | 'upgrade' | 'system';

interface ButtonSpec {
  key: string;
  /** CommandSet slot (1..14) in the 2×7 grid; undefined outside the command window. */
  slot?: number;
  border?: Border;
  /** Unit a build button produces (for the queued-count badge). */
  object?: string;
  image: string | undefined;
  title: string;
  cost: number | undefined;
  hotkey: string | undefined;
  enabled: boolean;
  affordable: boolean;
  /** CHECK_LIKE buttons (overcharge) show pressed while their state is on. */
  checked?: boolean;
  details: string[];
  description?: string;
  action: () => void;
  /** Re-evaluated every frame (special power cooldowns). */
  live?: () => { enabled: boolean; overlay: string };
}

/** The control bar's own coordinate space: the original 800×600 layout, bar drawn from y=408. */
const BAR_TOP = 408;
const BAR_W = 800;
const BAR_H = 192;
/** Unnamed ControlBar.wnd panels that swallow clicks: left radar frame, centre strip, right panel. */
const BLOCK_LEFT: Rect = [0, 421, 186, 600];
const BLOCK_CENTER: Rect = [0, 479, 799, 600];
const BLOCK_RIGHT: Rect = [614, 428, 799, 600];
/**
 * Widescreen: the art is cut into fixed left / centre / right pieces (anchored to the screen
 * edges and centre) and two plain stretches of rail either side of the money tab that widen.
 */
const SLICES = { left: [0, 280], stretchA: [280, 284], center: [284, 510], stretchB: [510, 514], right: [514, 800] } as const;
/** Classes of bar elements anchored to the left edge / centre / right edge. */
const LEFT_GROUP = ['cb-block-left', 'cb-radar', 'cb-options', 'cb-worker', 'cb-beacon', 'cb-chat'];
const RIGHT_GROUP = ['cb-block-right', 'cb-selected', 'cb-exp', 'cb-general', 'cb-minmax'];

function formatTime(seconds: number): string {
  const s = Math.ceil(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function place(r: Rect): string {
  return `left:${r[0]}px;top:${r[1] - BAR_TOP}px;width:${r[2] - r[0]}px;height:${r[3] - r[1]}px;`;
}

function color(value: string | undefined, fallback: string): string {
  const m = value ? /R:(\d+)\s+G:(\d+)\s+B:(\d+)(?:\s+A:(\d+))?/.exec(value) : null;
  return m ? `rgba(${m[1]},${m[2]},${m[3]},${Number(m[4] ?? 255) / 255})` : fallback;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

/**
 * The in-game control bar, rebuilt from the original ControlBar.wnd layout and the side's
 * ControlBarScheme skin: radar, money, power bar, 2×7 command grid, selected portrait with
 * upgrades or production queue, general's button and experience bar, popup descriptions.
 */
export class Hud {
  private readonly root: HTMLElement;
  private readonly bar: HTMLElement;
  private readonly money: HTMLElement;
  private readonly powerFill: HTMLElement;
  private readonly commands: HTMLElement;
  private readonly construction: HTMLElement;
  private readonly selectedPanel: HTMLElement;
  private readonly expFill: HTMLElement;
  private readonly tooltip: HTMLElement;
  private readonly notices: HTMLElement;
  private readonly banner: HTMLElement;
  private readonly powerBar: HTMLElement;
  private readonly generalButton: HTMLElement;
  private readonly generalPanel: HTMLElement;
  private readonly scheme: BarScheme | undefined;
  private buttons: ButtonSpec[] = [];
  private powerSignature = '';
  private powerSpecs: ButtonSpec[] = [];
  private generalSignature = '';
  private signature = '';
  private selectedSignature = '';
  private scale = 1;
  private collapsed = false;
  private powerTick = 0;
  private readonly cursorTip: HTMLElement;
  private mouseX = 0;
  private mouseY = 0;
  private tipHover: number | undefined;
  private tipSince = 0;
  private readonly game: Game;
  private readonly you: number;
  private readonly ui: UiData;
  private readonly input: InputController;
  private readonly minimap: Minimap;
  private readonly issue: (cmd: Command) => void;

  constructor(game: Game, you: number, ui: UiData, input: InputController, minimap: Minimap, issue: (cmd: Command) => void) {
    this.game = game;
    this.you = you;
    this.ui = ui;
    this.input = input;
    this.minimap = minimap;
    this.issue = issue;
    this.scheme = ui.bar.schemes[game.players[you]?.side ?? ''] ?? ui.bar.schemes.America;
    this.root = document.getElementById('hud')!;
    this.root.innerHTML = `
      <div class="notices"></div>
      <div class="banner"></div>
      <div class="tooltip"></div>
      <div class="shortcut-bar"></div>
      <div class="general-panel"></div>
      <div class="cursor-tip"><span class="cursor-tip-text"></span><span class="cursor-tip-sweep"></span></div>
      <div class="cbar"></div>`;
    const q = (sel: string): HTMLElement => this.root.querySelector(sel)!;
    this.tooltip = q('.tooltip');
    this.notices = q('.notices');
    this.banner = q('.banner');
    this.powerBar = q('.shortcut-bar');
    this.generalPanel = q('.general-panel');
    this.bar = q('.cbar');
    this.cursorTip = q('.cursor-tip');
    window.addEventListener('mousemove', (e) => {
      this.mouseX = e.clientX;
      this.mouseY = e.clientY;
    });
    this.buildBar();
    const b = (sel: string): HTMLElement => this.bar.querySelector(sel)!;
    this.money = b('.cb-money');
    this.powerFill = b('.cb-power-fill');
    this.commands = b('.cb-commands');
    this.construction = b('.cb-construction');
    this.selectedPanel = b('.cb-selected');
    this.expFill = b('.cb-exp-fill');
    this.generalButton = b('.cb-general');
    b('.cb-radar').appendChild(minimap.element);
    window.addEventListener('keydown', (e) => this.onKey(e));
    window.addEventListener('resize', () => this.layout());
    this.layout();
  }

  // ---------------------------------------------------------------------------------------
  // Control bar skeleton
  // ---------------------------------------------------------------------------------------

  private rect(name: string): Rect | undefined {
    return this.ui.bar.layout[name]?.rect;
  }

  /** A scheme override (e.g. `MoneyUL`/`MoneyLR`) or the WND window's rect. */
  private schemeRect(prefix: string, window: string): Rect | undefined {
    const v = this.scheme?.values;
    const ul = v?.[`${prefix}UL`] ? /X:(-?\d+)\s+Y:(-?\d+)/.exec(v[`${prefix}UL`]!) : null;
    const lr = v?.[`${prefix}LR`] ? /X:(-?\d+)\s+Y:(-?\d+)/.exec(v[`${prefix}LR`]!) : null;
    return ul && lr ? [Number(ul[1]), Number(ul[2]), Number(lr[1]), Number(lr[2])] : this.rect(window);
  }

  private buildBar(): void {
    const v = this.scheme?.values ?? {};
    const parts = [...(this.scheme?.parts ?? [])].sort((a, b) => b.layer - a.layer);
    let html = `<div class="cb-block cb-block-left" style="${place(BLOCK_LEFT)}"></div>`;
    html += `<div class="cb-block cb-block-center" style="${place(BLOCK_CENTER)}"></div>`;
    html += `<div class="cb-block cb-block-right" style="${place(BLOCK_RIGHT)}"></div>`;
    for (const p of parts) {
      const rect = this.ui.bar.images[p.image];
      const scaleX = rect ? rect[2] / p.w : 1;
      const imgH = rect ? rect[3] : p.h;
      for (const [name, [x0, x1]] of Object.entries(SLICES)) {
        const style = this.ui.barImagePart(p.image, [x0 * scaleX, 0, (x1 - x0) * scaleX, imgH], x1 - x0, p.h);
        html += `<div class="cb-part cb-slice-${name}" data-image="${p.image}" data-top="${p.y - BAR_TOP}" data-h="${p.h}" style="left:${p.x + x0}px;top:${p.y - BAR_TOP}px;width:${x1 - x0}px;height:${p.h}px;${style}"></div>`;
      }
    }
    const radar = this.rect('LeftHUD') ?? [7, 443, 174, 595];
    const side = Math.min(radar[2] - radar[0], radar[3] - radar[1]);
    const cx = (radar[0] + radar[2]) / 2;
    const cy = (radar[1] + radar[3]) / 2;
    html += `<div class="cb-radar" style="${place([cx - side / 2, cy - side / 2, cx + side / 2, cy + side / 2])}"></div>`;
    html += `<div class="cb-money" style="${place(this.schemeRect('Money', 'MoneyDisplay') ?? [360, 437, 439, 456])}"></div>`;
    html += `<div class="cb-power" style="${place(this.schemeRect('PowerBar', 'PowerWindow') ?? [261, 473, 544, 480])}"><div class="cb-power-fill"></div></div>`;
    html += `<div class="cb-commands" style="left:0;top:0;width:${BAR_W}px;height:${BAR_H}px"></div>`;
    html += `<div class="cb-construction" style="${place(this.rect('UnderConstructionWindow') ?? [198, 492, 606, 592])}"></div>`;
    html += `<div class="cb-selected" style="left:0;top:0;width:${BAR_W}px;height:${BAR_H}px"></div>`;
    const exp = this.rect('ExpBarForeground') ?? [766, 484, 787, 591];
    html += `<div class="cb-exp" style="${place(exp)}"><div class="cb-exp-fill" style="${this.ui.barImage(v.ExpBarForegroundImage, exp[2] - exp[0], exp[3] - exp[1])}"></div></div>`;
    const skinned: Array<[string, string, string, string]> = [
      ['cb-general', 'General', 'ButtonGeneral', 'General'],
      ['cb-minmax', 'MinMax', 'ButtonLarge', 'MinMax'],
      ['cb-options', 'Options', 'ButtonOptions', 'Options'],
      ['cb-worker', 'Worker', 'ButtonIdleWorker', 'IdleWorker'],
      ['cb-beacon', 'Beacon', 'ButtonPlaceBeacon', 'Beacon'],
      ['cb-chat', 'Chat', 'PopupCommunicator', 'Buddy'],
    ];
    for (const [cls, prefix, window] of skinned) {
      const r = this.schemeRect(prefix, window);
      if (r) html += `<div class="cb-btn ${cls}" style="${place(r)}"></div>`;
    }
    this.bar.style.width = `${BAR_W}px`;
    this.bar.style.height = `${BAR_H}px`;
    this.bar.innerHTML = html;
    this.anchorGroups();
    for (const [cls, prefix, window, skin] of skinned) {
      const el = this.bar.querySelector<HTMLElement>(`.${cls}`);
      const r = this.schemeRect(prefix, window);
      if (!el || !r) continue;
      const w = r[2] - r[0];
      const h = r[3] - r[1];
      const img = (state: string): string => this.ui.barImage(v[`${skin}Button${state}`], w, h);
      const enabled = cls === 'cb-general' || cls === 'cb-minmax' || cls === 'cb-worker' || cls === 'cb-chat' || cls === 'cb-beacon' || cls === 'cb-options';
      const normal = enabled ? img('Enable') : img('Disabled') || img('Enable');
      el.setAttribute('style', place(r) + normal);
      el.classList.toggle('off', !enabled);
      if (!enabled) continue;
      el.addEventListener('mouseenter', () => el.setAttribute('style', place(r) + (img('Hightlited') || normal)));
      el.addEventListener('mouseleave', () => el.setAttribute('style', place(r) + normal));
      el.addEventListener('mousedown', () => el.setAttribute('style', place(r) + (img('Pushed') || normal)));
      el.addEventListener('mouseup', () => el.setAttribute('style', place(r) + (img('Hightlited') || normal)));
    }
    const general = this.bar.querySelector<HTMLElement>('.cb-general');
    const minmax = this.bar.querySelector<HTMLElement>('.cb-minmax');
    const worker = this.bar.querySelector<HTMLElement>('.cb-worker');
    this.bar.querySelector<HTMLElement>('.cb-chat')?.addEventListener('click', () => this.onChat());
    this.bar.querySelector<HTMLElement>('.cb-beacon')?.addEventListener('click', () => this.input.armBeacon());
    general?.addEventListener('click', () => this.generalPanel.classList.toggle('visible'));
    this.bar.querySelector<HTMLElement>('.cb-options')?.addEventListener('click', () => this.onOptions());
    minmax?.addEventListener('click', () => {
      this.collapsed = !this.collapsed;
      this.layout();
    });
    worker?.addEventListener('click', () => {
      const w = this.input.selectNextIdleWorker();
      if (w) this.minimap.onNavigate(w.x, w.y);
    });
    if (general) this.hover(general, () => ({ title: "General's Promotions", lines: ['Spend promotion points on new powers and units'] }));
    if (worker) this.hover(worker, () => ({ title: 'Idle Worker', lines: ['Selects your next idle builder'] }));
    if (minmax) this.hover(minmax, () => ({ title: this.collapsed ? 'Show Control Bar' : 'Hide Control Bar', lines: [] }));
    const power = this.bar.querySelector<HTMLElement>('.cb-power');
    if (power) {
      this.hover(power, () => {
        const p = this.game.players[this.you]!;
        return {
          title: 'Power',
          lines: [`Produced: ${p.energyProduced}`, `Consumed: ${p.energyConsumed}`, ...(p.energyConsumed > p.energyProduced ? ['Low power: production and defenses slowed'] : [])],
        };
      });
    }
  }

  /** Moves bar elements into left / centre / right wrappers (each keeps 800×600 coordinates). */
  private anchorGroups(): void {
    const wrap = (cls: string): HTMLElement => {
      const w = document.createElement('div');
      w.className = `cb-anchor ${cls}`;
      w.style.width = `${BAR_W}px`;
      w.style.height = `${BAR_H}px`;
      return w;
    };
    const left = wrap('cb-anchor-left');
    const center = wrap('cb-anchor-center');
    const right = wrap('cb-anchor-right');
    for (const el of [...this.bar.children] as HTMLElement[]) {
      const has = (list: string[]): boolean => list.some((c) => el.classList.contains(c));
      if (el.classList.contains('cb-slice-left')) left.appendChild(el);
      else if (el.classList.contains('cb-slice-center')) center.appendChild(el);
      else if (el.classList.contains('cb-slice-right')) right.appendChild(el);
      else if (el.classList.contains('cb-part') || el.classList.contains('cb-block-center')) continue;
      else if (has(LEFT_GROUP)) left.appendChild(el);
      else if (has(RIGHT_GROUP)) right.appendChild(el);
      else center.appendChild(el);
    }
    // Wrappers go under the interactive children but above the stretched background slices.
    this.bar.append(left, center, right);
  }

  /**
   * Full-width HD layout: the bar is scaled to about a quarter of the screen height and spans
   * the whole width; side panels hug the edges, the centre panel stays centred, rails stretch.
   */
  private layout(): void {
    this.scale = Math.min(innerWidth / BAR_W, (innerHeight * 0.26) / BAR_H);
    const width = Math.max(BAR_W, innerWidth / this.scale);
    const extra = width - BAR_W;
    this.bar.style.width = `${width}px`;
    const q = (sel: string): HTMLElement | null => this.bar.querySelector(sel);
    q('.cb-anchor-center')!.style.left = `${extra / 2}px`;
    q('.cb-anchor-right')!.style.left = `${extra}px`;
    const center = q('.cb-block-center');
    if (center) center.style.width = `${width}px`;
    // The rail columns are re-sprited at their stretched width (a background can't just be widened).
    const stretch = (cls: string, [x0, x1]: readonly [number, number], left: number): void => {
      for (const el of this.bar.querySelectorAll<HTMLElement>(cls)) {
        const image = el.dataset['image'];
        const rect = image ? this.ui.bar.images[image] : undefined;
        const h = Number(el.dataset['h']);
        const w = x1 - x0 + extra / 2;
        el.setAttribute('style', `left:${left}px;top:${el.dataset['top']}px;width:${w}px;height:${h}px;${this.ui.barImagePart(image, [x0, 0, x1 - x0, rect ? rect[3] : h], w, h)}`);
      }
    };
    stretch('.cb-slice-stretchA', SLICES.stretchA, SLICES.stretchA[0]);
    stretch('.cb-slice-stretchB', SLICES.stretchB, SLICES.stretchB[0] + extra / 2);
    const drop = this.collapsed ? (BAR_H - 40) * this.scale : 0;
    this.bar.style.transform = `translate(-50%, ${drop}px) scale(${this.scale})`;
    const barTop = (BAR_H - 12) * this.scale - drop;
    const barLeft = Math.max(0, innerWidth / 2 - (width / 2) * this.scale);
    this.tooltip.style.left = `${barLeft}px`;
    this.tooltip.style.bottom = `${barTop + 4}px`;
    this.generalPanel.style.bottom = `${barTop + 4}px`;
    this.generalPanel.style.right = `${Math.max(8, barLeft)}px`;
  }

  // ---------------------------------------------------------------------------------------
  // Notices
  // ---------------------------------------------------------------------------------------

  notice(text: string): void {
    const el = document.createElement('div');
    el.className = 'notice';
    el.textContent = text;
    this.notices.prepend(el);
    setTimeout(() => el.remove(), 3000);
    while (this.notices.children.length > 4) {
      this.notices.lastElementChild?.remove();
    }
  }

  showBanner(title: string, subtitle: string, action?: { label: string; run: () => void }, secondary?: { label: string; run: () => void }): void {
    this.banner.innerHTML = `<div class="banner-title">${title}</div><div class="banner-sub">${subtitle}</div>`;
    const row = document.createElement('div');
    row.className = 'banner-buttons';
    for (const a of [action, secondary]) {
      if (!a) continue;
      const b = document.createElement('button');
      b.textContent = a.label;
      b.addEventListener('click', a.run);
      row.appendChild(b);
    }
    if (row.childElementCount) this.banner.appendChild(row);
    this.banner.classList.add('visible');
  }

  hideBanner(): void {
    this.banner.classList.remove('visible');
  }

  /** Options button (QuitMenu): set by the game client. */
  onOptions: () => void = () => {};
  onChat: () => void = () => {};

  private onKey(e: KeyboardEvent): void {
    if (isTextEntry(e.target) || isCameraPanKey(e) || e.ctrlKey || e.metaKey || e.altKey) {
      return;
    }
    const key = e.key.toLowerCase();
    const button = this.buttons.find((b) => b.hotkey === key && (b.live ? b.live().enabled : b.enabled));
    if (button) {
      button.action();
      e.preventDefault();
    }
  }

  // ---------------------------------------------------------------------------------------
  // Command buttons
  // ---------------------------------------------------------------------------------------

  private objectName(t: ThingTemplate): string {
    return this.ui.text(t.block.get('DisplayName'), t.name);
  }

  private requirementText(t: ThingTemplate): string[] {
    const missing: string[] = [];
    const player = this.game.players[this.you]!;
    for (const req of t.prerequisites) {
      if (req.science) {
        if (!req.objects.every((sci) => player.sciences.has(sci))) {
          missing.push("Requires a General's promotion");
        }
        continue;
      }
      const met = this.game.objects.some((o) => o.owner === this.you && o.built >= 1 && req.objects.includes(o.template.name));
      if (!met) {
        const names = req.objects.map((n) => {
          const rt = this.game.templates.thing(n);
          return rt ? this.objectName(rt) : n;
        });
        missing.push(`Requires ${names.join(' or ')}`);
      }
    }
    return missing;
  }

  private buttonsFor(selected: GameObject[]): ButtonSpec[] {
    const own = selected.filter((o) => o.owner === this.you);
    const lead = own[0];
    if (!lead || lead.containedIn) {
      return [];
    }
    const player = this.game.players[this.you]!;
    const specs: ButtonSpec[] = [];
    const sameType = own.every((o) => o.template.name === lead.template.name);
    const producerButton = (b: CommandButtonInfo): ButtonSpec | undefined => {
      const t = b.object ? this.game.templates.thing(b.object) : undefined;
      if (!t) {
        return undefined;
      }
      const missing = this.requirementText(t);
      const construct = b.kind === 'construct';
      return {
        key: b.name,
        slot: b.slot,
        border: 'build',
        object: t.name,
        image: b.image,
        title: this.ui.text(b.label, this.objectName(t)),
        cost: this.game.costToBuild(t, this.you),
        hotkey: this.ui.hotkey(b.label),
        enabled: missing.length === 0 && (construct || lead.built >= 1),
        affordable: player.money >= this.game.costToBuild(t, this.you),
        description: this.ui.raw(b.description),
        details: [
          `Build time: ${(t.buildFrames / SIM_HZ).toFixed(0)}s`,
          ...(t.energy > 0 ? [`Power: +${t.energy}`] : t.energy < 0 ? [`Power: ${t.energy}`] : []),
          ...missing,
        ],
        action: () => {
          if (construct) {
            this.input.beginPlacement(lead, t);
          } else {
            const target = own
              .filter((o) => o.template.name === lead.template.name && o.built >= 1)
              .sort((a, c) => a.queue.length - c.queue.length)[0];
            if (target) {
              this.issue({ t: 'train', id: target.id, template: t.name });
            }
          }
        },
      };
    };
    const upgradeButton = (b: CommandButtonInfo): ButtonSpec | undefined => {
      const up = this.game.templates.upgrade(b.upgrade);
      if (!up || !this.game.upgradeSupported(lead, up.name)) {
        return undefined;
      }
      const done = up.type === 'PLAYER' ? player.upgrades.has(up.name) : lead.upgrades.has(up.name);
      const busy = up.type === 'PLAYER' ? player.researching.has(up.name) : lead.queue.some((q) => q.upgrade?.name === up.name);
      return {
        key: b.name,
        slot: b.slot,
        border: 'upgrade',
        image: b.image ?? up.buttonImage,
        title: this.ui.text(b.label, this.ui.text(up.displayName, up.name)),
        cost: done ? undefined : up.buildCost,
        hotkey: this.ui.hotkey(b.label),
        enabled: !done && !busy && lead.built >= 1,
        affordable: player.money >= up.buildCost,
        description: this.ui.raw(b.description),
        details: [done ? 'Researched' : busy ? 'Researching…' : `Research time: ${(up.buildFrames / SIM_HZ).toFixed(0)}s`],
        action: () => this.issue({ t: 'upgrade', id: lead.id, upgrade: up.name }),
      };
    };
    for (const b of this.game.templates.commandButtons(lead.commandSet)) {
      // Mixed selections only get the shared unit orders.
      if (!sameType && b.kind !== 'other') continue;
      let spec: ButtonSpec | undefined;
      if (b.kind === 'power') {
        spec = this.powerButton(lead, b);
      } else if (b.kind === 'upgrade') {
        spec = upgradeButton(b);
      } else if ((b.kind === 'construct' && lead.template.isDozer) || (b.kind === 'build' && lead.template.canProduce)) {
        spec = producerButton(b);
      } else if (b.kind === 'other') {
        spec = this.orderButton(b, lead, own);
      }
      if (spec) specs.push(spec);
    }
    return specs;
  }

  /** Orders from the selected objects' original CommandSet. */
  private orderButton(b: CommandButtonInfo, lead: GameObject, own: GameObject[]): ButtonSpec {
    const base = {
      key: b.name,
      slot: b.slot,
      border: 'action' as Border,
      image: b.image,
      title: this.ui.text(b.label, b.name.replace(/^Command_/, '')),
      cost: undefined,
      hotkey: this.ui.hotkey(b.label),
      affordable: true,
      description: this.ui.raw(b.description),
      details: [] as string[],
    };
    switch (b.command) {
      case 'STOP':
        return { ...base, enabled: own.some((o) => o.template.locomotor), action: () => this.input.stop() };
      case 'ATTACK_MOVE':
        return { ...base, enabled: own.some((o) => o.template.locomotor && o.template.primary), action: () => this.input.armAttackMove() };
      case 'GUARD':
      case 'GUARD_WITHOUT_PURSUIT':
      case 'GUARD_FLYING_UNITS_ONLY': {
        const mode = b.command === 'GUARD' ? 'normal' : b.command === 'GUARD_WITHOUT_PURSUIT' ? 'withoutPursuit' : 'air';
        return { ...base, enabled: own.some((o) => this.game.canGuard(o, mode)), action: () => this.input.armGuard(mode) };
      }
      case 'SELL':
        return {
          ...base,
          enabled: lead.built >= 1,
          details: [`Refund: $${Math.floor(lead.template.buildCost * 0.5)}`],
          action: () => this.issue({ t: 'sell', id: lead.id }),
        };
      case 'COMBATDROP': {
        const ids = own.filter((o) => this.game.canCombatDrop(o)).map((o) => o.id);
        return { ...base, enabled: ids.length > 0, action: () => this.input.armCombatDrop(ids, b.cursor, b.invalidCursor) };
      }
      case 'EVACUATE':
      case 'EXIT_CONTAINER':
        return { ...base, enabled: this.game.passengersOf(lead).length > 0, action: () => this.issue({ t: 'evacuate', id: lead.id }) };
      case 'CONVERT_TO_CARBOMB': {
        const ids = own.filter((o) => o.template.carBomber).map((o) => o.id);
        return { ...base, enabled: ids.length > 0, action: () => this.input.armCarBomb(ids, b.cursor, b.invalidCursor) };
      }
      case 'FIRE_WEAPON': {
        const key = (['primary', 'secondary', 'tertiary'] as const)[b.weaponSlot]!;
        const armed = own.filter((o) => this.game.weaponsOf(o)[key] !== undefined);
        const ids = armed.map((o) => o.id);
        return {
          ...base,
          enabled: ids.length > 0,
          action: () =>
            b.targeting === 'none'
              ? this.issue({ t: 'fireWeapon', ids, slot: b.weaponSlot })
              : this.input.armFireWeapon(ids, b.weaponSlot, b.targeting, b.cursor, b.invalidCursor),
        };
      }
      case 'HIJACK_VEHICLE':
      case 'SABOTAGE_BUILDING': {
        const ids = own.filter((o) => (b.command === 'HIJACK_VEHICLE' ? o.template.hijacker : o.template.sabotage.length)).map((o) => o.id);
        return { ...base, enabled: ids.length > 0, action: () => this.input.armInfiltrate(ids, b.cursor, b.invalidCursor) };
      }
      case 'HACK_INTERNET':
        return {
          ...base,
          enabled: own.some((o) => o.template.hackInternet),
          action: () => this.issue({ t: 'hackInternet', ids: own.filter((o) => o.template.hackInternet).map((o) => o.id) }),
        };
      case 'SWITCH_WEAPON': {
        const key = (['primary', 'secondary', 'tertiary'] as const)[b.weaponSlot]!;
        const users = own.filter((o) => (o.template.demoTrap ? o.built >= 1 : this.game.weaponsOf(o)[key] !== undefined));
        const current = (o: GameObject): number => (o.template.demoTrap ? o.demoSlot : o.weaponLock);
        const detonate = users[0]?.template.demoTrap?.detonationSlot;
        const checkLike = users.length > 0 && users.every((o) => current(o) === b.weaponSlot) && b.weaponSlot !== detonate;
        return { ...base, enabled: users.length > 0, checked: checkLike, action: () => this.issue({ t: 'switchWeapon', ids: users.map((o) => o.id), slot: b.weaponSlot }) };
      }
      case 'TOGGLE_OVERCHARGE':
        return { ...base, enabled: lead.built >= 1, checked: lead.overcharged, action: () => this.issue({ t: 'overcharge', id: lead.id }) };
      case 'SET_RALLY_POINT':
        return { ...base, enabled: lead.built >= 1, details: ['Click the ground to set where new units gather'], action: () => this.input.armRally(lead.id) };
      default:
        return { ...base, enabled: false, details: ['Not available yet'], action: () => {} };
    }
  }

  /** A special power button (cooldown overlay, targeting on click). */
  private powerButton(source: GameObject, b: CommandButtonInfo): ButtonSpec | undefined {
    const power = b.power;
    const tpl = this.game.templates.specialPower(power);
    if (!power || !tpl || !source.template.powerModules.some((m) => m.power === power)) {
      return undefined;
    }
    const title = this.ui.text(b.label, power);
    const live = (): { enabled: boolean; overlay: string } => {
      if (!this.game.powers.available(source, power)) {
        return { enabled: false, overlay: '' };
      }
      const cd = this.game.powers.cooldown(source, power);
      return { enabled: cd === 0, overlay: cd > 0 ? formatTime(cd) : '' };
    };
    return {
      key: `${b.name}@${source.id}`,
      slot: b.slot,
      border: 'action',
      image: b.image,
      title,
      cost: undefined,
      hotkey: this.ui.hotkey(b.label),
      enabled: live().enabled,
      affordable: true,
      description: this.ui.raw(b.description),
      details: [
        tpl.requiredScience && !this.game.players[this.you]!.sciences.has(tpl.requiredScience)
          ? "Requires a General's promotion"
          : `Recharge: ${formatTime(tpl.reloadFrames / SIM_HZ)}`,
      ],
      live,
      // CHECK_LIKE battle-plan buttons show the plan the center is set to.
      checked: b.option > 0 && source.plan?.desired === b.option,
      action: () => {
        if (b.command.startsWith('SPECIAL_POWER_CONSTRUCT') && b.object) {
          const object = this.game.templates.thing(b.object);
          if (object) this.input.beginPlacement(source, object, power);
        } else if (b.targeting === 'none') {
          this.issue({ t: 'power', id: source.id, power, x: source.x, y: source.y, target: 0, option: b.option || undefined });
        } else {
          this.input.armPower(source.id, power, b.targeting, tpl.radiusCursor, b.cursor, b.invalidCursor, b.radiusCursorType);
        }
      },
    };
  }

  /** Right-edge column with every special power the player owns (the original shortcut bar). */
  private updatePowerBar(): void {
    const seen = new Map<string, ButtonSpec>();
    for (const o of this.game.objects) {
      if (o.owner !== this.you || o.dead || !o.template.powerModules.length || o.template.isUnit) continue;
      for (const b of this.game.templates.commandButtons(o.commandSet)) {
        if (b.kind !== 'power' || !b.power || !this.game.powers.available(o, b.power)) continue;
        const spec = this.powerButton(o, b);
        if (spec && !seen.has(b.power)) {
          seen.set(b.power, { ...spec, slot: undefined });
        }
      }
    }
    const specs = [...seen.values()];
    const signature = specs.map((p) => p.key).join('|');
    if (signature !== this.powerSignature) {
      this.powerSignature = signature;
      this.powerSpecs = specs;
      this.powerBar.innerHTML = '';
      for (const spec of specs) {
        this.powerBar.appendChild(this.renderButton(spec, 60, 48));
      }
    }
    this.refreshLive(this.powerBar, this.powerSpecs);
  }

  /** General's promotions: rank, points, experience bar and purchasable sciences. */
  private updateGeneral(): void {
    const player = this.game.players[this.you]!;
    const buttons = this.game.scienceButtons(this.you);
    const signature = `${player.rank}|${player.sciencePoints}|${player.sciences.size}`;
    this.generalButton.classList.toggle('has-points', player.sciencePoints > 0);
    const ranks = this.game.templates.ranks();
    const next = ranks.find((r) => r.level === player.rank + 1);
    const from = ranks.find((r) => r.level === player.rank)?.skillPointsNeeded ?? 0;
    const progress = next ? Math.max(0, Math.min(1, (player.skill - from) / Math.max(1, next.skillPointsNeeded - from))) : 1;
    this.expFill.style.clipPath = `inset(${(1 - progress) * 100}% 0 0 0)`;
    if (signature === this.generalSignature) {
      return;
    }
    this.generalSignature = signature;
    const rows = [...new Set(buttons.map((b) => b.rank))];
    this.generalPanel.innerHTML = `<div class="gp-title">General's Promotions</div>
      <div class="gp-sub">Rank ${player.rank} · ${player.skill} XP${next ? ` · next rank at ${next.skillPointsNeeded}` : ''} · ${player.sciencePoints} point${player.sciencePoints === 1 ? '' : 's'}</div>`;
    for (const rank of rows) {
      const row = document.createElement('div');
      row.className = 'gp-row';
      row.innerHTML = `<div class="gp-rank">Rank ${rank === 8 ? 5 : rank}</div>`;
      for (const b of buttons.filter((x) => x.rank === rank)) {
        const sci = this.game.templates.science(b.science);
        const owned = player.sciences.has(b.science);
        const can = this.game.canPurchaseScience(this.you, b.science);
        const el = this.renderButton(
          {
            key: b.science,
            image: b.image,
            title: this.ui.text(sci?.displayName, b.science),
            cost: undefined,
            hotkey: undefined,
            enabled: can,
            affordable: true,
            description: this.ui.raw(sci?.description),
            details: [owned ? 'Purchased' : can ? `Cost: ${sci?.cost ?? 1} point` : 'Locked'],
            action: () => this.issue({ t: 'science', science: b.science }),
          },
          60,
          48,
        );
        el.classList.toggle('owned', owned);
        row.appendChild(el);
      }
      this.generalPanel.appendChild(row);
    }
  }

  private borderColor(kind: Border | undefined): string {
    const v = this.scheme?.values ?? {};
    const key =
      kind === 'build' ? 'ButtonBorderBuildColor' : kind === 'upgrade' ? 'ButtonBorderUpgradeColor' : kind === 'system' ? 'ButtonBorderSystemColor' : 'ButtonBorderActionColor';
    return color(v[key], '#6b5a2e');
  }

  private renderButton(b: ButtonSpec, w: number, h: number): HTMLElement {
    const el = document.createElement('div');
    el.className = `cmd${b.enabled ? '' : ' disabled'}${b.checked ? ' checked' : ''}`;
    el.dataset.key = b.key;
    el.style.width = `${w}px`;
    el.style.height = `${h}px`;
    el.style.borderColor = this.borderColor(b.border);
    const hasImage = this.ui.hasCameo(b.image);
    el.innerHTML = `<div class="cameo" style="${this.ui.cameoBox(b.image, w, h)}">${hasImage ? '' : `<span class="cmd-text">${escapeHtml(b.title)}</span>`}</div>
      <div class="count"></div><div class="cooldown"></div>`;
    el.addEventListener('click', () => {
      const enabled = b.live ? b.live().enabled : b.enabled;
      if (enabled) b.action();
    });
    this.hover(el, () => ({
      title: b.title + (b.hotkey ? ` (${b.hotkey.toUpperCase()})` : ''),
      lines: b.details,
      cost: b.cost,
      description: b.description,
    }));
    return el;
  }

  private refreshLive(container: HTMLElement, specs: ButtonSpec[]): void {
    for (const el of container.children) {
      const spec = specs.find((b) => b.key === (el as HTMLElement).dataset.key);
      if (!spec?.live) continue;
      const state = spec.live();
      el.classList.toggle('disabled', !state.enabled);
      const cd = el.querySelector<HTMLElement>('.cooldown');
      if (cd && cd.textContent !== state.overlay) cd.textContent = state.overlay;
    }
  }

  private renderCommands(lead: GameObject | undefined): void {
    this.commands.innerHTML = '';
    this.construction.innerHTML = '';
    const site = lead !== undefined && lead.owner === this.you && lead.template.isStructure && lead.built < 1 ? lead : undefined;
    this.construction.classList.toggle('visible', site !== undefined);
    if (site) {
      const cancelRect = this.rect('ButtonCancelConstruction') ?? [259, 519, 315, 567];
      const textRect = this.rect('UnderConstructionDesc') ?? [323, 519, 599, 567];
      const area = this.rect('UnderConstructionWindow') ?? [198, 492, 606, 592];
      const local = (r: Rect): string => `left:${r[0] - area[0]}px;top:${r[1] - area[1]}px;width:${r[2] - r[0]}px;height:${r[3] - r[1]}px;`;
      this.construction.innerHTML = `<div class="cmd cb-cancel" style="${local(cancelRect)}"><div class="cameo" style="${this.ui.cameoBox('SSCancelConstruction', cancelRect[2] - cancelRect[0], cancelRect[3] - cancelRect[1])}"></div></div><div class="cb-construction-text" style="${local(textRect)}"></div>`;
      const cancel = this.construction.querySelector<HTMLElement>('.cb-cancel')!;
      cancel.addEventListener('click', () => this.issue({ t: 'sell', id: site.id }));
      this.hover(cancel, () => ({ title: 'Cancel Construction', lines: [`Refund: $${site.template.buildCost}`] }));
      return;
    }
    for (const b of this.buttons) {
      const r = b.slot ? this.rect(`ButtonCommand${String(b.slot).padStart(2, '0')}`) : undefined;
      if (!r) continue;
      const el = this.renderButton(b, r[2] - r[0], r[3] - r[1]);
      el.style.position = 'absolute';
      el.style.left = `${r[0]}px`;
      el.style.top = `${r[1] - BAR_TOP}px`;
      this.commands.appendChild(el);
    }
  }

  // ---------------------------------------------------------------------------------------
  // Popup description (ControlBarPopupDescription)
  // ---------------------------------------------------------------------------------------

  private hover(el: HTMLElement, content: () => { title: string; lines: string[]; cost?: number; description?: string }): void {
    el.addEventListener('mouseenter', () => {
      const c = content();
      const cost = c.cost !== undefined ? `<div class="tt-cost">$${c.cost}</div>` : '';
      const lines = c.lines
        .map((d) => `<div class="tt-line${/^Requires|Locked|Not available|Low power/.test(d) ? ' tt-missing' : ''}">${escapeHtml(d)}</div>`)
        .join('');
      const description = c.description ? `<div class="tt-desc">${escapeHtml(c.description).replace(/\n/g, '<br>')}</div>` : '';
      this.tooltip.innerHTML = `<div class="tt-head"><div class="tt-title">${escapeHtml(c.title)}</div>${cost}</div>${lines}${description}`;
      this.tooltip.classList.add('visible');
    });
    el.addEventListener('mouseleave', () => this.tooltip.classList.remove('visible'));
  }

  // ---------------------------------------------------------------------------------------
  // Selected object panel (portrait + upgrades, or production queue)
  // ---------------------------------------------------------------------------------------

  private statusLines(o: GameObject): string[] {
    const lines: string[] = [];
    if (!o.template.immortal && o.maxHealth > 0) lines.push(`Health: ${Math.ceil(o.health)} / ${o.maxHealth}`);
    if (o.built < 1) lines.push(`Under construction: ${Math.floor(o.built * 100)}%`);
    if (o.template.supplyBoxes > 0) lines.push(`Supplies: $${o.boxes * 75}`);
    if (o.template.gatherer) lines.push(`Carrying ${o.boxes}/${o.template.gatherer.maxBoxes} boxes`);
    if (o.template.container && !this.game.hidesGarrison(o, this.you)) {
      lines.push(`${o.template.container.kind === 'garrison' ? 'Garrisoned' : 'Passengers'}: ${this.game.passengersOf(o).length}/${o.template.container.slots}`);
    }
    if (o.template.energy) lines.push(`Power: ${o.template.energy > 0 ? '+' : ''}${o.template.energy + (o.energyBonusActive ? o.template.energyBonus : 0)}`);
    if (o.level > 0) lines.push(['', 'Veteran', 'Elite', 'Heroic'][o.level] ?? '');
    return lines.filter(Boolean);
  }

  private renderSelected(selected: GameObject[]): void {
    const lead = selected[0];
    const v = this.scheme?.values ?? {};
    this.selectedPanel.innerHTML = '';
    const add = (cls: string, r: Rect | undefined, style: string): HTMLElement | undefined => {
      if (!r) return undefined;
      const el = document.createElement('div');
      el.className = cls;
      el.setAttribute('style', `position:absolute;${place(r)}${style}`);
      this.selectedPanel.appendChild(el);
      return el;
    };
    if (!lead) {
      const r = this.rect('RightHUD');
      if (r) add('cb-logo', r, this.ui.barImage(v.RightHUDImage, r[2] - r[0], r[3] - r[1]));
      return;
    }
    if (lead.owner === this.you && lead.queue.length > 0 && lead.built >= 1) {
      lead.queue.forEach((item, index) => {
        const r = this.rect(`ButtonQueue${String(index + 1).padStart(2, '0')}`);
        if (!r) return;
        const el = add('cmd cb-queue', r, '');
        if (!el) return;
        el.dataset.index = String(index);
        el.innerHTML = `<div class="cameo" style="${this.ui.cameoBox(item.template?.block.get('ButtonImage') ?? item.upgrade?.buttonImage, r[2] - r[0], r[3] - r[1])}"></div><div class="cb-clock"></div>`;
        el.addEventListener('click', () => this.issue({ t: 'cancel', id: lead.id, index }));
        const name = item.template ? this.objectName(item.template) : this.ui.text(item.upgrade?.displayName, item.upgrade?.name ?? '');
        this.hover(el, () => ({ title: name, lines: ['Click to cancel'] }));
      });
      return;
    }
    const cameo = this.rect('CameoWindow');
    const looks = (lead.disguise && this.game.templates.thing(lead.disguise)) || lead.template;
    const portrait = looks.block.get('SelectPortrait') ?? looks.block.get('ButtonImage');
    const el = add('cb-portrait', cameo, cameo ? this.ui.cameoBox(portrait, cameo[2] - cameo[0], cameo[3] - cameo[1]) : '');
    if (el) {
      el.innerHTML = `<div class="cb-hp"><div class="cb-hp-fill"></div></div>${selected.length > 1 ? `<div class="cb-group">×${selected.length}</div>` : ''}`;
      const owner = this.game.players[this.game.apparentOwner(lead, this.you)];
      this.hover(el, () => ({ title: `${owner ? `${owner.name} – ` : ''}${this.objectName(looks)}`, lines: lead.disguise && lead.owner !== this.you ? [] : this.statusLines(lead) }));
    }
    const upgrades = [...(lead.disguise && lead.owner !== this.you ? [] : lead.upgrades)].map((u) => this.game.templates.upgrade(u)).filter((u) => u?.buttonImage && u.type !== 'PLAYER');
    upgrades.slice(0, 5).forEach((u, i) => {
      const r = this.rect(`UnitUpgrade${i + 1}`);
      const up = add('cb-upgrade', r, r ? this.ui.cameoBox(u!.buttonImage, r[2] - r[0], r[3] - r[1]) : '');
      if (up) this.hover(up, () => ({ title: this.ui.text(u!.displayName, u!.name), lines: ['Upgrade installed'] }));
    });
  }

  /**
   * InGameUI mouse-over tooltip: after TooltipDelayTime (800 ms) over an object, its name
   * (plus supplies left on a dock) and owner, in the owner's house colour, beside the cursor.
   */
  private updateCursorTip(): void {
    const id = this.input.hoverId;
    const now = performance.now();
    if (id !== this.tipHover) {
      this.tipHover = id;
      this.tipSince = now;
      this.cursorTip.classList.remove('visible');
      return;
    }
    const o = id !== undefined ? this.game.get(id) : undefined;
    if (!o || now - this.tipSince < 800) {
      return;
    }
    const looks = (o.disguise && this.game.templates.thing(o.disguise)) || o.template;
    const shownOwner = this.game.apparentOwner(o, this.you);
    let text = this.objectName(looks);
    if (o.template.supplyBoxes > 0) {
      const format = this.ui.raw('TOOLTIP:SupplyWarehouse') ?? '\n $%d remain';
      text += format.replace(/%d|NaN/, String(o.boxes * 75));
    }
    const owner = this.game.players[shownOwner];
    if (owner) text += `\n${owner.name}`;
    const label = this.cursorTip.firstElementChild as HTMLElement;
    if (label.textContent !== text) label.textContent = text;
    this.cursorTip.style.color = owner ? `#${owner.color.toString(16).padStart(6, '0')}` : '#dcdcdc';
    if (!this.cursorTip.classList.contains('visible')) {
      this.cursorTip.classList.add('visible');
    }
    // Mouse::drawTooltip: 20px right of the cursor, flipped at the screen edges.
    const w = this.cursorTip.offsetWidth;
    const h = this.cursorTip.offsetHeight;
    const x = this.mouseX + 20 + w > innerWidth ? this.mouseX - w : this.mouseX + 20;
    const y = this.mouseY + h > innerHeight ? this.mouseY - h : this.mouseY;
    this.cursorTip.style.transform = `translate(${x}px, ${y}px)`;
  }

  /** Per-frame refresh of dynamic values; rebuilds panels when the selection changes. */
  update(): void {
    this.updateCursorTip();
    const player = this.game.players[this.you]!;
    const money = `$ ${Math.floor(player.money)}`;
    if (this.money.textContent !== money) this.money.textContent = money;
    const produced = player.energyProduced;
    const consumed = player.energyConsumed;
    this.powerFill.style.width = `${produced > 0 ? Math.min(100, (consumed / produced) * 100) : consumed > 0 ? 100 : 0}%`;
    this.powerFill.classList.toggle('low', consumed > produced);

    // IGNORED_IN_GUI (angry mob members): the control bar works through their nexus.
    const selected = this.input.selected().filter((o) => !o.template.kindOf.has('IGNORED_IN_GUI'));
    const lead = selected[0];
    const signature = `${selected.map((o) => o.id).join(',')}|${(lead?.built ?? 0) >= 1}|${this.game.objects.filter((o) => o.owner === this.you && o.built >= 1).length}|${player.upgrades.size}|${player.researching.size}|${player.sciences.size}|${lead?.upgrades.size ?? 0}|${lead?.queue.length ?? 0}|${lead?.commandSet ?? ''}|${lead ? this.game.passengersOf(lead).length : 0}|${lead?.owner ?? -2}|${lead?.disguise ?? ''}|${lead ? this.game.apparentOwner(lead, this.you) : -2}|${lead?.overcharged ?? false}|${lead?.plan?.desired ?? 0}`;
    if (signature !== this.signature) {
      this.signature = signature;
      this.buttons = this.buttonsFor(selected);
      this.renderCommands(lead);
    }
    const selectedSignature = `${selected.map((o) => o.id).join(',')}|${lead?.queue.map((q) => q.template?.name ?? q.upgrade?.name).join(',')}|${lead?.upgrades.size ?? 0}|${(lead?.built ?? 0) >= 1}`;
    if (selectedSignature !== this.selectedSignature) {
      this.selectedSignature = selectedSignature;
      this.renderSelected(selected);
    }
    this.refreshLive(this.commands, this.buttons);
    this.powerTick -= 1;
    if (this.powerTick <= 0) {
      this.powerTick = 10;
      this.updatePowerBar();
      this.updateGeneral();
    }
    if (lead) {
      this.updateLead(lead);
    }
  }

  /** Health bar, construction text, queue clock and per-button queued counts. */
  private updateLead(lead: GameObject): void {
    const fill = this.selectedPanel.querySelector<HTMLElement>('.cb-hp-fill');
    if (fill && lead.maxHealth > 0) {
      const ratio = Math.max(0, lead.health) / lead.maxHealth;
      fill.style.width = `${ratio * 100}%`;
      fill.style.background = ratio > 0.5 ? '#3fd23f' : ratio > 0.25 ? '#e8d23a' : '#e2412f';
    }
    const text = this.construction.querySelector<HTMLElement>('.cb-construction-text');
    if (text) {
      const t = `Under Construction ${Math.floor(lead.built * 100)}%`;
      if (text.textContent !== t) text.textContent = t;
    }
    const first = lead.queue[0];
    const clock = this.selectedPanel.querySelector<HTMLElement>('.cb-queue[data-index="0"] .cb-clock');
    if (clock && first) {
      const done = Math.min(1, first.elapsed / first.frames);
      clock.style.background = `conic-gradient(transparent ${done * 360}deg, ${color(this.scheme?.values.BuildUpClockColor, 'rgba(0,0,0,0.63)')} 0)`;
    }
    const counts = new Map<string, number>();
    for (const q of lead.queue) {
      const name = q.template?.name;
      if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    for (const el of this.commands.children) {
      const spec = this.buttons.find((b) => b.key === (el as HTMLElement).dataset.key);
      const n = spec?.object ? (counts.get(spec.object) ?? 0) : 0;
      const badge = el.querySelector<HTMLElement>('.count');
      const label = n > 0 ? String(n) : '';
      if (badge && badge.textContent !== label) badge.textContent = label;
    }
  }
}
