import { RuleBlock, parseCoord } from './rules.ts';
import { dcos, dist, dsin } from './dmath.ts';
import { ENGINE_FRAMES_PER_TICK, SIM_HZ, isLogicSpawn, msToFrames, slotIndex, type SpecialPowerTemplate, type ThingTemplate } from './templates.ts';
import type { Game, GameObject } from './game.ts';

interface Delivery {
  frame: number;
  owner: number;
  x: number;
  y: number;
  source: number;
  block: RuleBlock;
  transport: ThingTemplate | undefined;
  /** Flight direction and how far short of the target the payload leaves the transport. */
  dirX: number;
  dirY: number;
  release: number;
}

interface Volley {
  frame: number;
  owner: number;
  x: number;
  y: number;
  source: number;
  weapon: string;
}

interface Beam {
  owner: number;
  source: number;
  start: number;
  end: number;
  x: number;
  y: number;
  dirX: number;
  dirY: number;
  length: number;
  amplitude: number;
  dps: number;
  radius: number;
  damageType: string;
}

/**
 * Special powers (general's powers and superweapons), driven by the INI modules that
 * implement them: OCLSpecialPower (ObjectCreationList: CreateObject / DeliverPayload /
 * FireWeapon / Attack), CashHackSpecialPower, CashBountyPower and the particle cannon.
 * Deterministic: uses only the game's RNG and frame counter.
 */
export class Powers {
  private readonly game: Game;
  /** Shared (per player) ready frame for SharedSyncedTimer powers, keyed `slot:power`. */
  private readonly sharedReady = new Map<string, number>();
  /** Per-source ready frame, keyed `objectId:power`. */
  private readonly sourceReady = new Map<string, number>();
  private deliveries: Delivery[] = [];
  private volleys: Volley[] = [];
  private beams: Beam[] = [];

  constructor(game: Game) {
    this.game = game;
  }

  private key(o: GameObject, p: SpecialPowerTemplate): string {
    return p.shared ? `p${o.owner}:${p.name}` : `o${o.id}:${p.name}`;
  }

  /** Frame at which the power becomes usable from this source (registers on first query). */
  readyFrame(o: GameObject, p: SpecialPowerTemplate): number {
    const map = p.shared ? this.sharedReady : this.sourceReady;
    const k = this.key(o, p);
    let ready = map.get(k);
    if (ready === undefined) {
      // ShortcutPower controls sidebar presentation, not readiness: superweapons also use it.
      // General's shared powers and unit abilities are usable at once; superweapons charge first.
      const immediate = !o.template.kindOf.has('FS_SUPERWEAPON') && (p.shared || o.template.abilities.some((ab) => ab.power === p.name));
      ready = this.game.frame + (immediate ? 0 : p.reloadFrames);
      map.set(k, ready);
    }
    return ready;
  }

  /** Read-only view for public UI timers; rendering must never create simulation timers. */
  peekReadyFrame(o: GameObject, p: SpecialPowerTemplate): number | undefined {
    return (p.shared ? this.sharedReady : this.sourceReady).get(this.key(o, p));
  }

  /** Whether this object offers the power to its owner right now (ignoring cooldown). */
  available(o: GameObject, powerName: string, ignoreDisabled = false): boolean {
    const p = this.game.templates.specialPower(powerName);
    const player = this.game.players[o.owner];
    if (!p || !player || o.built < 1 || o.dead) {
      return false;
    }
    if (p.requiredScience && !player.sciences.has(p.requiredScience)) {
      return false;
    }
    if (!ignoreDisabled && this.game.isDisabled(o)) {
      return false;
    }
    const ability = o.template.abilities.find((a) => a.power === powerName);
    if (ability?.unpauseUpgrade && !o.upgrades.has(ability.unpauseUpgrade) && !player.upgrades.has(ability.unpauseUpgrade)) {
      return false;
    }
    return o.template.powerModules.some((m) => m.power === powerName && Powers.SUPPORTED.has(m.moduleClass));
  }

