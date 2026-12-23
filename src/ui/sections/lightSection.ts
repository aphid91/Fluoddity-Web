/**
 * The Light tab: every Light setting, and the presets that move them together.
 *
 * On screen only while Light view is, which `settingsSection.ts` sees to. The
 * checkbox that opens it stays in Preferences > Display.
 */

import type { FolderApi } from 'tweakpane';
import type { Status } from '../../orchestrator/commands.ts';
import { type ControlBinding, addControl } from '../controls.ts';
import { PREFS, grouped, settingFor } from '../settingsSpec.ts';
import { addAdvancedToggle } from '../advancedToggle.ts';
import { type LightPresetControl, addLightPresets } from '../lightPresetControl.ts';
import { type SectionContext, type SectionHandle, bindingsOnly } from './section.ts';

export const isLightGroup = (group: string): boolean => group.startsWith('Light');

export function buildLightSection(
  folder: FolderApi,
  status: Status,
  ctx: SectionContext,
): SectionHandle {
  const bindings: ControlBinding[] = [];
  const advanced = ctx.advancedFor('advancedLight');
  let presets: LightPresetControl | null = null;

  addAdvancedToggle(folder, 'advancedLight', ctx);
  for (const [group, settings] of grouped(advanced, [PREFS])) {
    if (!isLightGroup(group)) continue;
    const sub = folder.addFolder({ title: group, expanded: true });
    (sub.element as HTMLElement).dataset['group'] = group;
    // Above the sliders it moves, all of them at once.
    if (group === 'Light') {
      presets = addLightPresets(sub, {
        editable: advanced,
        apply: (chosen) => {
          for (const [field, value] of Object.entries(chosen)) {
            const setting = settingFor(PREFS, field);
            if (setting !== null) ctx.send({ kind: 'editSetting', setting, value });
          }
        },
        help: (element, title, body) => ctx.tooltip.attach(element, { title, body }),
      });
    }
    for (const setting of settings) bindings.push(addControl(sub, setting, status, ctx));
  }

  const inner = bindingsOnly(bindings);
  return {
    ...inner,
    refresh: (s, input) => {
      inner.refresh(s, input);
      // `editPrefs` is empty while the panel is shut.
      if ('lightRatio' in s.editPrefs) presets?.refresh(s.editPrefs);
    },
  };
}
