<?php

/**
 * LRUCache: O(1) least-recently-used cache with per-item TTL
 * ----------------------------------------------------------
 * Problem
 *   Product pages call the same expensive queries (prices, stock, settings)
 *   again and again. We want an in-process cache with a fixed size that keeps
 *   the hottest items, throws out the coldest one when full, and lets some
 *   entries expire on their own (for example, a price that is valid for 60 s).
 *   Every operation must be O(1); sorting by "last used" on each access is
 *   O(n log n) and too slow.
 *
 * Solution
 *   A hash map for O(1) lookup, plus a doubly linked list ordered by recency:
 *   most recently used next to `head`, least recently used next to `tail`.
 *     - Get: find the node in the map, move it to the front.
 *     - Put: insert at the front; if over capacity, remove the node before `tail`.
 *   Two sentinel nodes (head and tail) remove all the null checks at the ends.
 *   Expired entries are removed lazily when touched, so there is no timer.
 *   A `Remember()` helper gives the common "get or compute and store" pattern.
 *
 * Complexity
 *   Get, Put, Delete, Remember: O(1) time. Memory: O(capacity).
 *
 * Run: php LRUCache.php
 */

namespace Lib\Cache;

use Closure;
use Countable;
use InvalidArgumentException;

final class CacheNode
{
    public ?CacheNode $prev = null;
    public ?CacheNode $next = null;

    public function __construct(
        public string $key = '',
        public mixed $value = null,
        public ?float $expiresAt = null
    ) {
    }
}

class LRUCache implements Countable
{
    /** @var array<string, CacheNode> */
    private array $map = [];
    private CacheNode $head;
    private CacheNode $tail;
    private Closure $clock;
    private int $hits = 0;
    private int $misses = 0;
    private int $evictions = 0;

    public function __construct(private int $capacity, ?Closure $clock = null)
    {
        if ($capacity < 1) {
            throw new InvalidArgumentException('Capacity must be at least 1');
        }
        $this->clock = $clock ?? fn(): float => microtime(true);
        $this->head = new CacheNode();
        $this->tail = new CacheNode();
        $this->head->next = $this->tail;
        $this->tail->prev = $this->head;
    }

    public function Get(string $key, mixed $default = null): mixed
    {
        $node = $this->map[$key] ?? null;
        if ($node === null || $this->IsExpired($node)) {
            if ($node !== null) {
                $this->RemoveNode($node);
            }
            $this->misses++;
            return $default;
        }
        $this->MoveToFront($node);
        $this->hits++;
        return $node->value;
    }

    /** @param float|null $ttlSeconds null means "never expires" */
    public function Put(string $key, mixed $value, ?float $ttlSeconds = null): self
    {
        $expiresAt = $ttlSeconds === null ? null : $this->Now() + $ttlSeconds;

        if (isset($this->map[$key])) {
            $node = $this->map[$key];
            $node->value = $value;
            $node->expiresAt = $expiresAt;
            $this->MoveToFront($node);
            return $this;
        }

        $node = new CacheNode($key, $value, $expiresAt);
        $this->map[$key] = $node;
        $this->InsertAfterHead($node);

        if (count($this->map) > $this->capacity) {
            $this->RemoveNode($this->tail->prev);
            $this->evictions++;
        }
        return $this;
    }

    /** Returns the cached value, or computes it once, stores it and returns it. */
    public function Remember(string $key, Closure $compute, ?float $ttlSeconds = null): mixed
    {
        $sentinel = new \stdClass();
        $value = $this->Get($key, $sentinel);
        if ($value !== $sentinel) {
            return $value;
        }
        $value = $compute();
        $this->Put($key, $value, $ttlSeconds);
        return $value;
    }

    public function Delete(string $key): bool
    {
        if (!isset($this->map[$key])) {
            return false;
        }
        $this->RemoveNode($this->map[$key]);
        return true;
    }

    public function count(): int
    {
        return count($this->map);
    }

