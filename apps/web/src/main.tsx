import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { FeedbackHost } from './Feedback.tsx';
import './styles.css';
import { initTheme } from './theme.ts';

initTheme();

createRoot(document.getElementById('root')!).render(
  <>
    <App />
    <FeedbackHost />
  </>,
);
