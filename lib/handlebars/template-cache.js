import { Exception } from '@handlebars/parser';

/**
 * Dependency-aware template cache with an atomic, transaction-based
 * lifecycle.
 *
 * Stock Handlebars compiles every template into a closure-private slot and
 * lazily compiles string partials into whatever `partials` object happens to
 * be passed at render time. There is no bound on how many compiled functions
 * accumulate, re-registering a partial does not reliably evict the previously
 * compiled function, and nothing tracks which templates depend on which
 * partials.
 *
 * `TemplateCache` fixes the lifecycle:
 *
 * - Bounded: compiled templates live in an LRU cache (`maxEntries`), so the
 *   retained set of compiled functions is capped by default.
 * - Dependency-aware: every definition is parsed once to extract its static
 *   partial references. Changing or removing a partial invalidates exactly
 *   the transitive set of dependent templates. Templates using dynamic
 *   partials (`{{> (expr)}}`) depend on every partial.
 * - Atomic: all mutations happen inside a transaction. `commit()` validates
 *   the new set (dependency completeness, optional cycle detection) and
 *   publishes it in a single swap; `cancel()` or a failed commit leaves the
 *   previously published set untouched. Renders therefore only ever see
 *   complete template sets.
 * - Cycle-safe: every graph traversal (invalidation, completeness checks,
 *   introspection) is iterative with a visited set, so recursive partial
 *   dependencies cannot hang or overflow the cache lifecycle.
 */

export const DEFAULT_MAX_ENTRIES = 10000;

// Conservative pre-filter: partials can only appear as {{> }}, {{~> }},
// {{#> }} or {{~#> }}. Sources without any of these need no AST walk.
const PARTIAL_SYNTAX_PATTERN = /\{\{~?#?>/;

const EMPTY_DEPS = new Set();

function validateName(kind, name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Exception(
      `TemplateCache: ${kind} name must be a non-empty string, got: ${name}`
    );
  }
}

function shallowOptionsEqual(a, b) {
  let aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) {
    return false;
  }
  for (let i = 0; i < aKeys.length; i++) {
    let key = aKeys[i];
    if (a[key] !== b[key]) {
      return false;
    }
  }
  return true;
}

/**
 * Parse `source` once and collect the names of all partials it references
 * statically. Dynamic partials (e.g. `{{> (which)}}`) cannot be resolved at
 * parse time; the returned `dynamic` flag marks the definition as depending
 * on every partial. The traversal is iterative so deeply nested templates
 * cannot overflow the stack.
 */
function analyzeSource(env, source) {
  if (!PARTIAL_SYNTAX_PATTERN.test(source)) {
    return { deps: EMPTY_DEPS, dynamic: false };
  }
  let ast = env.parse(source);
  let deps = new Set();
  let dynamic = false;
  let stack = [ast];
  while (stack.length > 0) {
    let node = stack.pop();
    if (!node || typeof node !== 'object') {
      continue;
    }
    if (
      node.type === 'PartialStatement' ||
      node.type === 'PartialBlockStatement'
    ) {
      let nameNode = node.name;
      if (nameNode && nameNode.type === 'SubExpression') {
        dynamic = true;
      } else if (nameNode && nameNode.original != null) {
        let depName = String(nameNode.original);
        // `@partial-block` and other @-references are provided by the
        // runtime, not by the registered partial set.
        if (depName[0] !== '@') {
          deps.add(depName);
        }
      }
    }
    let keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      let key = keys[i];
      if (key === 'loc') {
        continue;
      }
      let value = node[key];
      if (value && typeof value === 'object') {
        if (Array.isArray(value)) {
          for (let j = 0; j < value.length; j++) {
            stack.push(value[j]);
          }
        } else {
          stack.push(value);
        }
      }
    }
  }
  return { deps, dynamic };
}

/**
 * Find a cycle in the static partial -> partial dependency graph, if any.
 * Returns the cycle as an array of partial names (first == last) or null.
 * Iterative DFS with explicit coloring; terminates on any graph shape.
 */
