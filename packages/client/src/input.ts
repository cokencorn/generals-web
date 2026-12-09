import * as THREE from 'three';
import { raycastBridges } from './bridges.ts';
import { isTextEntry } from './keyboard.ts';
import type { Command, GuardMode } from '@gw/protocol/index.ts';
import type { Game, GameObject } from '@gw/sim/game.ts';
import type { ThingTemplate } from '@gw/sim/templates.ts';
import type { Terrain } from './terrain.ts';
import type { WorldView } from './world-view.ts';
import type { W3DAssetManager } from './w3d/index.ts';

export interface Placement {
  power?: string;
  dozer: number;
  template: ThingTemplate;
  angle: number;
  /** Held-down placement point (world) and where the press happened (screen). */
  anchor: { x: number; y: number; sx: number; sy: number } | undefined;
  valid: boolean;
  x: number;
  y: number;
}

/**
 * Mouse/keyboard control: click and box selection, context right-click orders,
 * attack-move (A + click), stop (S), building placement ghost, control groups (Ctrl+1..9).
 */
export class InputController {
  readonly selection = new Set<number>();
  placement: Placement | undefined;
  attackMoveArmed = false;
  beaconArmed = false;
  readonly beacons = new Map<number, { x: number; y: number }>();
  onBeacon: (x: number, y: number, remove: boolean) => void = () => {};
  guardTargeting: { ids: number[]; mode: GuardMode; radius: number } | undefined;
  /** Building waiting for a rally-point click (Set Rally Point button). */
  rallyArmed: number | undefined;
  /** Armed special power waiting for a target click. */
  powerTargeting: { source: number; power: string; targeting: 'position' | 'object'; radius: number; cursor?: string; invalidCursor?: string; radiusCursorType?: string } | undefined;
  /** Armed object-targeted unit command (Terrorist car bomb). */
  commandTargeting:
    | { t: 'combatDrop'; ids: number[]; cursor?: string; invalidCursor?: string }
    | { t: 'carBomb' | 'infiltrate'; ids: number[]; cursor?: string; invalidCursor?: string }
    | { t: 'fireWeapon'; ids: number[]; slot: number; targeting: 'position' | 'object'; cursor?: string; invalidCursor?: string }
    | undefined;
  /** Whether the pointer is over the 3D view (not the HUD). */
  overView = false;
  /** Latest pointer position in client pixels. */
  mouseX = 0;
  mouseY = 0;
  /** Ground point under the cursor (for the power radius cursor). */
  cursorGround: THREE.Vector3 | undefined;
  dragRect: { x0: number; y0: number; x1: number; y1: number } | undefined;
  hoverId: number | undefined;
  private readonly groups = new Map<string, number[]>();
  private forceFireHeld = false;
  private readonly raycaster = new THREE.Raycaster();
  onChange: () => void = () => {};
  onCommand: (cmd: Command) => void = () => {};
  /** Orders feedback (move marker). */
  onOrderMarker: (x: number, y: number, attack: boolean) => void = () => {};
  private readonly game: Game;
  private readonly you: number;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly terrain: Terrain;
  private readonly world: WorldView;
  private readonly assets: W3DAssetManager;
  private readonly element: HTMLElement;

  constructor(
    element: HTMLElement,
    game: Game,
    you: number,
    camera: THREE.PerspectiveCamera,
    terrain: Terrain,
    world: WorldView,
    assets: W3DAssetManager,
  ) {
    this.element = element;
    this.game = game;
    this.you = you;
    this.camera = camera;
    this.terrain = terrain;
    this.world = world;
    this.assets = assets;
    element.addEventListener('contextmenu', (e) => e.preventDefault());
    element.addEventListener('mousedown', (e) => this.onMouseDown(e));
    window.addEventListener('mousemove', (e) => this.onMouseMove(e));
    window.addEventListener('mouseup', (e) => this.onMouseUp(e));
    window.addEventListener('keydown', (e) => this.onKey(e));
    window.addEventListener('keyup', (e) => { this.forceFireHeld = e.ctrlKey; });
    window.addEventListener('blur', () => { this.forceFireHeld = false; });
  }