    /** Keys from most to least recently used. Handy for debugging and tests. */
    public function Keys(): array
    {
        $keys = [];
        for ($node = $this->head->next; $node !== $this->tail; $node = $node->next) {
            $keys[] = $node->key;
        }
        return $keys;
    }

    public function Stats(): array
    {
        $lookups = $this->hits + $this->misses;
        return [
            'hits' => $this->hits,
            'misses' => $this->misses,
            'evictions' => $this->evictions,
            'hitRate' => $lookups === 0 ? 0.0 : round($this->hits / $lookups, 3),
        ];
    }

    private function IsExpired(CacheNode $node): bool
    {
        return $node->expiresAt !== null && $node->expiresAt <= $this->Now();
    }

    private function MoveToFront(CacheNode $node): void
    {
        $this->Unlink($node);
        $this->InsertAfterHead($node);
    }

    private function InsertAfterHead(CacheNode $node): void
    {
        $node->prev = $this->head;
        $node->next = $this->head->next;
        $this->head->next->prev = $node;
        $this->head->next = $node;
    }

    private function Unlink(CacheNode $node): void
    {
        $node->prev->next = $node->next;
        $node->next->prev = $node->prev;
        $node->prev = $node->next = null;
    }

    private function RemoveNode(CacheNode $node): void
    {
        $this->Unlink($node);
        unset($this->map[$node->key]);
    }

    private function Now(): float
    {
        return ($this->clock)();
    }
}

// ---------------------------------------------------------------------------
// Demo and self-checks: php LRUCache.php
// ---------------------------------------------------------------------------
if (PHP_SAPI === 'cli' && isset($argv[0]) && realpath($argv[0]) === __FILE__) {
    $check = function (string $label, bool $passed): void {
        echo ($passed ? '  PASS  ' : '  FAIL  ') . $label . PHP_EOL;
        if (!$passed) {
            exit(1);
        }
    };
    $now = 0.0;
    $clock = function () use (&$now): float {
        return $now;
    };

    echo "LRUCache" . PHP_EOL;
    $cache = new LRUCache(3, $clock);
    $cache->Put('product:1', 'PS5')->Put('product:2', 'Xbox')->Put('product:3', 'Switch');
    $cache->Get('product:1');                         // product:1 is now the most recent
    $cache->Put('product:4', 'Steam Deck');           // evicts product:2, the least recent

    $check('least recently used item was evicted', $cache->Get('product:2') === null);
    $check('recently read item survived', $cache->Get('product:1') === 'PS5');
    $check('recency order is correct', $cache->Keys() === ['product:1', 'product:4', 'product:3']);
    $check('size never exceeds capacity', count($cache) === 3);

    $cache->Put('price:1', 49990, 60);
    $now += 59;
    $check('TTL item is served before it expires', $cache->Get('price:1') === 49990);
    $now += 2;
    $check('TTL item is gone after it expires', $cache->Get('price:1') === null);

    $calls = 0;
    $slowQuery = function () use (&$calls): array {
        $calls++;
        return ['stock' => 12];
    };
    $cache->Remember('stock:1', $slowQuery, 30);
    $cache->Remember('stock:1', $slowQuery, 30);
    $check('Remember runs the query only once while cached', $calls === 1);
    $cache->Put('falsy', false);
    $check('a cached false is returned, not treated as a miss', $cache->Remember('falsy', fn() => 'recomputed') === false);

    // Rough O(1) check: 200k operations on a 10k-item cache should take well under a second.
    $big = new LRUCache(10_000);
    $start = microtime(true);
    for ($i = 0; $i < 100_000; $i++) {
        $big->Put('k' . $i, $i);
        $big->Get('k' . intdiv($i, 2));
    }
    $elapsed = microtime(true) - $start;
    $check(sprintf('200k operations in %.3f s', $elapsed), $elapsed < 2.0 && count($big) === 10_000);

    print_r($cache->Stats());
    echo "All checks passed." . PHP_EOL;
}