function findPartialCycle(partials) {
  let state = new Map(); // name -> 1 (visiting) | 2 (done)
  let path = [];
  for (let root of partials.keys()) {
    if (state.has(root)) {
      continue;
    }
    state.set(root, 1);
    path.push(root);
    let stack = [[root, partials.get(root).deps[Symbol.iterator]()]];
    while (stack.length > 0) {
      let top = stack[stack.length - 1];
      let next = top[1].next();
      if (next.done) {
        state.set(top[0], 2);
        stack.pop();
        path.pop();
        continue;
      }
      let dep = next.value;
      if (!partials.has(dep)) {
        continue; // unresolved references are validated separately
      }
      let depState = state.get(dep);
      if (depState === 1) {
        return path.slice(path.indexOf(dep)).concat(dep);
      }
      if (depState === undefined) {
        state.set(dep, 1);
        path.push(dep);
        stack.push([dep, partials.get(dep).deps[Symbol.iterator]()]);
      }
    }
  }
  return null;
}

function makeDefinition(source, options, analysis, fn) {
  return {
    source: source,
    options: options,
    deps: analysis ? analysis.deps : EMPTY_DEPS,
    dynamic: analysis ? analysis.dynamic : false,
    fn: fn || null,
  };
}

export class TemplateCache {
  /**
   * @param {object} env a full Handlebars environment (with `compile` and
   *   `parse`), e.g. the result of `Handlebars.create()`.
   * @param {object} [options]
   * @param {number} [options.maxEntries=10000] maximum number of compiled
   *   templates kept in the LRU cache. Pass `Infinity` to opt out of
   *   bounding explicitly.
   * @param {boolean} [options.allowUnresolvedPartials=false] when true,
   *   commits do not require every static partial reference to resolve
   *   against the cache's partial set (e.g. partials supplied at render
   *   time or on the environment).
   * @param {boolean} [options.allowCycles=true] when false, commits that
   *   would publish a recursive static partial dependency are rejected.
   * @param {object} [options.partialCompileOptions] compile options used
   *   for string partials.
   */
  constructor(env, options = {}) {
    if (
      !env ||
      typeof env.compile !== 'function' ||
      typeof env.parse !== 'function'
    ) {
      throw new Exception(
        'TemplateCache requires a Handlebars environment with compile() and parse()'
      );
    }
    let maxEntries =
      options.maxEntries === undefined
        ? DEFAULT_MAX_ENTRIES
        : options.maxEntries;
    if (typeof maxEntries !== 'number' || !(maxEntries > 0)) {
      throw new Exception(
        `TemplateCache: maxEntries must be a positive number, got: ${maxEntries}`
      );
    }
    this.env = env;
    this.maxEntries = maxEntries;
    this.allowUnresolvedPartials = Boolean(options.allowUnresolvedPartials);
    this.allowCycles = options.allowCycles !== false;
    this.partialCompileOptions = { ...options.partialCompileOptions };

    // The published snapshot. These fields are only ever replaced, never
    // mutated in place, so a commit is a single atomic swap.
    this._templates = new Map(); // name -> definition
    this._partials = new Map(); // name -> definition
    this._compiledPartials = new Map(); // name -> compiled partial fn
    this._partialFnsObject = Object.create(null); // same fns as a render-time object
    this._defaultPartialOptions = { partials: this._partialFnsObject };
    this._dependents = new Map(); // 'p:name' -> Set of 't:name' | 'p:name'
    this._dynamicConsumers = new Set(); // keys as above

    this._compiled = new Map(); // LRU: template name -> compiled fn
    this._txn = null;
    this._version = 0;
    this._hits = 0;
    this._misses = 0;
    this._evictions = 0;
  }

  get version() {
    return this._version;
  }

  stats() {
    return {
      templates: this._templates.size,
      partials: this._partials.size,
      cachedEntries: this._compiled.size,
      maxEntries: this.maxEntries,
      hits: this._hits,
      misses: this._misses,
      evictions: this._evictions,
      version: this._version,
    };
  }

  hasTemplate(name) {
    return this._templates.has(name);
  }

  hasPartial(name) {
    return this._partials.has(name);
  }

  templateNames() {
    return Array.from(this._templates.keys());
  }

