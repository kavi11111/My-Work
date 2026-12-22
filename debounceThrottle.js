/**
 * debounce and throttle, written from scratch, with cancel / flush / maxWait
 * -------------------------------------------------------------------------
 * Problem
 *   A search box calls the API on every keystroke: typing "laptop" sends six
 *   requests, and slow early responses can overwrite the fresh one. A scroll
 *   or resize handler fires hundreds of times a second and freezes the page.
 *
 * Solution
 *   debounce(fn, wait): wait until the calls stop for `wait` ms, then run fn
 *   once with the latest arguments (one request for "laptop").
 *     - leading: also run on the first call of a burst (instant feedback).
 *     - trailing: run at the end of the burst (default on).
 *     - maxWait: during a long, non-stop burst, still run at least every
 *       maxWait ms, so the user is never left with nothing.
 *     - cancel(): drop the pending call (e.g. when a React component unmounts).
 *     - flush(): run the pending call now (e.g. user pressed Enter).
 *     - pending(): is a call waiting?
 *   throttle(fn, wait): run at most once every `wait` ms. It is a debounce
 *   with maxWait equal to wait and leading on, so both share one tested core.
 *
 *   The implementation keeps two timers: one that is pushed back on every call
 *   (end of burst) and one that is not (maxWait). `this` and the latest
 *   arguments are kept, so it works for object methods and event handlers.
 *
 * Complexity
 *   O(1) per call; one or two timers alive at any time.
 *
 * Run tests: node debounceThrottle.js
 */

'use strict';

function debounce(fn, wait, { leading = false, trailing = true, maxWait = null } = {}) {
  if (typeof fn !== 'function') throw new TypeError('fn must be a function');
  if (maxWait !== null && maxWait < wait) maxWait = wait;

  let burstTimer = null;  // pushed back on every call; fires when the burst ends
  let maxTimer = null;    // never pushed back; fires every maxWait during a burst
  let pendingArgs = null;
  let pendingThis;
  let lastResult;

  const clearTimers = () => {
    clearTimeout(burstTimer);
    clearTimeout(maxTimer);
    burstTimer = maxTimer = null;
  };

  const run = () => {
    const args = pendingArgs;
    const context = pendingThis;
    pendingArgs = pendingThis = null;
    lastResult = fn.apply(context, args);
    return lastResult;
  };

  const endBurst = () => {
    clearTimers();
    if (trailing && pendingArgs) run();
    pendingArgs = pendingThis = null;
  };

  const onMaxWait = () => {
    if (pendingArgs) run();
    maxTimer = setTimeout(onMaxWait, maxWait);
  };

  function debounced(...args) {
    const startsBurst = burstTimer === null;
    pendingArgs = args;
    pendingThis = this;

    clearTimeout(burstTimer);
    burstTimer = setTimeout(endBurst, wait);

    if (startsBurst) {
      if (leading) run();
      if (maxWait !== null) maxTimer = setTimeout(onMaxWait, maxWait);
    }
    return lastResult;
  }

  debounced.cancel = () => {
    clearTimers();
    pendingArgs = pendingThis = null;
  };

  debounced.flush = () => {
    if (burstTimer !== null) {
      clearTimers();
      if (pendingArgs) run();
    }
    return lastResult;
  };

  debounced.pending = () => burstTimer !== null && pendingArgs !== null;

  return debounced;
}

function throttle(fn, wait, { leading = true, trailing = true } = {}) {
  return debounce(fn, wait, { leading, trailing, maxWait: wait });
}

module.exports = { debounce, throttle };

