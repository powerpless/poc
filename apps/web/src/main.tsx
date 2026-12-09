import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { FeedbackHost } from './Feedback.tsx';
import { Titlebar } from './Titlebar.tsx';
import { TooltipHost } from './Tooltip.tsx';
import '@fontsource-variable/inter';
import './styles.css';
import { initTheme } from './theme.ts';

initTheme();

createRoot(document.getElementById('root')!).render(
  <>
    <Titlebar />
    <App />
    <FeedbackHost />
    <TooltipHost />
  </>,
);
