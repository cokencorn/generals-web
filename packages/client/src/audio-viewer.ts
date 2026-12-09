/**
 * Dev viewer for the audio system: /audio-viewer.html?event=CrusaderTankWeapon
 * Plays AudioEvents (optionally positioned relative to a listener at the origin), DialogEvents,
 * EVA events per side and music. `window.audio` exposes the AudioSystem for automation.
 */
import { Rules, type RulesJson } from '@gw/sim/rules.ts';
import { fetchGameFile, fetchJson } from './data.ts';
import { AudioSystem, type AudioHandle } from './audio/index.ts';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const status = $<HTMLDivElement>('status');
const eventInput = $<HTMLInputElement>('event');
const dialogInput = $<HTMLInputElement>('dialog');
const evaSelect = $<HTMLSelectElement>('eva');

const rules = new Rules(await fetchJson<RulesJson>('/build/mvp-rules.json'));
const audio = new AudioSystem(rules, fetchGameFile);
(window as unknown as { audio: AudioSystem }).audio = audio;
audio.setListener(0, 0, 50, Math.PI / 2);

await audio.ready;
const defs = audio.definitions;
const fill = (list: HTMLElement, names: string[]): void => {
  list.replaceChildren(
    ...names.sort().map((n) => {
      const o = document.createElement('option');
      o.value = n;
      o.textContent = n;
      return o;
    }),
  );
};
fill($('events'), defs.names('AudioEvent'));
fill($('dialogs'), defs.names('DialogEvent'));
fill(evaSelect, defs.names('EvaEvent'));
eventInput.value = new URLSearchParams(location.search).get('event') ?? 'CrusaderTankVoiceSelect';

const handles: AudioHandle[] = [];
document.addEventListener('pointerdown', () => audio.unlock(), { capture: true });
$('unlock').onclick = () => audio.unlock();
$('play').onclick = () => {
  const at = $<HTMLInputElement>('positional').checked
    ? { x: Number($<HTMLInputElement>('px').value), y: Number($<HTMLInputElement>('py').value), z: 0 }
    : undefined;
  const h = audio.play(eventInput.value.trim(), at);
  if (h) {
    handles.push(h);
  }
};
$('stop-loops').onclick = () => {
  handles.splice(0).forEach((h) => h.stop());
};
$('stop-all').onclick = () => audio.stopAll();
$('speak').onclick = () => audio.speak(dialogInput.value.trim());
for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-side]')) {
  button.onclick = () => audio.eva(evaSelect.value, button.dataset['side'] ?? 'America');
}
$('music-play').onclick = () => audio.playMusic($<HTMLSelectElement>('music-side').value || undefined);
$('music-stop').onclick = () => audio.stopMusic();
for (const key of ['master', 'sfx', 'voice', 'music'] as const) {
  $<HTMLInputElement>(`vol-${key}`).oninput = (e) => audio.setVolumes({ [key]: Number((e.target as HTMLInputElement).value) });
}

let last = performance.now();
function frame(now: number): void {
  audio.update((now - last) / 1000);
  last = now;
  status.textContent =
    `active voices: ${audio.activeVoices}\n` +
    `playing: ${audio.activeEvents.join(', ') || '-'}\n` +
    `music: ${audio.currentMusic ?? '-'}\n` +
    `compressed (Opus/WebM): ${audio.compressed}\n` +
    `files requested: ${audio.requestedUrls.length}; last: ${audio.requestedUrls.slice(-3).join('  ')}`;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
