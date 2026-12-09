import type { Command } from '@gw/protocol/index.ts';
import type { Game, GameObject, SimEvent } from '@gw/sim/game.ts';
import type { ThingTemplate } from '@gw/sim/templates.ts';
import type { AudioSystem } from './audio/index.ts';
import type { AudioHandle } from './audio/sound.ts';
import { cameraAudioListener } from './audio/listener.ts';
import { AC, ST } from './audio/data.ts';

/**
 * Connects game events to the audio system: unit voices (select/move/attack/create),
 * weapon and death sounds, EVA announcements and music. World sounds inside the fog of
 * war follow their original SHROUDED, GLOBAL and priority flags.
 */
export class SoundDirector {
  private readonly audio: AudioSystem;
  private readonly game: Game;
  private readonly you: number;
  private readonly side: string;
  private readonly seen: (x: number, y: number) => boolean;
  private lowPower = false;
  private lastAttackWarning = -1e9;
  private readonly healthSeen = new Map<number, number>();
  private clock = 0;
  /** UnderConstruction loops, keyed by the site a dozer is actively building. */
  private readonly constructionLoops = new Map<number, AudioHandle>();
  /** FiringTracker fire-sound loops (FireSoundLoopTime), keyed by shooter, with their stop time. */
  private readonly fireLoops = new Map<number, { handle: AudioHandle; until: number }>();
  /** RailroadBehavior RunningSound loops, keyed by locomotive. */
  private readonly trainLoops = new Map<number, AudioHandle>();
  /** Burning-tree loops, keyed by tree. */
  private readonly burningLoops = new Map<number, AudioHandle>();
  private readonly ambientPlayed = new Set<number>();
  private readonly ambientLoops = new Map<number, AudioHandle>();
  /** When an aircraft's ambient sound last failed to start (voice limit), to retry later. */
  private readonly ambientRetry = new Map<number, number>();
  /** JetAIUpdate m_afterburnerSound, keyed by jet. */
  private readonly afterburners = new Map<number, AudioHandle>();

