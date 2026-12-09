import type { Game } from '@gw/sim/game.ts';
import { CELL, type GameMap } from '@gw/sim/map.ts';
import type { FogOfWar } from './fog.ts';

/**
 * Radar/minimap: pre-rendered height-shaded terrain of the playable area plus live dots
 * for objects and the camera footprint. Click or drag to move the camera.
 */
export class Minimap {
  readonly element: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly background: HTMLCanvasElement;
  private readonly game: Game;
  private readonly you: number;
  private readonly size: number;
  private readonly scale: number;
  /** Letterbox offsets that center the playable area in the square radar. */
  private readonly offsetX: number;
  private readonly offsetY: number;
  onNavigate: (x: number, y: number) => void = () => {};
  onOrder: (x: number, y: number, waypoint: boolean) => void = () => {};
  hasArmedOrder: () => boolean = () => false;
  beacons: ReadonlyMap<number, { x: number; y: number }> = new Map();
  fog: FogOfWar | undefined;
  private shroudLayer: HTMLCanvasElement | undefined;
  private shroudAge = 1;

  constructor(game: Game, you: number, size = 196) {
    this.game = game;
    this.you = you;
    this.size = size;
    const map = game.map;
    this.scale = size / Math.max(map.playableWidth, map.playableHeight);
    this.offsetX = (size - map.playableWidth * this.scale) / 2;
    this.offsetY = (size - map.playableHeight * this.scale) / 2;
    this.element = document.createElement('canvas');
    this.element.className = 'minimap';
    this.element.width = size;
    this.element.height = size;
    this.ctx = this.element.getContext('2d')!;
    this.background = renderTerrain(map, size, this.scale, this.offsetX, this.offsetY);
    let dragging = false;
    const navigate = (e: MouseEvent, order = false): void => {
      // The radar may be displayed scaled (control bar transform): map back to canvas pixels.
      const rect = this.element.getBoundingClientRect();
      const px = ((e.clientX - rect.left) * size) / rect.width;
      const py = ((e.clientY - rect.top) * size) / rect.height;
      const x = (px - this.offsetX) / this.scale;
      const y = (size - this.offsetY - py) / this.scale;
      if (!this.game.hasRadar(this.you) || x < 0 || y < 0 || x > map.playableWidth || y > map.playableHeight) return;
      if (order) this.onOrder(x, y, e.altKey);
      else this.onNavigate(x, y);
    };
    this.element.addEventListener('contextmenu', (e) => e.preventDefault());
    this.element.addEventListener('mousedown', (e) => {
      if (e.button !== 0 && e.button !== 2) return;
      const order = e.button === 2 || e.altKey || this.hasArmedOrder();
      dragging = !order;
      navigate(e, order);
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => dragging && navigate(e));
    window.addEventListener('mouseup', () => {
      dragging = false;
    });
  }

  /** Dark overlay for unexplored/fogged areas, redrawn a few times per second. */
  private drawShroud(): void {
    const fog = this.fog;
    if (!fog) {
      return;
    }
    this.shroudAge += 1;
    if (this.shroudLayer && this.shroudAge < 10) {
      this.ctx.drawImage(this.shroudLayer, 0, 0);
      return;
    }
    this.shroudAge = 0;
    const size = this.size;
    this.shroudLayer ??= Object.assign(document.createElement('canvas'), { width: size, height: size });
    const ctx = this.shroudLayer.getContext('2d')!;
    const img = ctx.createImageData(size, size);
    for (let py = 0; py < size; py++) {
      for (let px = 0; px < size; px++) {
        const wx = (px - this.offsetX) / this.scale;
        const wy = (size - this.offsetY - py) / this.scale;
        img.data[(py * size + px) * 4 + 3] = Math.round((1 - fog.brightnessAt(wx, wy)) * 235);
      }
    }
    ctx.putImageData(img, 0, 0);
    this.ctx.drawImage(this.shroudLayer, 0, 0);
  }

  draw(view: Array<{ x: number; y: number }>, isShown: (id: number) => boolean = () => true): void {
    const ctx = this.ctx;
    ctx.drawImage(this.background, 0, 0);
    this.drawShroud();
    for (const o of this.game.objects) {
      if (!isShown(o.id)) {
        continue;
      }
      const shownOwner = this.game.apparentOwner(o, this.you);
      const player = this.game.players[shownOwner];
      const x = this.offsetX + o.x * this.scale;
      const y = this.size - this.offsetY - o.y * this.scale;
      if (o.template.supplyBoxes > 0) {
        ctx.fillStyle = o.boxes > 0 ? '#ffd24a' : '#6b5a2a';
      } else if (!player) {
        ctx.fillStyle = '#9a9588';
      } else {
        ctx.fillStyle = `#${player.color.toString(16).padStart(6, '0')}`;
      }
      const s = o.template.isStructure ? 4 : 2.5;
      ctx.fillRect(x - s / 2, y - s / 2, s, s);
      if (o.owner === this.you && o.template.isStructure) {
        ctx.strokeStyle = 'rgba(255,255,255,0.6)';
        ctx.strokeRect(x - s / 2 - 0.5, y - s / 2 - 0.5, s + 1, s + 1);
      }
    }
    for (const [slot, beacon] of this.beacons) {
      ctx.strokeStyle = `#${(this.game.players[slot]?.color ?? 0xffffff).toString(16).padStart(6, '0')}`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(this.offsetX + beacon.x * this.scale, this.size - this.offsetY - beacon.y * this.scale, 6, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (view.length === 4) {
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      view.forEach((p, i) => {
        const x = this.offsetX + p.x * this.scale;
        const y = this.size - this.offsetY - p.y * this.scale;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.closePath();
      ctx.stroke();
    }
  }
}

/**
 * Lobby map preview: the radar's terrain with numbered start positions (Player_N_Start).
 */
export function renderMapPreview(map: GameMap, size: number): HTMLCanvasElement {
  const scale = size / Math.max(map.playableWidth, map.playableHeight);
  const offsetX = (size - map.playableWidth * scale) / 2;
  const offsetY = (size - map.playableHeight * scale) / 2;
  const canvas = renderTerrain(map, size, scale, offsetX, offsetY);
  const ctx = canvas.getContext('2d')!;
  ctx.font = `bold ${Math.round(size / 18)}px Arial, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const o of map.objects) {
    const n = /^Player_(\d+)_Start$/.exec(String(o.props.waypointName ?? ''))?.[1];
    if (!n) continue;
    const px = offsetX + o.x * scale;
    const py = size - offsetY - o.y * scale;
    const r = size / 26;
    ctx.fillStyle = 'rgba(0,0,0,0.65)';
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#e8c860';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#f4e3a6';
    ctx.fillText(n, px, py + 1);
  }
  return canvas;
}

function renderTerrain(map: GameMap, size: number, scale: number, offsetX: number, offsetY: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const wx = (px - offsetX) / scale;
      const wy = (size - offsetY - py) / scale;
      const i = Math.floor(wx / CELL) + map.border;
      const j = Math.floor(wy / CELL) + map.border;
      const k = (py * size + px) * 4;
      if (wx < 0 || wy < 0 || wx > map.playableWidth || wy > map.playableHeight || i >= map.width || j >= map.height) {
        img.data[k + 3] = 255;
        continue;
      }
      const h = map.heights[j * map.width + i]!;
      const cliff = map.cliffs[j * map.width + i]!;
      const shade = 70 + h * 0.55;
      img.data[k] = cliff ? shade * 0.75 : shade * 1.0;
      img.data[k + 1] = cliff ? shade * 0.7 : shade * 0.85;
      img.data[k + 2] = cliff ? shade * 0.65 : shade * 0.6;
      img.data[k + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}