  /** SpecialPowerModule::startPowerRecharge on every power of `o` (sabotaged command center / superweapon). */
  restartRecharge(o: GameObject): void {
    for (const m of o.template.powerModules) {
      const p = this.game.templates.specialPower(m.power);
      if (p) (p.shared ? this.sharedReady : this.sourceReady).set(this.key(o, p), this.game.frame + p.reloadFrames);
    }
  }

  /** Starts the recharge of a unit ability at the moment it actually triggers. */
  markTriggered(o: GameObject, powerName: string, x = o.x, y = o.y): void {
    const p = this.game.templates.specialPower(powerName);
    if (p) {
      this.createView(o, p, x, y);
      this.game.events.push({ t: 'power', slot: o.owner, power: powerName, x, y, source: { x: o.x, y: o.y, z: o.z } });
      (p.shared ? this.sharedReady : this.sourceReady).set(this.key(o, p), this.game.frame + p.reloadFrames);
    }
  }

  /** SpecialPowerModule::createViewObject: temporary sight at the executed power's target. */
  private createView(o: GameObject, p: SpecialPowerTemplate, x: number, y: number): void {
    if (!p.viewRange || !p.viewFrames) return;
    const name = this.game.templates.rules.get('GameData', '')?.get('SpecialPowerViewObject')?.trim();
    const template = name ? this.game.templates.thing(name) : undefined;
    if (!template) return;
    const view = this.game.spawnFromPower(template, o.owner, x, y);
    view.shroudRange = p.viewRange;
    view.dieAt = this.game.frame + p.viewFrames;
  }

  static readonly SUPPORTED = new Set(['OCLSpecialPower', 'CashHackSpecialPower', 'ParticleUplinkCannonUpdate', 'SpecialAbility', 'CleanupAreaPower', 'SpectreGunshipDeploymentUpdate']);

  /** Seconds until ready (0 = ready). Registers availability on first call. */
  cooldown(o: GameObject, powerName: string): number {
    const p = this.game.templates.specialPower(powerName);
    if (!p || !this.available(o, powerName)) {
      return Infinity;
    }
    return Math.max(0, this.readyFrame(o, p) - this.game.frame) / SIM_HZ;
  }

  /** Keeps superweapon timers ticking from construction, even before anyone looks at them. */
  registerSources(): void {
    for (const o of this.game.objects) {
      for (const m of o.template.powerModules) {
        if (this.available(o, m.power, true)) {
          this.readyFrame(o, this.game.templates.specialPower(m.power)!);
        }
      }
    }
  }