  selected(): GameObject[] {
    // TheGameLogic->deselectObject: things that became unselectable (sold, hijacked) drop out.
    for (const id of this.selection) {
      const o = this.game.get(id);
      if (!o || !this.canSelect(o)) this.selection.delete(id);
    }
    if (this.hoverId !== undefined && !this.world.isShown(this.hoverId)) this.hoverId = undefined;
    return [...this.selection].map((id) => this.game.get(id)).filter((o): o is GameObject => o !== undefined);
  }

  private canSelect(o: GameObject): boolean {
    return !o.dead && !o.masked && !o.unselectable && o.template.kindOf.has('SELECTABLE') && !o.template.kindOf.has('NO_SELECT') && this.world.isShown(o.id);
  }

  private mouseNdc(e: MouseEvent): THREE.Vector2 {
    const rect = this.element.getBoundingClientRect();
    return new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
  }

  groundAt(e: MouseEvent): THREE.Vector3 | null {
    this.raycaster.setFromCamera(this.mouseNdc(e), this.camera);
    const ground = this.terrain.raycast(this.raycaster.ray);
    // A bridge deck in front of the ground wins.
    const deck = this.game.map.bridges.length ? raycastBridges(this.game.map, this.raycaster.ray) : null;
    if (deck && (!ground || deck.distanceToSquared(this.raycaster.ray.origin) < ground.distanceToSquared(this.raycaster.ray.origin))) return deck;
    return ground;
  }

  /** Screen-space pick: closest object whose projected footprint covers the cursor. */
  pick(e: MouseEvent): GameObject | undefined {
    const rect = this.element.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    let best: GameObject | undefined;
    let bestScore = Infinity;
    const p = new THREE.Vector3();
    const edge = new THREE.Vector3();
    for (const o of this.game.objects) {
      const pos = this.world.positionOf(o.id);
      // Masked (rebuilding hole) and UNSELECTABLE (its worker) objects can't be picked.
      if (!pos || !this.world.isShown(o.id) || o.masked || o.unselectable || o.template.kindOf.has('CLICK_THROUGH')) {
        continue;
      }
      const radius = Math.max(8, this.game.radiusOf(o));
      p.set(pos.x, pos.y, pos.z + Math.min(o.template.geometry.height, 30) * 0.5).project(this.camera);
      if (p.z > 1) {
        continue;
      }
      edge.set(pos.x + radius, pos.y, pos.z).project(this.camera);
      const sx = ((p.x + 1) / 2) * rect.width;
      const sy = ((1 - p.y) / 2) * rect.height;
      const sr = Math.max(10, Math.abs(((edge.x + 1) / 2) * rect.width - sx) * 1.1);
      const d = Math.hypot(sx - mx, sy - my);
      if (d > sr) {
        continue;
      }
      // Prefer units over structures, then closeness.
      const score = d / sr + (o.template.isStructure ? 0.5 : 0);
      if (score < bestScore) {
        bestScore = score;
        best = o;
      }
    }
    return best;
  }

