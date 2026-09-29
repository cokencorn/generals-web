/**
 * Generic parser for SAGE INI files into an ordered tree.
 *
 * The engine parses with per-type field tables; we don't have those in JS yet, so block
 * boundaries are inferred from known opener keys (see the two key sets below). Every block
 * ends with `End` (any case). Correctness is checked by End-balance across all files
 * (`check-ini.ts`).
 */

export interface IniEntry {
  key: string;
  /** Raw value text (after `=`, or after the key when there is no `=`), comments stripped. */
  value: string;
  /** Present when the line opened a block. */
  children?: IniEntry[];
  /** `file:line` for diagnostics. */
  source: string;
}

/** Keys written as `Key = ...` that nevertheless open a block. */
const BLOCK_KEYS_WITH_EQUALS = new Set(
  [
    'Behavior',
    'Draw',
    'Body',
    'ClientUpdate',
    'ClientBehavior',
    'ConditionState',
    'TransitionState',
    'AddModule',
    'ReplaceModule',
    'InheritableModule',
    'OverrideableByLikeKind',
    'ModelConditionState',
  ].map((k) => k.toLowerCase()),
);

/**
 * Keys with no `=` that open a nested block. Any other `=`-less line inside a block is a
 * single-line field (`AliasConditionState RIDER1`, `ExtraPublicBone Foo`, `Delay 0 800`).
 * Top-level `=`-less lines (`Object Foo`, `Weapon Bar`) always open a block.
 */
const NESTED_BLOCK_KEYS_WITHOUT_EQUALS = new Set(
  [
    // Object
    'DefaultConditionState', 'ConditionState', 'TransitionState', 'ArmorSet', 'WeaponSet', 'Prerequisites',
    'UnitSpecificSounds', 'UnitSpecificFX', 'Turret', 'AltTurret', 'InheritableModule', 'OverrideableByLikeKind',
    'AddModule', 'ReplaceModule',
    // FXList / ObjectCreationList
    'ParticleSystem', 'Sound', 'ViewShake', 'LightPulse', 'TerrainScorch', 'Tracer', 'FXListAtBonePos',
    'CreateDebris', 'CreateObject', 'DeliverPayload', 'ApplyRandomForce', 'FireWeapon', 'Attack',
    // Decals (special powers, AI updates)
    'DeliveryDecal', 'GridDecalTemplate', 'AttackAreaDecal', 'TargetingReticleDecal',
    // UI / misc data
    'ImagePart', 'SideSounds', 'Window', 'Mission', 'SideInfo', 'SkirmishBuildList', 'SkillSet1', 'SkillSet2',
    'SkillSet3', 'SkillSet4', 'SkillSet5', 'Structure',
  ].map((k) => k.toLowerCase()),
);
const NESTED_BLOCK_KEY_PATTERN = /(RadiusCursor|^GeneralPersona\d+)$/i;

/** Top-level statements that are one line, not a block (gamelodpresets.ini). */
const TOP_LEVEL_SINGLE_LINE_KEYS = new Set(['BenchProfile', 'LODPreset', 'ReallyLowMHz'].map((k) => k.toLowerCase()));

export class IniParseError extends Error {}

/** Strips `;` and `//` comments. */
function stripComment(line: string): string {
  let end = line.length;
  const semi = line.indexOf(';');
  if (semi >= 0) {
    end = semi;
  }
  const slashes = line.indexOf('//');
  if (slashes >= 0 && slashes < end) {
    end = slashes;
  }
  return line.slice(0, end).trim();
}

/** Parses one INI file's text into its top-level entries. */
export function parseIni(text: string, fileName: string): IniEntry[] {
  const root: IniEntry[] = [];
  const stack: IniEntry[][] = [root];
  const openers: IniEntry[] = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i] ?? '');
    if (line === '') {
      continue;
    }
    const source = `${fileName}:${i + 1}`;
    const current = stack[stack.length - 1]!;

    // INI::parse only looks at the first token: `End Upgrade_AmericaHallfireDrone` still ends.
    if (/^end(\s|$)/i.test(line)) {
      if (stack.length === 1) {
        throw new IniParseError(`${source}: End without an open block`);
      }
      stack.pop();
      openers.pop();
      continue;
    }

    const eq = line.indexOf('=');
    const key = (eq >= 0 ? line.slice(0, eq) : line.split(/\s+/, 1)[0]!).trim();
    const value = (eq >= 0 ? line.slice(eq + 1) : line.slice(key.length)).trim();
    const lowerKey = key.toLowerCase();
    // Every top-level line is a block header, with or without `=` (`StaticGameLOD = Low`).
    const opensBlock =
      (stack.length === 1 && !TOP_LEVEL_SINGLE_LINE_KEYS.has(lowerKey)) ||
      (eq >= 0
        ? BLOCK_KEYS_WITH_EQUALS.has(lowerKey)
        : NESTED_BLOCK_KEYS_WITHOUT_EQUALS.has(lowerKey) || NESTED_BLOCK_KEY_PATTERN.test(key));

    const entry: IniEntry = { key, value, source };
    current.push(entry);
    if (opensBlock) {
      entry.children = [];
      stack.push(entry.children);
      openers.push(entry);
    }
  }

  if (stack.length !== 1) {
    const unclosed = openers.map((o) => `${o.key} ${o.value} (${o.source})`).join(' > ');
    throw new IniParseError(`${fileName}: unclosed block(s): ${unclosed}`);
  }
  return root;
}

/** Returns the first child field value for `key` (case-insensitive). */
export function field(entry: IniEntry, key: string): string | undefined {
  const lower = key.toLowerCase();
  return entry.children?.find((c) => c.key.toLowerCase() === lower && !c.children)?.value;
}

/** Returns all child blocks with `key` (case-insensitive). */
export function blocks(entry: IniEntry, key: string): IniEntry[] {
  const lower = key.toLowerCase();
  return entry.children?.filter((c) => c.key.toLowerCase() === lower && c.children) ?? [];
}
