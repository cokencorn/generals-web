import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Rules } from '@gw/sim/rules.ts';
import type { Game } from '@gw/sim/game.ts';
import type { AudioSystem } from './audio/index.ts';
import { AudioData, ST } from './audio/data.ts';
import { SoundDirector } from './sound-director.ts';

test('research plays its named completion and unit sounds, with EVA only as a fallback', () => {
  const rules = new Rules(JSON.parse(readFileSync(new URL('../../../assets/build/mvp-rules.json', import.meta.url), 'utf8')));
  const definitions = new AudioData(rules);
  const played: string[] = [];
  const evas: string[] = [];
  const audio = { definitions, play: (name?: string) => { if (name) played.push(name); }, eva: (name: string) => evas.push(name) } as unknown as AudioSystem;
  const game = { templates: { rules }, get: (id: number) => ({ owner: id === 1 ? 0 : 1 }) } as unknown as Game;
  // Test event routing without installing browser gesture or audio-device handlers.
  const director = Object.create(SoundDirector.prototype) as SoundDirector;
  Object.assign(director, { audio, game, you: 0, side: 'America' });
  director.events([{ t: 'upgraded', id: 1, upgrade: 'Upgrade_AmericaSupplyLines' }]);
  assert.deepEqual(played, ['ChinookVoiceUpgradeSupplyLines']);
  assert.deepEqual(evas, []);
  played.length = 0;
  director.events([{ t: 'upgraded', id: 1, upgrade: 'Upgrade_ChinaOverlordGattlingCannon' }]);
  assert.deepEqual(played, ['OverlordTankGattlingCannonVoiceCreate', 'OverlordExpansion']);
  played.length = 0;
  director.events([{ t: 'upgraded', id: 2, upgrade: 'Upgrade_AmericaSupplyLines' }]);
  assert.deepEqual(played, [], 'enemy research must not announce itself to the local player');
  director.events([{ t: 'upgraded', id: 1, upgrade: 'unknown' }]);
  assert.deepEqual(evas, ['UpgradeComplete']);
});

test('open silo hiss starts once, stops on launch, and cannot start unseen', () => {
  const rules = new Rules(JSON.parse(readFileSync(new URL('../../../assets/build/mvp-rules.json', import.meta.url), 'utf8')));
  const block = rules.get('Object', 'ChinaNuclearMissileLauncher')!;
  let visible = true;
  let starts = 0, stops = 0;
  const silo = { id: 1, x: 100, y: 100, z: 0, dead: false, siloState: 'closed', template: { missileLauncher: {}, kindOf: new Set(['STRUCTURE']), block } };
  const director = Object.create(SoundDirector.prototype) as SoundDirector;
  const audio = { definitions: new AudioData(rules), play: (name: string) => {
    assert.equal(name, 'BuildingNeutronMissileHiss');
    starts++;
    return { playing: true, stop: () => { stops++; }, setPosition: () => {} };
  } };
  Object.assign(director, { audio, game: { objects: [silo], projectiles: [] }, seen: () => visible, clock: 0, ambientPlayed: new Set(), ambientLoops: new Map(), ambientRetry: new Map(), afterburners: new Map() });
  const update = () => (director as unknown as { updateAmbientLoops(): void }).updateAmbientLoops();
  update();
  assert.equal(starts, 0);
  silo.siloState = 'open';
  update(); update();
  assert.equal(starts, 1);
  silo.siloState = 'waiting';
  update();
  assert.equal(stops, 1);
  silo.siloState = 'open'; visible = false;
  update();
  assert.equal(starts, 1);
  visible = true; update();
  assert.equal(starts, 2);
  silo.dead = true; update();
  assert.equal(stops, 2);
});

