import { fetchJson, initAssets, resolveAssetUrlSync } from './data.ts';

interface CameoIndex {
  width: number;
  height: number;
  /** Content hash of the sheet image, appended to its URL so a rebuilt sheet is never served from cache. */
  version?: string;
  images: Record<string, [number, number, number, number]>;
}

export type Rect = [number, number, number, number];

/** One side's ControlBarScheme (ControlBarScheme.ini). */
export interface BarScheme {
  values: Record<string, string>;
  parts: Array<{ x: number; y: number; w: number; h: number; image: string; layer: number }>;
}

/** The original control bar, baked by build-controlbar.ts (coordinates in 800×600 space). */
export interface ControlBarData extends CameoIndex {
  schemes: Record<string, BarScheme>;
  layout: Record<string, { rect: Rect; type: string; image?: string }>;
}

/** Display strings (generals.csf) and the sprite sheets baked by build-ui.ts / build-controlbar.ts. */
export class UiData {
  private readonly strings: Record<string, string>;
  private readonly cameos: CameoIndex;
  readonly bar: ControlBarData;

  private constructor(strings: Record<string, string>, cameos: CameoIndex, bar: ControlBarData) {
    this.strings = strings;
    this.cameos = cameos;
    this.bar = bar;
  }

  static async load(): Promise<UiData> {
    await initAssets();
    const [strings, cameos, bar] = await Promise.all([
      fetchJson<Record<string, string>>('/build/ui/strings.json'),
      fetchJson<CameoIndex>('/build/ui/cameos.json'),
      fetchJson<ControlBarData>('/build/ui/controlbar.json'),
    ]);
    return new UiData(strings, cameos, bar);
  }

  /** Raw CSF string (keeps line breaks), or undefined. */
  raw(label: string | undefined): string | undefined {
    return label ? this.strings[label.toUpperCase()]?.replace(/&/g, '') : undefined;
  }

  /** CSS stretching a sprite-sheet image into a w×h box. */
  private static sprite(url: string, sheet: CameoIndex, rect: Rect | undefined, w: number, h: number): string {
    if (!rect) {
      return '';
    }
    const [x, y, iw, ih] = rect;
    const sx = w / iw;
    const sy = h / ih;
    return `background-image:url(${url});background-position:${-x * sx}px ${-y * sy}px;background-size:${sheet.width * sx}px ${sheet.height * sy}px;background-repeat:no-repeat;`;
  }

  /** A cameo/portrait stretched into a w×h box. */
  cameoBox(image: string | undefined, w: number, h: number): string {
    return (image && UiData.sprite(UiData.sheetUrl('/build/ui/cameos.png', this.cameos), this.cameos, this.cameos.images[image], w, h)) || 'background: #0b0d14;';
  }

  /** URL of the control-bar sheet (versioned, see sheetUrl). */
  get barUrl(): string {
    return UiData.sheetUrl('/build/ui/controlbar.png', this.bar);
  }

  /** A sheet image URL; same-origin sheets get `?v=<hash>` (CDN manifest URLs are already content-hashed). */
  private static sheetUrl(path: string, sheet: CameoIndex): string {
    const url = resolveAssetUrlSync(path);
    return url.endsWith(path) && sheet.version ? `${url}?v=${sheet.version}` : url;
  }

  /** A sub-rectangle [sx, sy, sw, sh] of a control-bar image, stretched into a w×h box. */
  barImagePart(image: string | undefined, sub: Rect, w: number, h: number): string {
    const rect = image ? this.bar.images[image] : undefined;
    if (!rect) return '';
    const [sx, sy, sw, sh] = sub;
    return UiData.sprite(this.barUrl, this.bar, [rect[0] + sx, rect[1] + sy, sw, sh], w, h);
  }

  /** A control-bar image (skin parts, buttons) stretched into a w×h box; natural size when omitted. */
  barImage(image: string | undefined, w?: number, h?: number): string {
    const rect = image ? this.bar.images[image] : undefined;
    return rect ? UiData.sprite(this.barUrl, this.bar, rect, w ?? rect[2], h ?? rect[3]) : '';
  }

  /** Resolves `OBJECT:Crusader` style labels; strips the `&` hotkey marker. */
  text(label: string | undefined, fallback = ''): string {
    if (!label) {
      return fallback;
    }
    return (this.strings[label.toUpperCase()] ?? fallback ?? label).replace(/&/g, '');
  }

  /** Hotkey letter marked with `&` in a label, lowercase. */
  hotkey(label: string | undefined): string | undefined {
    const raw = label ? this.strings[label.toUpperCase()] : undefined;
    const m = raw ? /&(\w)/.exec(raw) : null;
    return m?.[1]?.toLowerCase();
  }

  hasCameo(image: string | undefined): boolean {
    return image !== undefined && image in this.cameos.images;
  }
}
