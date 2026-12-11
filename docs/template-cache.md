# Dependency-aware template cache

`Handlebars.createTemplateCache()` provides a template registry with a
bounded, dependency-aware, transactional cache lifecycle. It addresses three
problems of the naive "compile and keep everything forever" approach:

- **Unbounded growth** — compiled functions accumulate without limit.
  `TemplateCache` keeps compiled templates in a bounded LRU cache
  (`maxEntries`, default 10 000).
- **Stale functions after partial updates** — the cache parses every
  definition to extract its static partial references. When a partial
  changes or is removed, exactly the transitive set of dependent templates
  is invalidated. Templates using dynamic partials (`{{> (expr)}}`) depend
  on every partial.
- **Inconsistent states and recursive dependencies** — all changes are
  staged in a transaction and published atomically; every graph traversal
  (invalidation, validation, introspection) is iterative with a visited
  set, so recursive dependency graphs cannot hang or overflow the cache
  lifecycle.

## Usage

```js
const Handlebars = require('handlebars');

const cache = Handlebars.createTemplateCache({ maxEntries: 10000 });

cache.setPartial('footer', '<footer>{{year}}</footer>');
cache.setTemplate('page', '<h1>{{title}}</h1>{{> footer}}');

cache.render('page', { title: 'Hello', year: 2026 });
// -> '<h1>Hello</h1><footer>2026</footer>'

// Dependency-aware invalidation: 'page' picks up the new partial
// automatically. Cache hits render byte-identical output to a cold
// compile.
cache.setPartial('footer', '<footer>new</footer>');
cache.render('page', { title: 'Hello', year: 2026 });
// -> '<h1>Hello</h1><footer>new</footer>'
```

## Transactions and atomic publish

All mutations — including the single-call conveniences `setTemplate`,
`setPartial`, `removeTemplate` and `removePartial` — run inside a
transaction. Use `begin()`/`update()` to batch several changes into one
atomic publish:

```js
cache.update((txn) => {
  txn.setPartial('header', '<header>v2</header>');
  txn.setTemplate('page', '{{> header}}<main>{{body}}</main>{{> footer}}');
  txn.removeTemplate('legacy-page');
});
```

- `txn.commit()` validates the staged set and swaps it in atomically.
  Renders only ever see complete template sets — never a half-applied
  batch.
- `txn.cancel()` discards the staged changes; the previously published set
  stays live.
- A commit that fails validation publishes nothing.

### Validation at commit

By default a commit is rejected (and the old set kept) when:

- a template or partial statically references a partial that is not in the
  set (`allowUnresolvedPartials: true` disables this, e.g. when partials
  are supplied at render time or on the environment), or
- `allowCycles: false` is set and the new set contains a recursive static
  partial dependency.

## API summary

| Method                                         | Description                                                     |
| ---------------------------------------------- | --------------------------------------------------------------- |
| `setTemplate(name, source, compileOptions?)`   | Define/replace a template (string source or compiled function). |
| `setPartial(name, partial)`                    | Define/replace a partial (string source or compiled function).  |
| `removeTemplate(name)` / `removePartial(name)` | Remove a definition.                                            |
| `render(name, context, runtimeOptions?)`       | Render a defined template.                                      |
| `getTemplate(name)`                            | The compiled function, or `undefined`.                          |
| `begin()` / `update(fn)`                       | Multi-change transactions.                                      |
| `dependentsOf(partialName)`                    | Transitive dependents from the published graph.                 |
| `stats()`                                      | Sizes, hits, misses, evictions, version.                        |
| `clear()`                                      | Drop all definitions and compiled entries.                      |

## Notes

- Partials are resolved by name at render time from the published set, so
  updating a partial never leaves a stale compiled function behind.
- `runtimeOptions.partials` passed to `render()` override the published
  partials for that single render.
- The cache requires a full Handlebars environment (with `compile`); it is
  not available in the runtime-only build.

## Performance gate

`pnpm run bench:template-cache` compiles 50 000 templates and executes
1 000 000 high-density renders. Gate: median of 3 runs ≤ 10 s and extra
peak memory ≤ 256 MiB.
