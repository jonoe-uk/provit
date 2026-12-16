// Page-side API the runner drives. Plain JS, bundled into the page together with the component.
import { stats, reset, sequence } from './react-hook.js';

const seqNow = () => sequence();

const frames = (n) =>
  new Promise((resolve) => {
    const step = () => (n-- <= 0 ? resolve() : requestAnimationFrame(step));
    step();
  });

/** Waits until two frames pass with no new commit, so effects that set state are included. */
async function settle() {
  for (let i = 0; i < 50; i++) {
    const before = seqNow();
    await frames(2);
    if (before === seqNow()) return;
  }
}

const errors = [];

export function install({ createElement, Profiler, createRoot, target, exportName, version }) {
  // onUncaughtError (how a throw during an interaction is noticed) exists from React 19.
  if (Number.parseInt(version, 10) < 19) throw new Error(`PROVIT needs React 19 or newer, this component uses React ${version}`);
  const Component = exportName === 'default' ? target.default : (target[exportName] ?? (target.default && target.default[exportName]));
  if (typeof Component !== 'function' && typeof Component !== 'object') {
    throw new Error(`export "${exportName}" of the component module is not a component`);
  }
  globalThis.__provit = {
    reset,
    settle,
    stats: () => JSON.parse(JSON.stringify(stats)),
    errors: () => errors.slice(),
    mount(props) {
      return new Promise((resolve, reject) => {
        let first = true;
        // A component that throws never reports a render: fail now instead of waiting for the run timeout.
        const root = createRoot(document.getElementById('root'), {
          onUncaughtError: (error) => {
            const e = error instanceof Error ? error : new Error(String(error));
            errors.push(e.message);
            reject(e); // no effect once mounted: later throws are read from errors() after each interaction
          },
        });
        root.render(
          createElement(
            Profiler,
            {
              id: 'provit',
              onRender: (_id, _phase, actualDuration) => {
                stats.renderTime += actualDuration;
                if (first) {
                  first = false;
                  resolve();
                }
              },
            },
            createElement(Component, props),
          ),
        );
      }).then(settle);
    },
  };
}
