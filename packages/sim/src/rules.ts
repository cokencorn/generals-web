/**
 * Access to the compiled INI rules (`build/mvp-rules.json`): `{ Type: { Name: nodes } }`,
 * where a node is `[key, value]` for a field or `[key, value, children]` for a block.
 */

export type RuleNode = [string, string] | [string, string, RuleNode[]];
export type RulesJson = Record<string, Record<string, RuleNode[]>>;

/** A block of rule nodes with case-insensitive lookups. Later fields win (reskins append overrides). */
export class RuleBlock {
  readonly nodes: RuleNode[];

  constructor(nodes: RuleNode[]) {
    this.nodes = nodes;
  }

  /** Last value of a field. */
  get(key: string): string | undefined {
    const lower = key.toLowerCase();
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const n = this.nodes[i]!;
      if (n.length === 2 && n[0].toLowerCase() === lower) {
        return n[1];
      }
    }
    return undefined;
  }

  /** All values of a repeated field, in order. */
  all(key: string): string[] {
    const lower = key.toLowerCase();
    return this.nodes.filter((n) => n.length === 2 && n[0].toLowerCase() === lower).map((n) => n[1]);
  }

  num(key: string, fallback = 0): number {
    const v = this.get(key);
    return v === undefined ? fallback : parseNumber(v);
  }

  bool(key: string, fallback = false): boolean {
    const v = this.get(key);
    return v === undefined ? fallback : /^(yes|true|1)/i.test(v.trim());
  }

  /** Child blocks with this key, e.g. `blocks('Behavior')`. */
  blocks(key: string): Array<{ value: string; block: RuleBlock }> {
    const lower = key.toLowerCase();
    return this.nodes
      .filter((n): n is [string, string, RuleNode[]] => n.length === 3 && n[0].toLowerCase() === lower)
      .map((n) => ({ value: n[1], block: new RuleBlock(n[2]) }));
  }

  /** Module blocks of any of these classes, in declaration order, with their class. */
  modulesOfClasses(classes: string[]): Array<{ cls: string; block: RuleBlock }> {
    const wanted = new Set(classes.map((c) => c.toLowerCase()));
    return this.nodes
      .filter(
        (n): n is [string, string, RuleNode[]] =>
          n.length === 3 && /^(behavior|body|draw|clientupdate)$/i.test(n[0]) && wanted.has((n[1].split(/\s+/)[0] ?? '').toLowerCase()),
      )
      .map((n) => ({ cls: n[1].split(/\s+/)[0]!, block: new RuleBlock(n[2]) }));
  }

  /** Module blocks (`Behavior = <Class> <Tag>`) of a given class, case-insensitive. */
  modules(moduleClass: string): RuleBlock[] {
    const lower = moduleClass.toLowerCase();
    return this.nodes
      .filter(
        (n): n is [string, string, RuleNode[]] =>
          n.length === 3 && /^(behavior|body|draw|clientupdate)$/i.test(n[0]) && (n[1].split(/\s+/)[0] ?? '').toLowerCase() === lower,
      )
      .map((n) => new RuleBlock(n[2]));
  }
}

/** Parses `25%` → 0.25, `2.0` → 2, `X:44.0` → 44. */
export function parseNumber(value: string): number {
  const text = value.trim().replace(/^[A-Za-z]+:\s*/, '');
  const n = parseFloat(text);
  if (Number.isNaN(n)) {
    return 0;
  }
  return text.includes('%') ? n / 100 : n;
}

/** Parses `X: 44.0  Y: 0.0  Z:0.0` into a vector. */
export function parseCoord(value: string | undefined): { x: number; y: number; z: number } {
  const get = (axis: string): number => {
    const m = new RegExp(`${axis}:\\s*(-?[\\d.]+)`, 'i').exec(value ?? '');
    return m ? parseFloat(m[1]!) : 0;
  };
  return { x: get('X'), y: get('Y'), z: get('Z') };
}

export class Rules {
  private readonly json: RulesJson;

  constructor(json: RulesJson) {
    this.json = json;
  }

  get(type: string, name: string): RuleBlock | undefined {
    const nodes = this.json[type]?.[name];
    return nodes ? new RuleBlock(nodes) : undefined;
  }

  names(type: string): string[] {
    return Object.keys(this.json[type] ?? {});
  }
}
