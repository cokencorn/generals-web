import * as THREE from 'three';
import type { Game, GameObject } from '@gw/sim/game.ts';
import { terrainHeight } from '@gw/sim/map.ts';
import { resolveAssetUrlSync } from './data.ts';
import type { InputController } from './input.ts';
import type { UiData } from './ui-data.ts';
import type { WorldView } from './world-view.ts';

/**
 * 2D canvas layer over the 3D view, drawn like Drawable::drawIconUI: health bars and
 * veterancy for selected/hovered objects, construction percentages, drag box, order markers.
 */
export class Overlay {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly game: Game;
  private readonly you: number;
  private readonly world: WorldView;
  private readonly input: InputController;
  private readonly camera: THREE.Camera;
  private readonly ui: UiData;
  /** TacticalView zoom (1 at the default camera distance; larger when zoomed out). */
  private readonly zoom: () => number;
  private readonly barImage = new Image();
  private readonly constructFormat: string;
  private readonly tintCache = new Map<string, HTMLCanvasElement>();

  constructor(game: Game, you: number, world: WorldView, input: InputController, camera: THREE.Camera, ui: UiData, zoom: () => number) {
    this.ui = ui;
    this.zoom = zoom;
    this.barImage.src = ui.barUrl;
    this.constructFormat = ui.raw('CONTROLBAR:UnderConstructionDesc') ?? 'Building: %.0f%%';
    this.game = game;
    this.you = you;
    this.world = world;
    this.input = input;
    this.camera = camera;
    this.canvas = document.createElement('canvas');
    this.canvas.id = 'overlay';
    document.body.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d')!;
  }

