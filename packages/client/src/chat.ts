import type { CommunicationMessage } from '@gw/protocol/index.ts';
import type { Connection } from './net.ts';

/** Multiplayer communication stays outside the deterministic simulation. */
export class Chat {
  private readonly log = document.createElement('div');
  private readonly form = document.createElement('form');
  private readonly input = document.createElement('input');
  private readonly label = document.createElement('span');
  private allies = false;
  private readonly net: Connection;

  constructor(net: Connection) {
    this.net = net;
    this.log.className = 'game-chat-log';
    this.log.setAttribute('role', 'log');
    this.log.setAttribute('aria-live', 'polite');
    this.form.className = 'game-chat-form';
    this.form.hidden = true;
    this.input.maxLength = 256;
    this.input.setAttribute('aria-label', 'Chat message');
    this.input.autocomplete = 'off';
    this.form.append(this.label, this.input);
    document.body.append(this.log, this.form);
    this.form.addEventListener('submit', (event) => {
      event.preventDefault();
      const text = this.input.value.trim();
      if (text) this.net.send({ t: 'chat', text, allies: this.allies });
      this.close();
    });
    this.input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); this.close(); }
      if (event.key === 'Tab') { event.preventDefault(); this.allies = !this.allies; this.updateLabel(); }
    });
    window.addEventListener('keydown', (event) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.key === 'Enter' || event.key === 'Backspace') {
        event.preventDefault();
        this.open(event.key === 'Backspace');
      }
    });
    net.on((message) => { if (message.t === 'chat') this.receive(message); });
  }

  open(allies = false): void {
    this.allies = allies;
    this.updateLabel();
    this.form.hidden = false;
    this.input.focus();
  }

  private updateLabel(): void { this.label.textContent = this.allies ? 'Allies:' : 'Everyone:'; }
  private close(): void { this.input.value = ''; this.input.blur(); this.form.hidden = true; }

  receive(message: Extract<CommunicationMessage, { t: 'chat' }>): void {
    const line = document.createElement('div');
    line.textContent = `${message.allies ? '[Allies] ' : ''}${message.name}: ${message.text}`;
    this.log.append(line);
    while (this.log.childElementCount > 8) this.log.firstElementChild?.remove();
    setTimeout(() => line.remove(), 15000);
  }
}
