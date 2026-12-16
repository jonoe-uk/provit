// Runs in the page BEFORE React loads. React announces every commit to a global DevTools hook;
// this one counts which components actually re-rendered (not just how many commits there were),
// the way the React DevTools profiler does. Plain JS: it is bundled into the page, not run in Node.
//
// A fibre "performed work" in a commit when its PerformedWork flag is set. Subtrees React skipped keep
// the same child pointer as the previous tree, so (like DevTools) the walk does not descend into them:
// their flags are stale, left over from when they last rendered.

const PERFORMED_WORK = 1;
// FunctionComponent, ClassComponent, ForwardRef, SimpleMemoComponent. Host elements and wrappers do not count.
const COMPONENT_TAGS = new Set([0, 1, 11, 15]);

export const stats = { commits: 0, renders: 0, renderTime: 0, components: {} };
let commitSeq = 0;
/** Counts every commit since the page loaded; reset() does not touch it, so settle() can watch it. */
export const sequence = () => commitSeq;

export function reset() {
  stats.commits = 0;
  stats.renders = 0;
  stats.renderTime = 0;
  stats.components = {};
}

function nameOf(fiber) {
  const t = fiber.type;
  if (!t) return 'Anonymous';
  return t.displayName || t.name || (t.render && (t.render.displayName || t.render.name)) || 'Anonymous';
}

function count(fiber) {
  if (!COMPONENT_TAGS.has(fiber.tag)) return;
  stats.renders++;
  const entry = (stats.components[nameOf(fiber)] ||= { renders: 0, selfMs: 0 });
  entry.renders++;
  // Only a profiling build records it; this is the component's own render time, children excluded.
  if (typeof fiber.selfBaseDuration === 'number') entry.selfMs += fiber.selfBaseDuration;
}

function mountTree(fiber) {
  for (let f = fiber; f; f = f.sibling) {
    count(f);
    if (f.child) mountTree(f.child);
  }
}

function updateTree(next, prev) {
  if (next.child === prev.child) return; // React skipped this subtree
  for (let f = next.child; f; f = f.sibling) {
    if (f.alternate) {
      if (f.flags & PERFORMED_WORK) count(f);
      updateTree(f, f.alternate);
    } else {
      count(f);
      if (f.child) mountTree(f.child);
    }
  }
}

globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
  supportsFiber: true,
  inject: () => 1,
  checkDCE() {},
  onCommitFiberUnmount() {},
  onPostCommitFiberRoot() {},
  onCommitFiberRoot(_rendererId, root) {
    commitSeq++;
    stats.commits++;
    const current = root.current;
    if (!current.alternate) mountTree(current.child);
    else updateTree(current, current.alternate);
  },
};