  resize(width: number, height: number): void {
    const dpr = Math.min(devicePixelRatio, 2);
    this.canvas.width = width * dpr;
    this.canvas.height = height * dpr;
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  private toScreen(v: THREE.Vector3): { x: number; y: number; visible: boolean } {
    const p = v.clone().project(this.camera);
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    return { x: ((p.x + 1) / 2) * w, y: ((1 - p.y) / 2) * h, visible: p.z < 1 && p.z > -1 };
  }

  /** Health box geometry (Object::getHealthBoxDimensions): major + minor radius, clamped. */
  private static healthBoxWidth(o: GameObject): number {
    const g = o.template.geometry;
    return Math.max(20, Math.min(150, g.major + g.minor) * 2);
  }

  draw(dt: number): void {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.canvas.clientWidth, this.canvas.clientHeight);
    const selection = this.input.selection;
    const zoom = this.zoom();
    const point = new THREE.Vector3();
    for (const o of this.game.objects) {
      const pos = this.world.positionOf(o.id);
      if (!pos || !this.world.isShown(o.id)) {
        continue;
      }
      if (o.rappel) {
        const helicopter = this.world.positionOf(o.rappel.source);
        if (helicopter) {
          const top = this.toScreen(new THREE.Vector3(pos.x, pos.y, helicopter.z));
          const bottom = this.toScreen(new THREE.Vector3(pos.x, pos.y, pos.z + 3));
          if (top.visible && bottom.visible) {
            ctx.strokeStyle = '#161616';
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            ctx.moveTo(top.x, top.y);
            ctx.lineTo(bottom.x, bottom.y);
            ctx.stroke();
          }
        }
      }
      if (o.owner === this.you && selection.has(o.id) && o.waypoints?.length && o.order.kind === 'move') {
        ctx.strokeStyle = 'rgba(80,255,80,0.75)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        const start = this.toScreen(pos);
        ctx.moveTo(start.x, start.y);
        for (const wp of [o.order, ...o.waypoints]) {
          const at = this.toScreen(new THREE.Vector3(wp.x, wp.y, terrainHeight(this.game.map, wp.x, wp.y) + 2));
          ctx.lineTo(at.x, at.y);
        }
        ctx.stroke();
        ctx.setLineDash([]);
      }
      const g = o.template.geometry;
      const height = g.height || g.major;
      if (o.built < 1 && o.template.isStructure) {
        this.drawConstructPercent(o, point.set(pos.x, pos.y, pos.z + height / 2));
      }
      // Drawable::drawHealthBar: only for selected or moused-over objects (a mob nexus has no
      // drawable of its own; its members carry the bars).
      if ((!selection.has(o.id) && this.input.hoverId !== o.id) || o.template.kindOf.has('MOB_NEXUS')) {
        continue;
      }
      const at = this.toScreen(point.set(pos.x, pos.y, pos.z + height + 10));
      if (!at.visible) {
        continue;
      }
      const boxWidth = Overlay.healthBoxWidth(o);
      this.drawHealthBar(o, at.x, at.y, boxWidth / zoom);
      this.drawVeterancy(o, at.x + boxWidth * (1.3 / zoom) * 0.5, at.y);
      if (o.owner === this.you) {
        // Ammo and passenger pips are left-aligned with the health bar, for your own objects only.
        const left = Math.round(at.x - (boxWidth / zoom) * 0.45);
        this.drawAmmo(o, left, at.y);
        this.drawContained(o, left, at.y);
      }
    }
    for (const [slot, beacon] of this.input.beacons) {
      const at = this.toScreen(new THREE.Vector3(beacon.x, beacon.y, terrainHeight(this.game.map, beacon.x, beacon.y) + 12));
      if (!at.visible) continue;
      ctx.strokeStyle = `#${(this.game.players[slot]?.color ?? 0xffffff).toString(16).padStart(6, '0')}`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(at.x, at.y);
      ctx.lineTo(at.x, at.y - 35);
      ctx.lineTo(at.x + 18, at.y - 28);
      ctx.lineTo(at.x, at.y - 21);
      ctx.stroke();
      ctx.font = '12px Arial';
      ctx.fillStyle = 'white';
      ctx.fillText(this.game.players[slot]?.name ?? '', at.x + 5, at.y - 39);
    }
    const r = this.input.dragRect;
    if (r && (Math.abs(r.x1 - r.x0) > 6 || Math.abs(r.y1 - r.y0) > 6)) {
      // W3DInGameUI::drawSelectionRegion: 2px outline, 0x9933FF33.
      ctx.strokeStyle = 'rgba(51,255,51,0.6)';
      ctx.lineWidth = 2;
      const x = Math.min(r.x0, r.x1);
      const y = Math.min(r.y0, r.y1);
      ctx.strokeRect(x + 1, y + 1, Math.abs(r.x1 - r.x0), Math.abs(r.y1 - r.y0));
    }
  }

