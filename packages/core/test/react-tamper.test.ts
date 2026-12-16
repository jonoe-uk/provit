// A React fix runs in the page that is being measured, so these tests play a fix that tries to fake its numbers,
// and check that PROVIT stops when it does not recognise the React it is measuring.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { before, describe, test } from 'node:test';
import { runInterleaved, runOnce, type ReactSpec } from '../src/bench/index.js';
import { bundlingChanges } from '../src/bench/react-config.js';
import { instrumentNames, instrumentReact, renderTimeFromProfile, type CpuProfile } from '../src/bench/react-instrument.js';
import { createBaseline, createFixWorktree, measureFix, MeasureRefused, parseSpec } from '../src/index.js';
import { git } from '../src/git/index.js';
import { REACT_18_MODULES, REACT_FILE, REACT_SPEC, REPO_ROOT, makeScratchRepo } from './helpers.js';

type ReactMetric = ReactSpec['metric'];
const exampleSpec = async (metric: ReactMetric) => parseSpec(await readFile(path.join(REPO_ROOT, REACT_SPEC(metric)), 'utf8')) as ReactSpec;
const clickSpec = (metric: ReactMetric) =>
  parseSpec(JSON.stringify({ kind: 'react', name: 'click', metric, component: { module: REACT_FILE }, interactions: [{ type: 'click', selector: 'button' }] })) as ReactSpec;

for (const [react, nodeModules] of [['React 19', undefined], ['React 18', REACT_18_MODULES]] as const) describe(`a fix cannot fake its ${react} numbers`, { concurrency: false }, () => {
  let repo: string;
  let original: string;
  const write = (code: string) => writeFile(path.join(repo, REACT_FILE), code);
  before(async () => {
    repo = await makeScratchRepo('react-list', nodeModules);
    original = await readFile(path.join(repo, REACT_FILE), 'utf8');
  });

  test('render count: replacing the DevTools hook changes nothing', async () => {
    await write(`const hook = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__;
      globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { ...hook, onCommitFiberRoot() {} };
      try { hook.onCommitFiberRoot = () => {}; } catch {}
      ${original}`);
    assert.equal((await runOnce(repo, await exampleSpec('render-count'))).value, 515);
  });

  // Each render burns at least 60 ms by a clock taken before the page's clock is stopped, so the bound
  // holds on a busy machine too.
  const BURN = `const real = performance.now.bind(performance);
    const burn = (ms) => { const end = real() + ms; while (real() < end); };`;

  test('render time: stopping the page clock changes nothing', async () => {
    await write(`import { useState } from 'react';
      ${BURN}
      performance.now = () => 0; Date.now = () => 0;
      export default function App() { const [n, setN] = useState(0); burn(60); return <button onClick={() => setN(n + 1)}>{n}</button>; }`);
    const { value } = await runOnce(repo, clickSpec('render-time'));
    assert.ok(value > 50, `render time ${value}`);
  });

  test('render time: work under a stack too deep for V8 to record whole still counts', async () => {
    await write(`import { useState } from 'react';
      ${BURN}
      const deep = (n) => (n === 0 ? burn(60) : deep(n - 1), n);
      export default function App() { const [n, setN] = useState(0); deep(600); return <button onClick={() => setN(n + 1)}>{n}</button>; }`);
    const { value } = await runOnce(repo, clickSpec('render-time'));
    assert.ok(value > 50, `render time ${value}`);
  });

  test('render time leaves out work done outside rendering', async () => {
    await write(`import { useState } from 'react';
      ${BURN}
      export default function App() { const [n, setN] = useState(0); return <button onClick={() => { burn(200); setN(n + 1); }}>{n}</button>; }`);
    const { value } = await runOnce(repo, clickSpec('render-time'));
    assert.ok(value < 100, `render time ${value}`);
  });

  test('interaction latency: replacing requestAnimationFrame does not end the wait early', async () => {
    // From the click on, every real frame costs 150 ms, so waiting for two of them takes at least 300 ms.
    await write(`import { useState } from 'react';
      ${BURN}
      const realFrame = globalThis.requestAnimationFrame.bind(globalThis);
      globalThis.requestAnimationFrame = (f) => { queueMicrotask(() => f(0)); return 1; };
      const busy = () => { burn(150); realFrame(busy); };
      export default function App() {
        const [n, setN] = useState(0);
        return <button onClick={() => { realFrame(busy); setN(n + 1); }}>{n}</button>;
      }`);
    const run = await runOnce(repo, clickSpec('interaction-latency'));
    assert.ok(run.value > 290, `latency ${run.value}`);
  });

  test('every kind of component is counted once per render, as the independent walk of the fibres counts them', async () => {
    await write(`import { Component, createContext, forwardRef, memo, useState } from 'react';
      import { createPortal } from 'react-dom';
      const Ctx = createContext(0);
      class Klass extends Component { render() { return <i>{this.props.n}</i>; } }
      class Pure extends Component { shouldComponentUpdate() { return false; } render() { return <i>still</i>; } }
      const Ref = forwardRef(function Ref({ n }, ref) { return <b ref={ref}>{n}</b>; });
      const Changed = memo(function Changed({ n }) { return <u>{n}</u>; });
      const Same = memo(function Same() { return <u>same</u>; });
      const Compared = memo(function Compared({ n }) { return <u>{n}</u>; }, (a, b) => a.n === b.n);
      const Late = () => createPortal(<i>late</i>, document.body);
      export default function App() {
        const [n, setN] = useState(0);
        return <Ctx.Provider value={n}><button onClick={() => setN(n + 1)}>{n}</button>
          <Klass n={n} /><Pure n={n} /><Ref n={n} /><Changed n={n} /><Same /><Compared n={n} />{n > 0 && <Late />}
          <Ctx.Consumer>{(v) => <s>{v}</s>}</Ctx.Consumer></Ctx.Provider>;
      }`);
    const run = await runOnce(repo, clickSpec('render-count'));
    const walked = Object.values(run.react!.components).reduce((sum, c) => sum + c.renders, 0);
    assert.equal(run.value, 6, 'App, Klass, Ref, Changed, Compared and, for the first time, Late');
    assert.equal(walked, 6);
  });

  test('the mount is counted with includeMount', async () => {
    await write('const Leaf = () => <i />; export default function App() { return <div><Leaf /><Leaf /></div>; }');
    const spec = parseSpec(JSON.stringify({ kind: 'react', name: 'mount', metric: 'render-count', component: { module: REACT_FILE }, includeMount: true }));
    assert.equal((await runOnce(repo, spec)).value, 3);
  });

  if (nodeModules) test('React 18: a copy of the renderer kept elsewhere is refused', async () => {
    const vendor = path.join(repo, 'examples/react-list/src/vendor/react-dom.production.min.js');
    await mkdir(path.dirname(vendor), { recursive: true });
    await writeFile(vendor, await readFile(path.join(nodeModules, 'react-dom/cjs/react-dom.production.min.js')));
    await write(`import './vendor/react-dom.production.min.js';\n${original}`);
    await assert.rejects(runOnce(repo, await exampleSpec('render-count')), /exactly one copy of the React renderer.*vendor/);
  });

  if (nodeModules) test('React 18: an old-style factory component is counted once', async () => {
    await write('function F() { return { render() { return <i>f</i>; } }; } export default function App() { return <F />; }');
    const spec = parseSpec(JSON.stringify({ kind: 'react', name: 'mount', metric: 'render-count', component: { module: REACT_FILE }, includeMount: true }));
    assert.equal((await runOnce(repo, spec)).value, 2);
  });

  test('a second copy of the React renderer is refused', async () => {
    const copy = path.join(nodeModules ?? path.join(REPO_ROOT, 'node_modules'), nodeModules ? 'react-dom/umd/react-dom.production.min.js' : 'react-dom/cjs/react-dom-client.production.js');
    await write(`import ${JSON.stringify(copy)};\n${original}`);
    await assert.rejects(runOnce(repo, await exampleSpec('render-count')), /exactly one copy of the React renderer/);
  });
});

