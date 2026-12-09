import { useEffect, useState } from 'react';
import type { ModelOption } from '@agent-hub/shared';
import { Select } from './Select.tsx';

/** Model picker: list from the CLI on the runner machine + "other model…" for a manual id. '' = CLI default. */
export function ModelSelect({ value, models, onChange, defaultLabel = 'По умолчанию (из CLI)' }: { value: string; models: ModelOption[]; onChange: (v: string) => void; defaultLabel?: string }) {
  const [custom, setCustom] = useState(false);
  useEffect(() => {
    setCustom(!!value && !models.some((m) => m.id === value));
  }, [models.length]);
  if (custom) {
    return (
      <div className="inline">
        <input value={value} onChange={(e) => onChange(e.target.value)} placeholder="идентификатор модели" autoFocus />
        <button type="button" onClick={() => setCustom(false)} disabled={!models.length}>
          Из списка
        </button>
      </div>
    );
  }
  return (
    <Select
      value={models.some((m) => m.id === value) ? value : ''}
      onChange={(e) => {
        if (e.target.value === '__custom__') return setCustom(true);
        onChange(e.target.value);
      }}
    >
      <option value="">{defaultLabel}</option>
      {models.map((m) => (
        <option key={m.id} value={m.id} title={m.description}>
          {m.label}
          {m.label !== m.id ? ` — ${m.id}` : ''}
        </option>
      ))}
      <option value="__custom__">Другая модель…</option>
    </Select>
  );
}
