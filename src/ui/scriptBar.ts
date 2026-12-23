/**
 * What says a script is being recorded, and ends it: a strip at the bottom, there
 * whether or not the panels are. `X` hides those, and is a likely thing to press
 * before recording a camera move.
 */
export class ScriptBar {
  private root: HTMLElement | null = null;
  private readonly onFinish: () => void;

  constructor(onFinish: () => void) {
    this.onFinish = onFinish;
  }

  update(recording: { readonly ticks: number } | null): void {
    if (recording === null) {
      this.root?.remove();
      this.root = null;
      return;
    }
    this.root ??= this.build();
    const text = `● Recording script: step ${recording.ticks.toLocaleString('en-US')}`;
    const label = this.root.firstElementChild!;
    if (label.textContent !== text) label.textContent = text;
  }

  private build(): HTMLElement {
    const root = document.createElement('div');
    root.id = 'fluoddity-script-bar';
    root.style.cssText =
      'position:fixed;bottom:12px;left:50%;transform:translateX(-50%);z-index:40;' +
      'display:flex;align-items:center;gap:10px;padding:8px 12px;border-radius:6px;' +
      'pointer-events:none;background:rgba(28,28,30,0.94);color:#ffb4ab;' +
      'border:1px solid rgba(255,255,255,0.12);box-shadow:0 6px 20px rgba(0,0,0,0.5);' +
      'font:11px system-ui,sans-serif;font-variant-numeric:tabular-nums;white-space:nowrap;';
    const finish = document.createElement('button');
    finish.type = 'button';
    finish.textContent = 'Finish';
    finish.style.cssText =
      'pointer-events:auto;cursor:pointer;padding:4px 10px;border-radius:4px;color:#e8e8ea;' +
      'background:rgba(255,255,255,0.10);border:1px solid rgba(255,255,255,0.15);font:inherit;';
    finish.addEventListener('click', () => {
      finish.blur();
      this.onFinish();
    });
    root.append(document.createElement('span'), finish);
    document.body.append(root);
    return root;
  }

  dispose(): void {
    this.update(null);
  }
}