  execute(slot: number, sourceId: number, powerName: string, x: number, y: number, targetId: number, option = 0, angle = 0): void {
    const o = this.game.get(sourceId);
    const p = this.game.templates.specialPower(powerName);
    if (!o || !p || o.owner !== slot || !this.available(o, powerName) || this.readyFrame(o, p) > this.game.frame) {
      return;
    }
    if (o.template.spyPower?.power === powerName) {
      // SpyVisionSpecialPower: BaseDuration (+ per contained, capped), then recharge.
      const sp = o.template.spyPower;
      const duration = Math.min(sp.max || Infinity, sp.base + this.game.passengersOf(o).length * sp.bonus);
      this.game.activateSpyVision(o, duration);
      this.markTriggered(o, powerName);
      return;
    }
    if (o.template.battlePlan?.power === powerName) {
      // BattlePlanUpdate::initiateIntentToDoSpecialPower: OPTION_ONE/TWO/THREE pick the plan.
      if (option >= 1 && option <= 3) this.game.chooseBattlePlan(o, option);
      return;
    }
    if (o.template.spectreDeploy?.power === powerName) {
      const d = o.template.spectreDeploy;
      const far = !d.createLoc.includes('NEAR');
      const fromTarget = d.createLoc.includes('TARGET');
      const edge = fromTarget ? this.edgePoint(x, y, far) : this.edgePoint(o.x, o.y, far);
      this.game.deploySpectre(o, d.gunship, edge.x, edge.y, x, y);
      (p.shared ? this.sharedReady : this.sourceReady).set(this.key(o, p), this.game.frame + p.reloadFrames);
      this.createView(o, p, x, y);
      this.game.events.push({ t: 'power', slot, power: powerName, x, y, source: { x: o.x, y: o.y, z: o.z } });
      return;
    }
    if (o.template.cleanupArea?.power === powerName) {
      // CleanupAreaPower::doSpecialPowerAtLocation: go there and clean up around it.
      this.game.startCleanupArea(o, x, y);
      this.markTriggered(o, powerName);
      return;
    }
    const ability = o.template.abilities.find((a) => a.power === powerName);
    if (ability) {
      // Unit abilities walk up to the target first; the recharge starts when they trigger.
      this.game.startAbility(o, ability, targetId, x, y);
      return;
    }
    const modules = o.template.powerModules.filter((m) => m.power === powerName);
    const module =
      modules.find((m) => m.moduleClass === 'OCLSpecialPower') ??
      modules.find((m) => m.moduleClass === 'CashHackSpecialPower') ??
      modules.find((m) => m.moduleClass === 'SpecialAbility' && o.template.block.modules('ParticleUplinkCannonUpdate').length);
    if (!module) {
      return;
    }
    const player = this.game.players[slot]!;
    let done = false;
    if (module.moduleClass === 'OCLSpecialPower') {
      const reference = module.block.get('ReferenceObject');
      if (reference) {
        const template = this.game.templates.thing(reference);
        if (!template || !this.game.canPlace(template, x, y, angle, o)) return;
      }
      // UpgradeOCL lines are listed strongest first; use the first one whose science is owned.
      let ocl = module.block.get('OCL');
      for (const line of module.block.all('UpgradeOCL')) {
        const [science, name] = line.trim().split(/\s+/);
        if (science && name && player.sciences.has(science)) {
          ocl = name;
          break;
        }
      }
      const where = (module.block.get('CreateLocation') ?? 'CREATE_AT_LOCATION').toUpperCase();
      this.runOcl(ocl, slot, x, y, o, where, 0, 0, angle);
      // MissileLauncherBuildingUpdate::initiateIntentToDoSpecialPower: doors start closing.
      if (o.template.missileLauncher?.power === powerName) this.game.setSiloState(o, 'waiting');
      done = true;
    } else if (module.moduleClass === 'CashHackSpecialPower') {
      const target = this.game.get(targetId);
      const victim = target ? this.game.players[target.owner] : undefined;
      if (target && victim && target.owner !== slot && target.template.isStructure) {
        let amount = module.block.num('MoneyAmount', 1000);
        for (const line of module.block.all('UpgradeMoneyAmount')) {
          const [science, value] = line.trim().split(/\s+/);
          if (science && value && player.sciences.has(science)) {
            amount = Math.max(amount, Number(value) || amount);
          }
        }
        const stolen = Math.min(amount, victim.money);
        victim.money -= stolen;
        player.money += stolen;
        done = true;
      }
    } else {
      this.startBeam(o, x, y);
      done = true;
    }
    if (done) {
      (p.shared ? this.sharedReady : this.sourceReady).set(this.key(o, p), this.game.frame + p.reloadFrames);
      this.createView(o, p, x, y);
      this.game.events.push({ t: 'power', slot, power: powerName, x, y, source: { x: o.x, y: o.y, z: o.z } });
    }
  }

  // ---------------------------------------------------------------------------------------
  // Object creation lists (simulation side)
  // ---------------------------------------------------------------------------------------

  /** Point on the playable edge for incoming transports. */
  private edgePoint(x: number, y: number, farthest: boolean): { x: number; y: number } {
    const w = this.game.map.playableWidth;
    const h = this.game.map.playableHeight;
    const candidates = [
      { x: 0, y },
      { x: w, y },
      { x, y: 0 },
      { x, y: h },
    ];
    let best = candidates[0]!;
    let bestD = farthest ? -1 : Infinity;
    for (const c of candidates) {
      const d = dist(c.x, c.y, x, y);
      if (farthest ? d > bestD : d < bestD) {
        best = c;
        bestD = d;
      }
    }
    return best;
  }

