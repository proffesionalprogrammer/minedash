import { Component } from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';

// Without a boundary, one component throwing while it renders unmounts the whole
// app — a blank window, with your servers still running behind it. App wraps
// each view in one (keyed by view, so switching tabs also clears the error).
export default class ErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('[MineDash] view crashed:', error, info?.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-center p-8 bg-[var(--c-base)]">
        <div className="p-4 bg-[var(--c-danger)]/10 rounded-2xl mb-4">
          <AlertTriangle size={28} className="text-[var(--c-danger)]" />
        </div>
        <h2 className="text-xl font-bold text-[var(--c-text-primary)]">This page hit an error</h2>
        <p className="text-sm font-medium text-[var(--c-text-secondary)] mt-2 max-w-md">
          Your servers aren't affected and keep running. Try the page again, or open another tab.
        </p>
        <p className="text-xs font-mono text-[var(--c-text-muted)] mt-3 max-w-md break-words">{String(this.state.error?.message || this.state.error)}</p>
        <button
          onClick={() => this.setState({ error: null })}
          className="mt-6 flex items-center gap-2 px-5 py-2.5 bg-[#00AF5C] hover:bg-[#00964F] text-white rounded-xl font-bold text-sm transition-colors"
        >
          <RotateCw size={16} /> Try again
        </button>
      </div>
    );
  }
}