  private onMouseDown(e: MouseEvent): void {
    this.forceFireHeld = e.ctrlKey;
    if (this.beaconArmed && e.button === 0) {
      const ground = this.groundAt(e);
      if (ground) this.onBeacon(ground.x, ground.y, false);
      this.cancelModes();
      return;
    }
    if (e.altKey && (e.button === 0 || e.button === 2)) {
      const p = this.groundAt(e);
      if (p) this.radarOrder(p.x, p.y, true);
      e.preventDefault();
      return;
    }
    if (e.button === 1) {
      return;
    }
    if (e.button === 0) {
      if (this.placement) {
        // setPlacementStart: anchor here; the release places it (dragging turns it).
        if (this.placement.x || this.placement.y) this.placement.anchor = { x: this.placement.x, y: this.placement.y, sx: e.clientX, sy: e.clientY };
        return;
      }
      if (this.attackMoveArmed) {
        this.issueAttackMove(e);
        return;
      }
      if (this.guardTargeting) {
        const ground = this.groundAt(e);
        if (ground) {
          const { ids, mode } = this.guardTargeting;
          this.onCommand({ t: 'guard', ids, mode, x: ground.x, y: ground.y });
          this.onOrderMarker(ground.x, ground.y, false);
          this.cancelModes();
        }
        return;
      }
      if (this.rallyArmed !== undefined) {
        const ground = this.groundAt(e);
        if (ground) {
          this.onCommand({ t: 'rally', id: this.rallyArmed, x: ground.x, y: ground.y });
          this.onOrderMarker(ground.x, ground.y, false);
        }
        this.cancelModes();
        return;
      }
      if (this.powerTargeting) {
        this.issuePower(e);
        return;
      }
      if (this.commandTargeting?.t === 'combatDrop') {
        const armed = this.commandTargeting;
        const target = this.pick(e);
        const ground = this.groundAt(e);
        const building = target?.template.isStructure ? target : undefined;
        const ids = armed.ids.filter((id) => { const c = this.game.get(id); return c && this.game.canCombatDrop(c, building); });
        if (ground && ids.length) {
          this.onCommand({ t: 'combatDrop', ids, x: ground.x, y: ground.y, target: building?.id });
          this.onOrderMarker(ground.x, ground.y, false);
        }
        this.cancelModes();
        return;
      }
      if (this.commandTargeting?.t === 'fireWeapon') {
        const armed = this.commandTargeting;
        const target = this.pick(e);
        const ground = this.groundAt(e);
        if (armed.targeting === 'object' && target) {
          this.onCommand({ t: 'fireWeapon', ids: armed.ids, slot: armed.slot, target: target.id });
          this.onOrderMarker(target.x, target.y, true);
        } else if (armed.targeting === 'position' && ground) {
          this.onCommand({ t: 'fireWeapon', ids: armed.ids, slot: armed.slot, x: ground.x, y: ground.y });
          this.onOrderMarker(ground.x, ground.y, true);
        }
        this.cancelModes();
        return;
      }
      if (this.commandTargeting) {
        const armed = this.commandTargeting;
        const target = this.pick(e);
        const units = armed.ids.map((id) => this.game.get(id)).filter((o): o is GameObject => o !== undefined);
        const valid = (o: GameObject, t: GameObject): boolean => (armed.t === 'carBomb' ? this.game.canCarBomb(o, t) : this.game.canInfiltrate(o, t));
        if (target && units.some((o) => valid(o, target))) {
          this.onCommand({ t: armed.t, ids: armed.ids, target: target.id });
          this.onOrderMarker(target.x, target.y, false);
        }
        this.cancelModes();
        return;
      }
      if (e.ctrlKey) {
        this.issueForceFire(e);
        return;
      }
      const rect = this.element.getBoundingClientRect();
      this.dragRect = { x0: e.clientX - rect.left, y0: e.clientY - rect.top, x1: e.clientX - rect.left, y1: e.clientY - rect.top };
    } else if (e.button === 2) {
      if (this.beaconArmed || this.placement || this.attackMoveArmed || this.guardTargeting || this.powerTargeting || this.commandTargeting || this.rallyArmed !== undefined) {
        this.cancelModes();
        return;
      }
      if (e.ctrlKey) this.issueForceFire(e);
      else this.contextOrder(e);
    }
  }

  private onMouseMove(e: MouseEvent): void {
    this.forceFireHeld = e.ctrlKey;
    this.overView = e.target === this.element;
    this.mouseX = e.clientX;
    this.mouseY = e.clientY;
    const rect = this.element.getBoundingClientRect();
    if (this.dragRect) {
      this.dragRect.x1 = e.clientX - rect.left;
      this.dragRect.y1 = e.clientY - rect.top;
    }
    if (this.powerTargeting || this.guardTargeting) {
      this.cursorGround = e.target === this.element ? this.groundAt(e) ?? undefined : undefined;
    }
    if (this.placement) {
      this.updateGhost(e);
    } else {
      // Only the 3D view hovers objects; over the HUD nothing is moused over.
      this.hoverId = e.target === this.element ? this.pick(e)?.id : undefined;
    }
  }