  constructor(audio: AudioSystem, game: Game, you: number, seen: (x: number, y: number) => boolean) {
    this.audio = audio;
    this.game = game;
    this.you = you;
    this.seen = seen;
    this.side = game.players[you]?.side ?? 'America';
    // Browsers only allow audio after a user gesture.
    const unlock = (): void => {
      audio.unlock();
      audio.playMusic(this.side);
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
  }

  /** Voice lines from the object INI (`VoiceSelect`) or its UnitSpecificSounds block (`VoiceCreate`). */
  private voice(t: ThingTemplate, key: string): string | undefined {
    const direct = t.block.get(key);
    if (direct) {
      return direct.trim();
    }
    return t.block.blocks('UnitSpecificSounds')[0]?.block.get(key)?.trim();
  }

  private at(o: { x: number; y: number; z: number }): { x: number; y: number; z: number } {
    return { x: o.x, y: o.y, z: o.z };
  }

  /** SoundManager::canPlayNow: global and critical audio bypass shroud culling. */
  private canHear(event: string | undefined, x: number, y: number, owner?: number): boolean {
    if (!event) return false;
    const info = this.audio.definitions.sound(event);
    // AudioManager::shouldPlayLocally: audience flags have ordered precedence.
    if (info && owner !== undefined && !(info.type & ST.EVERYONE)) {
      if (info.type & ST.PLAYER) { if (owner !== this.you) return false; }
      else if (info.type & ST.ALLIES) { if (owner === this.you || !this.game.allied(owner, this.you)) return false; }
      else if (info.type & ST.ENEMIES) { if (owner < 0 || this.game.allied(owner, this.you)) return false; }
    }
    const shrouded = info && (info.type & ST.WORLD) && (info.type & ST.SHROUDED) && !(info.type & ST.GLOBAL) && info.priority !== 4;
    return !shrouded || this.seen(x, y);
  }

  /** Selection changed: the lead unit acknowledges. */
  selected(objects: GameObject[]): void {
    const lead = objects.find((o) => o.owner === this.you && o.template.isUnit) ?? objects.find((o) => o.owner === this.you);
    if (lead) {
      this.audio.play(this.voice(lead.template, 'VoiceSelect'), undefined, { owner: lead.id });
    }
  }

  /** A local command was issued. */
  commanded(cmd: Command): void {
    const ids = 'ids' in cmd ? cmd.ids : 'id' in cmd ? [cmd.id] : [];
    const lead = ids.map((id) => this.game.get(id)).find((o) => o !== undefined);
    if (!lead) {
      return;
    }
    const key = cmd.t === 'enter' ? 'VoiceEnter' : cmd.t === 'evacuate' ? 'VoiceUnload' : cmd.t === 'guard' ? 'VoiceGuard' : cmd.t === 'attack' || cmd.t === 'fireWeapon' || (cmd.t === 'move' && cmd.attackMove) ? 'VoiceAttack' : cmd.t === 'move' || cmd.t === 'waypoint' || cmd.t === 'combatDrop' || cmd.t === 'gather' ? 'VoiceMove' : undefined;
    if (key) {
      this.audio.play(this.voice(lead.template, key) ?? this.voice(lead.template, 'VoiceMove'), undefined, { owner: lead.id });
    }
  }

  events(events: SimEvent[], fxSoundPlayedThisFrame = false): void {
    void fxSoundPlayedThisFrame;
    for (const e of events) {
      switch (e.t) {
        case 'fire': {
          const shooter = this.game.get(e.id);
          if (shooter && this.canHear(e.weapon.fireSound, shooter.x, shooter.y, shooter.owner)) {
            const loopMs = e.weapon.fireSoundLoop;
            if (loopMs > 0) {
              // Re-add the loop only when it has stopped; each shot extends it.
              const loop = this.fireLoops.get(e.id);
              if (loop?.handle.playing) {
                loop.until = this.clock + loopMs / 1000;
              } else {
                const handle = this.audio.play(e.weapon.fireSound, this.at(shooter));
                if (handle) this.fireLoops.set(e.id, { handle, until: this.clock + loopMs / 1000 });
              }
            } else {
              this.audio.play(e.weapon.fireSound, this.at(shooter));
            }
          }
          break;
        }
        case 'sound': {
          if (this.canHear(e.event, e.x, e.y, e.owner)) this.audio.play(e.event, e);
          break;
        }
        case 'jetSound':
          this.jetSound(e);
          break;
        case 'ejected': {
          // EjectPilotDie::ejectPilot: VoiceEject (owner's) and SoundEject at the wreck.
          const voice = this.voice(e.template, 'VoiceEject');
          const sound = this.voice(e.template, 'SoundEject');
          if (this.canHear(voice, e.x, e.y, e.owner)) this.audio.play(voice, e);
          if (this.canHear(sound, e.x, e.y)) this.audio.play(sound, e);
          break;
        }
        case 'crate': {
          const by = this.game.get(e.by);
          if (by) {
            const key = e.money ? 'CrateMoney' : 'CrateSalvage';
            const sound = this.audio.definitions.misc(key);
            if (this.canHear(sound, e.x, e.y, by.owner)) this.audio.play(sound, e);
          }
          break;
        }
        case 'death': {
          const sound = e.template.block.get('SoundDie')?.trim();
          if (this.canHear(sound, e.x, e.y, e.owner)) this.audio.play(sound, e);
          if (e.owner === this.you && (e.template.isUnit || e.template.isStructure)) {
            this.audio.eva(e.template.isStructure ? 'BuildingLost' : 'UnitLost', this.side);
          }
          this.healthSeen.delete(e.id);
          break;
        }
        case 'produced': {
          const o = this.game.get(e.id);
          if (o?.owner === this.you) {
            this.audio.play(this.voice(o.template, 'VoiceCreate'), undefined, { owner: o.id });
          }
          break;
        }
        case 'built': {
          const o = this.game.get(e.id);
          if (o?.owner === this.you) {
            const builder = this.game.objects.find((x) => x.owner === this.you && x.template.isDozer);
            this.audio.play(builder ? this.voice(builder.template, 'VoiceBuildComplete') : undefined);
          }
          break;
        }
        case 'upgraded': {
          if (this.game.get(e.id)?.owner === this.you) {
            const upgrade = this.game.templates.rules.get('Upgrade', e.upgrade);
            const research = upgrade?.get('ResearchSound')?.trim();
            if (research && this.audio.definitions.sound(research)) this.audio.play(research, undefined, { owner: e.id });
            else this.audio.eva('UpgradeComplete', this.side);
            this.audio.play(upgrade?.get('UnitSpecificSound')?.trim(), undefined, { owner: e.id });
          }
          break;
        }
        case 'notice':
          if (e.slot === this.you) {
            if (/funds/i.test(e.text)) this.audio.eva('InsufficientFunds', this.side);
            else this.audio.play(this.audio.definitions.misc('NoCanDoSound'));
          }
          break;
        case 'rankup':
          if (e.slot === this.you) this.audio.eva('GeneralLevelUp', this.side);
          break;
        case 'power': {
          const p = this.game.templates.rules.get('SpecialPower', e.power);
          const initiate = p?.get('InitiateSound')?.trim();
          if (this.canHear(initiate, e.source.x, e.source.y, e.slot)) this.audio.play(initiate, e.source);
          const atLocation = p?.get('InitiateAtLocationSound')?.trim();
          if (this.canHear(atLocation, e.x, e.y, e.slot)) {
            this.audio.play(atLocation, { x: e.x, y: e.y, z: 0 });
          }
          break;
        }
      }
    }
  }

  /**
   * DozerAIUpdate::startBuildingSound: the building's UnitSpecificSounds UnderConstruction loop
   * plays while a dozer is working on it (and stops when it finishes or walks away).
   */
  private updateConstructionLoops(): void {
    const active = new Set<number>();
    for (const d of this.game.objects) {
      if (d.order.kind === 'construct' && this.game.frame - d.lastFireFrame <= 2) {
        active.add(d.order.target);
      }
    }
    for (const [id, handle] of this.constructionLoops) {
      if (!active.has(id) || !handle.playing) {
        handle.stop();
        this.constructionLoops.delete(id);
        active.delete(id);
      }
    }
    for (const id of active) {
      const site = this.game.get(id);
      if (!site || this.constructionLoops.has(id)) continue;
      const sound = this.voice(site.template, 'UnderConstruction');
      if (!this.canHear(sound, site.x, site.y, site.owner)) continue;
      const handle = this.audio.play(sound, this.at(site));
      if (handle) this.constructionLoops.set(id, handle);
    }
  }

  /**
   * RailroadBehavior m_runningSound: a locomotive's RunningSound loops while it accelerates or
   * cruises, and stops when it brakes for a station or coasts (and follows the engine around).
   */
  private updateTrainLoops(): void {
    for (const [id, handle] of this.trainLoops) {
      const o = this.game.get(id);
      if (!o?.rail || o.rail.state !== 'ACCELERATE' || !handle.playing) {
        handle.stop();
        this.trainLoops.delete(id);
      } else {
        handle.setPosition(o.x, o.y, o.z);
      }
    }
    for (const o of this.game.objects) {
      const r = o.rail;
      if (!r?.isLocomotive || !r.track || r.state !== 'ACCELERATE' || this.trainLoops.has(o.id)) continue;
      const sound = o.template.railroad?.runningSound;
      if (!this.canHear(sound, o.x, o.y, o.owner)) continue;
      const handle = this.audio.play(sound, this.at(o));
      if (handle) this.trainLoops.set(o.id, handle);
    }
  }

  /**
   * JetAIUpdate sounds: friend_enableAfterburners adds the unit's Afterburner sound and removes
   * it when they go off; JetTakeoffOrLandingState plays MiscAudio AircraftWheelScreech on
   * touchdown; JetOrHeliCirclingDeadAirfieldState the (owner's) VoiceLowFuel.
   */
  private jetSound(e: Extract<SimEvent, { t: 'jetSound' }>): void {
    const o = this.game.get(e.id);
    if (e.sound === 'afterburnerOff') {
      this.afterburners.get(e.id)?.stop();
      this.afterburners.delete(e.id);
      return;
    }
    if (!o) return;
    if (e.sound === 'lowFuel') {
      if (o.owner === this.you) this.audio.play(this.voice(o.template, 'VoiceLowFuel'), undefined, { owner: o.id });
      return;
    }
    const sound = e.sound === 'wheelScreech' ? this.audio.definitions.misc('AircraftWheelScreech') : this.voice(o.template, 'Afterburner');
    if (!this.canHear(sound, e.x, e.y, o.owner)) return;
    if (e.sound === 'wheelScreech') {
      this.audio.play(sound, e);
      return;
    }
    this.afterburners.get(e.id)?.stop();
    const handle = this.audio.play(sound, e);
    if (handle) this.afterburners.set(e.id, handle);
    else this.afterburners.delete(e.id);
  }

  /**
   * Drawable ambient sounds (units, fields and projectile whistles): play from
   * creation, except that JetAIUpdate::update turns a runway jet's off while it stands still
   * parked or reloading (m_enginesOn); helipad aircraft keep theirs running. It follows the
   * aircraft. The nuclear silo runs DoorOpenIdleAudio only while open. Sound stops when it dies; original event flags determine whether fog suppresses it.
   */
  private updateAmbientLoops(): void {
    const wanted = new Set<number>();
    const sources = [
      ...this.game.objects.filter((o) => !o.dead && !o.containedIn && (!o.jet || o.jet.enginesOn) && (!o.template.missileLauncher || o.siloState === 'open')),
      ...this.game.projectiles.map((p) => ({ ...p, id: -p.id })),
    ];
    for (const o of sources) {
      const event = o.template.missileLauncher
        ? o.template.block.modules('MissileLauncherBuildingUpdate')[0]?.get('DoorOpenIdleAudio')?.trim()
        : o.template.block.get('SoundAmbient')?.trim();
      if (!event || event === 'NoSound') continue;
      wanted.add(o.id);
      const loop = this.ambientLoops.get(o.id);
      if (!this.canHear(event, o.x, o.y, o.owner)) {
        loop?.stop();
        this.ambientLoops.delete(o.id);
        continue;
      }
      if (loop?.playing) {
        loop.setPosition(o.x, o.y, o.z);
        continue;
      }
      const info = this.audio.definitions.sound(event);
      const permanent = info && (info.control & AC.LOOP) !== 0 && info.loopCount === 0;
      if (this.ambientPlayed.has(o.id) && !permanent) continue;
      if (this.clock - (this.ambientRetry.get(o.id) ?? -1e9) < 1) continue;
      const handle = this.audio.play(event, this.at(o));
      if (handle) {
        this.ambientLoops.set(o.id, handle);
        this.ambientPlayed.add(o.id);
      } else this.ambientRetry.set(o.id, this.clock);
    }
    for (const id of this.ambientPlayed) if (!wanted.has(id)) this.ambientPlayed.delete(id);
    for (const [id, handle] of this.ambientLoops) {
      if (!wanted.has(id) || !handle.playing) {
        handle.stop();
        this.ambientLoops.delete(id);
      }
    }
    for (const id of this.ambientRetry.keys()) if (!wanted.has(id)) this.ambientRetry.delete(id);
    for (const [id, handle] of this.afterburners) {
      const o = this.game.get(id);
      if (!o || o.dead || !handle.playing) {
        handle.stop();
        this.afterburners.delete(id);
      } else {
        handle.setPosition(o.x, o.y, o.z);
      }
    }
  }

  /** FXList Sound nodes (explosions etc.), already positioned by the FX engine. */
  fxSound(name: string, position: { x: number; y: number; z: number }, owner?: number): void {
    const info = this.audio.definitions.sound(name);
    const audienceOwner = owner ?? (info && (info.type & ST.UI) ? undefined : -1);
    if (this.canHear(name, position.x, position.y, audienceOwner)) {
      this.audio.play(name, position);
    }
  }

  private updateBurningLoops(): void {
    for (const [id, handle] of this.burningLoops) {
      const o = this.game.get(id);
      const name = o?.template.block.modules('FlammableUpdate')[0]?.get('BurningSoundName');
      if (!o || o.dead || o.flame !== 1 || !handle.playing || !this.canHear(name, o.x, o.y, o.owner)) {
        handle.stop();
        this.burningLoops.delete(id);
      }
    }
    for (const o of this.game.objects) {
      if (o.dead || o.flame !== 1 || this.burningLoops.has(o.id)) continue;
      const name = o.template.block.modules('FlammableUpdate')[0]?.get('BurningSoundName');
      if (!this.canHear(name, o.x, o.y, o.owner)) continue;
      const handle = this.audio.play(name, this.at(o));
      if (handle) this.burningLoops.set(o.id, handle);
    }
  }

  update(dt: number, listener: { x: number; y: number; z: number; yaw: number }, camera?: { x: number; y: number; z: number }): void {
    this.clock += dt;
    const microphone = camera ? cameraAudioListener(listener, camera, this.audio.definitions.settings) : { ...listener, zoomVolume: 1 };
    this.audio.setListener(microphone.x, microphone.y, microphone.z, listener.yaw, microphone.zoomVolume);
    this.audio.update(dt);
    const me = this.game.players[this.you];
    if (me) {
      const low = me.energyConsumed > me.energyProduced;
      if (low && !this.lowPower) {
        this.audio.eva('LowPower', this.side);
      }
      this.lowPower = low;
    }
    this.updateConstructionLoops();
    this.updateTrainLoops();
    this.updateAmbientLoops();
    this.updateBurningLoops();
    for (const [id, loop] of this.fireLoops) {
      const o = this.game.get(id);
      if (!o || o.dead || this.clock >= loop.until || !loop.handle.playing) {
        loop.handle.stop();
        this.fireLoops.delete(id);
      } else {
        const at = this.at(o);
        loop.handle.setPosition(at.x, at.y, at.z);
      }
    }
    // Base under attack: own structure lost health (throttled like the engine's EVA timer).
    for (const o of this.game.objects) {
      if (o.owner !== this.you || !o.template.isStructure) continue;
      const last = this.healthSeen.get(o.id);
      this.healthSeen.set(o.id, o.health);
      if (last !== undefined && o.health < last - 1 && this.clock - this.lastAttackWarning > 20) {
        this.lastAttackWarning = this.clock;
        this.audio.eva('BaseUnderAttack', this.side);
      }
    }
  }
}
