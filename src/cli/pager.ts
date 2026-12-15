import type { Action } from '../core/meter-nav.js';

export class Pager {
  offset = 0;
  size = 1;
  length = 0;

  move(action: Action) {
    const moves: Partial<Record<Action, number>> = { up: -1, down: 1, pageup: -this.size, pagedown: this.size,
      top: -this.length, bottom: this.length };
    const delta = moves[action];
    if (delta === undefined) return false;
    this.offset = Math.max(0, Math.min(this.offset + delta, this.length - this.size));
    return true;
  }

  page(lines: string[], size: number) {
    this.size = Math.max(1, size);
    this.length = lines.length;
    this.offset = Math.max(0, Math.min(this.offset, lines.length - this.size));
    return lines.slice(this.offset, this.offset + this.size);
  }

  get hint() {
    return this.length > this.size ? ` · PgUp/PgDn ${this.offset + 1}–${this.offset + this.size}/${this.length}` : '';
  }
}

// Disable line wrap just for the repaint. A long row must never scroll the alternate screen.
export function paintScreen(lines: string[]) {
  const rows = lines.slice(0, process.stdout.rows || 30);
  process.stdout.write('\x1b[?7l\x1b[H' + rows.map(l => l + '\x1b[K').join('\r\n') + '\x1b[J\x1b[?7h');
}
