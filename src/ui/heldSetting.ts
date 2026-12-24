/**
 * Which preference the user has hold of: its slider under a pressed pointer, or its
 * number being typed. A setting that moves by itself waits meanwhile, or it would
 * pull the handle away, and write over the number.
 */
export function watchHeldSetting(): () => string | null {
  const fieldOf = (target: EventTarget | null): string | null => {
    const key = (target as Element | null)?.closest?.('[data-setting]')?.getAttribute('data-setting');
    return key?.startsWith('prefs.') === true ? key.slice('prefs.'.length) : null;
  };
  let pressed: string | null = null;
  const release = (): void => {
    pressed = null;
  };
  window.addEventListener('pointerdown', (ev) => (pressed = fieldOf(ev.target)), true);
  window.addEventListener('pointerup', release, true);
  window.addEventListener('pointercancel', release, true);
  window.addEventListener('blur', release);
  return () =>
    pressed ??
    (document.activeElement instanceof HTMLInputElement ? fieldOf(document.activeElement) : null);
}
