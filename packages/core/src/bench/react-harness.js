// Page-side API the runner drives. Plain JS, bundled into the page together with the component.
import { stats, reset } from './react-hook.js';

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
    stats: () => JSON.parse(JSON.stringify(stats)),
    errors: () => errors.slice(),
    mount(props) {
      return new Promise((resolve, reject) => {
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
              onRender: () => resolve(), // the first commit; resolving again does nothing
            },
            createElement(Component, props),
          ),
        );
      });
    },
  };
}