  partialNames() {
    return Array.from(this._partials.keys());
  }

  /**
   * Names of all templates and partials that transitively depend on the
   * given partial, according to the currently published dependency graph.
   */
  dependentsOf(partialName) {
    let templates = [];
    let partials = [];
    let seen = new Set();
    let seed = this._dependents.get('p:' + partialName);
    let stack = seed ? Array.from(seed) : [];
    while (stack.length > 0) {
      let key = stack.pop();
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      if (key[0] === 't') {
        templates.push(key.slice(2));
      } else {
        partials.push(key.slice(2));
      }
      let next = this._dependents.get(key);
      if (next) {
        for (let child of next) {
          stack.push(child);
        }
      }
    }
    return { templates, partials };
  }

  /**
   * Begin a transaction staging changes against the current snapshot.
   * Nothing is published until `commit()` is called on the transaction.
   */
  begin() {
    if (this._txn) {
      throw new Exception(
        'TemplateCache: a transaction is already in progress'
      );
    }
    this._txn = new TemplateCacheTransaction(this);
    return this._txn;
  }

  /**
   * Run `mutator` against a fresh transaction and commit it. If the mutator
   * throws, the transaction is cancelled and nothing is published.
   */
  update(mutator) {
    let txn = this.begin();
    try {
      mutator(txn);
    } catch (err) {
      txn.cancel();
      throw err;
    }
    txn.commit();
    return this;
  }

  setTemplate(name, source, compileOptions) {
    return this.update((txn) => txn.setTemplate(name, source, compileOptions));
  }

  setPartial(name, partial) {
    return this.update((txn) => txn.setPartial(name, partial));
  }

  removeTemplate(name) {
    return this.update((txn) => txn.removeTemplate(name));
  }

  removePartial(name) {
    return this.update((txn) => txn.removePartial(name));
  }

  /**
   * Drop every definition and compiled entry. Counters are preserved.
   */
  clear() {
    if (this._txn) {
      throw new Exception(
        'TemplateCache: cannot clear while a transaction is in progress'
      );
    }
    this._templates = new Map();
    this._partials = new Map();
    this._compiledPartials = new Map();
    this._partialFnsObject = Object.create(null);
    this._defaultPartialOptions = { partials: this._partialFnsObject };
    this._dependents = new Map();
    this._dynamicConsumers = new Set();
    this._compiled = new Map();
    this._version++;
    return this;
  }

  /**
   * The compiled function for `name`, or `undefined` if no such template is
   * defined. Cache hits are the identical function object that a cold
   * compile produced, so output is byte-identical by construction.
   */
  getTemplate(name) {
    let def = this._templates.get(name);
    if (!def) {
      return undefined;
    }
    return this._lookupCompiled(name, def);
  }

  _lookupCompiled(name, def) {
    let fn = this._compiled.get(name);
    if (fn !== undefined) {
      this._hits++;
      // Refresh recency: delete + set moves the entry to the tail.
      this._compiled.delete(name);
      this._compiled.set(name, fn);
      return fn;
    }
    this._misses++;
    fn = def.fn || this.env.compile(def.source, def.options);
    this._compiled.set(name, fn);
    while (this._compiled.size > this.maxEntries) {
      let oldest = this._compiled.keys().next().value;
      this._compiled.delete(oldest);
      this._evictions++;
    }
    return fn;
  }

  /**
   * Render the named template. The published compiled partials are supplied
   * as render-time partials; `runtimeOptions.partials` may override or
   * extend them for this render only.
   */
  render(name, context, runtimeOptions) {
    let def = this._templates.get(name);
    if (!def) {
      throw new Exception(`The template "${name}" could not be found`);
    }
    let fn = this._lookupCompiled(name, def);
    let usesPartials = def.dynamic || def.deps.size > 0;
    if (runtimeOptions === undefined) {
      // Hot path: no per-render options to merge. Templates that invoke
      // partials share a per-snapshot options object; the runtime never
      // mutates the top-level options it is given.
      return usesPartials
        ? fn(context, this._defaultPartialOptions)
        : fn(context);
    }
    let options = { ...runtimeOptions };
    if (runtimeOptions.partials) {
      options.partials = {
        ...this._partialFnsObject,
        ...runtimeOptions.partials,
      };
    } else if (usesPartials) {
      // Only templates that actually invoke partials need the partials
      // object; attaching it for every template would make the runtime
      // merge (and copy) it on every render.
      options.partials = this._partialFnsObject;
    }
    return fn(context, options);
  }