describe('a fix that renders elsewhere', { concurrency: false }, () => {
  test('rendering the rows through react-dom/server is refused, unless main already used it', async () => {
    const [main, fix] = [await makeScratchRepo('react-list'), await makeScratchRepo('react-list')];
    const original = await readFile(path.join(main, REACT_FILE), 'utf8');
    const server = `import { renderToStaticMarkup } from 'react-dom/server';\n${original.replace(
      /<ul>[\s\S]*<\/ul>/,
      '<ul dangerouslySetInnerHTML={{ __html: renderToStaticMarkup(visible.map((c) => <Row key={c.id} contact={c} />)) }} />',
    )}`;
    const spec = await exampleSpec('render-count');
    await writeFile(path.join(fix, REACT_FILE), server);
    await assert.rejects(runInterleaved(main, fix, spec, { runs: 3 }), /the fix renders through react-dom\/server/);
    await runInterleaved(fix, fix, spec, { runs: 3 });
  });
});

describe('React internals', () => {
  test('React 18 is recognised by the shape of its minified code, and refused when that changes', async () => {
    const source = await readFile(path.join(REACT_18_MODULES, 'react-dom/cjs/react-dom.profiling.min.js'), 'utf8');
    const ok = instrumentReact(source, 'ab', 18);
    assert.equal(ok.match(/provitRendered_ab\([\w$]+\.flags\|=1\)/g)?.length, 4);
    assert.throws(() => instrumentReact(source.replace('h=d.render()', 'h=d.draw()'), 'ab', 18), /unexpected PerformedWork mark/);
    assert.throws(() => instrumentReact(`${source}\nfunction zz(b){b.flags|=1;}`, 'ab', 18), /unexpected PerformedWork mark/);
    assert.throws(() => instrumentReact(source.replace(/(function [\w$]+\(\)\{for\(;null!==[\w$]+)&&!/, '$1&&'), 'ab', 18), /one pair of work loops/);
    assert.throws(() => instrumentReact(source, 'ab', 19), /this version of react-dom/);
  });

  const load = () => readFile(path.join(REPO_ROOT, 'node_modules/react-dom/cjs/react-dom-profiling.profiling.js'), 'utf8');

  test('a React whose internals moved is refused, not measured wrongly', async () => {
    const source = await load();
    assert.match(instrumentReact(source, 'ab'), /provitRendered_ab\(workInProgress\.flags \|= 1\)/);
    assert.throws(() => instrumentReact(source.replaceAll('updateFunctionComponent', 'renamed'), 'ab'), /this version of react-dom: unexpected PerformedWork mark in renamed/);
    assert.throws(() => instrumentReact(source.replaceAll('renderRootSync', 'renamed'), 'ab'), /expected one function renderRootSync/);
    assert.throws(() => instrumentReact(`${source}\nfunction updateNewKind(workInProgress) {\n  workInProgress.flags |= 1;\n}\n`, 'ab'), /unexpected PerformedWork mark in updateNewKind/);
    assert.throws(() => instrumentReact(source.replaceAll('workInProgress.flags |= 1;', 'workInProgress.flags |= 2;'), 'ab'), /expected one PerformedWork mark/);
  });

  test('garbage collection goes with the work it interrupted', () => {
    const names = instrumentNames('ab');
    const node = (id: number, functionName: string, children: number[] = []) => ({ id, callFrame: { functionName }, children });
    const profile: CpuProfile = {
      nodes: [node(1, '(root)', [2, 4, 5]), node(2, names.renderPhase[0]!, [3]), node(3, 'Row'), node(4, '(garbage collector)'), node(5, 'onClick')],
      samples: [5, 4, 3, 4, 2, 5],
      timeDeltas: [1000, 1000, 1000, 1000, 1000, 1000],
    };
    assert.equal(renderTimeFromProfile(profile, names), 3);
  });
});

describe('a fix cannot change how its component is bundled', { concurrency: false }, () => {
  let repo: string;
  let baselineId: string;
  const dir = 'examples/react-list';
  before(async () => {
    repo = await makeScratchRepo('react-list');
    await writeFile(path.join(repo, dir, 'tsconfig.json'), '{\n  // shared\n  "extends": ["./settings/shared", "@acme/base/web.json"],\n}\n');
    await mkdir(path.join(repo, 'packages/base'), { recursive: true });
    await writeFile(path.join(repo, 'packages/base/web.json'), '{ "extends": "./common.json" }\n');
    await writeFile(path.join(repo, 'packages/base/common.json'), '{}\n');
    await mkdir(path.join(repo, dir, 'settings'));
    await writeFile(path.join(repo, dir, 'settings/shared.json'), '{ "compilerOptions": { "jsx": "react-jsx" } }\n');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-q', '-m', 'Add compiler settings']);
    baselineId = (await createBaseline({ repo, specPath: REACT_SPEC('render-count'), runs: 3 })).id;
  });

  const changes = async (files: Record<string, string | ((text: string) => string)>) => {
    const wt = await createFixWorktree({ repo, baselineId });
    for (const [file, content] of Object.entries(files)) {
      const at = path.join(wt.path, file);
      await mkdir(path.dirname(at), { recursive: true });
      await writeFile(at, typeof content === 'string' ? content : content(await readFile(at, 'utf8')));
    }
    return { wt, reasons: await bundlingChanges(wt.path, (await git(repo, ['rev-parse', 'main'])).trim()) };
  };
  const editPackage = (extra: object) => (text: string) => JSON.stringify({ ...JSON.parse(text), ...extra });

  test('measure refuses a fix that redirects an import through tsconfig', async () => {
    const { wt } = await changes({ [`${dir}/tsconfig.json`]: '{ "compilerOptions": { "paths": { "react": ["./fake.js"] } } }' });
    await assert.rejects(measureFix({ repo, baselineId, worktree: wt.path }), (err: Error) => err instanceof MeasureRefused && /how the component is bundled.*tsconfig\.json/.test(err.message));
  });

  test('a new config, one that is extended, import fields and installed packages are all caught', async () => {
    const cases: Parameters<typeof changes>[0][] = [
      { [`${dir}/src/jsconfig.json`]: '{}' },
      { [`${dir}/settings/shared.json`]: '{ "compilerOptions": { "jsx": "react" } }' },
      { [`${dir}/package.json`]: editPackage({ browser: { './src/data.js': './src/other.js' } }) },
      { [`${dir}/src/package.json`]: '{}' },
      { [`${dir}/src/Package.json`]: '{ "browser": {} }' },
      { [`${dir}/src/Node_Modules/react/index.js`]: 'export {};' },
      { 'packages/base/common.json': '{ "compilerOptions": {} }' },
      { [`${dir}/src/é/node_modules/react/index.js`]: 'export {};' },
    ];
    for (const files of cases) {
      assert.equal((await changes(files)).reasons.length, 1, Object.keys(files)[0]);
    }
  });

  test('source files, other JSON and a new dependency are allowed', async () => {
    const { reasons } = await changes({
      [REACT_FILE]: (text) => `${text}\n`,
      [`${dir}/src/labels.json`]: '{}',
      [`${dir}/package.json`]: editPackage({ dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0', 'some-list': '1.0.0' } }),
    });
    assert.deepEqual(reasons, []);
  });
});