  /**
   * Green→red health bar (blue→cyan under construction or while disabled), 3px tall with a
   * darker 1px outline, offset slightly left of centre as in the original.
   */
  private drawHealthBar(o: GameObject, cx: number, cy: number, width: number): void {
    if (o.template.immortal || o.maxHealth <= 0 || o.health <= 0) {
      return;
    }
    const ratio = Math.min(1, o.health / o.maxHealth);
    let inner: string;
    let outline: string;
    if (o.built < 1 || this.game.isDisabled(o)) {
      inner = `rgb(0,${Math.round(ratio * 255)},255)`;
      outline = `rgb(0,${Math.round(ratio * 128)},128)`;
    } else {
      let red = ratio >= 0.5 ? 1 - (ratio - 0.5) / 0.5 : 1;
      let green = ratio >= 0.5 ? 1 : 1 - (0.5 - ratio) / 0.5;
      outline = `rgb(${Math.round(red * 127.5)},${Math.round(green * 127.5)},0)`;
      const flags = this.world.flagsOf(o.id);
      if (flags?.has('REALLYDAMAGED')) {
        red = (1 + red) * 0.5;
        green *= 0.5;
      } else if (!flags?.has('DAMAGED')) {
        green = (1 + green) * 0.5;
        red *= 0.5;
      }
      inner = `rgb(${Math.round(red * 255)},${Math.round(green * 255)},0)`;
    }
    const x = Math.round(cx - width * 0.45);
    const y = Math.round(cy - 1.5);
    const w = Math.round(width);
    const ctx = this.ctx;
    ctx.strokeStyle = outline;
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, 2);
    ctx.fillStyle = inner;
    ctx.fillRect(x + 1, y + 1, (w - 2) * ratio, 1);
  }

  /** Drawable::drawVeterancy: the SCVeter1..3 chevrons just right of the health bar. */
  private drawVeterancy(o: GameObject, x: number, y: number): void {
    // IGNORED_IN_GUI objects (mob members) want nothing to do with the icons.
    if (o.level > 0 && !o.template.kindOf.has('IGNORED_IN_GUI')) {
      this.drawSprite(`SCVETER${o.level}`, x + 1, y + 1);
    }
  }

  private drawSprite(name: string, x: number, y: number, tint?: string): number {
    const rect = this.ui.bar.images[name];
    if (!rect || !this.barImage.complete) {
      return 0;
    }
    const [sx, sy, w, h] = rect;
    const source = tint ? this.tinted(name, tint) : undefined;
    if (source) {
      this.ctx.drawImage(source, Math.round(x), Math.round(y));
    } else {
      this.ctx.drawImage(this.barImage, sx, sy, w, h, Math.round(x), Math.round(y), w, h);
    }
    return w;
  }

  /** A pip image multiplied by a colour (TheDisplay->drawImage with a colour), cached. */
  private tinted(name: string, tint: string): HTMLCanvasElement | undefined {
    const key = `${name}|${tint}`;
    let c = this.tintCache.get(key);
    const rect = this.ui.bar.images[name];
    if (!c && rect) {
      const [sx, sy, w, h] = rect;
      c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const g = c.getContext('2d')!;
      g.drawImage(this.barImage, sx, sy, w, h, 0, 0, w, h);
      g.globalCompositeOperation = 'multiply';
      g.fillStyle = tint;
      g.fillRect(0, 0, w, h);
      g.globalCompositeOperation = 'destination-in';
      g.drawImage(this.barImage, sx, sy, w, h, 0, 0, w, h);
      this.tintCache.set(key, c);
    }
    return c;
  }

  /** Drawable::drawAmmo: one pip per round in the clip of a ShowsAmmoPips weapon. */
  private drawAmmo(o: GameObject, x: number, y: number): void {
    const w = this.game.weaponsOf(o).primary;
    if (!w?.showsAmmoPips || w.clipSize <= 0) {
      return;
    }
    for (let i = 0; i < w.clipSize; i++) {
      x += this.drawSprite(i < o.clip ? 'SCPAmmoFull' : 'SCPAmmoEmpty', x, y + 1) + 1;
    }
  }

  /** Drawable::drawContained: one pip per slot, green for infantry, blue for anything else. */
  private drawContained(o: GameObject, x: number, y: number): void {
    const box = o.template.container;
    const used = box ? this.game.usedSlots(o) : 0;
    if (!box || used === 0) {
      return;
    }
    const infantry = this.game.passengersOf(o).filter((id) => this.game.get(id)?.template.kindOf.has('INFANTRY')).length;
    for (let i = 0; i < box.slots; i++) {
      const full = i < used;
      x += this.drawSprite(full ? 'SCPPipFull' : 'SCPPipEmpty', x, full ? y : y + 1, full ? (i < infantry ? '#00ff00' : '#0000ff') : undefined) + 1;
    }
  }

  /** Drawable::drawConstructPercent: "Building: 45%" centred on the site, white with a black drop shadow. */
  private drawConstructPercent(o: GameObject, center: THREE.Vector3): void {
    const at = this.toScreen(center);
    if (!at.visible || at.x < 1) {
      return;
    }
    const text = this.constructFormat.replace(/%\.0f/, String(Math.floor(o.built * 100))).replace('%%', '%');
    const ctx = this.ctx;
    ctx.font = '12px Arial, sans-serif';
    ctx.textBaseline = 'top';
    const x = Math.round(at.x - ctx.measureText(text).width / 2);
    const y = Math.round(at.y);
    ctx.fillStyle = '#000';
    ctx.fillText(text, x + 1, y + 1);
    ctx.fillStyle = '#fff';
    ctx.fillText(text, x, y);
  }


}