  /**
   * Validate and atomically publish a staged template set. Called by
   * `TemplateCacheTransaction.commit()`. Throws — leaving the current
   * snapshot untouched — if the new set is incomplete or rejected.
   */
  _publish(templates, partials) {
    // 1. Compile new/changed partials up front so the published set is
    //    complete. Unchanged definitions are identity-equal records and
    //    reuse their compiled function.
    let compiledPartials = new Map();
    for (let [name, def] of partials) {
      if (def.fn) {
        compiledPartials.set(name, def.fn);
      } else if (this._partials.get(name) === def) {
        compiledPartials.set(name, this._compiledPartials.get(name));
      } else {
        compiledPartials.set(
          name,
          this.env.compile(def.source, this.partialCompileOptions)
        );
      }
    }

    // 2. Completeness: every static partial reference must resolve against
    //    the new set, or the set is refused as a whole.
    if (!this.allowUnresolvedPartials) {
      let missing = [];
      let collect = (kind, name, def) => {
        for (let dep of def.deps) {
          if (!partials.has(dep)) {
            missing.push(
              `${kind} "${name}" references unknown partial "${dep}"`
            );
          }
        }
      };
      for (let [name, def] of templates) {
        collect('template', name, def);
      }
      for (let [name, def] of partials) {
        collect('partial', name, def);
      }
      if (missing.length > 0) {
        throw new Exception(
          'TemplateCache: refusing to publish an incomplete template set:\n' +
            missing.join('\n')
        );
      }
    }

    // 3. Optional recursion guard: reject recursive static partial
    //    dependencies before they can be published.
    if (!this.allowCycles) {
      let cycle = findPartialCycle(partials);
      if (cycle) {
        throw new Exception(
          'TemplateCache: refusing to publish recursive partial dependency: ' +
            cycle.join(' -> ')
        );
      }
    }

    // 4. Build the reverse dependency graph for the new set.
    let dependents = new Map();
    let dynamicConsumers = new Set();
    let index = (kind, name, def) => {
      let key = kind + ':' + name;
      if (def.dynamic) {
        dynamicConsumers.add(key);
      }
      for (let dep of def.deps) {
        let depKey = 'p:' + dep;
        let set = dependents.get(depKey);
        if (!set) {
          set = new Set();
          dependents.set(depKey, set);
        }
        set.add(key);
      }
    };
    for (let [name, def] of templates) {
      index('t', name, def);
    }
    for (let [name, def] of partials) {
      index('p', name, def);
    }

    // 5. Work out which compiled entries the change invalidates. Seeds are
    //    every added/changed/removed definition; the invalidation set is
    //    their transitive dependents across the union of the old and new
    //    graphs. The traversal is iterative with a visited set, so cyclic
    //    dependencies terminate.
    let invalidated = new Set();
    let queue = [];
    let seed = (key) => {
      if (!invalidated.has(key)) {
        invalidated.add(key);
        queue.push(key);
      }
    };
    let partialChanged = false;
    for (let [name, def] of templates) {
      if (this._templates.get(name) !== def) {
        seed('t:' + name);
      }
    }
    for (let name of this._templates.keys()) {
      if (!templates.has(name)) {
        seed('t:' + name);
      }
    }
    for (let [name, def] of partials) {
      if (this._partials.get(name) !== def) {
        seed('p:' + name);
        partialChanged = true;
      }
    }
    for (let name of this._partials.keys()) {
      if (!partials.has(name)) {
        seed('p:' + name);
        partialChanged = true;
      }
    }
    if (partialChanged) {
      // Consumers of dynamic partials depend on every partial.
      for (let key of dynamicConsumers) {
        seed(key);
      }
      for (let key of this._dynamicConsumers) {
        seed(key);
      }
    }
    while (queue.length > 0) {
      let key = queue.pop();
      for (let graph of [this._dependents, dependents]) {
        let set = graph.get(key);
        if (set) {
          for (let child of set) {
            seed(child);
          }
        }
      }
    }

    // 6. Publish: swap the snapshot fields in one go, then prune the LRU.
    this._templates = templates;
    this._partials = partials;
    this._compiledPartials = compiledPartials;
    let partialFnsObject = Object.create(null);
    for (let [name, fn] of compiledPartials) {
      partialFnsObject[name] = fn;
    }
    this._partialFnsObject = partialFnsObject;
    this._defaultPartialOptions = { partials: partialFnsObject };
    this._dependents = dependents;
    this._dynamicConsumers = dynamicConsumers;
    for (let key of invalidated) {
      if (key[0] === 't') {
        this._compiled.delete(key.slice(2));
      }
    }
    this._version++;
  }
}

