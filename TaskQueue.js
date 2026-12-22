/**
 * TaskQueue: async work queue with concurrency limit, priorities, retries and timeouts
 * -----------------------------------------------------------------------------------
 * Problem
 *   We need to call a slow or rate-limited API for 5,000 items (send order
 *   emails, sync products, push analytics events). Promise.all fires all 5,000
 *   at once and gets throttled or crashes the server; a plain for-await loop
 *   runs one at a time and takes forever. Some calls fail randomly and should
 *   be retried, some hang and must be cut off, and urgent jobs should jump
 *   the line.
 *
 * Solution
 *   - At most `concurrency` tasks run at once. When one settles, the next starts.
 *   - Waiting tasks sit in a MinHeap ordered by priority, then by arrival, so
 *     equal priorities stay first-in, first-out.
 *   - Failed tasks retry with exponential backoff and "full jitter"
 *     (random delay between 0 and base * 2^attempt), so many clients retrying
 *     at once do not hit the server in sync. While a task waits to retry it
 *     frees its slot for other work.
 *   - Each attempt can have a timeout. The task gets an AbortSignal, so a
 *     fetch() or DB call can be cancelled for real, not just ignored.
 *   - Errors marked `nonRetryable` (for example HTTP 400) fail fast.
 *   - add() returns a promise for that task's result; onIdle() resolves when
 *     everything is done.
 *
 * Complexity
 *   add / start next task: O(log n) for the heap. Memory: O(waiting tasks).
 *
 * Run tests: node TaskQueue.js
 */

'use strict';

const { MinHeap } = require('./MinHeap');

class TimeoutError extends Error {
  constructor(ms) {
    super(`Task timed out after ${ms} ms`);
    this.name = 'TimeoutError';
  }
}

class TaskQueue {
  #heap;
  #running = 0;
  #delayed = 0;
  #sequence = 0;
  #paused = false;
  #idleWaiters = [];

  constructor({
    concurrency = 4,
    retries = 0,
    baseDelayMs = 100,
    maxDelayMs = 10_000,
    timeoutMs = 0,
    random = Math.random,
  } = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new RangeError('concurrency must be a positive integer');
    }
    Object.assign(this, { concurrency, retries, baseDelayMs, maxDelayMs, timeoutMs, random });
    // Higher priority first; for equal priority, lower sequence (earlier) first.
    this.#heap = new MinHeap((a, b) => b.priority - a.priority || a.sequence - b.sequence);
  }

  get running() {
    return this.#running;
  }

  get pending() {
    return this.#heap.size + this.#delayed;
  }

  /**
   * @param {(ctx: {signal: AbortSignal, attempt: number}) => Promise<any>} task
   * @param {{priority?: number, retries?: number, timeoutMs?: number}} [options]
   */
  add(task, { priority = 0, retries = this.retries, timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      this.#heap.push({ task, priority, retries, timeoutMs, attempt: 0, sequence: this.#sequence++, resolve, reject });
      this.#drain();
    });
  }

  pause() {
    this.#paused = true;
  }

  resume() {
    this.#paused = false;
    this.#drain();
  }

  onIdle() {
    if (this.#isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.#idleWaiters.push(resolve));
  }

  #isIdle() {
    return this.#running === 0 && this.#heap.size === 0 && this.#delayed === 0;
  }

  #drain() {
    while (!this.#paused && this.#running < this.concurrency && this.#heap.size > 0) {
      this.#run(this.#heap.pop());
    }
    if (this.#isIdle()) {
      this.#idleWaiters.splice(0).forEach((resolve) => resolve());
    }
  }

  async #run(job) {
    this.#running++;
    job.attempt++;
    try {
      const result = await this.#withTimeout(job);
      job.resolve(result);
    } catch (error) {
      if (job.attempt <= job.retries && !error?.nonRetryable) {
        this.#scheduleRetry(job);
      } else {
        if (error && typeof error === 'object') error.attempts = job.attempt;
        job.reject(error);
      }
    } finally {
      this.#running--;
      this.#drain();
    }
  }

  #withTimeout(job) {
    const controller = new AbortController();
    const work = Promise.resolve().then(() => job.task({ signal: controller.signal, attempt: job.attempt }));
    if (!job.timeoutMs) return work;

    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new TimeoutError(job.timeoutMs);
        controller.abort(error);
        reject(error);
      }, job.timeoutMs);
    });
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
  }

  #scheduleRetry(job) {
    const cap = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (job.attempt - 1));
    const delay = Math.floor(this.random() * cap); // full jitter
    this.#delayed++;
    setTimeout(() => {
      this.#delayed--;
      this.#heap.push(job);
      this.#drain();
    }, delay);
  }
}

