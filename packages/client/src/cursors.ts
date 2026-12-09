import { fetchJson, resolveAssetUrlSync } from './data.ts';

interface CursorData {
  w: number;
  h: number;
  hotX: number;
  hotY: number;
  frames: Array<[number, number]>;
  seq: number[];
  rates: number[];
}

interface CursorsJson {
  /** Mouse.ini MouseCursor entries: name → cursor file, direction count (Scroll). */
  table: Record<string, { texture: string; directions: number }>;
  cursors: Record<string, CursorData>;
}

/**
 * The original animated cursors (converted from Data/Cursors/*.ani), shown through CSS so the
 * pointer keeps the OS's latency; frames advance at the .ani's own rates.
 */
export class Cursors {
  private readonly data: CursorsJson;
  private readonly frames = new Map<string, string[]>();
  private current = '';
  private step = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  private constructor(data: CursorsJson, sheet: HTMLImageElement) {
    this.data = data;
    const canvas = document.createElement('canvas');
    const g = canvas.getContext('2d')!;
    for (const [name, c] of Object.entries(data.cursors)) {
      canvas.width = c.w;
      canvas.height = c.h;
      this.frames.set(
        name,
        c.frames.map(([x, y]) => {
          g.clearRect(0, 0, c.w, c.h);
          g.drawImage(sheet, x, y, c.w, c.h, 0, 0, c.w, c.h);
          return canvas.toDataURL('image/png');
        }),
      );
    }
  }

  static async load(): Promise<Cursors | undefined> {
    try {
      const [data, sheet] = await Promise.all([
        fetchJson<CursorsJson>('/build/ui/cursors.json'),
        new Promise<HTMLImageElement>((resolve, reject) => {
          const img = new Image();
          // The sheet is read back with toDataURL, which throws on a tainted canvas when assets are cross-origin.
          img.crossOrigin = 'anonymous';
          img.onload = () => resolve(img);
          img.onerror = reject;
          img.src = resolveAssetUrlSync('/build/ui/cursors.png');
        }),
      ]);
      return new Cursors(data, sheet);
    } catch {
      return undefined;
    }
  }

  /**
   * Shows a Mouse.ini cursor ("Move", "AttackObj", ...). `direction` (0..7) picks one of the
   * eight SCCScroll files.
   */
  set(name: string, direction = 0): void {
    const entry = this.data.table[name] ?? this.data.table.Arrow;
    if (!entry) return;
    const file = entry.directions > 1 ? `${entry.texture}${direction % entry.directions}` : entry.texture;
    if (file === this.current) return;
    this.current = file;
    this.step = 0;
    this.show();
  }

  private show(): void {
    clearTimeout(this.timer);
    const c = this.data.cursors[this.current];
    const urls = this.frames.get(this.current);
    if (!c || !urls?.length) {
      document.documentElement.style.setProperty('--gw-cursor', 'auto');
      return;
    }
    const frame = c.seq[this.step % c.seq.length] ?? 0;
    document.documentElement.style.setProperty('--gw-cursor', `url(${urls[frame] ?? urls[0]}) ${c.hotX} ${c.hotY}, auto`);
    if (c.seq.length > 1) {
      const delay = c.rates[this.step % c.rates.length] ?? 100;
      this.step++;
      this.timer = setTimeout(() => this.show(), delay);
    }
  }
}