  /** `lifetime` (engine frames, 0 = template's own) overrides the made objects' lifetime, as ObjectCreationList::create does. */
  runOcl(name: string | undefined, owner: number, x: number, y: number, source: GameObject | undefined, where: string, depth: number, lifetime = 0, angle = 0): void {
    const ocl = name ? this.game.templates.rules.get('ObjectCreationList', name) : undefined;
    if (!ocl || depth > 4) {
      return;
    }
    for (const node of ocl.nodes) {
      if (node.length !== 3) {
        continue;
      }
      const block = new RuleBlock(node[2]);
      const kind = node[0].toLowerCase();
      if (kind === 'createobject') {
        this.createObjects(block, owner, x, y, lifetime, angle);
      } else if (kind === 'deliverpayload') {
        this.startDelivery(block, owner, x, y, source, where);
      } else if (kind === 'fireweapon') {
        const weapon = block.get('Weapon');
        if (weapon) {
          this.fireFromSource(weapon, owner, x, y, source);
        }
      } else if (kind === 'attack') {
        // AttackNugget: the source itself attacks the point (aiAttackPosition) for NumberOfShots.
        if (source) this.game.orderAttackPosition(source, x, y, slotIndex(block.get('WeaponSlot')), block.num('NumberOfShots', 1));
        // RadiusDecalUpdate on the source: the target ring while it keeps attacking.
        const ring = block.blocks('DeliveryDecal')[0]?.block;
        if (source && ring) this.game.events.push({ t: 'decal', owner, x, y, radius: block.num('DeliveryDecalRadius', 0), decal: ring, frames: 0, whileId: source.id, whileAttacking: true });
      }
      // CreateDebris is purely visual and handled by the client.
    }
  }

  /**
   * ObjectCreationList CreateObject nodes from a dying object: only objects with game logic
   * (units, structures, damage fields) are made here; hulks and debris are client-side.
   */
  runDeathOcl(name: string | undefined, source: GameObject): GameObject[] {
    const ocl = name ? this.game.templates.rules.get('ObjectCreationList', name) : undefined;
    const made: GameObject[] = [];
    if (!ocl) return made;
    for (const node of ocl.nodes) {
      if (node.length !== 3 || node[0].toLowerCase() !== 'createobject') continue;
      const block = new RuleBlock(node[2]);
      if (block.bool('RequiresLivePlayer', false) && this.game.players[source.owner]?.defeated !== false) continue;
      const names = (block.get('ObjectNames') ?? '').trim().split(/\s+/).filter(Boolean);
      const count = block.num('Count', 1);
      const disposition = (block.get('Disposition') ?? 'LIKE_EXISTING').toUpperCase();
      const offset = parseCoord(block.get('Offset'));
      for (let i = 0; i < count; i++) {
        const t = this.game.templates.thing(names[Math.floor(this.game.rng.next() * names.length)] ?? '');
        if (!t || !isLogicSpawn(t)) continue;
        let px = source.x + dcos(source.angle) * offset.x - dsin(source.angle) * offset.y;
        let py = source.y + dsin(source.angle) * offset.x + dcos(source.angle) * offset.y;
        if (/SEND_IT_OUT|RANDOM_FORCE|SEND_IT_FLYING/.test(disposition)) {
          // Thrown clear of the wreck: land just outside its footprint.
          const a = this.game.rng.next() * Math.PI * 2;
          const r = this.game.radiusOf(source) + 5 + this.game.rng.next() * 10;
          px += dcos(a) * r;
          py += dsin(a) * r;
        }
        const o = this.game.spawn(t, source.owner, px, py, source.angle, 1);
        if (block.bool('ContainInsideSourceObject', false) && this.game.get(source.id) === source) {
          // Overlord / Helix add-ons ride inside the vehicle that made them.
          o.containedIn = source.id;
          source.passengers.push(o.id);
          o.x = source.x;
          o.y = source.y;
          o.z = source.z;
        }
        if (block.bool('InheritsVeterancy', false)) {
          o.level = source.level;
          o.xp = source.xp;
        }
        const invulnerable = block.num('InvulnerableTime', 0);
        if (invulnerable > 0) o.invulnerableUntil = this.game.frame + msToFrames(invulnerable);
        made.push(o);
      }
    }
    return made;
  }

