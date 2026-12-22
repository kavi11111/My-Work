/**
 * MinHeap: a generic binary heap (priority queue)
 * -----------------------------------------------
 * JavaScript has no built-in priority queue. Sorting an array every time an
 * item is added costs O(n log n); a binary heap does it in O(log n).
 * Used by TaskQueue.js (task priorities), Intervals.js (meeting rooms) and
 * ShortestPath.js (Dijkstra).
 *
 * The heap is stored in a flat array: the children of index i are 2i+1 and
 * 2i+2, and its parent is (i-1) >> 1.
 *
 * Complexity: push O(log n), pop O(log n), peek O(1), heapify from array O(n).
 *
 * Run tests: node MinHeap.js
 */

'use strict';

class MinHeap {
  /**
   * @param {(a: any, b: any) => number} compare negative when a should come first
   * @param {any[]} [items] optional starting items (heapified in O(n))
   */
  constructor(compare = (a, b) => a - b, items = []) {
    this.compare = compare;
    this.items = [...items];
    for (let i = (this.items.length >> 1) - 1; i >= 0; i--) {
      this.#siftDown(i);
    }
  }

  get size() {
    return this.items.length;
  }

  isEmpty() {
    return this.items.length === 0;
  }

  peek() {
    return this.items[0];
  }

  push(value) {
    this.items.push(value);
    this.#siftUp(this.items.length - 1);
    return this;
  }

  pop() {
    if (this.items.length === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0) {
      this.items[0] = last;
      this.#siftDown(0);
    }
    return top;
  }

  #siftUp(index) {
    const { items, compare } = this;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (compare(items[index], items[parent]) >= 0) break;
      [items[index], items[parent]] = [items[parent], items[index]];
      index = parent;
    }
  }

  #siftDown(index) {
    const { items, compare } = this;
    const length = items.length;
    while (true) {
      const left = 2 * index + 1;
      const right = left + 1;
      let smallest = index;
      if (left < length && compare(items[left], items[smallest]) < 0) smallest = left;
      if (right < length && compare(items[right], items[smallest]) < 0) smallest = right;
      if (smallest === index) return;
      [items[index], items[smallest]] = [items[smallest], items[index]];
      index = smallest;
    }
  }
}

module.exports = { MinHeap };

// ---------------------------------------------------------------------------
// Tests: node MinHeap.js
// ---------------------------------------------------------------------------
if (require.main === module) {
  const test = require('node:test');
  const assert = require('node:assert/strict');

  test('pops numbers in ascending order', () => {
    const heap = new MinHeap();
    [5, 3, 8, 1, 9, 2, 7].forEach((n) => heap.push(n));
    const out = [];
    while (!heap.isEmpty()) out.push(heap.pop());
    assert.deepEqual(out, [1, 2, 3, 5, 7, 8, 9]);
  });

  test('works as a max-heap with a custom comparator', () => {
    const heap = new MinHeap((a, b) => b.score - a.score, [
      { name: 'a', score: 10 },
      { name: 'b', score: 40 },
      { name: 'c', score: 25 },
    ]);
    assert.equal(heap.pop().name, 'b');
    assert.equal(heap.pop().name, 'c');
  });

  test('matches Array.sort on 10,000 random numbers', () => {
    const values = Array.from({ length: 10_000 }, () => Math.floor(Math.random() * 1e6));
    const heap = new MinHeap((a, b) => a - b, values);
    const out = [];
    while (heap.size) out.push(heap.pop());
    assert.deepEqual(out, [...values].sort((a, b) => a - b));
  });

  test('pop on an empty heap returns undefined', () => {
    assert.equal(new MinHeap().pop(), undefined);
  });
}