test('field loops and projectile whistles have independent lifecycles and one-shots do not restart', () => {
  const rules = new Rules(JSON.parse(readFileSync(new URL('../../../assets/build/mvp-rules.json', import.meta.url), 'utf8')));
  const played: string[] = [];
  const handles: Array<{ playing: boolean; stop(): void; setPosition(): void }> = [];
  const audio = { definitions: new AudioData(rules), play: (name: string) => {
    played.push(name);
    const handle = { playing: true, stop() { this.playing = false; }, setPosition() {} };
    handles.push(handle);
    return handle;
  } };
  const object = (name: string) => ({ id: 1, x: 100, y: 100, z: 0, template: { block: rules.get('Object', name)! } });
  const game = { objects: [object('PoisonFieldSmall')], projectiles: [object('InfernoTankShell')] };
  const director = Object.create(SoundDirector.prototype) as SoundDirector;
  let seen = true;
  Object.assign(director, { audio, game, seen: () => seen, clock: 0, ambientPlayed: new Set(), ambientLoops: new Map(), ambientRetry: new Map(), afterburners: new Map() });
  const update = () => (director as unknown as { updateAmbientLoops(): void }).updateAmbientLoops();
  update();
  assert.deepEqual(played, ['ToxicPoolAmbientLoop', 'InfernoCannonIncomingWhistle']);
  handles[1]!.playing = false;
  update(); update();
  assert.equal(played.length, 2, 'completed incoming whistle must not repeat');
  seen = false; update();
  assert.equal(audio.definitions.sound('ToxicPoolAmbientLoop')!.type & ST.SHROUDED, 0, 'original pool sound is not shroud-filtered');
  assert.equal(handles[0]!.playing, true, 'original non-shrouded field remains audible');
  seen = true; update();
  assert.deepEqual(played, ['ToxicPoolAmbientLoop', 'InfernoCannonIncomingWhistle']);
  game.objects = []; game.projectiles = []; update();
  assert.equal(handles[0]!.playing, false, 'expired fields stop their loops');
});

test('transport and generic positional sounds cannot reveal activity hidden by fog', () => {
  const played: string[] = [];
  const director = Object.create(SoundDirector.prototype) as SoundDirector;
  let visible = false;
  Object.assign(director, {
    audio: { definitions: { sound: (name: string) => ({ type: ST.WORLD | ST.SHROUDED | (name === 'Global' ? ST.GLOBAL : 0), priority: name === 'Critical' ? 4 : 1 }) }, play: (event: string) => played.push(event) },
    seen: (x: number, y: number) => { assert.deepEqual([x, y], [700, 800]); return visible; },
  });
  const event = { t: 'sound' as const, event: 'HumveeEnter', x: 700, y: 800, z: 0 };
  director.events([event]);
  assert.deepEqual(played, [], 'hidden transport entry must be silent');
  visible = true;
  director.events([event]);
  assert.deepEqual(played, ['HumveeEnter'], 'visible entry still uses its original event');
  visible = false;
  director.events([{ ...event, event: 'HumveeExit' }]);
  assert.deepEqual(played, ['HumveeEnter'], 'later hidden exit must also be silent');
  director.events([{ ...event, event: 'Global' }, { ...event, event: 'Critical' }]);
  assert.deepEqual(played, ['HumveeEnter', 'Global', 'Critical'], 'original global and critical exceptions remain audible');
});

test('critical nuclear FX audio remains audible in fog while shrouded shell audio is silent', () => {
  const rules = new Rules(JSON.parse(readFileSync(new URL('../../../assets/build/mvp-rules.json', import.meta.url), 'utf8')));
  const definitions = new AudioData(rules);
  const played: string[] = [];
  const director = Object.create(SoundDirector.prototype) as SoundDirector;
  Object.assign(director, { audio: { definitions, play: (name: string) => played.push(name) }, seen: () => false });
  assert.equal(definitions.sound('ExplosionNeutron')?.priority, 4);
  assert.ok(definitions.sound('HumveeEnter')!.type & ST.SHROUDED);
  director.fxSound('ExplosionNeutron', { x: 100, y: 100, z: 0 });
  director.fxSound('HumveeEnter', { x: 100, y: 100, z: 0 });
  assert.deepEqual(played, ['ExplosionNeutron']);
});

test('crate pickup audio respects the original player-only audience and shroud flags', () => {
  const rules = new Rules(JSON.parse(readFileSync(new URL('../../../assets/build/mvp-rules.json', import.meta.url), 'utf8')));
  const definitions = new AudioData(rules);
  definitions.addRules(JSON.parse(readFileSync(new URL('../../../assets/build/audio/audio-rules.json', import.meta.url), 'utf8')));
  const played: string[] = [];
  const director = Object.create(SoundDirector.prototype) as SoundDirector;
  let owner = 1, visible = true;
  Object.assign(director, {
    you: 0, game: { get: () => ({ owner }) },
    audio: { definitions, play: (name: string) => played.push(name) }, seen: () => visible,
  });
  const event = { t: 'crate' as const, id: 10, by: 11, x: 100, y: 100, z: 0, money: true };
  director.events([event, { ...event, money: false }]);
  assert.deepEqual(played, [], 'visible enemy pickups must not play player-only audio');
  owner = 0;
  director.events([event, { ...event, money: false }]);
  assert.deepEqual(played, ['CrateMoney', 'SalvageUpgrade']);
  visible = false;
  director.events([event, { ...event, money: false }]);
  assert.equal(played.length, 2, 'the owning player still obeys the shrouded flag');
});

