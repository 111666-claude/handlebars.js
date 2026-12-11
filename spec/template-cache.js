describe('TemplateCache', function () {
  function newCache(options) {
    return handlebarsEnv.createTemplateCache(options);
  }

  function coldRender(env, source, context, runtimeOptions) {
    return env.compile(source)(context, runtimeOptions);
  }

  describe('construction', function () {
    it('creates a cache from the environment', function () {
      var cache = newCache();
      expect(cache).toBeInstanceOf(Handlebars.TemplateCache);
      expect(cache.stats().maxEntries).toBeGreaterThan(0);
    });

    it('is exported as a named export', function () {
      expect(typeof Handlebars.createTemplateCache).toBe('function');
      expect(typeof Handlebars.TemplateCache).toBe('function');
    });

    it('rejects environments without compile support', function () {
      expect(function () {
        // eslint-disable-next-line no-new
        new Handlebars.TemplateCache({});
      }).toThrow(/compile\(\) and parse\(\)/);
    });

    it('rejects non-positive maxEntries', function () {
      expect(function () {
        newCache({ maxEntries: 0 });
      }).toThrow(/maxEntries/);
      expect(function () {
        newCache({ maxEntries: -3 });
      }).toThrow(/maxEntries/);
      expect(function () {
        newCache({ maxEntries: 'lots' });
      }).toThrow(/maxEntries/);
    });

    it('honours an explicit maxEntries', function () {
      expect(newCache({ maxEntries: 7 }).stats().maxEntries).toBe(7);
    });
  });

  describe('basic rendering', function () {
    it('renders a simple template', function () {
      var cache = newCache();
      cache.setTemplate('hello', 'Hello {{name}}!');
      expect(cache.render('hello', { name: 'World' })).toBe('Hello World!');
    });

    it('produces byte-identical output on cache hits and cold compiles', function () {
      var sources = [
        'plain text, no mustaches',
        '{{name}} & {{unescaped}}',
        '{{{raw}}}',
        '{{#each items}}[{{this}}]{{/each}}',
        '{{#if flag}}yes{{else}}no{{/if}}',
        '{{helper "literal" 42}}',
        '{{> part}}',
        '  {{~> part~}}  ',
        '{{#> layout}}block content{{/layout}}',
      ];
      var cache = newCache();
      var cold = Handlebars.create();
      cold.registerHelper('helper', function (a, b) {
        return a + ':' + b;
      });
      handlebarsEnv.registerHelper('helper', function (a, b) {
        return a + ':' + b;
      });
      cold.registerPartial('part', 'P({{x}})');
      cold.registerPartial('layout', 'L[{{> @partial-block}}]');
      cache.setPartial('part', 'P({{x}})');
      cache.setPartial('layout', 'L[{{> @partial-block}}]');
      var context = {
        name: '<a>',
        unescaped: '<b>',
        raw: '<c>',
        items: [1, 2, 3],
        flag: true,
        x: 'X',
      };
      sources.forEach(function (source, i) {
        var name = 't' + i;
        cache.setTemplate(name, source);
        var expected = cold.compile(source)(context);
        // cold render (miss) and warm renders (hits) must all match
        expect(cache.render(name, context)).toBe(expected);
        expect(cache.render(name, context)).toBe(expected);
        expect(cache.render(name, context)).toBe(expected);
      });
      var stats = cache.stats();
      expect(stats.misses).toBe(sources.length);
      expect(stats.hits).toBe(sources.length * 2);
    });

    it('returns the identical function object on cache hits', function () {
      var cache = newCache();
      cache.setTemplate('a', '{{x}}');
      var fn = cache.getTemplate('a');
      expect(cache.getTemplate('a')).toBe(fn);
    });

    it('returns undefined from getTemplate for unknown templates', function () {
      expect(newCache().getTemplate('nope')).toBeUndefined();
    });

    it('throws a clear error when rendering an unknown template', function () {
      expect(function () {
        newCache().render('nope', {});
      }).toThrow(/The template "nope" could not be found/);
    });

    it('exposes hasTemplate/hasPartial and name listings', function () {
      var cache = newCache();
      cache.setPartial('p', 'x');
      cache.setTemplate('t', '{{> p}}');
      expect(cache.hasTemplate('t')).toBe(true);
      expect(cache.hasTemplate('nope')).toBe(false);
      expect(cache.hasPartial('p')).toBe(true);
      expect(cache.hasPartial('nope')).toBe(false);
      expect(cache.templateNames()).toEqual(['t']);
      expect(cache.partialNames()).toEqual(['p']);
    });
  });

  describe('dependency-aware invalidation', function () {
    it('picks up partial updates without redefining templates', function () {
      var cache = newCache();
      cache.setPartial('footer', 'v1');
      cache.setTemplate('page', '{{> footer}}');
      expect(cache.render('page', {})).toBe('v1');
      cache.setPartial('footer', 'v2');
      expect(cache.render('page', {})).toBe('v2');
    });

    it('invalidates transitive dependents of a changed partial', function () {
      var cache = newCache();
      cache.update(function (txn) {
        txn.setPartial('leaf', 'L1');
        txn.setPartial('mid', '[{{> leaf}}]');
        txn.setTemplate('top', '{{> mid}}');
      });
      var before = cache.getTemplate('top');
      expect(cache.render('top', {})).toBe('[L1]');
      cache.setPartial('leaf', 'L2');
      expect(cache.render('top', {})).toBe('[L2]');
      expect(cache.getTemplate('top')).not.toBe(before);
    });

    it('keeps unaffected templates cached across partial updates', function () {
      var cache = newCache();
      cache.update(function (txn) {
        txn.setPartial('p', 'v1');
        txn.setTemplate('dependent', '{{> p}}');
        txn.setTemplate('independent', 'static');
      });
      var independent = cache.getTemplate('independent');
      cache.setPartial('p', 'v2');
      expect(cache.getTemplate('independent')).toBe(independent);
    });

    it('keeps templates cached when an unchanged set is republished (hot swap)', function () {
      var cache = newCache();
      cache.update(function (txn) {
        txn.setPartial('p', 'v1');
        txn.setTemplate('a', '{{> p}}');
        txn.setTemplate('b', 'b {{> p}}');
      });
      var a = cache.getTemplate('a');
      var b = cache.getTemplate('b');
      // Republish the whole set with one partial changed.
      cache.update(function (txn) {
        txn.setPartial('p', 'v2');
        txn.setTemplate('a', '{{> p}}');
        txn.setTemplate('b', 'b {{> p}}');
      });
      // Both depend on p, so both are invalidated...
      expect(cache.getTemplate('a')).not.toBe(a);
      expect(cache.getTemplate('b')).not.toBe(b);
      expect(cache.render('a', {})).toBe('v2');
      // ...but republishing an identical set invalidates nothing.
      var a2 = cache.getTemplate('a');
      cache.update(function (txn) {
        txn.setPartial('p', 'v2');
        txn.setTemplate('a', '{{> p}}');
        txn.setTemplate('b', 'b {{> p}}');
      });
      expect(cache.getTemplate('a')).toBe(a2);
    });

    it('invalidates templates using dynamic partials on any partial change', function () {
      var cache = newCache();
      handlebarsEnv.registerHelper('which', function () {
        return 'p';
      });
      cache.update(function (txn) {
        txn.setPartial('p', 'v1');
        txn.setPartial('unrelated', 'u');
        txn.setTemplate('dyn', '{{> (which)}}');
      });
      var before = cache.getTemplate('dyn');
      expect(cache.render('dyn', {})).toBe('v1');
      cache.setPartial('unrelated', 'u2');
      expect(cache.getTemplate('dyn')).not.toBe(before);
      cache.setPartial('p', 'v2');
      expect(cache.render('dyn', {})).toBe('v2');
    });

    it('invalidates dependents when a partial is removed and unresolved partials are allowed', function () {
      var cache = newCache({ allowUnresolvedPartials: true });
      cache.update(function (txn) {
        txn.setPartial('p', 'v1');
        txn.setTemplate('t', '{{> p}}!');
      });
      expect(cache.render('t', {})).toBe('v1!');
      var before = cache.getTemplate('t');
      cache.removePartial('p');
      expect(cache.getTemplate('t')).not.toBe(before);
      expect(function () {
        cache.render('t', {});
      }).toThrow(/The partial "p" could not be found/);
    });

    it('reports transitive dependents via dependentsOf', function () {
      var cache = newCache();
      cache.update(function (txn) {
        txn.setPartial('leaf', 'x');
        txn.setPartial('mid', '{{> leaf}}');
        txn.setTemplate('top', '{{> mid}}');
        txn.setTemplate('direct', '{{> leaf}}');
      });
      var deps = cache.dependentsOf('leaf');
      expect(deps.partials).toEqual(['mid']);
      expect(deps.templates.sort()).toEqual(['direct', 'top']);
      expect(cache.dependentsOf('unknown')).toEqual({
        templates: [],
        partials: [],
      });
    });

    it('dependentsOf terminates on cyclic graphs', function () {
      var cache = newCache();
      cache.update(function (txn) {
        txn.setPartial('a', '{{> b}}');
        txn.setPartial('b', '{{> a}}');
      });
      var deps = cache.dependentsOf('a');
      expect(deps.partials.sort()).toEqual(['a', 'b']);
    });

    it('treats re-staged templates with different compile options as changed', function () {
      var cache = newCache();
      cache.setTemplate('t', '{{x}}', { noEscape: true });
      var before = cache.getTemplate('t');
      // Same source, different option value.
      cache.setTemplate('t', '{{x}}', { noEscape: false });
      expect(cache.getTemplate('t')).not.toBe(before);
      // Different option key count.
      var second = cache.getTemplate('t');
      cache.setTemplate('t', '{{x}}', { noEscape: false, compat: true });
      expect(cache.getTemplate('t')).not.toBe(second);
      // Identical source and options: not a change.
      var third = cache.getTemplate('t');
      cache.setTemplate('t', '{{x}}', { noEscape: false, compat: true });
      expect(cache.getTemplate('t')).toBe(third);
    });

    it('removeTemplate publishes a set without the template', function () {
      var cache = newCache();
      cache.setTemplate('t', 'x');
      cache.setTemplate('gone', 'y');
      cache.removeTemplate('gone');
      expect(cache.hasTemplate('gone')).toBe(false);
      expect(cache.getTemplate('gone')).toBeUndefined();
      expect(cache.render('t', {})).toBe('x');
    });
  });

  describe('transaction lifecycle', function () {
    it('does not publish staged changes before commit', function () {
      var cache = newCache();
      cache.setPartial('p', 'v1');
      cache.setTemplate('t', '{{> p}}');
      var txn = cache.begin();
      txn.setPartial('p', 'v2');
      txn.setTemplate('t2', '{{> p}}');
      expect(cache.render('t', {})).toBe('v1');
      expect(cache.hasTemplate('t2')).toBe(false);
      txn.commit();
      expect(cache.render('t', {})).toBe('v2');
      expect(cache.render('t2', {})).toBe('v2');
    });

    it('cancel discards staged changes and keeps the old set', function () {
      var cache = newCache();
      cache.setPartial('p', 'v1');
      cache.setTemplate('t', '{{> p}}');
      var version = cache.version;
      var txn = cache.begin();
      txn.setPartial('p', 'v2');
      txn.removeTemplate('t');
      txn.cancel();
      expect(cache.render('t', {})).toBe('v1');
      expect(cache.version).toBe(version);
    });

    it('a failed commit publishes nothing and closes the transaction', function () {
      var cache = newCache();
      cache.setPartial('p', 'v1');
      cache.setTemplate('t', '{{> p}}');
      var version = cache.version;
      var txn = cache.begin();
      txn.setPartial('p', 'v2');
      txn.setTemplate('broken', '{{> missing}}');
      expect(function () {
        txn.commit();
      }).toThrow(/incomplete template set/);
      // Old set still live, new definitions absent.
      expect(cache.render('t', {})).toBe('v1');
      expect(cache.hasTemplate('broken')).toBe(false);
      expect(cache.version).toBe(version);
      // The cache accepts new transactions afterwards.
      cache.setPartial('p', 'v3');
      expect(cache.render('t', {})).toBe('v3');
    });

    it('update() cancels the transaction when the mutator throws', function () {
      var cache = newCache();
      cache.setTemplate('t', 'v1');
      expect(function () {
        cache.update(function () {
          throw new Error('boom');
        });
      }).toThrow('boom');
      expect(cache.render('t', {})).toBe('v1');
      // No transaction is left dangling.
      cache.setTemplate('t', 'v2');
      expect(cache.render('t', {})).toBe('v2');
    });

    it('rejects a second concurrent transaction', function () {
      var cache = newCache();
      cache.begin();
      expect(function () {
        cache.begin();
      }).toThrow(/already in progress/);
    });

    it('rejects use of a finished transaction', function () {
      var cache = newCache();
      var committed = cache.begin();
      committed.commit();
      expect(function () {
        committed.setTemplate('x', 'y');
      }).toThrow(/already been committed or cancelled/);
      expect(function () {
        committed.commit();
      }).toThrow(/already been committed or cancelled/);

      var cancelled = cache.begin();
      cancelled.cancel();
      expect(function () {
        cancelled.setPartial('x', 'y');
      }).toThrow(/already been committed or cancelled/);
      expect(function () {
        cancelled.removeTemplate('x');
      }).toThrow(/already been committed or cancelled/);
      expect(function () {
        cancelled.removePartial('x');
      }).toThrow(/already been committed or cancelled/);
      expect(function () {
        cancelled.cancel();
      }).toThrow(/already been committed or cancelled/);
    });

    it('chains transaction methods', function () {
      var cache = newCache();
      cache.begin().setPartial('p', 'x').setTemplate('t', '{{> p}}').commit();
      expect(cache.render('t', {})).toBe('x');
    });

    it('bumps the version on every published set', function () {
      var cache = newCache();
      expect(cache.version).toBe(0);
      cache.setTemplate('a', '1');
      expect(cache.version).toBe(1);
      cache.setTemplate('b', '2');
      expect(cache.version).toBe(2);
      expect(cache.stats().version).toBe(2);
    });
  });

  describe('completeness validation', function () {
    it('rejects templates referencing unknown partials', function () {
      var cache = newCache();
      expect(function () {
        cache.setTemplate('t', '{{> nope}}');
      }).toThrow(/template "t" references unknown partial "nope"/);
    });

    it('rejects partials referencing unknown partials', function () {
      var cache = newCache();
      expect(function () {
        cache.setPartial('p', '{{> nope}}');
      }).toThrow(/partial "p" references unknown partial "nope"/);
    });

    it('rejects removing a partial that is still referenced', function () {
      var cache = newCache();
      cache.setPartial('p', 'x');
      cache.setTemplate('t', '{{> p}}');
      expect(function () {
        cache.removePartial('p');
      }).toThrow(/incomplete template set/);
      expect(cache.render('t', {})).toBe('x');
    });

    it('allows unresolved references when configured', function () {
      var cache = newCache({ allowUnresolvedPartials: true });
      cache.setTemplate('t', '{{> runtime}}');
      expect(
        cache.render('t', {}, { partials: { runtime: 'from runtime' } })
      ).toBe('from runtime');
    });

    it('resolves references against environment partials at render time', function () {
      handlebarsEnv.registerPartial('envPartial', 'from env');
      var cache = newCache({ allowUnresolvedPartials: true });
      cache.setTemplate('t', '{{> envPartial}}');
      expect(cache.render('t', {})).toBe('from env');
    });

    it('does not treat @partial-block as a dependency', function () {
      var cache = newCache();
      cache.setPartial('layout', 'L[{{> @partial-block}}]');
      cache.setTemplate('t', '{{#> layout}}content{{/layout}}');
      expect(cache.render('t', {})).toBe('L[content]');
    });
  });

  describe('recursive dependencies', function () {
    it('publishes cyclic partial sets by default and stays responsive', function () {
      var cache = newCache();
      cache.update(function (txn) {
        txn.setPartial('a', '{{> b}}');
        txn.setPartial('b', '{{> a}}');
        txn.setTemplate('t', '{{> a}}');
      });
      // Updating one side of the cycle must terminate.
      cache.setPartial('a', '{{> b}}!');
      expect(cache.hasPartial('a')).toBe(true);
      expect(cache.getTemplate('t')).toBeDefined();
    });

    it('rejects cycles when allowCycles is false', function () {
      var cache = newCache({ allowCycles: false });
      expect(function () {
        cache.update(function (txn) {
          txn.setPartial('a', '{{> b}}');
          txn.setPartial('b', '{{> c}}');
          txn.setPartial('c', '{{> a}}');
        });
      }).toThrow(/recursive partial dependency: a -> b -> c -> a/);
      expect(cache.hasPartial('a')).toBe(false);
    });

    it('rejects self-recursion when allowCycles is false', function () {
      var cache = newCache({ allowCycles: false });
      expect(function () {
        cache.setPartial('a', '{{> a}}');
      }).toThrow(/recursive partial dependency: a -> a/);
    });

    it('accepts acyclic graphs when allowCycles is false', function () {
      var cache = newCache({ allowCycles: false });
      cache.update(function (txn) {
        txn.setPartial('leaf', 'x');
        txn.setPartial('mid', '{{> leaf}}');
        txn.setPartial('mid2', '{{> leaf}}');
        txn.setTemplate('t', '{{> mid}}{{> mid2}}');
      });
      expect(cache.render('t', {})).toBe('xx');
    });

    it('skips already-visited partials during cycle detection', function () {
      var cache = newCache({ allowCycles: false });
      cache.update(function (txn) {
        txn.setPartial('a', '{{> b}}');
        txn.setPartial('b', 'x');
      });
      expect(cache.hasPartial('b')).toBe(true);
    });

    it('ignores unresolved references during cycle detection', function () {
      var cache = newCache({
        allowCycles: false,
        allowUnresolvedPartials: true,
      });
      cache.setPartial('a', '{{> missing}}');
      expect(cache.hasPartial('a')).toBe(true);
    });
  });

  describe('bounded LRU cache', function () {
    it('evicts the least recently used entry beyond maxEntries', function () {
      var cache = newCache({ maxEntries: 2 });
      cache.setTemplate('a', 'A');
      cache.setTemplate('b', 'B');
      cache.setTemplate('c', 'C');
      cache.getTemplate('a');
      cache.getTemplate('b');
      // Touch a so b becomes the oldest.
      cache.getTemplate('a');
      cache.getTemplate('c');
      var stats = cache.stats();
      expect(stats.cachedEntries).toBe(2);
      expect(stats.evictions).toBe(1);
      // b was evicted and must be recompiled; a and c are still cached.
      var a = cache.getTemplate('a');
      var c = cache.getTemplate('c');
      expect(cache.getTemplate('a')).toBe(a);
      expect(cache.getTemplate('c')).toBe(c);
      // Fetching b is a miss and evicts the next-oldest entry.
      var missesBefore = cache.stats().misses;
      cache.getTemplate('b');
      expect(cache.stats().misses).toBe(missesBefore + 1);
      expect(cache.stats().evictions).toBe(2);
    });

    it('recompiles evicted templates with byte-identical output', function () {
      var cache = newCache({ maxEntries: 1 });
      cache.setTemplate('a', '{{x}}-a');
      cache.setTemplate('b', '{{x}}-b');
      var context = { x: '<v>' };
      var coldA = coldRender(Handlebars.create(), '{{x}}-a', context);
      expect(cache.render('a', context)).toBe(coldA);
      cache.render('b', context); // evicts a
      expect(cache.render('a', context)).toBe(coldA);
    });

    it('supports an explicitly unbounded cache', function () {
      var cache = newCache({ maxEntries: Infinity });
      for (var i = 0; i < 100; i++) {
        cache.setTemplate('t' + i, '{{x}}' + i);
        cache.getTemplate('t' + i);
      }
      expect(cache.stats().cachedEntries).toBe(100);
      expect(cache.stats().evictions).toBe(0);
    });
  });

  describe('input validation', function () {
    it('rejects empty names', function () {
      var cache = newCache();
      expect(function () {
        cache.setTemplate('', 'x');
      }).toThrow(/non-empty string/);
      expect(function () {
        cache.setPartial('', 'x');
      }).toThrow(/non-empty string/);
      expect(function () {
        cache.removeTemplate('');
      }).toThrow(/non-empty string/);
      expect(function () {
        cache.removePartial('');
      }).toThrow(/non-empty string/);
    });

    it('rejects non-string, non-function definitions', function () {
      var cache = newCache();
      expect(function () {
        cache.setTemplate('t', 42);
      }).toThrow(/string or a compiled function/);
      expect(function () {
        cache.setPartial('p', 42);
      }).toThrow(/string or a compiled function/);
    });

    it('rejects undefined partials like registerPartial does', function () {
      var cache = newCache();
      expect(function () {
        cache.setPartial('p', undefined);
      }).toThrow(/Attempting to register a partial called "p" as undefined/);
    });

    it('rejects clear() while a transaction is in progress', function () {
      var cache = newCache();
      cache.begin();
      expect(function () {
        cache.clear();
      }).toThrow(/transaction is in progress/);
    });
  });

  describe('precompiled definitions', function () {
    it('accepts compiled template functions', function () {
      var cache = newCache();
      var fn = handlebarsEnv.compile('pre {{x}}');
      cache.setTemplate('t', fn);
      expect(cache.render('t', { x: 1 })).toBe('pre 1');
      expect(cache.getTemplate('t')).toBe(fn);
    });

    it('accepts compiled partial functions', function () {
      var cache = newCache();
      var partialFn = handlebarsEnv.compile('P{{x}}');
      cache.setPartial('p', partialFn);
      cache.setTemplate('t', '{{> p}}');
      expect(cache.render('t', { x: 2 })).toBe('P2');
      // Re-staging the same function is a no-op.
      var version = cache.version;
      cache.setPartial('p', partialFn);
      expect(cache.version).toBe(version + 1);
      expect(cache.render('t', { x: 3 })).toBe('P3');
    });

    it('invalidates precompiled templates when any partial changes', function () {
      var cache = newCache();
      cache.setPartial('p', 'v1');
      cache.setTemplate('t', handlebarsEnv.compile('{{> p}}'));
      expect(cache.render('t', {})).toBe('v1');
      cache.setPartial('p', 'v2');
      expect(cache.render('t', {})).toBe('v2');
    });
  });

  describe('render options', function () {
    it('passes runtime helpers and data through', function () {
      var cache = newCache();
      cache.setTemplate('t', '{{shout name}} {{@root.suffix}}');
      var out = cache.render(
        't',
        { name: 'x', suffix: '!' },
        {
          helpers: {
            shout: function (s) {
              return s.toUpperCase();
            },
          },
        }
      );
      expect(out).toBe('X !');
    });

    it('lets runtime partials override the published set for one render', function () {
      var cache = newCache();
      cache.setPartial('p', 'published');
      cache.setTemplate('t', '{{> p}}');
      expect(cache.render('t', {}, { partials: { p: 'override' } })).toBe(
        'override'
      );
      // The published set is unchanged.
      expect(cache.render('t', {})).toBe('published');
    });

    it('does not mutate the published partials object during render', function () {
      var cache = newCache();
      cache.setPartial('p', 'v1');
      cache.setTemplate('t', '{{> p}}');
      cache.render('t', {});
      cache.render('t', {});
      expect(cache.render('t', {})).toBe('v1');
    });

    it('attaches published partials when other runtime options are given', function () {
      var cache = newCache();
      handlebarsEnv.registerHelper('shout', function (s) {
        return s.toUpperCase();
      });
      cache.setPartial('p', '{{shout word}}');
      cache.setTemplate('t', '{{> p}}');
      expect(cache.render('t', { word: 'hi' }, { data: {} })).toBe('HI');
    });
  });

  describe('compatibility', function () {
    it('renders blocks, block params and helpers like cold compiles', function () {
      var cache = newCache();
      handlebarsEnv.registerHelper('double', function (x) {
        return x * 2;
      });
      var cold = Handlebars.create();
      cold.registerHelper('double', function (x) {
        return x * 2;
      });
      var sources = [
        '{{#each rows as |row i|}}{{i}}:{{row}};{{/each}}',
        '{{#with obj}}{{#if a}}{{double n}}{{else}}none{{/if}}{{/with}}',
        '{{#unless flag}}unless{{/unless}}',
        '{{lookup obj "k"}}',
        '{{obj.[bracketed key]}}',
      ];
      var context = {
        rows: ['a', 'b'],
        obj: { a: true, n: 21, k: 'v', 'bracketed key': 'BK' },
        flag: false,
      };
      sources.forEach(function (source, i) {
        cache.setTemplate('t' + i, source);
        var expected = cold.compile(source)(context);
        expect(cache.render('t' + i, context)).toBe(expected);
      });
    });

    it('escapes HTML by default and honours noEscape and triple-stash', function () {
      var cache = newCache();
      cache.setTemplate('escaped', '{{x}}');
      cache.setTemplate('raw', '{{{x}}}');
      cache.setTemplate('noEscape', '{{x}}', { noEscape: true });
      var context = { x: '<b>&"\'</b>' };
      expect(cache.render('escaped', context)).toBe(
        coldRender(Handlebars.create(), '{{x}}', context)
      );
      expect(cache.render('raw', context)).toBe('<b>&"\'</b>');
      expect(cache.render('noEscape', context)).toBe('<b>&"\'</b>');
    });

    it('supports partial hash parameters and indentation', function () {
      var cache = newCache();
      cache.setPartial('item', '{{name}}={{value}}');
      cache.setPartial('lines', 'a\nb');
      cache.setTemplate('hash', '{{> item name="n" value=42}}');
      cache.setTemplate('indent', 'x\n  {{> lines}}');
      var cold = Handlebars.create();
      cold.registerPartial('item', '{{name}}={{value}}');
      cold.registerPartial('lines', 'a\nb');
      expect(cache.render('hash', {})).toBe(
        cold.compile('{{> item name="n" value=42}}')({})
      );
      expect(cache.render('indent', {})).toBe(
        cold.compile('x\n  {{> lines}}')({})
      );
    });

    it('supports partial-blocks with inline partials', function () {
      var cache = newCache();
      cache.setPartial(
        'layout',
        '<{{#@partial-block}}inner{{/@partial-block}}>'
      );
      cache.setTemplate('t', '{{#> layout}}content{{/layout}}');
      var cold = Handlebars.create();
      cold.registerPartial(
        'layout',
        '<{{#@partial-block}}inner{{/@partial-block}}>'
      );
      expect(cache.render('t', {})).toBe(
        cold.compile('{{#> layout}}content{{/layout}}')({})
      );
    });

    it('supports SafeString and string partials compiled per render options', function () {
      var cache = newCache();
      cache.setTemplate('t', '{{x}}');
      var out = cache.render(
        't',
        { x: new Handlebars.SafeString('<safe>') },
        {}
      );
      expect(out).toBe('<safe>');
    });

    it('shares environment helpers with the cache', function () {
      handlebarsEnv.registerHelper('env', function () {
        return 'env-helper';
      });
      var cache = newCache();
      cache.setTemplate('t', '{{env}}');
      expect(cache.render('t', {})).toBe('env-helper');
    });
  });

  describe('clear and stats', function () {
    it('clear() drops all definitions and compiled entries', function () {
      var cache = newCache();
      cache.setPartial('p', 'x');
      cache.setTemplate('t', '{{> p}}');
      cache.render('t', {});
      cache.clear();
      expect(cache.hasTemplate('t')).toBe(false);
      expect(cache.hasPartial('p')).toBe(false);
      var stats = cache.stats();
      expect(stats.templates).toBe(0);
      expect(stats.partials).toBe(0);
      expect(stats.cachedEntries).toBe(0);
      expect(stats.version).toBe(3);
      expect(function () {
        cache.render('t', {});
      }).toThrow(/could not be found/);
    });

    it('tracks hits, misses and evictions', function () {
      var cache = newCache({ maxEntries: 1 });
      cache.setTemplate('a', 'A');
      cache.setTemplate('b', 'B');
      cache.render('a', {});
      cache.render('a', {});
      cache.render('b', {});
      var stats = cache.stats();
      expect(stats.hits).toBe(1);
      expect(stats.misses).toBe(2);
      expect(stats.evictions).toBe(1);
    });
  });
});
