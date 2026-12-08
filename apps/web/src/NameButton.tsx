import { useState } from 'react';

/**
 * "+ New …" button that asks for a name inline. window.prompt() does not work in the desktop app (Electron),
 * so names are entered in the page: button → field → Enter / "Создать", Esc / "Отмена".
 */
export function NameButton({
  label,
  placeholder,
  submitLabel = 'Создать',
  className = 'primary',
  allowEmpty = false,
  onSubmit,
}: {
  label: string;
  placeholder: string;
  submitLabel?: string;
  className?: string;
  allowEmpty?: boolean;
  onSubmit: (name: string) => unknown | Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  if (!open) {
    return (
      <button type="button" className={className} onClick={() => setOpen(true)}>
        {label}
      </button>
    );
  }
  const submit = async () => {
    if (!name.trim() && !allowEmpty) return;
    setBusy(true);
    try {
      await onSubmit(name.trim());
      setName('');
      setOpen(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="name-button"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <input
        autoFocus
        value={name}
        placeholder={placeholder}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && (setOpen(false), setName(''))}
        maxLength={200}
      />
      <button type="submit" className="primary small" disabled={busy || (!name.trim() && !allowEmpty)}>
        {submitLabel}
      </button>
      <button type="button" className="ghost small" onClick={() => (setOpen(false), setName(''))}>
        Отмена
      </button>
    </form>
  );
}
