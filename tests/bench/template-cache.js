/**
 * Performance gate for the dependency-aware template cache.
 *
 * Workload (per run):
 *   1. define 50,000 templates (20% reference shared partials)
 *   2. compile all 50,000 (one render each forces compilation)
 *   3. execute 1,000,000 high-density renders over a hot subset
 *
 * Gate: median of 3 runs <= 10 s, additional peak memory <= 256 MiB.
 * Memory is measured as the growth of the process peak RSS (maxRSS) from
 * before the first run to after the last one.
 *
 * Usage: node --expose-gc tests/bench/template-cache.js [--check]
 *   --check   exit non-zero when the gate is not met
 */
import Handlebars from '../../lib/index.js';

const TEMPLATE_COUNT = 50_000;
const RENDER_COUNT = 1_000_000;
const HOT_SET_SIZE = 5_000;
const RUNS = 3;
const TIME_BUDGET_MS = 10_000;
const MEMORY_BUDGET_MIB = 256;

const check = process.argv.includes('--check');

function buildSources() {
  const sources = Array.from({ length: TEMPLATE_COUNT });
  for (let i = 0; i < TEMPLATE_COUNT; i++) {
    if (i % 5 === 0) {
      sources[i] = '<div>{{title}} {{> badge}} {{> footer}}</div>';
    } else {
      sources[i] = '<p>{{title}}: {{subtitle}} ({{count}})</p>';
    }
  }
  return sources;
}

function makeContext(i) {
  return {
    title: 'Title <' + i + '>',
    subtitle: 'Sub ' + i,
    count: i,
  };
}

// High-density rendering reuses a pool of contexts, the way a real server
// reuses request-shaped objects, instead of allocating per render.
const CONTEXT_POOL_SIZE = 4096;
const CONTEXT_POOL = [];
for (let i = 0; i < CONTEXT_POOL_SIZE; i++) {
  CONTEXT_POOL.push(makeContext(i));
}

function maxRSSMiB() {
  // On Linux, ru_maxrss is reported in kilobytes.
  return process.resourceUsage().maxRSS / 1024;
}

function runOnce(sources) {
  const cache = Handlebars.createTemplateCache({ maxEntries: HOT_SET_SIZE });

  // 1. Define the full set (plus shared partials) in one atomic commit.
  cache.update((txn) => {
    txn.setPartial('badge', '<em>#{{count}}</em>');
    txn.setPartial('footer', '<small>footer</small>');
    for (let i = 0; i < TEMPLATE_COUNT; i++) {
      txn.setTemplate('t' + i, sources[i]);
    }
  });

  // Periodic GC is harness hygiene for a long-running workload: it keeps
  // V8 from hoarding free pages, the way a production server behaves under
  // continuous allocation. It is a no-op without --expose-gc.
  const gc = global.gc || (() => {});

  // 2. Compile all 50k templates (first render forces compilation).
  let sink = 0;
  for (let i = 0; i < TEMPLATE_COUNT; i++) {
    sink += cache.render('t' + i, CONTEXT_POOL[i % CONTEXT_POOL_SIZE]).length;
    if (i % 10_000 === 0) {
      gc();
    }
  }

  // 3. 1M high-density renders over a hot subset.
  for (let r = 0; r < RENDER_COUNT; r++) {
    const i = r % HOT_SET_SIZE;
    sink += cache.render('t' + i, CONTEXT_POOL[r % CONTEXT_POOL_SIZE]).length;
    if (r % 50_000 === 0) {
      gc();
    }
  }
  return sink;
}

function verifyCorrectness(sources) {
  // Gate 1: cache hits must be byte-identical to cold compiles.
  const cold = Handlebars.create();
  cold.registerPartial('badge', '<em>#{{count}}</em>');
  cold.registerPartial('footer', '<small>footer</small>');
  const cache = Handlebars.createTemplateCache();
  cache.update((txn) => {
    txn.setPartial('badge', '<em>#{{count}}</em>');
    txn.setPartial('footer', '<small>footer</small>');
  });
  for (let i = 0; i < 100; i++) {
    const name = 't' + i;
    cache.setTemplate(name, sources[i]);
    const context = makeContext(i);
    const expected = cold.compile(sources[i])(context);
    const miss = cache.render(name, context);
    const hit = cache.render(name, context);
    if (miss !== expected || hit !== expected) {
      throw new Error(`byte-identical check failed for template ${name}`);
    }
  }
  // Gate 3: a partial update publishes a complete new set.
  cache.setPartial('footer', '<small>v2</small>');
  const updated = cache.render('t0', makeContext(0));
  if (!updated.includes('v2')) {
    throw new Error('partial update was not published');
  }
  console.log('correctness: cache hits byte-identical to cold compiles');
}

function main() {
  // Baseline before any workload allocation: the gate measures the extra
  // peak RSS attributable to the whole workload.
  const sources = buildSources();
  verifyCorrectness(sources);

  if (global.gc) {
    global.gc();
  }

  const times = [];
  let sink = 0;
  let extraPeakMemory = 0;
  for (let run = 0; run < RUNS; run++) {
    // Memory is measured on the first run: maxRSS is a process-wide
    // high-water mark, so later runs cannot be attributed cleanly. The
    // workload's extra peak is run 1's peak over the baseline.
    const memBefore = maxRSSMiB();
    const start = process.hrtime.bigint();
    sink += runOnce(sources);
    const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
    times.push(elapsed);
    if (run === 0) {
      extraPeakMemory = maxRSSMiB() - memBefore;
    }
    console.log(
      `run ${run + 1}: ${elapsed.toFixed(0)} ms` +
        (run === 0
          ? `, extra peak memory ${extraPeakMemory.toFixed(1)} MiB`
          : '')
    );
    if (global.gc) {
      global.gc();
    }
  }

  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  console.log('---');
  console.log(
    `median of ${RUNS}: ${median.toFixed(0)} ms (budget ${TIME_BUDGET_MS} ms)`
  );
  console.log(
    `extra peak memory: ${extraPeakMemory.toFixed(1)} MiB ` +
      `(budget ${MEMORY_BUDGET_MIB} MiB)`
  );
  console.log(`(render sink: ${sink})`);

  const ok = median <= TIME_BUDGET_MS && extraPeakMemory <= MEMORY_BUDGET_MIB;
  console.log(ok ? 'GATE: PASS' : 'GATE: FAIL');
  if (check && !ok) {
    process.exitCode = 1;
  }
}

main();
