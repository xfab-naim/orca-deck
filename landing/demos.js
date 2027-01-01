// The scenes: one small scripted demo per feature, drawn with plain HTML and played by
// engine.js. Everything shown is made-up sample data (acme/shop, SHOP-142).
(() => {
  'use strict';

  const { scene } = window.Deck;
  const k = (name) => `[data-k="${name}"]`;
  const tag = (text, tone = '', more = '') => `<span class="tag ${tone}" ${more}>${text}</span>`;
  const ic = (state = '', more = '') => `<i class="ic ${state}" ${more}></i>`;
  const btn = (text, kind = '', more = '') => `<span class="b ${kind}" ${more}>${text}</span>`;
  const tokens = (value) => (value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : `${Math.round(value / 1e3)}k`);
  const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
  const usd = (value) => `$${value.toFixed(2)}`;
  const icon = (t, query, state) => (t.$(query).className = `ic ${state}`);
  const verdict = (t, tone, text) => {
    const el = t.$(k('v'));
    el.className = `verdict rv on ${tone}`;
    el.textContent = text;
  };
  const MIC = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="5.5" y="1.5" width="5" height="8" rx="2.5" fill="currentColor"/><path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

  // ---- hero: one task, from a sentence to a pull request that is ready ---------------

  const STEPS = [['understand', 'Understand'], ['setup', 'Set up'], ['build', 'Build'], ['selftest', 'Self-test'], ['manual', 'Manual test'], ['pr', 'Draft PR'], ['hunt', 'Bug hunt'], ['fix', 'Fix bugs'], ['ready', 'Ready']];
  const stepNode = ([id, name]) => `<div class="nd" data-k="n-${id}"><div>${ic()}<small data-k="t-${id}"></small></div><b>${name}</b></div>`;

  scene('hero', {
    w: 600,
    h: 448,
    hold: 4200,
    html: `
      <div class="new">
        <div class="lbl">New task</div>
        <div class="field"><span data-k="task"></span><i class="caret"></i><span class="mic">${MIC}</span></div>
        <div class="line"><span class="sel">acme/shop</span><span class="sel">Claude · Auto</span><span class="grow"></span>${btn('Start', 'pri', 'data-k="start"')}</div>
      </div>
      <div class="run rv" data-k="run">
        <div class="line"><b class="ttl">Add CSV export to the orders page</b>${tag('shop')}${tag('feat/csv-export', 'mono')}<span class="grow"></span><span data-k="risk"></span></div>
        <div class="line prog"><b data-k="pct">0%</b><span data-k="where">Step 1 of 8: Understand</span><span class="grow"></span><span class="dim"><span data-k="time">0m</span> · <span data-k="tok">0k</span> tokens</span></div>
        <div class="bar"><i data-k="bar"></i></div>
        <div class="gr">
          <div class="gr-r">${STEPS.slice(0, 5).map(stepNode).join('')}</div>
          <svg class="turn" data-k="turn" viewBox="0 0 540 36" aria-hidden="true"><path d="M491.6 0V4Q491.6 10 485.6 10H54.4Q48.4 10 48.4 16V36"/><path class="fill" pathLength="1" d="M491.6 0V4Q491.6 10 485.6 10H54.4Q48.4 10 48.4 16V36"/></svg>
          <div class="gr-r">${stepNode(STEPS[5])}<div class="lp" data-k="lp"><em><i>↻</i><span data-k="round">loop until no bugs</span></em>${STEPS.slice(6, 8).map(stepNode).join('')}</div>${stepNode(STEPS[8])}</div>
        </div>
        <div class="nowbox"><span class="dot work" data-k="dot"></span><b data-k="now-t">Understanding</b><span class="dim" data-k="now-d"></span></div>
      </div>`,
    async play(t) {
      const names = Object.fromEntries(STEPS);
      const state = (id, value) => {
        t.$(k(`n-${id}`)).className = `nd ${value}`;
        icon(t, `${k(`n-${id}`)} .ic`, value === 'done' ? 'ok' : value);
      };
      let used = 0;
      const run = async (id, step, title, lines, took, total, usedAfter) => {
        state(id, 'work');
        t.text(k('where'), `Step ${step} of 8: ${names[id]}`);
        t.text(k('now-t'), title);
        await Promise.all([
          t.count(k('tok'), used, usedAfter, lines.length * 900, tokens),
          (async () => {
            for (const line of lines) {
              t.text(k('now-d'), line);
              await t.wait(900);
            }
          })(),
        ]);
        used = usedAfter;
        state(id, 'done');
        t.text(k(`t-${id}`), took);
        t.text(k('time'), total);
        t.text(k('pct'), `${Math.round((step / 8) * 100)}%`);
        t.$(k('bar')).style.width = `${(step / 8) * 100}%`;
      };

      await t.wait(500);
      await t.type(k('task'), 'Add CSV export to the orders page');
      await t.wait(300);
      await t.click(k('start'));
      t.hide();
      t.on(k('run'));
      await t.wait(500);
      await run('understand', 1, 'Understanding', ['Read src/orders/OrdersPage.tsx', 'Asked 2 questions, you answered', 'Wrote the spec and the plan'], '5m', '5m', 310e3);
      await run('setup', 2, 'Setting up', ['New worktree and branch from origin/main'], '10s', '5m', 310e3);
      await run('build', 3, 'Building', ['Edit src/orders/export.ts', 'Edit src/orders/OrdersPage.tsx', 'Run src/orders/export.test.ts'], '14m', '19m', 1.1e6);
      await run('selftest', 4, 'Testing in the app', ['A subagent clicks through the app', '4 screenshots taken'], '6m', '25m', 1.4e6);
      await run('manual', 5, 'Your turn', ['3 tests to follow by hand', 'You ticked 3 of 3'], 'you', '25m', 1.4e6);
      t.on(k('turn'));
      await t.wait(450);
      await run('pr', 6, 'Opening the pull request', ['Draft #418 with testing, risk, how to revert'], '1m', '26m', 1.5e6);
      t.set(k('risk'), tag('low risk', 'good'));
      t.on(k('lp'), 'live');
      t.text(k('round'), 'round 1 of 3');
      await run('hunt', 7, 'Hunting for bugs', ['Two hunters and a sceptic', '1 important bug, 2 nits'], '7m', '33m', 2.1e6);
      await run('fix', 7, 'Fixing', ['Escaped commas in the CSV writer', 'Pushed, CI is green'], '5m', '38m', 2.4e6);
      state('hunt', 'work');
      t.on(k('lp'), 'again');
      t.text(k('round'), 'round 2 of 3');
      t.text(k('t-hunt'), '');
      await run('hunt', 7, 'Hunting again', ['Only what changed since round 1', 'Nothing found'], '4m', '42m', 2.6e6);
      t.off(k('lp'), 'live');
      t.on(k('lp'), 'clean');
      t.text(k('round'), 'round 2: nothing found');
      await run('ready', 8, 'Finishing', ['Marked ready for review'], '1m', '43m', 2.7e6);
      t.$(k('dot')).className = 'dot good';
      t.text(k('now-t'), 'Ready for review');
      t.text(k('now-d'), '#418 waits for the merge');
      t.text(k('where'), 'Done: 8 of 8 steps');
    },
  });

  // ---- the task workflow ----------------------------------------------------------------

  scene('questions', {
    w: 540,
    h: 396,
    html: `
      <div class="dlg" data-k="dlg">
        <div class="dlg-h"><b>Questions before building</b><span class="dim">SHOP-142 Add CSV export</span></div>
        <p class="qq">1. Where should the export button go? <small>Pick one</small></p>
        <div class="opt" data-k="o1"><i class="radio"></i>Orders page header<span class="grow"></span>${tag('Recommended', 'good')}</div>
        <div class="opt" data-k="o2"><i class="radio"></i>Order details page</div>
        <p class="qq">2. Which formats should it offer? <small>Pick any</small></p>
        <div class="opt" data-k="o3"><i class="box"></i>CSV<span class="grow"></span>${tag('Recommended', 'good')}</div>
        <div class="opt" data-k="o4"><i class="box"></i>PDF</div>
        <div class="opt" data-k="o5"><i class="box"></i>JSON</div>
        <small class="dim will">Will send: <span data-k="send">nothing, left to the agent</span></small>
        <div class="line end">${btn('Go with recommended options')}${btn('Send answers', 'pri', 'data-k="go"')}</div>
      </div>
      <div class="dlg gone" data-k="plan">
        <div class="dlg-h"><b>Plan to approve</b><span class="dim">4 files · 3 steps · 1 risk</span></div>
        <div class="cols2">
          <div><h6>Spec</h6>
            <p class="rv">Orders can be exported from the header of the orders page.</p>
            <ul class="crit"><li class="rv">CSV and PDF, picked in a menu</li><li class="rv">The export follows the filters in use</li><li class="rv">One line per order, in shop time</li></ul>
          </div>
          <div><h6>Plan</h6>
            <ul class="files"><li class="rv">${tag('code', 'blue')}<code>src/orders/export.ts</code></li><li class="rv">${tag('code', 'blue')}<code>src/orders/OrdersPage.tsx</code></li><li class="rv">${tag('test', 'good')}<code>src/orders/export.test.ts</code></li><li class="rv">${tag('docs')}<code>docs/orders.md</code></li></ul>
            <p class="risk rv">Risk: a large export blocks the page</p>
            <p class="proof rv">Proof: a test with 50,000 orders</p>
          </div>
        </div>
        <div class="line end">${btn('Ask for changes')}${btn('Approve plan and build', 'pri', 'data-k="ok"')}</div>
      </div>
      <div class="toast rv" data-k="toast">${ic('ok')}Worktree and branch made. The builder has started.</div>`,
    async play(t) {
      t.step(1);
      await t.wait(1300);
      t.step(2);
      await t.click(k('o1'));
      t.on(k('o1'), 'pick');
      await t.click(k('o3'));
      t.on(k('o3'), 'pick');
      t.text(k('send'), 'CSV');
      await t.click(k('o4'));
      t.on(k('o4'), 'pick');
      t.text(k('send'), 'CSV; PDF');
      await t.wait(500);
      await t.click(k('go'));
      t.hide();
      t.on(k('dlg'), 'gone');
      t.off(k('plan'), 'gone');
      t.step(3);
      for (const el of t.$$(`${k('plan')} .rv`)) {
        t.on(el);
        await t.wait(240);
      }
      await t.wait(900);
      t.step(4);
      await t.click(k('ok'));
      t.hide();
      t.on(k('toast'));
    },
  });

  scene('failtest', {
    w: 540,
    h: 318,
    html: `
      <div class="line"><b class="ttl">SHOP-52 Cart total is off by a cent</b>${tag('bug', 'bad')}${tag('fix/shop-52-cart-total', 'mono')}</div>
      <div class="commits">
        <div class="cm rv" data-k="c1">${ic('', 'data-k="i1"')}<code>a1f3c9e</code><div><b>test: the cart total rounds each line</b><small>cart.test.ts, committed before any fix</small></div><span data-k="g1"></span></div>
        <div class="cm rv" data-k="c2">${ic('', 'data-k="i2"')}<code>b72e0d4</code><div><b>fix: update the expected total</b><pre class="diff"><span class="del">-  expect(total).toBe(19.99)</span>\n<span class="add">+  expect(total).toBe(20.00)</span></pre></div><span data-k="g2"></span></div>
        <div class="cm rv" data-k="c3">${ic('', 'data-k="i3"')}<code>c93d5aa</code><div><b>fix: round each line in cents</b><small>cart.ts changed, cart.test.ts untouched</small></div><span data-k="g3"></span></div>
      </div>
      <div class="verdict rv" data-k="v"></div>`,
    async play(t) {
      t.step(1);
      t.on(k('c1'));
      icon(t, k('i1'), 'work');
      await t.wait(1300);
      icon(t, k('i1'), 'no');
      t.set(k('g1'), tag('fails, as it should', 'warn'));
      await t.wait(1100);
      t.step(2);
      t.on(k('c2'));
      icon(t, k('i2'), 'work');
      await t.wait(1500);
      icon(t, k('i2'), 'no');
      t.set(k('g2'), tag('test lines edited', 'bad'));
      t.on(k('c2'), 'struck');
      verdict(t, 'bad', 'Sent back to the builder: fix the code, not the test.');
      await t.wait(2000);
      t.step(3);
      t.off(k('v'));
      t.on(k('c3'));
      icon(t, k('i3'), 'work');
      await t.wait(1400);
      icon(t, k('i3'), 'ok');
      icon(t, k('i1'), 'ok');
      t.set(k('g1'), tag('passes now', 'good'));
      t.set(k('g3'), tag('same test, unchanged', 'good'));
      verdict(t, 'good', 'The test that failed now passes, and its lines are the ones first committed.');
    },
  });

  scene('manual', {
    w: 540,
    h: 384,
    html: `
      <div class="line"><b class="ttl">Your turn: test by hand</b><span class="grow"></span><span class="dim"><b data-k="n">0</b> of 3 ticked</span></div>
      <div class="tst open" data-k="t1">
        <div class="tst-h"><i class="box" data-k="b1"></i><b>1. The export downloads a CSV</b></div>
        <div class="tst-b">
          <h6>Steps to reproduce</h6>
          <ol><li>Start the app.<div class="cmd"><code>npm run dev -- --profile dev</code>${btn('Copy', 'sm', 'data-k="copy"')}</div></li><li>Open <b>Orders</b>.</li></ol>
          <h6>Steps to test</h6>
          <ol><li>Click <b>Export</b>, then <b>CSV</b>.</li></ol>
          <p class="exp"><b>Expected:</b> <code>orders.csv</code> downloads, with one line per order.</p>
        </div>
      </div>
      <div class="tst" data-k="t2"><div class="tst-h"><i class="box" data-k="b2"></i><b>2. The export follows the filters</b></div></div>
      <div class="tst" data-k="t3">
        <div class="tst-h"><i class="box" data-k="b3"></i><b>3. Dates are in the shop's time zone</b><span class="grow"></span>${btn('It failed: tell the builder', 'sm', 'data-k="fail"')}</div>
        <div class="tst-b" data-k="pb"><div class="field sm"><span data-k="msg"></span><i class="caret"></i></div></div>
      </div>
      <div class="verdict rv" data-k="v"></div>`,
    async play(t) {
      const tick = async (n) => {
        await t.click(k(`b${n}`));
        t.on(k(`t${n}`), 'done');
        t.off(k(`t${n}`), 'open');
        t.text(k('n'), String(n));
      };
      t.step(1);
      await t.wait(1500);
      t.step(2);
      await t.click(k('copy'));
      t.text(k('copy'), 'Copied');
      await t.wait(900);
      t.step(3);
      await tick(1);
      await t.wait(300);
      await tick(2);
      await t.wait(300);
      await t.click(k('fail'));
      t.on(k('pb'), 'show');
      await t.type(k('msg'), 'The times are in UTC, not shop time.');
      await t.wait(500);
      t.off(k('pb'), 'show');
      t.hide();
      verdict(t, 'warn', 'Sent to the builder. It changes the code and tests it again.');
      await t.wait(2000);
      verdict(t, 'blue', 'Fixed. Test 3 is back with you, with your other ticks kept.');
      await t.wait(900);
      await tick(3);
      t.hide();
      t.step(4);
      verdict(t, 'good', 'Every test ticked. The builder opens the draft pull request.');
    },
  });

  scene('bughunt', {
    w: 540,
    h: 384,
    html: `
      <div class="line"><b class="ttl">Bug hunt</b>${tag('#418', 'mono')}<span class="grow"></span><span class="tag blue" data-k="round">round 1 of 3</span></div>
      <div class="crew">
        <div class="ag" data-k="a"><span class="dot"></span><b>Hunter A</b><small data-k="as">waiting</small></div>
        <div class="ag" data-k="b"><span class="dot"></span><b>Hunter B</b><small data-k="bs">waiting</small></div>
        <div class="ag" data-k="s"><span class="dot"></span><b>Sceptic</b><small data-k="ss">waiting</small></div>
        <div class="ag" data-k="f"><span class="dot"></span><b>Fixer</b><small data-k="fs">waiting</small></div>
      </div>
      <div class="finds">
        <div class="fd rv" data-k="f1"><span class="who">A B</span><p>The export ignores the date filter</p><span data-k="g1"></span></div>
        <div class="fd rv" data-k="f2"><span class="who">A</span><p>A comma in a customer name breaks the row</p><span data-k="g2"></span></div>
        <div class="fd rv" data-k="f3"><span class="who">B</span><p>Two exports at once can mix their rows</p><span data-k="g3"></span></div>
        <div class="fd rv" data-k="f4"><span class="who">B</span><p>The CSV header order differs from the table</p><span data-k="g4"></span></div>
        <div class="fd rv" data-k="f5"><span class="who">A</span><p>The orders page fetches twice on load</p><span data-k="g5"></span></div>
      </div>
      <div class="verdict rv" data-k="v"></div>`,
    async play(t) {
      const agent = (id, state, text) => {
        t.$(`${k(id)} .dot`).className = `dot ${state}`;
        t.$(k(id)).classList.toggle('busy', state === 'work');
        t.text(k(`${id}s`), text);
      };
      t.step(1);
      await t.wait(500);
      agent('a', 'work', 'reading the diff');
      agent('b', 'work', 'running the app');
      for (const id of ['f2', 'f1', 'f3', 'f5', 'f4']) {
        await t.wait(620);
        t.on(k(id));
      }
      agent('a', 'good', '3 findings');
      agent('b', 'good', '3 findings');
      await t.wait(800);
      t.step(2);
      agent('s', 'work', 'trying to prove each wrong');
      await t.wait(800);
      t.set(k('g1'), tag('important', 'bad'));
      await t.wait(520);
      t.set(k('g2'), tag('important', 'bad'));
      await t.wait(520);
      t.on(k('f3'), 'struck');
      t.set(k('g3'), tag('does not hold: dropped'));
      await t.wait(520);
      t.set(k('g4'), tag('nit', 'warn'));
      await t.wait(520);
      t.set(k('g5'), tag('pre-existing'));
      agent('s', 'good', 'dropped 1 of 5');
      await t.wait(1000);
      t.step(3);
      agent('f', 'work', 'fixing 2 important');
      await t.wait(1200);
      t.set(k('g1'), tag('fixed', 'good'));
      await t.wait(700);
      t.set(k('g2'), tag('fixed', 'good'));
      t.set(k('g4'), tag('nit: for the finisher', 'warn'));
      t.set(k('g5'), tag('listed in the pull request'));
      agent('f', 'good', 'pushed, CI green');
      await t.wait(1100);
      t.step(4);
      t.text(k('round'), 'round 2 of 3');
      agent('b', 'idle', 'not needed');
      agent('a', 'work', 'only what changed');
      await t.wait(1700);
      agent('a', 'good', 'nothing found');
      verdict(t, 'good', 'Round 2 found nothing. The pull request is marked ready for review.');
    },
  });

  const piece = (n, title, note) => `<div class="pc" data-k="p${n}"><span class="num">${n}</span><div><b>${title}</b><small data-k="ps${n}">${note}</small></div><div class="segs" data-k="pb${n}">${'<i></i>'.repeat(8)}</div></div>`;
  const mergeRow = (n, number, title, base) => `<div class="mo" data-k="m${n}"><code>${number}</code><span>${title}</span><small data-k="mb${n}">${base}</small><em data-k="ms${n}"></em></div>`;

  scene('split', {
    w: 540,
    h: 384,
    html: `
      <div class="line"><b class="ttl">SHOP-131 Export orders</b><span data-k="ptag">${tag('split proposed', 'warn')}</span><span class="grow"></span><span class="dim" data-k="merged"></span></div>
      <div class="pieces">
        ${piece(1, 'Export service and CSV download', 'free: starts from main')}
        ${piece(2, 'Excel format', 'after 1: will be stacked on piece 1')}
        ${piece(3, 'Scheduled email of the export', 'after 2: will be stacked on piece 2')}
      </div>
      <div class="line end" data-k="acts">${btn('Keep as one task')}${btn('Split into 3 runs', 'pri', 'data-k="split"')}</div>
      <div class="order gone" data-k="order"><h6>Merge order</h6>
        ${mergeRow(1, '#412', 'Export service and CSV download', 'base: main')}
        ${mergeRow(2, '#415', 'Excel format', "base: piece 1's branch")}
        ${mergeRow(3, '#418', 'Scheduled email of the export', "base: piece 2's branch")}
      </div>`,
    async play(t) {
      const build = async (n, stacked) => {
        const bars = t.$$(`${k(`pb${n}`)} i`);
        t.on(k(`p${n}`), 'live');
        for (const [at, bar] of bars.entries()) {
          t.text(k(`ps${n}`), at < 4 ? 'building' : at < 6 ? 'testing' : 'bug hunt');
          t.on(bar);
          await t.wait(150);
        }
        t.off(k(`p${n}`), 'live');
        t.on(k(`p${n}`), 'ready');
        t.text(k(`ps${n}`), `ready for review${stacked ? ` · stacked on ${n - 1}` : ''}`);
      };
      const status = (n, text, tone) => {
        t.text(k(`ms${n}`), text);
        t.$(k(`ms${n}`)).className = tone;
      };
      t.step(1);
      await t.wait(1600);
      await t.click(k('split'));
      t.hide();
      t.on(k('acts'), 'gone');
      t.set(k('ptag'), tag('split · 3 pieces', 'warn'));
      t.step(2);
      await build(1, false);
      await t.wait(500);
      t.step(3);
      t.text(k('ps2'), "cut from piece 1's branch");
      await t.wait(700);
      await build(2, true);
      await t.wait(400);
      t.text(k('ps3'), "cut from piece 2's branch");
      await t.wait(600);
      await build(3, true);
      await t.wait(500);
      t.step(4);
      t.off(k('order'), 'gone');
      status(1, 'merge next', 'attn');
      status(2, 'ready', 'good');
      status(3, 'ready', 'good');
      t.text(k('merged'), '0 of 3 merged');
      await t.wait(1600);
      t.on(k('m1'), 'merged');
      status(1, 'merged', 'good');
      status(2, 'merge next', 'attn');
      t.text(k('mb2'), 'base: main, now piece 1 is merged');
      t.text(k('merged'), '1 of 3 merged');
      await t.wait(1600);
      t.on(k('m2'), 'merged');
      status(2, 'merged', 'good');
      status(3, 'merge next', 'attn');
      t.text(k('mb3'), 'base: main, now piece 2 is merged');
      t.text(k('merged'), '2 of 3 merged');
    },
  });

  // ---- the delivery pipeline ---------------------------------------------------------

  const OK = [['Build and tests', 'all required checks are green'], ['Edited tests', 'tests were only added'], ['Test strength', '84% of the changed lines are covered'], ['Size', '78 counted lines'], ['Review', 'no serious finding is open']];
  const CASES = [
    { title: 'Fix the cart total rounding', sha: '3f3f3f3', types: ['Ordinary code', 'Tests'], checks: OK.map((row) => [...row, 'ok']), lane: 'auto', why: 'Deciding rule: level 4 (Proof). To undo it: revert the pull request on GitHub.' },
    { title: 'Add a discounts table', sha: '9c2b7d1', types: ['Ordinary code', 'Database change'], checks: [...OK.slice(0, 3).map((row) => [...row, 'ok']), ['Size', '112 counted lines', 'ok'], ['Proof: database change', 'no run on production-sized data is available', 'q']], lane: 'person', why: 'A check that cannot run picks the stricter lane. Handed to alice, who owns db/**.' },
    { title: 'Rewrite the checkout flow', sha: '5e81a04', types: ['Ordinary code'], checks: [['Build and tests', 'all required checks are green', 'ok'], ['Edited tests', '14 existing test lines changed', 'q'], ['Size', '1,240 counted lines, the limit is 800', 'no'], ['Review', '1 important finding is open', 'no']], lane: 'back', why: 'Sent back with the reasons: fix the finding, and split the change.' },
  ];

  scene('classifier', {
    w: 540,
    h: 384,
    hold: 2600,
    html: `
      <div class="lanes">
        <div class="ln good" data-k="l-auto"><b>Merges by itself</b><small>ordinary, reversible, every check passed</small></div>
        <div class="ln good" data-k="l-proof"><b>Merges with proof</b><small>sensitive, and its proof passed</small></div>
        <div class="ln warn" data-k="l-person"><b>Needs a person</b><small>the settings ask, or a check could not run</small></div>
        <div class="ln bad" data-k="l-back"><b>Back to the builder</b><small>a check failed</small></div>
      </div>
      <div class="card judge" data-k="card">
        <div class="line"><b class="ttl" data-k="title"></b><span class="grow"></span><code class="dim" data-k="sha"></code></div>
        <div class="line types" data-k="types"></div>
        <div class="checks" data-k="checks"></div>
        <p class="why rv" data-k="why"></p>
      </div>`,
    async play(t) {
      for (const [at, item] of CASES.entries()) {
        t.step(at + 1);
        t.off('.ln');
        t.off(k('why'));
        t.off(k('card'), 'leave');
        t.text(k('title'), item.title);
        t.text(k('sha'), `commit ${item.sha}`);
        t.set(k('types'), item.types.map((name) => tag(name)).join(''));
        t.set(k('checks'), `<div class="ck"><i class="ic ok"></i><b>Exact commit</b><span>${item.sha}, not what the builder reported</span></div>`);
        await t.wait(600);
        for (const [name, detail, result] of item.checks) {
          t.$(k('checks')).insertAdjacentHTML('beforeend', `<div class="ck"><i class="ic work"></i><b>${name}</b><span>${detail}</span></div>`);
          await t.wait(480);
          icon(t, `${k('checks')} .ck:last-child .ic`, result);
        }
        await t.wait(350);
        t.on(k(`l-${item.lane}`));
        t.text(k('why'), item.why);
        t.on(k('why'));
        if (at < CASES.length - 1) {
          await t.wait(2600);
          t.on(k('card'), 'leave');
          await t.wait(260);
        }
      }
    },
  });

  const TYPES = [['docs', 'Docs'], ['tests', 'Tests'], ['code', 'Ordinary code'], ['dep', 'Dependency update'], ['db', 'Database change'], ['ci', 'CI change'], ['access', 'Access control'], ['rules', "The pipeline's own rules"]];
  const LEVELS = { 1: 'Assisted', 2: 'Routine', 3: 'Ordinary code', 4: 'Proof', 5: 'Hands-off' };
  // The same table as levelDecision in lib/delivery.mjs.
  const laneAt = (level, type) => {
    if (type === 'rules' || level === 1) return 'person';
    const ordinary = ['docs', 'tests', 'code'].includes(type);
    if (level === 2) return ['docs', 'tests', 'dep'].includes(type) ? 'auto' : 'person';
    if (level === 3) return ordinary || type === 'dep' ? 'auto' : 'person';
    if (level === 4) return ordinary ? 'auto' : type === 'access' ? 'person' : 'proof';
    return ordinary ? 'auto' : 'proof';
  };
  const LANE = { auto: ['by itself', 'good'], proof: ['with proof', 'blue'], person: ['a person', 'warn'] };

  scene('dial', {
    w: 540,
    h: 384,
    html: `
      <div class="lv">
        <div class="line"><span class="dim">Autonomy level</span><b data-k="name">1 · Assisted</b><span data-k="rec"></span><span class="grow"></span><small class="dim" data-k="sum">nothing merges without a person</small></div>
        <div class="track"><i data-k="fill"></i>${[1, 2, 3, 4, 5].map((n) => `<span class="stop" data-k="s${n}">${n}</span>`).join('')}</div>
      </div>
      <div class="grid2">${TYPES.map(([id, name]) => `<div class="ty"><span>${name}</span><em class="pill warn" data-k="r-${id}">a person</em></div>`).join('')}</div>
      <h6>Rules, one per line</h6>
      <div class="rules"><code data-k="rule1"></code><code data-k="rule2"></code></div>
      <div class="line">${btn('Show the effect on past changes', 'sm', 'data-k="show"')}<span class="fx rv" data-k="fx">of 120: <b data-k="fa">0</b> by itself · <b data-k="fp">0</b> with proof · <b data-k="fh">0</b> a person</span></div>`,
    async play(t) {
      const sums = { 1: 'nothing merges without a person', 2: 'docs, tests, small dependency updates', 3: "any change that isn't sensitive", 4: 'sensitive changes too, once proven', 5: 'everything, with proof' };
      const setLevel = (level) => {
        t.text(k('name'), `${level} · ${LEVELS[level]}`);
        t.text(k('sum'), sums[level]);
        t.$(k('fill')).style.width = `calc((100% - 24px) * ${(level - 1) / 4})`;
        t.off('.stop');
        for (let n = 1; n <= level; n++) t.on(k(`s${n}`));
        t.set(k('rec'), level === 4 ? tag('recommended', 'good') : '');
        for (const [id] of TYPES) {
          const [word, tone] = LANE[laneAt(level, id)];
          const pill = t.$(k(`r-${id}`));
          if (pill.textContent !== word) {
            pill.textContent = word;
            pill.className = `pill ${tone} chg`;
          } else pill.classList.remove('chg');
        }
      };
      t.step(1);
      setLevel(1);
      await t.wait(1100);
      for (const level of [2, 3, 4]) {
        await t.click(k(`s${level}`));
        setLevel(level);
        await t.wait(1200);
      }
      t.hide();
      t.step(2);
      await t.type(k('rule1'), 'lane person: src/payments/**');
      await t.wait(250);
      await t.type(k('rule2'), 'limit 300: src/legacy/   # owner=alice');
      await t.wait(600);
      t.step(3);
      await t.click(k('show'));
      t.hide();
      t.on(k('fx'));
      await Promise.all([t.count(k('fa'), 0, 71, 900), t.count(k('fp'), 0, 18, 900), t.count(k('fh'), 0, 31, 900)]);
    },
  });

  scene('hidden', {
    w: 340,
    h: 212,
    html: `
      <div class="line"><code class="dim">acceptance/wf-1a2b3c/</code><span class="grow"></span>${tag('the builder cannot read it', 'warn')}</div>
      <div class="ht"><span></span><small>old code</small><small>new code</small>
        ${['exports a CSV', 'follows the filters', 'uses shop time', 'escapes commas'].map((name, at) => `<code>${name}</code>${ic('', `data-k="o${at}"`)}${ic('', `data-k="n${at}"`)}`).join('')}
      </div>
      <div class="verdict rv" data-k="v"></div>`,
    async play(t) {
      t.say('A separate agent writes tests from the spec.');
      await t.wait(1000);
      t.say('They must fail on the old code.');
      for (let at = 0; at < 4; at++) {
        icon(t, k(`o${at}`), 'work');
        await t.wait(260);
        icon(t, k(`o${at}`), 'no');
      }
      await t.wait(700);
      t.say('And pass on the new code.');
      for (let at = 0; at < 4; at++) {
        icon(t, k(`n${at}`), 'work');
        await t.wait(300);
        icon(t, k(`n${at}`), 'ok');
      }
      verdict(t, 'good', 'Red on the old code, green on the new.');
    },
  });

  scene('claims', {
    w: 340,
    h: 212,
    html: `
      <div class="claim" data-k="A"><span class="dot work" data-k="ad"></span><div><b>SHOP-142 CSV export</b><small data-k="as">building</small></div><code data-k="ac">claims src/orders/**</code></div>
      <div class="claim rv" data-k="B"><span class="dot" data-k="bd"></span><div><b>SHOP-160 Order filters</b><small data-k="bs">plans src/orders/filters.ts</small></div><span data-k="bt"></span></div>
      <div class="claim rv" data-k="C"><span class="dot work"></span><div><b>SHOP-171 Footer links</b><small>building</small></div><code>claims src/layout/**</code></div>`,
    async play(t) {
      t.say('A task claims the files in its plan.');
      await t.wait(1300);
      t.on(k('B'));
      await t.wait(700);
      t.set(k('bt'), tag('queued: files claimed', 'warn'));
      t.say('A task that needs the same files waits.');
      await t.wait(1500);
      t.on(k('C'));
      t.say('Other files: it starts right away.');
      await t.wait(1700);
      t.$(k('ad')).className = 'dot good';
      t.text(k('as'), 'merged');
      t.text(k('ac'), 'claim released');
      t.on(k('A'), 'freed');
      await t.wait(800);
      t.$(k('bd')).className = 'dot work';
      t.text(k('bs'), 'building');
      t.set(k('bt'), '<code>claims src/orders/**</code>');
      t.say('The files are free, so the queued task starts.');
    },
  });

  scene('cost', {
    w: 340,
    h: 212,
    html: `
      <div class="line"><b>SHOP-142</b><span class="dim">this task</span><span class="grow"></span><span class="mono"><b data-k="usd">$0.00</b> of <span data-k="lim">$15.00</span></span></div>
      <div class="bar big"><i data-k="bar"></i></div>
      <div class="note rv" data-k="w"><span>Stopped: it reached its cost limit.</span>${btn('Resume with more budget', 'sm', 'data-k="res"')}</div>
      <div class="line sm"><span class="dim">acme/shop, this month</span><span class="grow"></span><span class="mono dim"><span data-k="mon">$142</span> of $200</span></div>
      <div class="bar"><i data-k="mbar" style="width:71%"></i></div>`,
    async play(t) {
      const bar = t.$(k('bar'));
      t.say('Every task has a cost limit.');
      bar.style.transitionDuration = t.instant ? '0ms' : '2600ms';
      bar.style.width = '100%';
      await t.count(k('usd'), 0, 15, 2600, usd);
      t.on(k('bar'), 'full');
      t.on(k('w'));
      t.text(k('mon'), '$157');
      t.$(k('mbar')).style.width = '78.5%';
      t.say('At the limit the task stops and waits for you.');
      await t.wait(1500);
      await t.click(k('res'));
      t.hide();
      t.off(k('w'));
      t.off(k('bar'), 'full');
      t.text(k('lim'), '$35.00');
      bar.style.transitionDuration = t.instant ? '0ms' : '500ms';
      bar.style.width = '43%';
      await t.wait(700);
      bar.style.transitionDuration = t.instant ? '0ms' : '1400ms';
      bar.style.width = '56%';
      t.say('With more budget it carries on.');
      await t.count(k('usd'), 15, 19.6, 1400, usd);
    },
  });

  scene('release', {
    w: 340,
    h: 212,
    html: `
      <div class="stages">
        <div class="sg" data-k="g0">${ic('ok')}<b>Merged</b></div><u></u>
        <div class="sg" data-k="g1">${ic()}<b>Small group</b></div><u></u>
        <div class="days"><i data-k="d1"></i><i data-k="d2"></i><i data-k="d3"></i><small>3 healthy days</small></div><u></u>
        <div class="sg" data-k="g2">${ic()}<b>Everyone</b></div>
      </div>
      <div class="mono dim logline" data-k="log">watch: waiting for the release</div>
      <div class="verdict rv" data-k="v"></div>`,
    async play(t) {
      const reset = () => {
        for (const id of ['d1', 'd2', 'd3']) t.$(k(id)).className = '';
        icon(t, `${k('g1')} .ic`, '');
        icon(t, `${k('g2')} .ic`, '');
        t.off(k('v'));
      };
      t.say('The release command sends it to a small group first.');
      icon(t, `${k('g1')} .ic`, 'work');
      await t.wait(1100);
      icon(t, `${k('g1')} .ic`, 'ok');
      for (const [at, id] of ['d1', 'd2', 'd3'].entries()) {
        t.text(k('log'), `watch: day ${at + 1}, healthy`);
        t.on(k(id), 'good');
        await t.wait(750);
      }
      icon(t, `${k('g2')} .ic`, 'ok');
      t.say('Healthy for 3 days: promoted to everyone.');
      verdict(t, 'good', 'Released to everyone.');
      await t.wait(2300);
      reset();
      t.say('And when the watch command sees a regression:');
      icon(t, `${k('g1')} .ic`, 'ok');
      t.text(k('log'), 'watch: day 1, healthy');
      t.on(k('d1'), 'good');
      await t.wait(800);
      t.text(k('log'), 'watch: day 2, error rate up');
      t.on(k('d2'), 'bad');
      await t.wait(900);
      icon(t, `${k('g1')} .ic`, 'no');
      verdict(t, 'bad', 'Reverted with pull request #431.');
    },
  });

  scene('stop', {
    w: 340,
    h: 212,
    html: `
      <div class="line"><b>Stop all merging</b><span class="grow"></span><span class="sw" data-k="sw"><i></i></span></div>
      <div class="rows">
        <div class="ty"><span>Fix the cart total rounding</span><em class="pill good" data-k="p1">by itself</em></div>
        <div class="ty"><span>Bump eslint to 9.4</span><em class="pill good" data-k="p2">by itself</em></div>
        <div class="ty"><span>Add a discounts table</span><em class="pill blue" data-k="p3">with proof</em></div>
      </div>
      <div class="verdict rv" data-k="v"></div>`,
    async play(t) {
      t.say('Changes rated safe merge without a person.');
      await t.wait(1600);
      await t.click(k('sw'));
      t.hide();
      t.on(k('sw'));
      t.say('One switch halts all of it at once.');
      for (const id of ['p1', 'p2', 'p3']) {
        await t.wait(300);
        t.text(k(id), 'a person');
        t.$(k(id)).className = 'pill warn chg';
      }
      verdict(t, 'warn', 'Every change now needs a person, until you switch it back.');
    },
  });

  scene('handoff', {
    w: 340,
    h: 212,
    html: `
      <div class="rules one"><code>cart: src/cart/** <span class="dim"># owner=alice, backup=bob</span></code></div>
      <div class="claim" data-k="A"><span class="av">A</span><div><b>alice</b><small data-k="as">owns cart</small></div><span data-k="at"></span></div>
      <div class="claim" data-k="B"><span class="av">B</span><div><b>bob</b><small>backup</small></div><span data-k="bt"></span></div>
      <div class="mono dim logline" data-k="log">#431 Rewrite the cart summary: needs a person</div>`,
    async play(t) {
      t.say('Domains say who owns what.');
      await t.wait(1500);
      t.set(k('at'), tag('review requested', 'attn chg'));
      t.text(k('as'), 'got a one-page summary');
      t.say('The owner gets a one-page summary and a review request.');
      await t.wait(2200);
      t.text(k('log'), '#431: no answer for 4 working hours');
      await t.wait(900);
      t.on(k('A'), 'freed');
      t.set(k('bt'), tag('review requested', 'attn chg'));
      t.say('After 4 working hours it goes to the backup.');
    },
  });

  scene('project', {
    w: 340,
    h: 212,
    html: `
      <div class="line"><b>acme/shop</b><span class="dim">what its agents should know</span></div>
      <div class="pf"><small>How to start the app</small><div class="field sm"><span data-k="f1"></span></div></div>
      <div class="pf"><small>Branch prefix</small><div class="field sm"><span data-k="f2"></span></div></div>
      <div class="pf"><small>Sensitive paths</small><div class="field sm"><span data-k="f3"></span></div></div>
      <div class="mono dim logline rv" data-k="r">next run: branch dana/csv-export</div>`,
    async play(t) {
      t.say('Set it once for each project.');
      await t.wait(500);
      await t.type(k('f1'), 'npm run dev -- --profile dev', 22);
      await t.type(k('f2'), 'dana/', 40);
      await t.type(k('f3'), 'src/auth/  **/*.sql', 30);
      t.say('Every agent reads it at every step.');
      await t.wait(900);
      t.on(k('r'));
      t.say('Empty fields: the agents work it out from the repository.');
    },
  });

  // ---- pull requests ----------------------------------------------------------------------

  const pr = ({ key = '', dot = 'attn', title, meta, tags = '', actions = '' }) =>
    `<div class="pr" ${key ? `data-k="${key}"` : ''}><span class="dot ${dot}"></span><div class="pr-m"><b>${title}</b><small class="mono">${meta}</small><div class="line tags">${tags}</div></div>${actions ? `<div class="pr-a">${actions}</div>` : ''}</div>`;

  scene('inbox', {
    w: 540,
    h: 372,
    html: `
      <div class="tabs">
        <span class="tab" data-k="tab-rv">Review <b>2</b></span>
        <span class="tab" data-k="tab-rr">Re-review <b data-k="c-rr">0</b></span>
        <span class="tab on" data-k="tab-wo">Waiting on others <b data-k="c-wo">3</b></span>
        <span class="tab">My pull requests <b>5</b></span>
      </div>
      <h6 data-k="grp">Waiting on the author</h6>
      <div data-k="list">
        ${pr({ key: 'A', dot: 'idle', title: 'Cache product images at the edge', meta: 'acme/shop #409 · dana-k · you reviewed 1d ago', tags: `${tag('CI passing', 'good')}${tag('yours 0/4 addressed', 'warn')}<span data-k="ev"></span>` })}
        ${pr({ dot: 'good', title: 'Theme tokens for the checkout', meta: 'acme/shop #405 · bob', tags: `${tag('Approved by you', 'good')}${tag('CI passing', 'good')}` })}
        ${pr({ dot: 'good', title: 'Move payments to the new SDK', meta: 'acme/api #233 · alice', tags: `${tag('Approved by you', 'good')}${tag('5/5 resolved')}` })}
      </div>`,
    async play(t) {
      t.step(1);
      await t.wait(1500);
      t.step(2);
      t.set(k('ev'), tag('dana-k pushed 2 commits', 'blue chg'));
      await t.wait(1200);
      t.on(k('A'), 'leave');
      await t.wait(320);
      t.$(k('A')).remove();
      t.text(k('c-wo'), '2');
      t.text(k('c-rr'), '1');
      t.on(k('tab-rr'), 'ping');
      await t.wait(500);
      await t.click(k('tab-rr'));
      t.off('.tab');
      t.off(k('tab-rr'), 'ping');
      t.on(k('tab-rr'));
      t.text(k('grp'), 'Changed, but some of your comments are not addressed');
      t.set(
        k('list'),
        pr({ key: 'A', title: 'Cache product images at the edge', meta: 'acme/shop #409 · dana-k · updated just now', tags: `<span data-k="at">${tag('2 new commits', 'blue')}${tag('yours 3/4 addressed', 'warn')}${tag('1 reply to you')}${tag('CI passing', 'good')}</span>`, actions: `${btn('See changes', 'sm')}${btn('Re-review', 'sm')}${btn('Approve', 'sm pri', 'data-k="ap"')}` }),
      );
      await t.wait(1700);
      t.step(3);
      await t.click(k('ap'));
      t.$(k('list')).insertAdjacentHTML('beforeend', `<div class="confirm" data-k="cf"><p>Approve <b>#409</b>? Still open: 1 of your comments. CI is passing and there are no conflicts.</p><div class="line end">${btn('Cancel', 'sm')}${btn('Approve', 'sm pri', 'data-k="yes"')}</div></div>`);
      await t.wait(1300);
      await t.click(k('yes'));
      t.hide();
      t.$(k('cf')).remove();
      t.set(k('at'), `${tag('Approved by you', 'good')}${tag('CI passing', 'good')}`);
      t.$(`${k('A')} .dot`).className = 'dot good';
      t.$(`${k('A')} .pr-a`).remove();
      t.text(k('c-rr'), '0');
      t.text(k('c-wo'), '3');
      t.text(k('grp'), 'Approved by you: it moves to Waiting on others');
    },
  });

  scene('review', {
    w: 540,
    h: 428,
    html: `
      ${pr({ title: 'Cache product images at the edge', meta: 'acme/shop #409 · dana-k · updated 2h ago', tags: `${tag('new, not reviewed by you', 'attn')}${tag('CI passing', 'good')}`, actions: `<span class="chk"><i class="box"></i>Dry run</span>${btn('Review', 'sm pri', 'data-k="rev"')}` })}
      <div class="rbox rv" data-k="box">
        <div class="line"><span class="dot work" data-k="dot"></span><b data-k="st">Reviewing</b><span class="dim mono" data-k="el">0:00</span><span class="grow"></span>${btn('Watch in Orca', 'sm')}</div>
        <div class="mono dim tool" data-k="tool">starting /review-pr</div>
        <div class="leaf rv" data-k="l1"><span class="dot work" data-k="ld1"></span>Check the cache keys<small>subagent</small></div>
        <div class="leaf rv" data-k="l2"><span class="dot work" data-k="ld2"></span>Run the CDN tests<small>subagent</small></div>
      </div>
      <div class="gh rv" data-k="gh">
        <div class="gh-h"><code>src/cdn/cache.ts</code><span class="dim">line 42</span><span class="grow"></span>${tag('on GitHub', 'mono')}</div>
        <pre class="diff"><span class="add">+  const key = url.pathname</span></pre>
        <p><b>you</b> <span class="dim">commented</span><br>The key leaves out the query string, so <code>?w=200</code> and <code>?w=800</code> get the same cached image.</p>
      </div>
      <div class="verdict rv" data-k="v"></div>`,
    async play(t) {
      t.step(1);
      await t.wait(1100);
      await t.click(k('rev'));
      t.hide();
      t.text(k('rev'), 'Reviewing…');
      t.on(k('rev'), 'off');
      t.on(k('box'));
      t.step(2);
      const tools = ['gh pr diff 409', 'Read src/cdn/cache.ts', 'Grep "cacheKey" in src/', 'Read src/cdn/edge.ts', 'Bash npm test -- cdn'];
      await Promise.all([
        t.count(k('el'), 0, 161, tools.length * 800, clock),
        (async () => {
          for (const [at, line] of tools.entries()) {
            t.text(k('tool'), line);
            if (at === 1) t.on(k('l1'));
            if (at === 2) t.on(k('l2'));
            if (at === 3) t.$(k('ld1')).className = 'dot good';
            await t.wait(800);
          }
        })(),
      ]);
      t.$(k('ld2')).className = 'dot good';
      t.step(3);
      t.$(k('dot')).className = 'dot good';
      t.text(k('st'), 'Review posted');
      t.text(k('tool'), '1 review, 3 inline comments');
      t.on(k('gh'));
      await t.wait(1200);
      t.text(k('rev'), 'Re-review');
      verdict(t, 'good', 'Posted as a comment, never an approval. The agent session closed itself.');
    },
  });

  const job = (id, kind, ref, title) => `<div class="qj rv" data-k="${id}"><span class="num"></span><b class="kind ${kind.split(' ')[0]}">${kind}</b><code>${ref}</code><span class="qt">${title}</span><small data-k="${id}w">next free slot</small></div>`;
  const inSlot = (kind, ref) => `<b class="kind ${kind.split(' ')[0]}">${kind}</b><code>${ref}</code><div class="bar"><i></i></div><small>working</small>`;

  scene('loop', {
    w: 540,
    h: 384,
    html: `
      <div class="line loop-h"><span class="dot good"></span><b>Review loop</b><span class="dim">on · a pass every 30 min</span><span class="grow"></span><span class="mono dim">pool <b data-k="busy">0</b>/3 · queue <b data-k="qn">0</b></span></div>
      <div class="pool">${[1, 2, 3].map((n) => `<div class="slot" data-k="s${n}"><em>slot ${n}</em><div class="sj" data-k="sj${n}"><small class="free">free</small></div></div>`).join('')}</div>
      <h6>Queue, longest waiting first</h6>
      <div class="queue" data-k="queue">
        ${job('j1', 'review', 'acme/shop#409', 'Cache product images')}
        ${job('j2', 'fix ci', 'acme/api#230', 'Retry webhooks')}
        ${job('j3', 'review', 'acme/api#233', 'Payments SDK')}
        ${job('j4', 'fix comments', 'acme/shop#405', 'Theme tokens')}
        ${job('j5', 'review', 'acme/shop#411', 'Search paging')}
      </div>
      <div class="mono dim logline" data-k="log">activity: waiting for the next pass</div>`,
    async play(t) {
      let queued = 0;
      let busy = 0;
      const counts = () => {
        t.text(k('qn'), String(queued));
        t.text(k('busy'), String(busy));
      };
      const take = async (slot, id, kind, ref, ms) => {
        t.on(k(id), 'leave');
        await t.wait(260);
        t.$(k(id)).remove();
        queued--;
        busy++;
        counts();
        t.set(k(`sj${slot}`), inSlot(kind, ref));
        t.on(k(`s${slot}`), 'busy');
        const bar = t.$(`${k(`sj${slot}`)} .bar i`);
        bar.getBoundingClientRect();
        bar.style.transitionDuration = `${t.instant ? 0 : ms}ms`;
        bar.style.width = '100%';
      };
      const done = (slot, text, tone) => {
        t.off(k(`s${slot}`), 'busy');
        t.on(k(`s${slot}`), tone);
        t.text(`${k(`sj${slot}`)} small`, text);
        busy--;
        counts();
      };
      t.step(1);
      await t.wait(600);
      t.text(k('log'), 'activity: pass read GitHub and Orca, queued 5');
      for (const id of ['j1', 'j2', 'j3', 'j4', 'j5']) {
        t.on(k(id));
        queued++;
        counts();
        await t.wait(240);
      }
      await t.wait(700);
      t.step(2);
      await take(1, 'j1', 'review', 'acme/shop#409', 6200);
      await take(2, 'j2', 'fix ci', 'acme/api#230', 3000);
      await take(3, 'j3', 'review', 'acme/api#233', 9000);
      t.text(k('log'), 'activity: started 3, the pool is full');
      await t.wait(900);
      t.step(3);
      t.text(k('j4w'), 'waits: a session is active in fix-405-theme');
      t.on(k('j4'), 'held');
      await t.wait(1500);
      done(2, 'CI green, session closed', 'good');
      await t.wait(700);
      t.off(k('s2'), 'good');
      await take(2, 'j5', 'review', 'acme/shop#411', 8000);
      t.text(k('log'), 'activity: started review acme/shop#411, past the held job');
      await t.wait(1500);
      t.step(4);
      done(1, 'nothing found · approved as you', 'good');
      t.text(k('log'), 'activity: approved acme/shop#409 (clean, CI green, resolved)');
    },
  });

  scene('fix', {
    w: 540,
    h: 318,
    html: `
      ${pr({ dot: 'bad', title: 'Theme tokens for the checkout', meta: 'acme/shop #405 · yours · feat/theme-tokens', tags: `<span data-k="g1">${tag('merge conflicts', 'bad')}</span><span data-k="g2">${tag('CI failing', 'bad')}</span><span data-k="g3">${tag('0/3 resolved', 'warn')}</span>` })}
      <div class="line">${btn('Resolve conflicts + make CI green + address comments', 'pri', 'data-k="fix"')}</div>
      <div class="rbox rv" data-k="box">
        <div class="line"><span class="dot work" data-k="dot"></span><b data-k="st">Fixing</b><span class="dim">/fix-pr on the pull request's own branch</span></div>
        <div class="todo"><div>${ic('', 'data-k="i1"')}Rebase on main and resolve 2 conflicts</div><div>${ic('', 'data-k="i2"')}Fix the failing test in theme.test.ts</div><div>${ic('', 'data-k="i3"')}Answer 3 review threads and push</div></div>
      </div>
      <div class="verdict rv" data-k="v"></div>`,
    async play(t) {
      t.step(1);
      await t.wait(1300);
      await t.click(k('fix'));
      t.hide();
      t.on(k('fix'), 'off');
      t.on(k('box'));
      t.step(2);
      const fixes = [['g1', 'no conflicts'], ['g2', 'CI passing'], ['g3', '3/3 resolved']];
      for (const [at, [slot, word]] of fixes.entries()) {
        icon(t, k(`i${at + 1}`), 'work');
        await t.wait(1300);
        icon(t, k(`i${at + 1}`), 'ok');
        t.set(k(slot), tag(word, 'good chg'));
      }
      t.step(3);
      t.$(k('dot')).className = 'dot good';
      t.$('.pr .dot').className = 'dot good';
      t.text(k('st'), 'Nothing left to fix');
      verdict(t, 'good', 'Pushed. It is not merged and not marked ready: that stays with you.');
    },
  });

  scene('explain', {
    w: 340,
    h: 212,
    html: `
      <div class="line"><b>#409 explained</b>${tag('for 7c2e91a', 'mono')}<span class="grow"></span>${btn('Post to PR', 'sm')}</div>
      <div class="ex">
        <p class="rv"><em>In one paragraph</em><span><i class="sk" style="width:92%"></i><i class="sk" style="width:64%"></i></span></p>
        <p class="rv"><em>Reading order</em><span><code>cache.ts</code> → <code>edge.ts</code> → <code>cache.test.ts</code></span></p>
        <div class="dg rv"><span>Browser</span><u></u><span class="acc">Edge cache</span><u></u><span>Origin</span></div>
        <p class="rv"><em>The tricky parts</em><span>The cache key now includes the query string.</span></p>
      </div>`,
    async play(t) {
      t.say('An agent reads the change. It changes no code.');
      await t.wait(900);
      for (const el of t.$$('.ex .rv')) {
        t.on(el);
        await t.wait(650);
      }
      t.say('A short explainer with diagrams. Posted only when you confirm.');
    },
  });

  scene('running', {
    w: 340,
    h: 212,
    html: `
      <div class="strip"><div class="btab on"><i class="fav"></i><span data-k="ttl">Quarterdeck</span></div><div class="btab"><i class="fav g"></i>Pull requests · acme</div></div>
      <div class="rn rv" data-k="rn"><span class="dot work"></span><b>Running now</b><span>review <code>acme/shop#409</code></span><span class="dim mono" data-k="el">0:00</span><span class="grow"></span>${btn('Show', 'sm')}</div>
      <div class="need rv" data-k="q1">${tag('needs you', 'attn')}SHOP-52: a plan to approve</div>
      <div class="need rv" data-k="q2">${tag('needs you', 'attn')}acme/api#233: asked for your review</div>`,
    async play(t) {
      t.say('Every review, fix and explain in progress, in one strip.');
      t.on(k('rn'));
      const ticking = t.count(k('el'), 0, 95, 5600, clock);
      await t.wait(1600);
      t.on(k('q1'));
      t.text(k('ttl'), '(1) Quarterdeck');
      t.say('The tab title counts what needs you.');
      await t.wait(1600);
      t.on(k('q2'));
      t.text(k('ttl'), '(2) Quarterdeck');
      await ticking;
      t.say('It stays current while the tab is hidden.');
    },
  });

  scene('stats', {
    w: 340,
    h: 212,
    html: `
      <div class="tiles three">
        <div class="tile"><b data-k="d">0</b><small>today</small><em>avg 3.2 a day</em></div>
        <div class="tile"><b data-k="w">0</b><small>this week</small><em>from Monday</em></div>
        <div class="tile"><b data-k="m">0</b><small>this month</small><em>2.9 a day</em></div>
      </div>
      <div class="bars tall">${[3, 5, 2, 0, 0, 4, 6, 3, 2, 5, 0, 0, 4, 4].map((n) => `<i data-h="${n}"></i>`).join('')}</div>
      <small class="dim">reviews a day, last 14 days</small>`,
    async play(t) {
      t.say('Read from GitHub, so reviews posted anywhere count.');
      for (const bar of t.$$('.bars i')) {
        bar.style.height = `${Math.max(4, Number(bar.dataset.h) * 12)}%`;
        await t.wait(70);
      }
      t.on('.bars i:last-child', 'now');
      await Promise.all([t.count(k('d'), 0, 4, 700), t.count(k('w'), 0, 11, 900), t.count(k('m'), 0, 52, 1100)]);
      t.say('Today against your average, this week, this month.');
    },
  });

  // ---- seeing and steering ------------------------------------------------------------

  const agentRow = (id, name, what, mem, cpu) => `<div class="arow rv" data-k="${id}"><span class="dot work" data-k="${id}d"></span><b>${name}</b><small data-k="${id}s">${what}</small><span class="mono" data-k="${id}t">0k</span><span class="mono dim">${mem}</span><span class="mono dim">${cpu}</span></div>`;

  scene('agents', {
    w: 540,
    h: 372,
    html: `
      <div class="tiles five">
        <div class="tile"><b data-k="w">3</b><small>working</small><em>of 5 open</em></div>
        <div class="tile" data-k="nt"><b data-k="n">0</b><small>need you</small></div>
        <div class="tile"><b data-k="tk">0k</b><small>tokens</small><em>since they began</em></div>
        <div class="tile"><b>4.1 GB</b><small>memory</small><em>machine 46%</em></div>
        <div class="tile"><b>39%</b><small>CPU</small><em>10 cores</em></div>
      </div>
      <div class="alist">
        <div class="arow head"><span></span><b>Agent</b><small></small><span>tokens</span><span>memory</span><span>CPU</span></div>
        ${agentRow('a1', 'SHOP-142 Add CSV export', 'builder · Edit', '820 MB', '64%')}
        ${agentRow('a2', 'Review acme/shop#409', 'review · Read', '512 MB', '38%')}
        ${agentRow('a3', 'SHOP-52 Cart total', 'builder · Bash', '640 MB', '22%')}
      </div>
      <div class="costs">
        <div class="tile"><b data-k="usd">$0.00</b><small>today</small><em>at API list prices</em></div>
        <div class="tile"><b>$258.00</b><small>last 7 days</small><em>$36.86 a day</em></div>
        <div class="bars">${[62, 78, 40, 12, 96, 70, 30].map((h) => `<i data-h="${h}"></i>`).join('')}</div>
      </div>`,
    async play(t) {
      t.step(1);
      for (const id of ['a1', 'a2', 'a3']) {
        t.on(k(id));
        await t.wait(260);
      }
      await t.wait(500);
      t.step(2);
      await Promise.all([t.count(k('a1t'), 0, 1.8e6, 2200, tokens), t.count(k('a2t'), 0, 410e3, 2200, tokens), t.count(k('a3t'), 0, 230e3, 2200, tokens), t.count(k('tk'), 0, 2.44e6, 2200, tokens)]);
      await t.wait(500);
      t.$(k('a3d')).className = 'dot attn';
      t.text(k('a3s'), 'waiting for a permission');
      t.on(k('a3'), 'needs');
      t.on(k('nt'), 'needs');
      t.text(k('n'), '1');
      t.text(k('w'), '2');
      await t.wait(1500);
      t.step(3);
      for (const bar of t.$$('.costs .bars i')) {
        bar.style.height = `${bar.dataset.h}%`;
        await t.wait(110);
      }
      t.on('.costs .bars i:last-child', 'now');
      await t.count(k('usd'), 0, 23, 1000, usd);
    },
  });

  const boardCard = (id, title, note, extra = '') => `<div class="bc" data-k="${id}"><b>${title}</b><small data-k="${id}n">${note}</small><span data-k="${id}x">${extra}</span></div>`;

  scene('board', {
    w: 540,
    h: 318,
    html: `
      <div class="cols">
        ${[['plan', 'Planning', 'idle'], ['prog', 'In progress', 'work'], ['test', 'Testing', 'warn'], ['rev', 'In review', 'acc'], ['done', 'Done', 'good']].map(([id, name, tone]) => `<div class="col"><h6><span class="dot ${tone}"></span>${name}<b data-k="n-${id}">0</b></h6><div class="stack" data-k="col-${id}"></div></div>`).join('')}
      </div>`,
    async play(t) {
      const count = () => {
        for (const id of ['plan', 'prog', 'test', 'rev', 'done']) t.text(k(`n-${id}`), String(t.$(k(`col-${id}`)).children.length));
      };
      const move = async (id, to, note, extra = '') => {
        t.text(k(`${id}n`), note);
        t.set(k(`${id}x`), extra);
        t.off('.bc', 'moved');
        await t.flip(k(id), k(`col-${to}`));
        t.on(k(id), 'moved');
        count();
      };
      t.$(k('col-plan')).innerHTML = boardCard('c1', 'SHOP-52 Cart total is off by a cent', 'Plan to approve', tag('needs you', 'attn'));
      t.$(k('col-prog')).innerHTML = boardCard('c2', 'SHOP-142 CSV export', 'Building');
      t.$(k('col-rev')).innerHTML = boardCard('c3', 'Search results paging', 'Waiting for review and merge', tag('low risk', 'good'));
      count();
      t.step(1);
      await t.wait(1500);
      t.step(2);
      await move('c2', 'test', 'Building → Agent is testing', tag('just moved', 'acc'));
      await t.wait(1300);
      await move('c1', 'prog', 'Plan approved → Building', tag('just moved', 'acc'));
      await t.wait(1300);
      t.step(3);
      t.off('.bc', 'moved');
      t.text(k('c2n'), 'Agent is testing → Your turn to test');
      t.set(k('c2x'), tag('needs you', 'attn'));
      t.on(k('c2'), 'needs');
      await t.wait(1600);
      t.off(k('c2'), 'needs');
      await move('c2', 'rev', 'Your turn to test → Bug hunt', tag('just moved', 'acc'));
      await t.wait(1100);
      await move('c3', 'done', 'Merged', tag('merged', 'good'));
    },
  });

  scene('assistant', {
    w: 540,
    h: 300,
    html: `
      <div class="field ask"><span class="spark">✦</span><span data-k="in"></span><i class="caret"></i><span class="mic">${MIC}</span></div>
      <div class="reply rv" data-k="reply">
        <p data-k="say"></p>
        <div class="act rv" data-k="a1">${ic('work', 'data-k="i1"')}<span>Review <code>acme/shop#409</code> Cache product images at the edge</span><em data-k="e1">starting</em></div>
        <div class="act rv" data-k="a2">${ic('work', 'data-k="i2"')}<span>Fix <code>acme/shop#405</code>: conflicts and failing CI</span><em data-k="e2">starting</em></div>
        <div class="act rv" data-k="a3">${ic('q', 'data-k="i3"')}<span>Approve <code>acme/api#233</code> Move payments to the new SDK</span>${btn('Approve', 'sm pri', 'data-k="ap"')}</div>
      </div>`,
    async play(t) {
      t.step(1);
      await t.wait(600);
      await t.type(k('in'), 'review the caching PR, fix my checkout one, and approve payments', 22);
      await t.wait(500);
      t.step(2);
      t.on(k('reply'));
      t.text(k('say'), 'Started the review and the fix. Approving waits for your click.');
      t.on(k('a1'));
      await t.wait(500);
      t.on(k('a2'));
      await t.wait(700);
      icon(t, k('i1'), 'ok');
      t.text(k('e1'), 'agent started');
      await t.wait(500);
      icon(t, k('i2'), 'ok');
      t.text(k('e2'), 'agent started');
      t.on(k('a3'));
      await t.wait(1200);
      t.step(3);
      await t.click(k('ap'));
      t.hide();
      icon(t, k('i3'), 'ok');
      t.$(k('ap')).outerHTML = '<em>approved on GitHub</em>';
    },
  });

  scene('translate', {
    w: 340,
    h: 212,
    html: `
      <div class="line"><div class="field sm grow"><span data-k="in"></span><i class="caret"></i></div>${btn('Translate', 'sm', 'data-k="go"')}</div>
      <div class="brief rv" data-k="brief"><b>Export orders as CSV</b>
        <p class="rv"><em>Goal</em><span>Shop staff download the orders they see.</span></p>
        <p class="rv"><em>Where</em><span><code>src/orders/</code>, like <code>customers/export.ts</code></span></p>
        <p class="rv"><em>Accept</em><span>Follows the filters. Shop time zone.</span></p>
        <p class="rv"><em>Open</em><span>Are refunds rows of their own?</span></p>
      </div>`,
    async play(t) {
      t.say('Write the task roughly.');
      await t.wait(400);
      await t.type(k('in'), 'csv export on orders pls, like customers', 24);
      await t.wait(400);
      await t.click(k('go'));
      t.hide();
      t.say('It reads the code and writes a clear brief.');
      t.on(k('brief'));
      for (const el of t.$$('.brief .rv')) {
        await t.wait(520);
        t.on(el);
      }
      t.say('With what it assumed and what is still open.');
    },
  });

  scene('records', {
    w: 340,
    h: 212,
    html: `
      <div class="tree mono"><div class="dim">runs/wf-1a2b3c/</div>
        ${[['01-understand.md', 'STATUS: done', 'good'], ['03-build.md', 'STATUS: done', 'good'], ['04-selftest.md', 'RESULT: 12 checks passed', 'good'], ['round-1/review.md', 'VERDICT: 1 important, 2 nits', 'warn'], ['round-1/fix.md', 'STATUS: fixed', 'good'], ['09-pipeline.md', 'LANE: merge by itself', 'good'], ['sessions/builder.jsonl', 'transcript', '']].map(([file, status, tone]) => `<div class="tl rv"><span>${file}</span><em class="${tone}">${status}</em></div>`).join('')}
      </div>`,
    async play(t) {
      t.say('A Markdown file per step, written as the run goes.');
      for (const el of t.$$('.tl')) {
        await t.wait(420);
        t.on(el);
      }
      t.say('Each starts with a status line a script can read.');
    },
  });

  scene('budget', {
    w: 340,
    h: 212,
    html: `
      <div class="line"><span class="dot work" data-k="dot"></span><b>Build</b><span class="dim mono"><span data-k="el">24m</span> of 30m</span><span class="grow"></span><span data-k="tg"></span></div>
      <div class="bar big"><i data-k="bar" style="width:80%"></i></div>
      <div class="note col rv" data-k="w"><span>No activity for 10 min. It may be waiting on something that hangs.</span>${btn('Ask it to stop waiting and report', 'sm', 'data-k="ask"')}</div>
      <div class="mono dim logline rv" data-k="r">agent: stopped a test run stuck on input</div>
      <div class="line rv" data-k="alt">${btn('Give it 30 more minutes', 'sm')}${btn('Restart this step', 'sm')}</div>`,
    async play(t) {
      const bar = t.$(k('bar'));
      t.say('Each step has a time budget.');
      bar.style.transitionDuration = t.instant ? '0ms' : '1800ms';
      bar.style.width = '100%';
      await t.count(k('el'), 24, 34, 1800, (value) => `${Math.round(value)}m`);
      t.on(k('bar'), 'full');
      t.set(k('tg'), tag('over its budget', 'warn'));
      await t.wait(700);
      t.$(k('dot')).className = 'dot attn';
      t.on(k('w'));
      t.say('A quiet agent gets a warning, with a way out.');
      await t.wait(1500);
      await t.click(k('ask'));
      t.hide();
      t.text(k('ask'), 'Asked');
      t.on(k('ask'), 'off');
      await t.wait(700);
      t.on(k('r'));
      t.$(k('dot')).className = 'dot work';
      await t.wait(1400);
      t.on(k('alt'));
      t.say('Or give it more time, or replace it with a new agent.');
    },
  });

  scene('jira', {
    w: 340,
    h: 212,
    html: `
      <div class="tk" data-k="t1"><code>SHOP-142</code><div><b>Add CSV export to the orders page</b><small>In progress · 2h ago</small></div>${btn('Start workflow', 'sm pri', 'data-k="go"')}</div>
      <div class="tk"><code>SHOP-52</code><div><b>Cart total is off by a cent</b><small>To do · 1d ago</small></div>${btn('Start workflow', 'sm')}</div>
      <div class="runchip rv" data-k="run">${ic('work')}<div><b>SHOP-142 Add CSV export to the orders page</b><small data-k="rs">Step 1 of 8: Understand · acme/shop</small></div></div>`,
    async play(t) {
      t.say('Your tickets, newest change first.');
      await t.wait(1300);
      await t.click(k('go'));
      t.hide();
      t.text(k('go'), 'Running');
      t.on(k('go'), 'off');
      t.on(k('run'));
      t.say('The ticket text becomes the task.');
      await t.wait(1600);
      t.text(k('rs'), 'PR: [SHOP-142] Add CSV export to the orders page');
      t.on(k('rs'), 'chg');
      t.say('The run carries the key into the pull request title.');
    },
  });

  // ---- fits the way you work --------------------------------------------------------------

  const ROLES = [['Understand', 'opus'], ['Build', 'opus'], ['Self-test', 'sonnet'], ['Bug hunt', 'opus'], ['Fix bugs', 'opus'], ['Ready', 'sonnet']];

  scene('models', {
    w: 340,
    h: 212,
    html: `
      <div class="line"><span class="dim">Agent</span><span class="sel" data-k="agent">Claude</span><span class="dim">Model</span><span class="sel" data-k="model">Auto</span></div>
      <div class="mrows">${ROLES.map(([name], at) => `<div class="ty"><span>${name}</span><em class="pill" data-k="m${at}">…</em></div>`).join('')}</div>`,
    async play(t) {
      const fill = async (pick, tone) => {
        for (const [at, [, model]] of ROLES.entries()) {
          const value = pick(model);
          t.text(k(`m${at}`), value);
          t.$(k(`m${at}`)).className = `pill ${tone(value)} chg`;
          await t.wait(130);
        }
      };
      t.say('Auto: the strong model where a mistake is expensive.');
      await fill((model) => model, (value) => (value === 'opus' ? 'acc' : 'blue'));
      await t.wait(2000);
      t.text(k('model'), 'sonnet');
      t.on(k('model'), 'chg');
      t.say('Or one model for every step.');
      await fill(() => 'sonnet', () => 'blue');
      await t.wait(1700);
      t.text(k('agent'), 'Codex');
      t.text(k('model'), 'its default');
      t.on(k('agent'), 'chg');
      t.say('Or another agent that Orca has installed.');
      await fill(() => 'codex', () => '');
    },
  });

  scene('dictation', {
    w: 340,
    h: 212,
    html: `
      <div class="field tall"><span data-k="tx"></span><i class="caret"></i><span class="mic live-able" data-k="mic">${MIC}</span></div>
      <div class="wave" data-k="wave">${'<i></i>'.repeat(28)}</div>
      <div class="line sm"><span class="dim" data-k="st">Press the microphone and speak</span><span class="grow"></span>${tag('TinyASR · on this Mac', 'mono')}</div>`,
    async play(t) {
      t.say('A microphone on the boxes you write in.');
      await t.wait(900);
      await t.click(k('mic'));
      t.hide();
      t.on(k('mic'), 'live');
      t.on(k('wave'));
      t.text(k('st'), 'Listening…');
      t.say('Each finished phrase goes in at the cursor.');
      await t.wait(1500);
      t.text(k('tx'), 'Fix the login bug in the shop. ');
      await t.wait(1700);
      t.text(k('tx'), 'Fix the login bug in the shop. Add a test for expired sessions.');
      await t.wait(900);
      t.off(k('mic'), 'live');
      t.off(k('wave'));
      t.text(k('st'), 'Stopped. Nothing was sent for you.');
      t.say('Recognised on your machine. No audio leaves it.');
    },
  });

  scene('phone', {
    w: 340,
    h: 212,
    html: `
      <div class="duo"><div class="ph"><div class="ph-s">
        <div class="ph-h"><i class="fav"></i><b>Quarterdeck</b></div>
        <div class="ph-c" data-k="card"><b>SHOP-52 Cart total</b><small data-k="cs">Plan to approve</small>${btn('Approve plan', 'sm pri', 'data-k="ok"')}</div>
        <div class="ph-r"><span class="dot work"></span>SHOP-142 · Build</div>
        <div class="ph-r"><span class="dot work"></span>Review #409</div>
      </div></div>
      <div class="hops">
        <code>quarterdeck phone</code>
        <div class="hop" data-k="h1">your phone</div>
        <div class="hop" data-k="h2">your Tailscale account</div>
        <div class="hop" data-k="h3">127.0.0.1:4517 on your Mac</div>
      </div></div>`,
    async play(t) {
      t.say('One command gives the dashboard a private address.');
      for (const id of ['h1', 'h2', 'h3']) {
        await t.wait(600);
        t.on(k(id));
      }
      await t.wait(900);
      t.say('Approve a plan from the sofa.');
      await t.click(k('ok'));
      t.hide();
      t.text(k('cs'), 'Approved. The builder has started.');
      t.on(k('card'), 'ok');
      t.$(k('ok')).remove();
      t.say('Only devices on your own Tailscale account can open it.');
    },
  });

  scene('macapp', {
    w: 340,
    h: 212,
    html: `
      <div class="mac rv" data-k="win"><div class="mac-b"><i></i><i></i><i></i><span>Quarterdeck</span></div><div class="mac-c"><i class="sk" style="width:46%"></i><i class="sk" style="width:88%"></i><i class="sk" style="width:72%"></i><i class="sk" style="width:80%"></i></div></div>
      <div class="term1"><span class="dim">$</span> <span data-k="cmd"></span><i class="caret"></i></div>
      <div class="dock"><i></i><i></i><i class="app" data-k="app"></i><i></i></div>`,
    async play(t) {
      t.say('One command builds a small native app on your machine.');
      await t.wait(500);
      await t.type(k('cmd'), 'quarterdeck app', 40);
      await t.wait(700);
      t.on(k('app'), 'hop');
      await t.wait(900);
      t.on(k('win'));
      t.say('Its own window and Dock icon. It starts the server when needed.');
      await t.wait(2200);
      t.say('Close the window: the server and its agents keep running.');
    },
  });

  scene('local', {
    w: 340,
    h: 212,
    html: `
      <div class="net">
        <div class="peer" data-k="you"><b>your browser</b><small>has the page's token</small></div>
        <div class="wire" data-k="w1"><i></i></div>
        <div class="srv"><b>127.0.0.1:4517</b><small>on your machine</small></div>
        <div class="peer bad" data-k="evil"><b>evil.example</b><small>another website</small></div>
        <div class="wire" data-k="w2"><i></i></div>
        <span class="res" data-k="r1"></span><span class="res" data-k="r2"></span>
      </div>`,
    async play(t) {
      t.say('The server listens on 127.0.0.1 only.');
      await t.wait(900);
      t.on(k('w1'));
      await t.wait(900);
      t.set(k('r1'), tag('200 · accepted', 'good'));
      t.say('Every call needs a token made at start.');
      await t.wait(1500);
      t.on(k('w2'), 'bad');
      t.on(k('w2'));
      await t.wait(900);
      t.set(k('r2'), tag('403 · refused', 'bad'));
      t.say('Another website cannot drive your CLIs through it.');
    },
  });

  scene('theme', {
    w: 340,
    h: 212,
    html: `
      <div class="th" data-k="th">
        <div class="line"><b>Pull requests</b><span class="grow"></span><span class="sel" data-k="sw">System</span></div>
        <div class="th-r"><span class="dot attn"></span><i class="sk" style="width:58%"></i>${tag('CI passing', 'good')}</div>
        <div class="th-r"><span class="dot work"></span><i class="sk" style="width:44%"></i>${tag('2 new commits', 'blue')}</div>
        <div class="th-r"><span class="dot good"></span><i class="sk" style="width:66%"></i>${tag('Approved by you', 'good')}</div>
      </div>`,
    async play(t) {
      const look = async (name, word) => {
        await t.click(k('sw'));
        t.text(k('sw'), name);
        t.$(k('th')).dataset.look = name.toLowerCase();
        t.say(word);
        await t.wait(1500);
      };
      t.say('Follows your system by default.');
      await t.wait(1200);
      await look('Light', 'Light.');
      await look('Dark', 'Dark.');
      t.hide();
      t.say('The choice is remembered.');
    },
  });

  scene('guard', {
    w: 340,
    h: 212,
    html: `
      <div class="line"><span>Agents at work</span><span class="grow"></span><span class="mono"><b data-k="n">4</b> of 6</span></div>
      <div class="six">${'<i></i>'.repeat(6)}</div>
      <div class="line"><span>Memory in use</span><span class="grow"></span><span class="mono"><b data-k="m">62%</b> · limit 75%</span></div>
      <div class="bar big lim"><i data-k="mb" style="width:62%"></i><u></u></div>
      <div class="verdict rv" data-k="v"></div>`,
    async play(t) {
      const dots = t.$$('.six i');
      const setAgents = (n) => {
        dots.forEach((dot, at) => dot.classList.toggle('on', at < n));
        t.text(k('n'), String(n));
      };
      const mem = t.$(k('mb'));
      mem.style.transitionDuration = t.instant ? '0ms' : '900ms';
      setAgents(4);
      t.say('At most 6 agents work at once. You set the number.');
      await t.wait(1100);
      setAgents(5);
      await t.wait(600);
      setAgents(6);
      verdict(t, 'warn', 'A seventh job keeps its place and waits for room.');
      await t.wait(2100);
      setAgents(4);
      t.off(k('v'));
      mem.style.width = '79%';
      await t.count(k('m'), 62, 79, 900, (value) => `${Math.round(value)}%`);
      t.on(k('mb'), 'full');
      t.say('When memory runs low, nothing new starts.');
      verdict(t, 'warn', 'Memory is 79% used: new agents wait, so the machine stays usable.');
    },
  });

  // ---- install ------------------------------------------------------------------------------

  scene('doctor', {
    w: 540,
    h: 262,
    hold: 5000,
    html: `
      <pre class="term"><span class="ln1"><span class="dim">$</span> <span data-k="c1"></span></span>
<span class="out rv" data-k="o1">added 1 package in 4s</span>
<span class="ln1 rv" data-k="p2"><span class="dim">$</span> <span data-k="c2"></span></span>
<span class="out rv" data-k="d1"><span class="good">ok     </span> node 20 or newer  v22.11.0</span>
<span class="out rv" data-k="d2"><span class="good">ok     </span> orca  found</span>
<span class="out rv" data-k="d3"><span class="good">ok     </span> gh, signed in  signed in</span>
<span class="out rv" data-k="d4"><span class="good">ok     </span> claude  2.1 (Claude Code)</span>
<span class="out rv" data-k="d5"><span class="dim">absent </span> Jira token (optional)</span>
<span class="ln1 rv" data-k="p3"><span class="dim">$</span> <span data-k="c3"></span><i class="caret"></i></span>
<span class="out rv acc" data-k="o3">http://127.0.0.1:4517 opens in your browser</span></pre>`,
    async play(t) {
      await t.wait(500);
      await t.type(k('c1'), 'npm install -g github:xfab-naim/quarterdeck', 20);
      await t.wait(500);
      t.on(k('o1'));
      await t.wait(500);
      t.on(k('p2'));
      await t.type(k('c2'), 'quarterdeck doctor', 30);
      await t.wait(400);
      for (const id of ['d1', 'd2', 'd3', 'd4', 'd5']) {
        t.on(k(id));
        await t.wait(220);
      }
      await t.wait(500);
      t.on(k('p3'));
      await t.type(k('c3'), 'quarterdeck start --open', 30);
      await t.wait(600);
      t.on(k('o3'));
    },
  });
})();
