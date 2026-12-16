// Page-side API the runner drives. Plain JS, bundled into the page together with the component.
import { stats, reset } from './react-hook.js';

const errors = [];
/** React 18 only: whether React has removed the component, which it does after an uncaught error. */
let removed = () => false;

export function install({ createElement, Profiler, createRoot, target, exportName, version }) {
  const major = Number.parseInt(version, 10);
  if (major < 18) throw new Error(`PROVIT needs React 18 or newer, this component uses React ${version}`);
  const Component = exportName === 'default' ? target.default : (target[exportName] ?? (target.default && target.default[exportName]));
  if (typeof Component !== 'function' && typeof Component !== 'object') {
    throw new Error(`export "${exportName}" of the component module is not a component`);
  }
  globalThis.__provit = {
    reset,
    stats: () => JSON.parse(JSON.stringify(stats)),
    errors: () => (errors.length === 0 && removed() ? ['an error the app caught itself, after which React removed the component from the page'] : errors.slice()),
    mount(props) {
      return new Promise((resolve, reject) => {
        // A component that throws never reports a render: fail now instead of waiting for the run timeout.
        const failed = (error) => {
          const e = error instanceof Error ? error : new Error(String(error));
          errors.push(e.message);
          reject(e); // no effect once mounted: later throws are read from errors() after each interaction
        };
        // React 19 reports an uncaught error to onUncaughtError. React 18 has no such option and rethrows it to the window.
        if (major < 19) {
          addEventListener('error', (event) => {
            // Chrome reports this here too, but nothing was thrown: layout simply took another frame.
            if (event.error == null && /^ResizeObserver loop/.test(event.message)) return;
            failed(event.error ?? event.message);
          });
        }
        const root = createRoot(document.getElementById('root'), major < 19 ? {} : { onUncaughtError: failed });
        if (major < 19) {
          // The app can catch what React 18 rethrows (around flushSync), but React has still emptied the root.
          removed = () => root._internalRoot?.current.memoizedState?.element === null;
        }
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
