import { useEffect, useState } from 'react';
import {
  PRODUCT_OWNER_SETTING_KEYS,
  parseProductOwnerSetting,
  type ProductOwnerSettingKey,
  type ProductOwnerWire,
} from '../utils/productOwner.js';
import { useLoaded, useSave, type ListedProject } from './useProjectAutonomy.js';

/** The API calls of one client. Must keep its identity between renders. */
export interface ProductOwnerSource {
  get: (projectId: string) => Promise<ProductOwnerWire>;
  update: (projectId: string, data: Record<string, unknown>) => Promise<unknown>;
}

type Texts = Partial<Record<ProductOwnerSettingKey, string>>;

/** What the product owner section shows and saves, the same on web and mobile. */
export function useProductOwner(
  source: ProductOwnerSource,
  project: ListedProject | null | undefined,
  revision: unknown,
  onSaved?: () => void,
) {
  const { projectId, data: state, failed, reload } = useLoaded(source.get, project, revision);
  const { busy, problem, save } = useSave(reload, onSaved);
  /** Only what was typed, so that a refresh never undoes it. */
  const [typed, setTyped] = useState<Texts>({});
  useEffect(() => setTyped({}), [projectId]);

  const textOf = (key: ProductOwnerSettingKey) =>
    typed[key] ?? (state ? String(state.settings[key]) : '');
  const changed = PRODUCT_OWNER_SETTING_KEYS.filter(
    (key) => state && textOf(key).trim() !== String(state.settings[key]),
  );
  const parsed = changed.map((key) => [key, parseProductOwnerSetting(key, textOf(key))] as const);
  const error = parsed.flatMap(([, p]) => ('error' in p ? [p.error] : []))[0] ?? null;

  return {
    state,
    failed,
    reload,
    problem,
    locked: busy || !state?.canChange,
    textOf,
    setText: (key: ProductOwnerSettingKey, text: string) =>
      setTyped((was) => ({ ...was, [key]: text })),
    changed: changed.length > 0,
    error,
    saveSettings: async () => {
      if (error || !projectId) return;
      const productOwner = Object.fromEntries(
        parsed.flatMap(([key, p]) => ('value' in p ? [[key, p.value]] : [])),
      );
      if (await save(() => source.update(projectId, { autonomy: { productOwner } }))) setTyped({});
    },
  };
}