  private onMouseUp(e: MouseEvent): void {
    if (e.button === 0 && this.placement?.anchor) {
      this.confirmPlacement(e.shiftKey);
      return;
    }
    if (e.button !== 0 || !this.dragRect) {
      return;
    }
    const r = this.dragRect;
    this.dragRect = undefined;
    const dragged = Math.abs(r.x1 - r.x0) > 6 || Math.abs(r.y1 - r.y0) > 6;
    if (!e.shiftKey) {
      this.selection.clear();
    }
    if (dragged) {
      this.boxSelect(r);
    } else {
      const hit = this.pick(e);
      if (hit && this.canSelect(hit)) {
        if (e.shiftKey && this.selection.has(hit.id)) {
          this.selection.delete(hit.id);
        } else if (hit.owner === this.you || this.selection.size === 0) {
          this.selection.add(hit.id);
        }
        if (e.detail >= 2 && hit.owner === this.you) {
          this.selectSameTypeOnScreen(hit.template.name);
        }
      }
    }
    this.joinMobs();
    this.onChange();
  }

  /**
   * SpawnBehavior::computeAggregateStates: with any member of an AggregateHealth mob selected,
   * the whole mob and its nexus are selected ("one big happy mob").
   */
  private joinMobs(): void {
    for (const id of [...this.selection]) {
      const o = this.game.get(id);
      const nexus = o?.mob && o.spawner ? this.game.get(o.spawner) : undefined;
      if (!nexus?.template.spawn?.aggregateHealth || nexus.owner !== this.you) continue;
      this.selection.add(nexus.id);
      for (const m of nexus.spawnIds) this.selection.add(m);
    }
  }

  private boxSelect(r: { x0: number; y0: number; x1: number; y1: number }): void {
    const rect = this.element.getBoundingClientRect();
    const [x0, x1] = [Math.min(r.x0, r.x1), Math.max(r.x0, r.x1)];
    const [y0, y1] = [Math.min(r.y0, r.y1), Math.max(r.y0, r.y1)];
    const inBox = this.game.objects.filter((o) => {
      if (o.owner !== this.you || !this.canSelect(o) || o.template.kindOf.has('CLICK_THROUGH')) {
        return false;
      }
      const pos = this.world.positionOf(o.id);
      if (!pos || !this.world.isShown(o.id)) {
        return false;
      }
      const p = pos.clone().project(this.camera);
      const sx = ((p.x + 1) / 2) * rect.width;
      const sy = ((1 - p.y) / 2) * rect.height;
      return p.z < 1 && sx >= x0 && sx <= x1 && sy >= y0 && sy <= y1;
    });
    const units = inBox.filter((o) => o.template.isUnit);
    for (const o of units.length ? units : inBox) {
      this.selection.add(o.id);
    }
  }

  private selectSameTypeOnScreen(name: string): void {
    const rect = this.element.getBoundingClientRect();
    this.boxSelect({ x0: 0, y0: 0, x1: rect.width, y1: rect.height });
    for (const id of [...this.selection]) {
      if (this.game.get(id)?.template.name !== name) {
        this.selection.delete(id);
      }
    }
  }

