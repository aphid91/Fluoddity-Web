/**
 * Give a button blade the full row, and tag it for the DOM tests.
 *
 * **THE LABEL COLUMN IS COLLAPSED, and it has to be.** Tweakpane lays every
 * blade out as a fixed label cell beside a value cell, so a button renders in
 * the right-hand third of the row -- which clipped "Auto-calibrate Physics Rate"
 * to "Auto-calibrate Physics R". Every button here has a label wide enough to
 * care, because each is a sentence rather than a word.
 *
 * Found STRUCTURALLY, not by class name: Tweakpane's own classes are minified
 * (`controls.ts` explains at length why the tooling never depends on them), and
 * what is stable is that the label is the blade's first child cell and holds no
 * control. Same traversal `perfLabels.ts` uses, and it fails soft the same way --
 * a Tweakpane change costs the full width, never a crash.
 *
 * SHARED BY EVERY SUCH BUTTON rather than copied into each: those of the
 * Preferences section, and the Light presets' in both apps.
 */
export function spanRow(element: HTMLElement, settingId: string): void {
  element.dataset['setting'] = settingId;
  const cells = [...element.children].filter(
    (cell): cell is HTMLElement => cell instanceof HTMLElement,
  );
  const label = cells.find((cell) => cell.querySelector('button') === null);
  if (label !== undefined) label.style.display = 'none';
  const value = cells.find((cell) => cell.querySelector('button') !== null);
  if (value !== undefined) value.style.width = '100%';
}
