import { Component, type ReactNode, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { linkClicked } from './links';
import './styles.css';

// Links: pull requests open in Orca's browser, an event's Join in the default one (`links.ts`).
document.addEventListener('click', (e) => linkClicked(e));

/** A part of the panel that throws on data nobody expected says so, never a blank panel. */
class Failed extends Component<{ children: ReactNode }, { error: string | null }> {
  state: { error: string | null } = { error: null };
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  render() {
    if (this.state.error === null) return this.props.children;
    return (
      <section className="alerts" aria-label="Problems" role="status">
        <ul>
          <li className="is-bad">
            The panel failed to draw ({this.state.error}). Reopening the panel tries again.
          </li>
        </ul>
      </section>
    );
  }
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <Failed>
        <App />
      </Failed>
    </StrictMode>,
  );
}
