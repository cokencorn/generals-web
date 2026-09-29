import type { RuleBlock } from '@gw/sim/rules.ts';

/** Presentation info extracted from an object's INI `Draw` modules. */
export interface DrawInfo {
  model: string | undefined;
  /** Rubble/destroyed model, if the draw defines one. */
  rubbleModel: string | undefined;
  idleAnimation: string | undefined;
  moveAnimation: string | undefined;
  attackAnimation: string | undefined;
  constructAnimation: string | undefined;
  /** Model draws with the TURRET bone animated by the sim's turret angle. */
  turretBone: string | undefined;
  /** W3DTreeDraw etc. that only need a static model. */
  isTree: boolean;
}

const firstToken = (v: string | undefined): string | undefined => {
  const t = v?.trim().split(/\s+/)[0];
  return t && !/^none$/i.test(t) ? t : undefined;
};

/** Reads model and animation names from W3D*Draw modules, preferring the first that has a model. */
export function drawInfoOf(block: RuleBlock): DrawInfo {
  const info: DrawInfo = {
    model: undefined,
    rubbleModel: undefined,
    idleAnimation: undefined,
    moveAnimation: undefined,
    attackAnimation: undefined,
    constructAnimation: undefined,
    turretBone: undefined,
    isTree: false,
  };
  for (const draw of block.blocks('Draw')) {
    const drawClass = draw.value.split(/\s+/)[0] ?? '';
    if (/W3DTreeDraw/i.test(drawClass)) {
      info.model ??= firstToken(draw.block.get('ModelName'));
      info.isTree = true;
      continue;
    }
    if (!/^W3D/i.test(drawClass)) {
      continue;
    }
    const defaults = draw.block.blocks('DefaultConditionState')[0]?.block;
    const states = draw.block.blocks('ConditionState');
    const model =
      firstToken(defaults?.get('Model')) ??
      firstToken(states.find((s) => /^(none)?$/i.test(s.value.trim()))?.block.get('Model')) ??
      firstToken(states[0]?.block.get('Model'));
    if (!model || info.model) {
      continue;
    }
    info.model = model;
    info.idleAnimation = firstToken(defaults?.get('Animation') ?? defaults?.get('IdleAnimation'));
    info.turretBone = firstToken(defaults?.get('Turret'));
    const pick = (re: RegExp): string | undefined => {
      const state = states.find((s) => re.test(s.value) && firstToken(s.block.get('Animation')));
      return firstToken(state?.block.get('Animation'));
    };
    info.moveAnimation = pick(/^\s*MOVING\s*$/i) ?? pick(/\bMOVING\b/i);
    info.attackAnimation = pick(/\bFIRING_A\b/i);
    info.constructAnimation = pick(/\bACTIVELY_CONSTRUCTING\b/i);
    info.rubbleModel = firstToken(states.find((s) => /\bRUBBLE\b/i.test(s.value))?.block.get('Model'));
    info.idleAnimation ??= pick(/^\s*$/);
  }
  return info;
}