// ---------------------------------------------------------------------------
// Tests: node debounceThrottle.js (uses a fake clock, so it runs instantly)
// ---------------------------------------------------------------------------
if (require.main === module) {
  const test = require('node:test');
  const assert = require('node:assert/strict');

  /**
   * A tiny fake clock. It replaces the global setTimeout/clearTimeout during a
   * test and fires timers one by one in due order, with `now` set to each
   * timer's exact due time, so timing assertions are exact and instant.
   */
  class FakeTimers {
    now = 0;
    #timers = new Map();
    #nextId = 1;
    #saved;

    install() {
      this.#saved = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
      globalThis.setTimeout = (fn, ms = 0) => {
        const id = this.#nextId++;
        this.#timers.set(id, { due: this.now + ms, id, fn });
        return id;
      };
      globalThis.clearTimeout = (id) => this.#timers.delete(id);
      return this;
    }

    uninstall() {
      Object.assign(globalThis, this.#saved);
    }

    /** Move the clock to `time`, firing every timer due on the way. */
    advanceTo(time) {
      while (true) {
        let next = null;
        for (const timer of this.#timers.values()) {
          if (timer.due <= time && (!next || timer.due < next.due || (timer.due === next.due && timer.id < next.id))) {
            next = timer;
          }
        }
        if (!next) break;
        this.#timers.delete(next.id);
        this.now = next.due;
        next.fn();
      }
      this.now = time;
    }

    /** Call `fn(at)` at each offset; timers due before a call fire first. */
    callAt(offsets, fn) {
      for (const at of offsets) {
        this.advanceTo(at);
        fn(at);
      }
    }
  }

  const withClock = (body) => () => {
    const clock = new FakeTimers().install();
    try {
      body(clock);
    } finally {
      clock.uninstall();
    }
  };

  test('debounce: typing "laptop" sends one search with the final text', withClock((clock) => {
    const searches = [];
    const search = debounce((query) => searches.push(query), 300);
    const word = 'laptop';
    clock.callAt([0, 90, 180, 270, 360, 450], (at) => search(word.slice(0, at / 90 + 1)));
    clock.advanceTo(749);
    assert.deepEqual(searches, []);
    clock.advanceTo(750);
    assert.deepEqual(searches, ['laptop']);
  }));

  test('debounce: leading fires at once, trailing only if more calls came', withClock((clock) => {
    const calls = [];
    const save = debounce((v) => calls.push(v), 100, { leading: true });

    save('a');
    assert.deepEqual(calls, ['a']);
    clock.advanceTo(150);
    assert.deepEqual(calls, ['a'], 'a single call must not fire twice');

    save('b');
    save('c');
    clock.advanceTo(250);
    assert.deepEqual(calls, ['a', 'b', 'c']);
  }));

  test('debounce: maxWait still runs during a burst that never pauses', withClock((clock) => {
    const runs = [];
    const autosave = debounce((at) => runs.push(`${at}@${clock.now}`), 100, { maxWait: 250 });
    const offsets = Array.from({ length: 31 }, (_, i) => i * 20 + 5); // a call every 20 ms, 5..605
    clock.callAt(offsets, (at) => autosave(at));
    clock.advanceTo(1000);
    // Without maxWait there would be a single run, 100 ms after the last call.
    assert.deepEqual(runs, ['245@255', '485@505', '605@705']);
  }));

  test('debounce: cancel drops the pending call, flush runs it now', withClock((clock) => {
    const calls = [];
    const fn = debounce((v) => calls.push(v), 100);

    fn('dropped');
    assert.equal(fn.pending(), true);
    fn.cancel();
    clock.advanceTo(200);
    assert.deepEqual(calls, []);
    assert.equal(fn.pending(), false);

    fn('flushed');
    fn.flush();
    assert.deepEqual(calls, ['flushed']);
    clock.advanceTo(400);
    assert.deepEqual(calls, ['flushed'], 'flush must not leave a second call behind');
  }));

  test('debounce: keeps `this` for object methods', withClock((clock) => {
    const counter = {
      total: 0,
      add: debounce(function (n) {
        this.total += n;
      }, 50),
    };
    counter.add(5);
    clock.advanceTo(50);
    assert.equal(counter.total, 5);
  }));

  test('throttle: scroll handler runs at most once per 100 ms', withClock((clock) => {
    const runs = [];
    const onScroll = throttle(() => runs.push(clock.now), 100);
    const offsets = Array.from({ length: 30 }, (_, i) => i * 10 + 3); // scroll event every 10 ms, 3..293
    clock.callAt(offsets, (at) => onScroll(at));
    clock.advanceTo(1000);

    assert.equal(runs[0], 3, 'the first event runs immediately');
    for (let i = 1; i < runs.length; i++) {
      assert.ok(runs[i] - runs[i - 1] >= 100, `runs ${runs[i - 1]} and ${runs[i]} are too close`);
    }
    assert.deepEqual(runs, [3, 103, 203, 303]); // the 303 run carries the 293 ms event, so the final scroll position is never lost
  }));
}