  /** Right-click: attack enemies, gather supplies, resume construction, set rally, or move. */
  private contextOrder(e: MouseEvent): void {
    const mine = this.selected().filter((o) => o.owner === this.you);
    if (mine.length === 0) {
      return;
    }
    const target = this.pick(e);
    const units = mine.filter((o) => o.template.locomotor);
    const ids = units.map((o) => o.id);
    if (target && mine.some((o) => this.game.appearsEnemy(o, target))) {
      const attackers = mine.filter((o) => (o.template.locomotor || o.template.kindOf.has('SPAWNS_ARE_THE_WEAPONS')) && this.game.commandedBy(o).some((u) => this.game.weaponFor(u, target)));
      if (attackers.length) {
        this.onCommand({ t: 'attack', ids: attackers.map((o) => o.id), target: target.id });
        this.onOrderMarker(target.x, target.y, true);
        return;
      }
    }
    if (target && mine.some((o) => this.game.appearsEnemy(o, target))) {
      // Hijacker / Saboteur: the context action on an enemy vehicle or building.
      const infiltrators = units.filter((o) => this.game.canInfiltrate(o, target));
      if (infiltrators.length) {
        this.onCommand({ t: 'infiltrate', ids: infiltrators.map((o) => o.id), target: target.id });
        this.onOrderMarker(target.x, target.y, true);
        return;
      }
    }
    // Pilots board their own vehicles to hand over their rank (not only containers).
    if (target && (target.template.container || units.some((o) => (this.game.canCrewVehicle(o, target) || this.game.canPilotBoard(o, target))))) {
      const boarders = units.filter((o) => this.game.canEnter(o, target));
      if (boarders.length) {
        this.onCommand({ t: 'enter', ids: boarders.map((o) => o.id), target: target.id });
        this.onOrderMarker(target.x, target.y, false);
        return;
      }
    }
    if (target && target.template.repairDock) {
      const dockers = units.filter((o) => this.game.canGetRepairedAt(o, target));
      if (dockers.length) {
        this.onCommand({ t: 'enter', ids: dockers.map((o) => o.id), target: target.id });
        this.onOrderMarker(target.x, target.y, false);
        return;
      }
    }
    if (target) {
      const repairers = units.filter((o) => this.game.canRepair(o, target));
      if (repairers.length) {
        this.onCommand({ t: 'repair', ids: repairers.map((o) => o.id), target: target.id });
        return;
      }
    }
    if (target && target.template.supplyBoxes > 0) {
      const gatherers = units.filter((o) => o.template.gatherer);
      if (gatherers.length) {
        this.onCommand({ t: 'gather', ids: gatherers.map((o) => o.id), target: target.id });
        return;
      }
    }
    if (target && target.owner === this.you && target.built < 1) {
      const dozers = units.filter((o) => o.template.isDozer);
      if (dozers.length) {
        this.onCommand({ t: 'construct', ids: dozers.map((o) => o.id), target: target.id });
        return;
      }
    }
    const ground = this.groundAt(e);
    if (!ground) {
      return;
    }
    if (ids.length) {
      this.onCommand({ t: 'move', ids, x: ground.x, y: ground.y });
      this.onOrderMarker(ground.x, ground.y, false);
    } else {
      for (const b of mine.filter((o) => o.template.canProduce)) {
        this.onCommand({ t: 'rally', id: b.id, x: ground.x, y: ground.y });
      }
      this.onOrderMarker(ground.x, ground.y, false);
    }
  }

  /** Radar orders and original Alt-click waypoint placement share world-coordinate commands. */
  radarOrder(x: number, y: number, waypoint = false): void {
    const mine = this.selected().filter((o) => o.owner === this.you);
    const ids = mine.filter((o) => o.template.locomotor).map((o) => o.id);
    if (this.beaconArmed) {
      this.onBeacon(x, y, false);
      this.cancelModes();
    } else if (this.guardTargeting) {
      this.onCommand({ t: 'guard', ids: this.guardTargeting.ids, x, y, mode: this.guardTargeting.mode });
      this.cancelModes();
    } else if (ids.length) {
      this.onCommand(waypoint ? { t: 'waypoint', ids, x, y } : { t: 'move', ids, x, y, attackMove: this.attackMoveArmed });
      this.attackMoveArmed = false;
    } else {
      for (const b of mine.filter((o) => o.template.canProduce)) this.onCommand({ t: 'rally', id: b.id, x, y });
    }
    this.onOrderMarker(x, y, false);
    this.onChange();
  }

  private issueAttackMove(e: MouseEvent): void {
    const ground = this.groundAt(e);
    const ids = this.selected().filter((o) => o.owner === this.you && o.template.locomotor).map((o) => o.id);
    if (ground && ids.length) {
      this.onCommand({ t: 'move', ids, x: ground.x, y: ground.y, attackMove: true });
      this.onOrderMarker(ground.x, ground.y, false);
    }
    this.attackMoveArmed = false;
    this.onChange();
  }