  private createObjects(block: RuleBlock, owner: number, x: number, y: number, lifetime = 0, angle = 0): void {
    const names = (block.get('ObjectNames') ?? '').trim().split(/\s+/).filter(Boolean);
    const count = block.num('Count', 1);
    const offset = parseCoord(block.get('Offset'));
    const spread = block.bool('SpreadFormation', false);
    const minR = block.num('MinDistanceAFormation', 20);
    const maxR = Math.min(block.num('MaxDistanceFormation', 80), 120);
    for (let i = 0; i < count; i++) {
      const name = names[Math.floor(this.game.rng.next() * names.length)];
      const t = name ? this.game.templates.thing(name) : undefined;
      if (!t) {
        continue;
      }
      let px = x + offset.x;
      let py = y + offset.y;
      if (spread) {
        const a = (i / count) * Math.PI * 2 + this.game.rng.next();
        const r = minR + this.game.rng.next() * (maxR - minR) * 0.5;
        px += dcos(a) * r;
        py += dsin(a) * r;
      }
      const made = this.game.spawnFromPower(t, owner, px, py);
      made.angle = angle;
      if (lifetime > 0) made.dieAt = this.game.frame + Math.max(1, Math.ceil(lifetime / ENGINE_FRAMES_PER_TICK));
    }
  }

  private startDelivery(block: RuleBlock, owner: number, x: number, y: number, source: GameObject | undefined, where: string): void {
    const transport = this.game.templates.thing(block.get('Transport') ?? '');
    const formation = Math.max(1, block.num('FormationSize', 1));
    const origin = source ?? { x, y };
    const start = where.includes('FARTHEST') ? this.edgePoint(x, y, true) : this.edgePoint(origin.x, origin.y, false);
    const speed = Math.max(60, transport?.locomotor?.speed || 200);
    const flight = Math.min(15 * SIM_HZ, Math.round((dist(start.x, start.y, x, y) / speed) * SIM_HZ));
    const maxDelay = msToFrames(block.num('DelayDeliveryMax', 0));
    const len = dist(start.x, start.y, x, y) || 1;
    // DeliverPayloadAIUpdate: the deliver state starts inbound within DeliveryDistance +
    // PreOpenDistance, and the first payload leaves once the doors have had DoorDelay.
    const doorDelay = (transport?.block.modules('DeliverPayloadAIUpdate')[0]?.num('DoorDelay', 0) ?? 0) / 1000;
    const release = block.all('Payload').length ? Math.min(len, Math.max(0, block.num('DeliveryDistance', 0) + block.num('PreOpenDistance', 0) - speed * doorDelay)) : 0;
    const lead = Math.round((release / speed) * SIM_HZ);
    for (let i = 0; i < formation; i++) {
      const stagger = maxDelay ? Math.floor(this.game.rng.next() * maxDelay) : i * 4;
      this.deliveries.push({ frame: this.game.frame + Math.max(1, flight - lead) + msToFrames(block.num('DropDelay', 0)) + stagger, owner, x, y, source: source?.id ?? 0, block, transport, dirX: (x - start.x) / len, dirY: (y - start.y) / len, release });
    }
    // DeliverPayloadAIUpdate's delivery decal: at the target until the drop is done.
    const ring = block.blocks('DeliveryDecal')[0]?.block;
    if (ring) {
      const until = Math.max(1, flight - lead) + msToFrames(block.num('DropDelay', 0)) * formation + maxDelay + SIM_HZ;
      this.game.events.push({ t: 'decal', owner, x, y, radius: block.num('DeliveryDecalRadius', 0), decal: ring, frames: until });
    }
    if (transport) {
      this.game.events.push({ t: 'flyby', template: transport.name, owner, x0: start.x, y0: start.y, x1: x, y1: y, frames: flight, count: Math.min(formation, 4) });
    }
  }

