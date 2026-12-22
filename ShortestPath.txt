/**
 * ShortestPath: fastest delivery route with Dijkstra's algorithm
 * --------------------------------------------------------------
 * Problem
 *   A delivery app knows the travel time between connected areas of a city.
 *   For an order, find the fastest route from the warehouse to the customer,
 *   with the exact list of stops, and handle the real cases: roads closed for
 *   the day, areas that cannot be reached, and finding the nearest of several
 *   warehouses in one pass.
 *
 * Solution
 *   Dijkstra's algorithm with a binary heap (MinHeap.js):
 *     - dist[source] = 0, every other node = Infinity.
 *     - Repeatedly take the closest unsettled node from the heap and "relax"
 *       its edges: if going through it is faster, update the neighbour and
 *       remember where we came from (prev), so the path can be rebuilt.
 *     - Lazy deletion: instead of a decrease-key operation, push a new entry
 *       and skip stale ones when popped. Simpler, same complexity.
 *     - Stop early once the target is settled.
 *   Multi-source: start with every warehouse at distance 0; the result tells
 *   which warehouse is nearest to each customer in the same O(E log V) pass.
 *   Negative weights are rejected, because Dijkstra is wrong with them
 *   (that case needs Bellman-Ford).
 *
 * Complexity
 *   Time O((V + E) log V), space O(V + E).
 *
 * Run tests: node ShortestPath.js
 */

'use strict';

const { MinHeap } = require('./MinHeap');

class Graph {
  #adjacency = new Map();

  addEdge(from, to, weight, { bidirectional = true } = {}) {
    if (!Number.isFinite(weight) || weight < 0) {
      throw new RangeError(`Edge ${from} -> ${to} has invalid weight ${weight}; Dijkstra needs weights >= 0`);
    }
    this.#neighbours(from).set(to, weight);
    this.#neighbours(to);
    if (bidirectional) this.#neighbours(to).set(from, weight);
    return this;
  }

  hasNode(node) {
    return this.#adjacency.has(node);
  }

  edgesFrom(node) {
    return this.#adjacency.get(node) ?? new Map();
  }

  #neighbours(node) {
    if (!this.#adjacency.has(node)) this.#adjacency.set(node, new Map());
    return this.#adjacency.get(node);
  }
}

const edgeKey = (a, b) => `${a}\u0000${b}`;

/**
 * @param {Graph} graph
 * @param {string|string[]} sources one start node, or several (nearest wins)
 * @param {string} [target] stop as soon as this node is settled
 * @param {{closed?: Array<[string, string]>}} [options] edges to skip (both directions)
 */
function dijkstra(graph, sources, target, { closed = [] } = {}) {
  const starts = Array.isArray(sources) ? sources : [sources];
  const blocked = new Set(closed.flatMap(([a, b]) => [edgeKey(a, b), edgeKey(b, a)]));
  const dist = new Map();
  const prev = new Map();
  const origin = new Map(); // which source each node was reached from
  const settled = new Set();
  const heap = new MinHeap((a, b) => a.distance - b.distance);

  for (const start of starts) {
    if (!graph.hasNode(start)) throw new Error(`Unknown node: ${start}`);
    dist.set(start, 0);
    origin.set(start, start);
    heap.push({ node: start, distance: 0 });
  }

  while (!heap.isEmpty()) {
    const { node, distance } = heap.pop();
    if (settled.has(node)) continue; // stale heap entry (lazy deletion)
    settled.add(node);
    if (node === target) break;

    for (const [next, weight] of graph.edgesFrom(node)) {
      if (settled.has(next) || blocked.has(edgeKey(node, next))) continue;
      const candidate = distance + weight;
      if (candidate < (dist.get(next) ?? Infinity)) {
        dist.set(next, candidate);
        prev.set(next, node);
        origin.set(next, origin.get(node));
        heap.push({ node: next, distance: candidate });
      }
    }
  }
  return { dist, prev, origin };
}

/** Fastest route between two places, or null when there is no route. */
function shortestPath(graph, from, to, options) {
  if (!graph.hasNode(to)) throw new Error(`Unknown node: ${to}`);
  const { dist, prev, origin } = dijkstra(graph, from, to, options);
  if (!dist.has(to)) return null;

  const path = [to];
  while (prev.has(path[0])) path.unshift(prev.get(path[0]));
  return { distance: dist.get(to), path, from: origin.get(to) };
}

