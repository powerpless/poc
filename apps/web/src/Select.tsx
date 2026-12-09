// Drop-in replacement for <select> built on Radix Select: same children (<option value>…</option>) and the same
// onChange(e) with e.target.value, but a dropdown styled like the app (theme colours, animation, keyboard
// navigation, type-ahead) instead of the OS list.
import * as RS from '@radix-ui/react-select';
import { Children, isValidElement, type ReactNode } from 'react';
import { Icon } from './Icon.tsx';

// Radix reserves '' for "no value"; options with an empty value are mapped to this sentinel.
const EMPTY = '__empty__';
const enc = (v: unknown) => (v === '' || v == null ? EMPTY : String(v));
const dec = (v: string) => (v === EMPTY ? '' : v);

interface Opt {
  value: string;
  label: ReactNode;
  disabled?: boolean;
  title?: string;
}

function collect(children: ReactNode, out: Opt[] = []): Opt[] {
  Children.forEach(children, (c) => {
    if (!isValidElement(c)) return;
    const props = c.props as { value?: unknown; children?: ReactNode; disabled?: boolean; title?: string };
    if (c.type === 'option') out.push({ value: enc(props.value ?? (typeof props.children === 'string' ? props.children : '')), label: props.children, disabled: props.disabled, title: props.title });
    else if (props.children) collect(props.children, out);
  });
  return out;
}

export function Select({
  value,
  onChange,
  children,
  disabled,
  title,
  className = '',
  'aria-label': ariaLabel,
}: {
  value: string | number | undefined | null;
  // Same shape as a native change event for the handlers that read e.target.value.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onChange?: (e: any) => void;
  children: ReactNode;
  disabled?: boolean;
  title?: string;
  className?: string;
  'aria-label'?: string;
}) {
  const options = collect(children);
  const current = enc(value);
  const selected = options.find((o) => o.value === current);
  return (
    <RS.Root
      value={selected ? current : undefined}
      disabled={disabled}
      onValueChange={(v) => {
        const val = dec(v);
        onChange?.({ target: { value: val }, currentTarget: { value: val } });
      }}
    >
      <RS.Trigger className={`select-trigger ${className}`} title={title} aria-label={ariaLabel ?? title}>
        <span className="select-value">{selected ? selected.label : <span className="muted">—</span>}</span>
        <RS.Icon className="select-chevron">
          <Icon name="down" size={15} />
        </RS.Icon>
      </RS.Trigger>
      <RS.Portal>
        <RS.Content className="select-content" position="popper" sideOffset={4} collisionPadding={8}>
          <RS.ScrollUpButton className="select-scroll">
            <Icon name="up" size={14} />
          </RS.ScrollUpButton>
          <RS.Viewport className="select-viewport">
            {options.map((o) => (
              <RS.Item key={o.value} value={o.value} disabled={o.disabled} className="select-item" title={o.title}>
                <RS.ItemText>{o.label}</RS.ItemText>
                <RS.ItemIndicator className="select-check">
                  <Icon name="check" size={14} />
                </RS.ItemIndicator>
              </RS.Item>
            ))}
          </RS.Viewport>
          <RS.ScrollDownButton className="select-scroll">
            <Icon name="down" size={14} />
          </RS.ScrollDownButton>
        </RS.Content>
      </RS.Portal>
    </RS.Root>
  );
}