  /** A weapon launched from the source building (or the target itself) at a location. */
  private fireFromSource(weaponName: string, owner: number, x: number, y: number, source: GameObject | undefined): void {
    const w = this.game.templates.weapon(weaponName);
    if (!w) {
      return;
    }
    // The nuke is a flying object with its own update (NeutronMissileUpdate).
    if (source && w.projectile && this.game.templates.thing(w.projectile)?.neutron) {
      this.game.launchNeutron(source, w, x, y);
      return;
    }
    const from = source ?? { x, y };
    const flight = w.speed === Infinity ? 0 : Math.round((dist(from.x, from.y, x, y) / Math.max(1, w.speed)) * SIM_HZ);
    this.volleys.push({ frame: this.game.frame + flight, owner, x, y, source: source?.id ?? 0, weapon: weaponName });
  }

  private deliver(d: Delivery): void {
    const b = d.block;
    const errorRadius = b.num('WeaponErrorRadius', 0);
    const payloads = b.all('Payload');
    const visibleWeapon = b.get('VisiblePayloadWeaponTemplate');
    if (payloads.length) {
      for (const line of payloads) {
        const [name, countText] = line.trim().split(/\s+/);
        const t = name ? this.game.templates.thing(name) : undefined;
        const count = Number(countText ?? 1) || 1;
        const chute = this.game.templates.thing(b.get('PutInContainer')?.trim() ?? '');
        // Payloads come out of the transport at its cruise height.
        const dropZ = Math.max(60, d.transport?.locomotor?.preferredHeight || 150);
        const rx = d.x - d.dirX * d.release;
        const ry = d.y - d.dirY * d.release;
        for (let i = 0; t && i < count; i++) {
          const a = (i / count) * Math.PI * 2;
          const r = count > 1 ? 12 + 6 * count * this.game.rng.next() : 0;
          const tx = d.x + dcos(a) * r;
          const ty = d.y + dsin(a) * r;
          if (chute?.parachuteOpenDist !== undefined) {
            // Out of the transport short of the target; the chute steers to the drop point.
            const made = this.game.spawnFromPower(t, d.owner, rx + (tx - d.x), ry + (ty - d.y));
            this.game.startParachute(made, chute, dropZ, tx, ty);
          } else if (t.dropBomb) {
            // PhysicsBehavior fall from the transport (DropOffset below it), homing if SmartBomb.
            const made = this.game.spawnFromPower(t, d.owner, rx + (tx - d.x), ry + (ty - d.y));
            const off = b.get('DropOffset');
            const offZ = off ? Number(/Z:\s*(-?[\d.]+)/.exec(off)?.[1] ?? 0) : 0;
            this.game.dropBomb(made, (d.transport?.locomotor?.preferredHeight || 100) + offZ, tx, ty);
          } else {
            this.game.spawnFromPower(t, d.owner, tx, ty);
          }
        }
      }
    } else if (visibleWeapon) {
      const shots = Math.max(1, b.num('VisibleNumBones', 1));
      const convergence = b.num('WeaponConvergenceFactor', 0.5);
      for (let i = 0; i < shots; i++) {
        const r = (1 - convergence) * 60 * this.game.rng.next();
        const a = this.game.rng.next() * Math.PI * 2;
        this.volleys.push({ frame: this.game.frame + Math.round(i * SIM_HZ * 2 / 15), owner: d.owner, x: d.x + dcos(a) * r, y: d.y + dsin(a) * r, source: d.source, weapon: visibleWeapon });
      }
    } else if (d.transport) {
      // Self-delivering "transports" (artillery shells): fire their weapon at the target.
      const w = this.game.weaponsOf({ template: d.transport, weaponFlags: new Set() } as GameObject).primary;
      const a = this.game.rng.next() * Math.PI * 2;
      const r = errorRadius * this.game.rng.next();
      if (w) {
        this.volleys.push({ frame: this.game.frame, owner: d.owner, x: d.x + dcos(a) * r, y: d.y + dsin(a) * r, source: d.source, weapon: w.name });
      }
    }
  }

