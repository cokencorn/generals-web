import type { Command } from '@gw/protocol/index.ts';
import type { Game, GameObject, SimEvent } from '@gw/sim/game.ts';
import type { ThingTemplate } from '@gw/sim/templates.ts';
import type { AudioSystem } from './audio/index.ts';
import type { AudioHandle } from './audio/sound.ts';

/**
 * Connects game events to the audio system: unit voices (select/move/attack/create),
 * weapon and death sounds, EVA announcements and music. World sounds inside the fog of
 * war are not played, so sound never reveals what the player can't see.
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
  /** Drawable ambient sounds (SoundAmbient) of aircraft, keyed by aircraft. */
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
    const key = cmd.t === 'attack' || (cmd.t === 'move' && cmd.attackMove) ? 'VoiceAttack' : cmd.t === 'move' || cmd.t === 'gather' || cmd.t === 'enter' ? 'VoiceMove' : undefined;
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
          if (shooter && this.seen(shooter.x, shooter.y)) {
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
        case 'sound':
          this.audio.play(e.event, e);
          break;
        case 'jetSound':
          this.jetSound(e);
          break;
        case 'ejected': {
          // EjectPilotDie::ejectPilot: VoiceEject (owner's) and SoundEject at the wreck.
          if (this.seen(e.x, e.y)) {
            if (e.owner === this.you) this.audio.play(this.voice(e.template, 'VoiceEject'), e);
            this.audio.play(this.voice(e.template, 'SoundEject'), e);
          }
          break;
        }
        case 'crate': {
          const by = this.game.get(e.by);
          if (by && this.seen(e.x, e.y)) {
            const key = e.money ? 'CrateMoney' : 'CrateSalvage';
            this.audio.play(this.audio.definitions.misc(key), e);
          }
          break;
        }
        case 'death': {
          if (this.seen(e.x, e.y)) {
            this.audio.play(e.template.block.get('SoundDie')?.trim(), e);
          }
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
            this.audio.eva('UpgradeComplete', this.side);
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
          this.audio.play(p?.get('InitiateSound')?.trim());
          if (this.seen(e.x, e.y)) {
            this.audio.play(p?.get('InitiateAtLocationSound')?.trim(), { x: e.x, y: e.y, z: 0 });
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
      if (!site || this.constructionLoops.has(id) || !this.seen(site.x, site.y)) continue;
      const handle = this.audio.play(this.voice(site.template, 'UnderConstruction'), this.at(site));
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
      const handle = this.audio.play(o.template.railroad?.runningSound, this.at(o));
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
    if (!this.seen(e.x, e.y)) return;
    if (e.sound === 'wheelScreech') {
      this.audio.play(this.audio.definitions.misc('AircraftWheelScreech'), e);
      return;
    }
    this.afterburners.get(e.id)?.stop();
    const handle = this.audio.play(this.voice(o.template, 'Afterburner'), e);
    if (handle) this.afterburners.set(e.id, handle);
    else this.afterburners.delete(e.id);
  }

  /**
   * Drawable ambient sound of aircraft (SoundAmbient, e.g. RaptorAmbientLoop): it plays from
   * creation, except that JetAIUpdate::update turns a runway jet's off while it stands still
   * parked or reloading (m_enginesOn); helipad aircraft keep theirs running. It follows the
   * aircraft, stops when it dies (SoundAmbientRubble) and isn't started inside the fog.
   */
  private updateAmbientLoops(): void {
    const wanted = new Set<number>();
    for (const o of this.game.objects) {
      if (o.dead || o.containedIn || !o.template.kindOf.has('AIRCRAFT')) continue;
      if (o.jet && !o.jet.enginesOn) continue;
      const loop = this.ambientLoops.get(o.id);
      if (!loop && !this.seen(o.x, o.y)) continue;
      const event = o.template.block.get('SoundAmbient')?.trim();
      if (!event || event === 'NoSound') continue;
      wanted.add(o.id);
      if (loop) {
        loop.setPosition(o.x, o.y, o.z);
        continue;
      }
      if (this.clock - (this.ambientRetry.get(o.id) ?? -1e9) < 1) continue;
      const handle = this.audio.play(event, this.at(o));
      if (handle) this.ambientLoops.set(o.id, handle);
      else this.ambientRetry.set(o.id, this.clock);
    }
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
  fxSound(name: string, position: { x: number; y: number; z: number }): void {
    if (this.seen(position.x, position.y)) {
      this.audio.play(name, position);
    }
  }

  update(dt: number, listener: { x: number; y: number; z: number; yaw: number }): void {
    this.clock += dt;
    this.audio.setListener(listener.x, listener.y, listener.z, listener.yaw);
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