export class TemplateCacheTransaction {
  constructor(cache) {
    this._cache = cache;
    this._templates = new Map(cache._templates);
    this._partials = new Map(cache._partials);
    this._done = false;
  }

  _assertActive() {
    if (this._done) {
      throw new Exception(
        'TemplateCache: this transaction has already been committed or cancelled'
      );
    }
  }

  /**
   * Stage a template. `source` may be a template source string or an
   * already-compiled template function. Re-staging an unchanged definition
   * keeps its cache entries valid.
   */
  setTemplate(name, source, compileOptions = {}) {
    this._assertActive();
    validateName('template', name);
    if (typeof source === 'function') {
      // Precompiled templates are opaque: treat them as depending on every
      // partial so partial changes invalidate them and renders attach the
      // current partial set.
      this._templates.set(name, {
        source: null,
        options: {},
        deps: EMPTY_DEPS,
        dynamic: true,
        fn: source,
      });
      return this;
    }
    if (typeof source !== 'string') {
      throw new Exception(
        `TemplateCache: template "${name}" must be a string or a compiled function, got: ${source}`
      );
    }
    let options = { ...compileOptions };
    let previous = this._templates.get(name);
    if (
      previous &&
      previous.source === source &&
      shallowOptionsEqual(previous.options, options)
    ) {
      return this; // unchanged: preserve identity so commit skips it
    }
    this._templates.set(
      name,
      makeDefinition(source, options, analyzeSource(this._cache.env, source))
    );
    return this;
  }

  /**
   * Stage a partial. `partial` may be a source string or an
   * already-compiled partial function.
   */
  setPartial(name, partial) {
    this._assertActive();
    validateName('partial', name);
    if (partial === undefined) {
      throw new Exception(
        `Attempting to register a partial called "${name}" as undefined`
      );
    }
    if (typeof partial === 'function') {
      let previous = this._partials.get(name);
      if (previous && previous.fn === partial) {
        return this;
      }
      this._partials.set(name, makeDefinition(null, null, null, partial));
      return this;
    }
    if (typeof partial !== 'string') {
      throw new Exception(
        `TemplateCache: partial "${name}" must be a string or a compiled function, got: ${partial}`
      );
    }
    let previous = this._partials.get(name);
    if (previous && previous.source === partial) {
      return this;
    }
    this._partials.set(
      name,
      makeDefinition(partial, null, analyzeSource(this._cache.env, partial))
    );
    return this;
  }

  removeTemplate(name) {
    this._assertActive();
    validateName('template', name);
    this._templates.delete(name);
    return this;
  }

  removePartial(name) {
    this._assertActive();
    validateName('partial', name);
    this._partials.delete(name);
    return this;
  }

  /**
   * Validate and atomically publish the staged set. On any failure nothing
   * is published and the transaction is discarded.
   */
  commit() {
    this._assertActive();
    this._done = true;
    try {
      this._cache._publish(this._templates, this._partials);
    } finally {
      this._cache._txn = null;
    }
    return this._cache;
  }

  /**
   * Discard the staged changes. The published set is left untouched.
   */
  cancel() {
    this._assertActive();
    this._done = true;
    this._cache._txn = null;
    return this._cache;
  }
}