module.exports = { Graph, dijkstra, shortestPath };

// ---------------------------------------------------------------------------
// Tests: node ShortestPath.js
// ---------------------------------------------------------------------------
if (require.main === module) {
  const test = require('node:test');
  const assert = require('node:assert/strict');

  // Travel minutes between areas (sample numbers, not real traffic data).
  const city = new Graph()
    .addEdge('Al Quoz Warehouse', 'Business Bay', 12)
    .addEdge('Al Quoz Warehouse', 'Al Barsha', 10)
    .addEdge('Al Barsha', 'Dubai Marina', 9)
    .addEdge('Business Bay', 'Downtown', 4)
    .addEdge('Downtown', 'Deira', 15)
    .addEdge('Business Bay', 'Deira', 22)
    .addEdge('Dubai Marina', 'JLT', 3)
    .addEdge('Al Barsha', 'JLT', 14)
    .addEdge('Deira', 'Al Qusais Warehouse', 11)
    .addEdge('Al Qusais Warehouse', 'Mirdif', 8);

  test('finds the fastest route and its stops', () => {
    const route = shortestPath(city, 'Al Quoz Warehouse', 'JLT');
    assert.equal(route.distance, 22);
    assert.deepEqual(route.path, ['Al Quoz Warehouse', 'Al Barsha', 'Dubai Marina', 'JLT']);
  });

  test('takes the faster indirect road over the direct one', () => {
    const route = shortestPath(city, 'Business Bay', 'Deira');
    assert.equal(route.distance, 19); // via Downtown (4 + 15) beats the direct 22
    assert.deepEqual(route.path, ['Business Bay', 'Downtown', 'Deira']);
  });

  test('reroutes around a closed road', () => {
    const route = shortestPath(city, 'Business Bay', 'Deira', { closed: [['Downtown', 'Deira']] });
    assert.equal(route.distance, 22);
    assert.deepEqual(route.path, ['Business Bay', 'Deira']);
  });

  test('picks the nearest of several warehouses in one pass', () => {
    const warehouses = ['Al Quoz Warehouse', 'Al Qusais Warehouse'];
    assert.equal(shortestPath(city, warehouses, 'Mirdif').from, 'Al Qusais Warehouse');
    assert.equal(shortestPath(city, warehouses, 'Dubai Marina').from, 'Al Quoz Warehouse');
    assert.equal(shortestPath(city, warehouses, 'Downtown').distance, 16);
  });

  test('returns null when the destination cannot be reached', () => {
    const graph = new Graph().addEdge('A', 'B', 1).addEdge('C', 'D', 1);
    assert.equal(shortestPath(graph, 'A', 'D'), null);
  });

  test('respects one-way roads', () => {
    const graph = new Graph().addEdge('A', 'B', 5, { bidirectional: false }).addEdge('B', 'C', 5);
    assert.equal(shortestPath(graph, 'A', 'C').distance, 10);
    assert.equal(shortestPath(graph, 'C', 'A'), null);
  });

  test('rejects negative weights', () => {
    assert.throws(() => new Graph().addEdge('A', 'B', -1), RangeError);
  });

  test('agrees with Floyd-Warshall on random graphs', () => {
    for (let round = 0; round < 50; round++) {
      const n = 12;
      const graph = new Graph();
      const d = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 0 : Infinity)));
      for (let i = 0; i < n; i++) graph.addEdge(String(i), String(i), 0); // registers every node, even isolated ones
      for (let k = 0; k < 25; k++) {
        const a = Math.floor(Math.random() * n);
        const b = Math.floor(Math.random() * n);
        if (a === b) continue;
        const w = 1 + Math.floor(Math.random() * 20);
        // Only add a road when it is faster than one already there, so both models hold the same graph.
        if (w < d[a][b]) {
          d[a][b] = d[b][a] = w;
          graph.addEdge(String(a), String(b), w);
        }
      }
      for (let k = 0; k < n; k++)
        for (let i = 0; i < n; i++)
          for (let j = 0; j < n; j++) d[i][j] = Math.min(d[i][j], d[i][k] + d[k][j]);

      for (let j = 0; j < n; j++) {
        const route = shortestPath(graph, '0', String(j));
        assert.equal(route ? route.distance : Infinity, d[0][j]);
      }
    }
  });
}