  // ---------------------------------------------------------------------------------------
  // Particle uplink cannon
  // ---------------------------------------------------------------------------------------

  private startBeam(o: GameObject, x: number, y: number): void {
    const m = o.template.block.modules('ParticleUplinkCannonUpdate')[0];
    const delay = msToFrames((m?.num('BeamTravelTime', 2500) ?? 2500) + (m?.num('ReadyDelayTime', 2000) ?? 2000));
    const duration = msToFrames(m?.num('TotalFiringTime', 10000) ?? 10000);
    const a = this.game.rng.next() * Math.PI * 2;
    this.beams.push({
      owner: o.owner,
      source: o.id,
      start: this.game.frame + delay,
      end: this.game.frame + delay + duration,
      x,
      y,
      dirX: dcos(a),
      dirY: dsin(a),
      length: m?.num('SwathOfDeathDistance', 200) ?? 200,
      amplitude: m?.num('SwathOfDeathAmplitude', 50) ?? 50,
      dps: m?.num('DamagePerSecond', 400) ?? 400,
      radius: 12 * (m?.num('DamageRadiusScalar', 3.4) ?? 3.4),
      damageType: (m?.get('DamageType') ?? 'PARTICLE_BEAM').trim().toUpperCase(),
    });
  }

  update(): void {
    const frame = this.game.frame;
    this.registerSources();
    // Object::pauseAllSpecialPowers preserves non-shared recharge during brown-outs/EMP/hacks.
    const paused = new Set<string>();
    for (const o of this.game.objects) {
      if (o.dead || o.built < 1 || !this.game.isDisabled(o)) continue;
      for (const m of o.template.powerModules) {
        const p = this.game.templates.specialPower(m.power);
        if (!p || p.shared) continue;
        const key = this.key(o, p);
        const ready = this.sourceReady.get(key);
        if (ready !== undefined && ready > frame && !paused.has(key)) {
          this.sourceReady.set(key, ready + 1);
          paused.add(key);
        }
      }
    }
    if (this.deliveries.length) {
      const due = this.deliveries.filter((d) => d.frame <= frame);
      this.deliveries = this.deliveries.filter((d) => d.frame > frame);
      for (const d of due) this.deliver(d);
    }
    if (this.volleys.length) {
      const due = this.volleys.filter((v) => v.frame <= frame);
      this.volleys = this.volleys.filter((v) => v.frame > frame);
      for (const v of due) {
        const w = this.game.templates.weapon(v.weapon);
        if (w) this.game.detonate(w, v.owner, v.x, v.y, v.source);
      }
    }
    for (let i = this.beams.length - 1; i >= 0; i--) {
      const b = this.beams[i]!;
      if (frame < b.start) continue;
      if (frame >= b.end) {
        this.beams.splice(i, 1);
        continue;
      }
      // Sweep along the swath with a sinusoid-free zigzag (deterministic, exact arithmetic).
      const t = (frame - b.start) / (b.end - b.start);
      const along = (t - 0.5) * b.length;
      const phase = (t * 6) % 2;
      const side = (phase < 1 ? phase : 2 - phase) * 2 - 1;
      const bx = b.x + b.dirX * along - b.dirY * side * b.amplitude;
      const by = b.y + b.dirY * along + b.dirX * side * b.amplitude;
      this.game.beamDamage(b.owner, b.source, bx, by, b.radius, b.dps / SIM_HZ, b.damageType);
      if (frame % 3 === 0) {
        this.game.events.push({ t: 'beam', x: bx, y: by, radius: b.radius });
      }
    }
  }
}
