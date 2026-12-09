import { Monitor, Moon, Sun } from 'lucide-react';
import { useThemePreference, type ThemePreference } from '../theme/themePreference';

const OPTIONS: Array<{ value: ThemePreference; label: string; Icon: typeof Sun }> = [
  { value: 'system', label: 'System', Icon: Monitor },
  { value: 'dark', label: 'Dark', Icon: Moon },
  { value: 'light', label: 'Light', Icon: Sun },
];

/** Theme picker for Settings: follow the system, or force dark or light. */
export default function AppearanceSettings() {
  const [preference, setPreference] = useThemePreference();
  return (
    <div className="bg-gray-800 rounded-xl p-4 space-y-3">
      <h4 id="appearance-heading" className="text-sm font-medium text-gray-300">
        Appearance
      </h4>
      <div
        role="radiogroup"
        aria-labelledby="appearance-heading"
        className="inline-flex rounded-lg border border-gray-700 bg-gray-900 p-0.5"
      >
        {OPTIONS.map(({ value, label, Icon }) => {
          const active = preference === value;
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => setPreference(value)}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors ${
                active ? 'bg-gray-700 text-gray-100' : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              <Icon size={14} aria-hidden />
              {label}
            </button>
          );
        })}
      </div>
      <p className="text-xs text-gray-500">
        System follows your device setting. Saved on this device. Code mode stays dark.
      </p>
    </div>
  );
}