  /** CommandXlat force-attack: Ctrl-click can target the ground, allies, or neutral objects. */
  private issueForceFire(e: MouseEvent): void {
    const target = this.pick(e);
    const ground = this.groundAt(e);
    if (!target && !ground) return;
    const selected = this.selected().filter((o) => o.owner === this.you);
    const units = new Set(selected.flatMap((o) => this.game.commandedBy(o)));
    const slots = new Map<number, number[]>();
    for (const o of units) {
      const slot = this.game.forceFireSlot(o, target);
      if (slot !== undefined) slots.set(slot, [...(slots.get(slot) ?? []), o.id]);
    }
    for (const [slot, ids] of slots) {
      this.onCommand(target
        ? { t: 'fireWeapon', ids, slot, target: target.id }
        : { t: 'fireWeapon', ids, slot, x: ground!.x, y: ground!.y });
    }
    if (slots.size) this.onOrderMarker(target?.x ?? ground!.x, target?.y ?? ground!.y, true);
  }

  private onKey(e: KeyboardEvent): void {
    this.forceFireHeld = e.ctrlKey;
    if (isTextEntry(e.target)) {
      return;
    }
    const key = e.key.toLowerCase();
    if (key === 'f' && e.ctrlKey) {
      const ids = this.selected().filter((o) => o.owner === this.you).map((o) => o.id);
      if (ids.length && !e.repeat) this.onCommand({ t: 'formation', ids });
      e.preventDefault();
    } else if (key === 'b' && e.ctrlKey) {
      this.armBeacon();
      e.preventDefault();
    } else if (key === 'delete' && this.beacons.has(this.you)) {
      this.onBeacon(0, 0, true);
      e.preventDefault();
    } else if (key === 'escape') {
      this.cancelModes();
    } else if (/^[1-9]$/.test(key) && (e.ctrlKey || e.metaKey)) {
      this.groups.set(key, [...this.selection]);
      e.preventDefault();
    } else if (/^[1-9]$/.test(key)) {
      const group = this.groups.get(key);
      if (group) {
        this.selection.clear();
        for (const id of group) {
          if (this.game.get(id)) {
            this.selection.add(id);
          }
        }
        this.joinMobs();
        this.onChange();
      }
    }
  }

  /** Called by the HUD for the Stop / Attack-move buttons. */
  stop(): void {
    this.cancelModes();
    const ids = this.selected().filter((o) => o.owner === this.you).map((o) => o.id);
    if (ids.length) {
      this.onCommand({ t: 'stop', ids });
    }
  }

  armAttackMove(): void {
    this.cancelModes();
    this.attackMoveArmed = true;
    this.onChange();
  }

  armGuard(mode: GuardMode): void {
    const units = this.selected().filter((o) => o.owner === this.you && this.game.canGuard(o, mode));
    this.cancelModes();
    if (units.length) {
      this.guardTargeting = { ids: units.map((o) => o.id), mode, radius: Math.max(...units.map((o) => this.game.guardRange(o))) };
    }
    this.onChange();
  }

  /** Arms a special power; the next left click picks its target. */
  armPower(source: number, power: string, targeting: 'position' | 'object', radius: number, cursor?: string, invalidCursor?: string, radiusCursorType?: string): void {
    this.cancelModes();
    this.powerTargeting = { source, power, targeting, radius, cursor, invalidCursor, radiusCursorType };
    this.onChange();
  }

  private issuePower(e: MouseEvent): void {
    const armed = this.powerTargeting!;
    const ground = this.groundAt(e);
    const target = armed.targeting === 'object' ? this.pick(e) : undefined;
    if (armed.targeting === 'object' && !target) {
      return;
    }
    const x = target?.x ?? ground?.x;
    const y = target?.y ?? ground?.y;
    if (x === undefined || y === undefined) {
      return;
    }
    this.onCommand({ t: 'power', id: armed.source, power: armed.power, x, y, target: target?.id ?? 0 });
    this.onOrderMarker(x, y, true);
    this.cancelModes();
  }

  /** Arms the Set Rally Point button: the next left click places the building's rally point. */
  armRally(building: number): void {
    this.cancelModes();
    this.rallyArmed = building;
    this.onChange();
  }

  /** Idle-worker button: cycles through idle dozers/workers; returns the one selected. */
  selectNextIdleWorker(): GameObject | undefined {
    const idle = this.game.objects.filter((o) => o.owner === this.you && !o.dead && o.containedIn === 0 && o.template.isDozer && o.order.kind === 'idle' && o.template.isUnit);
    if (!idle.length) {
      return undefined;
    }
    const current = idle.findIndex((o) => this.selection.has(o.id));
    const next = idle[(current + 1) % idle.length]!;
    this.selection.clear();
    this.selection.add(next.id);
    this.onChange();
    return next;
  }