test('power initiation uses its source position and audience while target audio stays at the target', () => {
  const rules = new Rules(JSON.parse(readFileSync(new URL('../../../assets/build/mvp-rules.json', import.meta.url), 'utf8')));
  const played: Array<{ name: string; position: unknown }> = [];
  const director = Object.create(SoundDirector.prototype) as SoundDirector;
  Object.assign(director, {
    you: 0, game: { templates: { rules } }, seen: () => true,
    audio: { definitions: new AudioData(rules), play: (name: string, position: unknown) => played.push({ name, position }) },
  });
  const source = { x: 200, y: 300, z: 12 };
  const event = { t: 'power' as const, slot: 1, power: 'SuperweaponCIAIntelligence', x: 900, y: 1000, source };
  director.events([event]);
  assert.deepEqual(played, [], 'CIA initiation is only audible to its owner');
  director.events([{ ...event, slot: 0 }]);
  assert.deepEqual(played, [{ name: 'CIAIntelligenceActivate', position: source }]);
  director.events([{ ...event, power: 'SuperweaponScudStorm' }]);
  assert.deepEqual(played[1], { name: 'ScudStormInitiated', position: source }, 'global SCUD warning remains audible to opponents at its source');
  director.events([{ ...event, slot: 0, power: 'SpecialPowerSpySatellite' }]);
  assert.deepEqual(played[2], { name: 'SpySatellite', position: { x: 900, y: 1000, z: 0 } });
});

test('burning audio follows its sound flags through visibility and extinction', () => {
  const rules = new Rules(JSON.parse(readFileSync(new URL('../../../assets/build/mvp-rules.json', import.meta.url), 'utf8')));
  const definitions = new AudioData(rules);
  const treeName = rules.names('Object').find((name) => rules.get('Object', name)!.modules('FlammableUpdate').some((m) => m.get('BurningSoundName') === 'GenericFireMediumLoop'));
  assert.ok(treeName);
  const tree = { id: 1, owner: -1, x: 100, y: 100, z: 0, dead: false, flame: 1, template: { block: rules.get('Object', treeName)! } };
  let visible = false, starts = 0, stops = 0;
  const director = Object.create(SoundDirector.prototype) as SoundDirector;
  Object.assign(director, {
    you: 0, game: { objects: [tree], get: () => tree }, burningLoops: new Map(), seen: () => visible,
    audio: { definitions, play: (name: string) => {
      assert.equal(name, 'GenericFireMediumLoop'); starts++;
      return { playing: true, stop() { this.playing = false; stops++; } };
    } },
  });
  const update = () => (director as unknown as { updateBurningLoops(): void }).updateBurningLoops();
  update(); assert.equal(starts, 0);
  visible = true; update(); update(); assert.equal(starts, 1);
  visible = false; update(); assert.equal(stops, 1);
  visible = true; update(); assert.equal(starts, 2);
  tree.flame = 2; update(); assert.equal(stops, 2, 'smoldering stops the active flame loop');
});

test('player-only FX audio requires the original owning object', () => {
  const rules = new Rules(JSON.parse(readFileSync(new URL('../../../assets/build/mvp-rules.json', import.meta.url), 'utf8')));
  const definitions = new AudioData(rules);
  definitions.addRules(JSON.parse(readFileSync(new URL('../../../assets/build/audio/audio-rules.json', import.meta.url), 'utf8')));
  const played: string[] = [];
  const director = Object.create(SoundDirector.prototype) as SoundDirector;
  Object.assign(director, { you: 0, audio: { definitions, play: (name: string) => played.push(name) }, seen: () => true });
  const pos = { x: 100, y: 100, z: 0 };
  director.fxSound('SalvageUpgrade', pos);
  director.fxSound('SalvageUpgrade', pos, 1);
  assert.deepEqual(played, []);
  director.fxSound('SalvageUpgrade', pos, 0);
  assert.deepEqual(played, ['SalvageUpgrade']);
});