module.exports = { TaskQueue, TimeoutError };

// ---------------------------------------------------------------------------
// Tests: node TaskQueue.js
// ---------------------------------------------------------------------------
if (require.main === module) {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  test('never runs more than `concurrency` tasks at once', async () => {
    const queue = new TaskQueue({ concurrency: 3 });
    let active = 0;
    let maxActive = 0;
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        queue.add(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await sleep(10);
          active--;
          return i * 2;
        })
      )
    );
    assert.equal(maxActive, 3);
    assert.deepEqual(results, Array.from({ length: 12 }, (_, i) => i * 2));
  });

  test('runs higher priority first, FIFO within the same priority', async () => {
    const queue = new TaskQueue({ concurrency: 1 });
    const order = [];
    queue.pause();
    const job = (name) => async () => order.push(name);
    queue.add(job('low-1'), { priority: 0 });
    queue.add(job('high'), { priority: 10 });
    queue.add(job('low-2'), { priority: 0 });
    queue.add(job('mid'), { priority: 5 });
    queue.resume();
    await queue.onIdle();
    assert.deepEqual(order, ['high', 'mid', 'low-1', 'low-2']);
  });

  test('retries a flaky task until it succeeds', async () => {
    const queue = new TaskQueue({ retries: 3, baseDelayMs: 5, random: () => 1 });
    let calls = 0;
    const result = await queue.add(async ({ attempt }) => {
      calls++;
      if (attempt < 3) throw new Error('503 Service Unavailable');
      return 'ok';
    });
    assert.equal(result, 'ok');
    assert.equal(calls, 3);
  });

  test('gives up after the retry limit and reports attempts', async () => {
    const queue = new TaskQueue({ retries: 2, baseDelayMs: 1 });
    await assert.rejects(
      queue.add(async () => {
        throw new Error('still down');
      }),
      (error) => error.message === 'still down' && error.attempts === 3
    );
  });

  test('does not retry errors marked nonRetryable', async () => {
    const queue = new TaskQueue({ retries: 5, baseDelayMs: 1 });
    let calls = 0;
    await assert.rejects(
      queue.add(async () => {
        calls++;
        throw Object.assign(new Error('400 Bad Request'), { nonRetryable: true });
      })
    );
    assert.equal(calls, 1);
  });

  test('times out a hung task and aborts its signal', async () => {
    const queue = new TaskQueue({ timeoutMs: 20 });
    let seenSignal;
    await assert.rejects(
      queue.add(async ({ signal }) => {
        seenSignal = signal;
        await sleep(200);
      }),
      TimeoutError
    );
    assert.equal(seenSignal.aborted, true);
    assert.equal(queue.running, 0);
  });

  test('a waiting retry frees its slot for other work', async () => {
    const queue = new TaskQueue({ concurrency: 1, retries: 1, baseDelayMs: 50, random: () => 1 });
    const order = [];
    const flaky = queue.add(async ({ attempt }) => {
      order.push(`flaky-${attempt}`);
      if (attempt === 1) throw new Error('retry me');
    });
    const quick = queue.add(async () => order.push('quick'));
    await Promise.all([flaky, quick]);
    assert.deepEqual(order, ['flaky-1', 'quick', 'flaky-2']);
  });

  test('onIdle waits for retries that are still scheduled', async () => {
    const queue = new TaskQueue({ retries: 1, baseDelayMs: 30, random: () => 1 });
    let done = false;
    queue
      .add(async ({ attempt }) => {
        if (attempt === 1) throw new Error('first try fails');
        done = true;
      })
      .catch(() => {});
    await sleep(5);
    assert.equal(queue.pending, 1);
    await queue.onIdle();
    assert.equal(done, true);
  });
}