  /**
   * The Mouse.ini cursor for what a click would do right now (CommandXlat's evaluation):
   * pending modes first, then the context order for the selection over the hovered object.
   */
  cursorName(): string {
    // InGameUI::placeBuildAvailable: MOUSEMODE_BUILD_PLACE shows Mouse::CROSS (the "Target" cursor).
    if (this.placement || this.beaconArmed) return 'Target';
    const hover = this.hoverId !== undefined ? this.game.get(this.hoverId) : undefined;
    if (this.powerTargeting) {
      const armed = this.powerTargeting;
      const valid = armed.targeting === 'position' || hover !== undefined;
      return (valid ? armed.cursor : armed.invalidCursor) ?? (valid ? 'Target' : 'GenericInvalid');
    }
    if (this.rallyArmed !== undefined) return 'SetRallyPoint';
    if (this.guardTargeting) return 'Target';
    if (this.commandTargeting?.t === 'combatDrop') {
      const armed = this.commandTargeting;
      const valid = armed.ids.some((id) => { const c = this.game.get(id); return c && this.game.canCombatDrop(c, hover?.template.isStructure ? hover : undefined); });
      return (valid ? armed.cursor : armed.invalidCursor) ?? (valid ? 'EnterAggressive' : 'GenericInvalid');
    }
    if (this.commandTargeting?.t === 'fireWeapon') {
      const armed = this.commandTargeting;
      const valid = armed.targeting === 'position' || hover !== undefined;
      return (valid ? armed.cursor : armed.invalidCursor) ?? (valid ? 'AttackObj' : 'GenericInvalid');
    }
    if (this.commandTargeting) {
      const armed = this.commandTargeting;
      const valid = hover !== undefined && armed.ids.some((id) => {
        const o = this.game.get(id);
        return o !== undefined && (armed.t === 'carBomb' ? this.game.canCarBomb(o, hover) : this.game.canInfiltrate(o, hover));
      });
      return (valid ? armed.cursor : armed.invalidCursor) ?? (valid ? 'EnterFriendly' : 'GenericInvalid');
    }
    if (this.attackMoveArmed) return 'AttackMove';
    const mine = this.selected().filter((o) => o.owner === this.you);
    if (this.forceFireHeld && mine.length) {
      return mine.some((o) => this.game.commandedBy(o).some((u) => this.game.forceFireSlot(u, hover) !== undefined)) ? (hover ? 'ForceAttackObj' : 'ForceAttackGround') : 'GenericInvalid';
    }
    const units = mine.filter((o) => o.template.locomotor);
    if (hover) {
      if (units.some((o) => this.game.appearsEnemy(o, hover) && this.game.canInfiltrate(o, hover))) return 'EnterAggressive';
      if (mine.some((o) => this.game.appearsEnemy(o, hover))) {
        const armed = mine.filter((o) => o.template.locomotor || o.template.kindOf.has('SPAWNS_ARE_THE_WEAPONS'));
        return armed.some((o) => this.game.commandedBy(o).some((u) => this.game.weaponFor(u, hover))) ? 'AttackObj' : 'GenericInvalid';
      }
      if (units.some((o) => (this.game.canCrewVehicle(o, hover) || this.game.canPilotBoard(o, hover)))) return 'EnterFriendly';
      if (hover.template.container && units.some((o) => this.game.canEnter(o, hover))) return hover.template.container.kind === 'heal' ? 'GetHealed' : 'EnterFriendly';
      if (hover.template.repairDock && units.some((o) => this.game.canGetRepairedAt(o, hover))) return 'GetRepaired';
      if (hover.template.supplyBoxes > 0 && units.some((o) => o.template.gatherer)) return 'Dock';
      if (hover.owner === this.you && hover.built < 1 && units.some((o) => o.template.isDozer)) return 'ResumeConstruction';
      if (units.some((o) => this.game.canRepair(o, hover))) {
        return 'DoRepair';
      }
      if (hover.owner === this.you || !mine.length) return 'Select';
    }
    if (units.length) return 'Move';
    if (mine.some((o) => o.template.canProduce)) return 'SetRallyPoint';
    return 'Arrow';
  }

