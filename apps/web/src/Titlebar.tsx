// Desktop app only: the window has no system title bar, so the page draws one (draggable, in the theme's
// colours); Windows draws the min / max / close buttons over its right end. The former menu bar items live in
// the menu button on the left.
import * as Menu from '@radix-ui/react-dropdown-menu';
import { Icon } from './Icon.tsx';
import { useAppearance } from './theme.ts';

type Action = 'settings' | 'hub' | 'browser' | 'logs' | 'reload' | 'devtools' | 'quit';
interface DesktopBridge {
  desktop?: { titlebarHeight: number };
  action?: (a: Action) => Promise<unknown>;
}
export const desktop = (): DesktopBridge | null => {
  const b = (window as unknown as { agentHub?: DesktopBridge }).agentHub;
  return b?.desktop ? b : null;
};

export function Titlebar() {
  const look = useAppearance();
  const d = desktop();
  if (!d) return null;
  const act = (a: Action) => () => void d.action?.(a);
  return (
    <div className="titlebar">
      <Menu.Root>
        <Menu.Trigger asChild>
          <button className="titlebar-menu" aria-label="Меню приложения">
            <Icon name="menu" size={15} />
            <span>Agent Hub</span>
            <Icon name="down" size={13} />
          </button>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content className="menu" sideOffset={4} align="start">
            <Menu.Item className="menu-item" onSelect={act('settings')}>
              <Icon name="sliders" size={15} /> Настройки приложения
            </Menu.Item>
            <Menu.Item className="menu-item" onSelect={act('browser')}>
              <Icon name="external" size={15} /> Открыть в браузере
            </Menu.Item>
            <Menu.Item className="menu-item" onSelect={act('logs')}>
              <Icon name="folder" size={15} /> Журналы
            </Menu.Item>
            <Menu.Separator className="menu-sep" />
            <Menu.Item className="menu-item" onSelect={look.toggle}>
              <Icon name={look.resolved === 'dark' ? 'sun' : 'moon'} size={15} /> {look.resolved === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
            </Menu.Item>
            <Menu.Item className="menu-item" onSelect={act('reload')}>
              <Icon name="refresh" size={15} /> Перезагрузить
              <span className="menu-kbd">Ctrl+R</span>
            </Menu.Item>
            <Menu.Item className="menu-item" onSelect={act('devtools')}>
              <Icon name="code" size={15} /> Инструменты разработчика
            </Menu.Item>
            <Menu.Separator className="menu-sep" />
            <Menu.Item className="menu-item danger" onSelect={act('quit')}>
              <Icon name="power" size={15} /> Выход
            </Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
      <div className="titlebar-drag" />
    </div>
  );
}