  /** Arms the Terrorist's car bomb command: the next click on a civilian car converts it. */
  armCarBomb(ids: number[], cursor?: string, invalidCursor?: string): void {
    this.cancelModes();
    this.commandTargeting = { t: 'carBomb', ids, cursor, invalidCursor };
    this.onChange();
  }

  /** Arms a FIRE_WEAPON button that needs a ground point or an object. */
  armBeacon(): void {
    this.cancelModes();
    this.beaconArmed = true;
    this.onChange();
  }

  armCombatDrop(ids: number[], cursor?: string, invalidCursor?: string): void {
    this.cancelModes();
    this.commandTargeting = { t: 'combatDrop', ids, cursor, invalidCursor };
    this.onChange();
  }

  armFireWeapon(ids: number[], slot: number, targeting: 'position' | 'object', cursor?: string, invalidCursor?: string): void {
    this.cancelModes();
    this.commandTargeting = { t: 'fireWeapon', ids, slot, targeting, cursor, invalidCursor };
    this.onChange();
  }

  /** Arms HIJACK_VEHICLE / SABOTAGE_BUILDING: the next click on a valid enemy target. */
  armInfiltrate(ids: number[], cursor?: string, invalidCursor?: string): void {
    this.cancelModes();
    this.commandTargeting = { t: 'infiltrate', ids, cursor, invalidCursor };
    this.onChange();
  }

  cancelModes(): void {
    this.guardTargeting = undefined;
    this.commandTargeting = undefined;
    this.beaconArmed = false;
    this.attackMoveArmed = false;
    this.rallyArmed = undefined;
    this.powerTargeting = undefined;
    this.cursorGround = undefined;
    if (this.placement) this.world.hidePlacementGhost();
    this.placement = undefined;
    this.onChange();
  }

  // --- Building placement ------------------------------------------------------------------

  beginPlacement(dozer: GameObject, template: ThingTemplate, power?: string): void {
    this.cancelModes();
    // InGameUI::placeBuildAvailable: the icon starts at the template's PlacementViewAngle.
    this.placement = { power, dozer: dozer.id, template, angle: template.placementViewAngle, anchor: undefined, valid: false, x: 0, y: 0 };
    this.world.showPlacementGhost(template, dozer.owner);
    this.onChange();
  }

  /**
   * InGameUI::handleBuildPlacements: the icon follows the cursor (no grid snap); once the button
   * is held it stays anchored and dragging turns it toward the cursor. Legality is
   * BuildAssistant::isLocationLegalToBuild for the building dozer.
   */
  private updateGhost(e: MouseEvent): void {
    const p = this.placement!;
    const ground = this.groundAt(e);
    if (!ground) {
      return;
    }
    if (p.anchor) {
      const dx = ground.x - p.anchor.x;
      const dy = ground.y - p.anchor.y;
      if (Math.abs(e.clientX - p.anchor.sx) + Math.abs(e.clientY - p.anchor.sy) > 2) p.angle = Math.atan2(dy, dx);
      p.x = p.anchor.x;
      p.y = p.anchor.y;
    } else {
      p.x = ground.x;
      p.y = ground.y;
    }
    this.refreshGhost();
  }

  private refreshGhost(): void {
    const p = this.placement!;
    const dozer = this.game.get(p.dozer);
    const check = this.game.placementCheck(p.template, p.x, p.y, p.angle, dozer, (o) => this.world.isShown(o.id));
    p.valid = check.code === 'OK';
    this.world.poseGhost(p.x, p.y, p.angle, p.valid, check.blockers);
  }

  private confirmPlacement(keep: boolean): void {
    const p = this.placement!;
    p.anchor = undefined;
    if (!p.valid) {
      return;
    }
    if (p.power) this.onCommand({ t: 'powerConstruct', id: p.dozer, power: p.power, x: p.x, y: p.y, angle: p.angle });
    else this.onCommand({ t: 'build', id: p.dozer, template: p.template.name, x: p.x, y: p.y, angle: p.angle });
    if (!keep) {
      this.cancelModes();
    }
  }

}
