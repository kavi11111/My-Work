<?php

/**
 * RateLimiter: two interchangeable API rate-limiting strategies
 * -------------------------------------------------------------
 * Problem
 *   Protect a login or OTP endpoint from brute force, and a public API from
 *   one client using all the capacity. A naive "fixed window" counter
 *   (N requests per minute, reset on the minute) lets a client send 2N
 *   requests in two seconds around the boundary.
 *
 * Solution
 *   Both strategies sit behind one RateLimiterInterface, so the caller (a
 *   middleware) can switch strategy without changing code.
 *
 *   1. TokenBucketLimiter: each key has a bucket of `capacity` tokens that
 *      refills at `refillPerSecond`. A request spends one token. It allows short
 *      bursts but enforces the long-run average. Refill is computed lazily from
 *      the elapsed time, so no background timer is needed.
 *
 *   2. SlidingWindowLimiter: keeps the count for the current and previous
 *      fixed window, and weights the previous one by how much of it still
 *      overlaps the sliding window:
 *          estimate = previous * (1 - elapsedInCurrent / window) + current
 *      This removes the boundary burst of a fixed window while storing just
 *      two integers per key, instead of every timestamp (a sliding log).
 *
 * Complexity
 *   O(1) time and O(1) memory per key for both strategies. In production the
 *   per-key state would live in Redis (with a Lua script for atomicity).
 *
 * Run: php RateLimiter.php
 */

namespace Lib\Http\RateLimit;

use Closure;
use InvalidArgumentException;

final class RateLimitResult
{
    public function __construct(
        public readonly bool $allowed,
        public readonly int $remaining,
        public readonly float $retryAfter
    ) {
    }

    /** Standard headers a middleware can send back to the client. */
    public function Headers(int $limit): array
    {
        $headers = [
            'X-RateLimit-Limit' => (string) $limit,
            'X-RateLimit-Remaining' => (string) $this->remaining,
        ];
        if (!$this->allowed) {
            $headers['Retry-After'] = (string) (int) ceil($this->retryAfter);
        }
        return $headers;
    }
}

interface RateLimiterInterface
{
    public function Attempt(string $key): RateLimitResult;

    public function Limit(): int;
}

abstract class BaseLimiter implements RateLimiterInterface
{
    private Closure $clock;

    public function __construct(?Closure $clock = null)
    {
        $this->clock = $clock ?? fn(): float => microtime(true);
    }

    protected function Now(): float
    {
        return ($this->clock)();
    }
}

class TokenBucketLimiter extends BaseLimiter
{
    /** @var array<string, array{tokens: float, updatedAt: float}> */
    private array $buckets = [];

    public function __construct(private int $capacity, private float $refillPerSecond, ?Closure $clock = null)
    {
        if ($capacity < 1 || $refillPerSecond <= 0) {
            throw new InvalidArgumentException('Capacity and refill rate must be positive');
        }
        parent::__construct($clock);
    }

    public function Attempt(string $key): RateLimitResult
    {
        $now = $this->Now();
        $bucket = $this->buckets[$key] ?? ['tokens' => (float) $this->capacity, 'updatedAt' => $now];

        // Lazy refill: add what has dripped in since the last request, capped at capacity.
        $elapsed = max(0.0, $now - $bucket['updatedAt']);
        $bucket['tokens'] = min((float) $this->capacity, $bucket['tokens'] + $elapsed * $this->refillPerSecond);
        $bucket['updatedAt'] = $now;

        if ($bucket['tokens'] >= 1.0) {
            $bucket['tokens'] -= 1.0;
            $this->buckets[$key] = $bucket;
            return new RateLimitResult(true, (int) floor($bucket['tokens']), 0.0);
        }

        $this->buckets[$key] = $bucket;
        $waitForOneToken = (1.0 - $bucket['tokens']) / $this->refillPerSecond;
        return new RateLimitResult(false, 0, $waitForOneToken);
    }

    public function Limit(): int
    {
        return $this->capacity;
    }
}

class SlidingWindowLimiter extends BaseLimiter
{
    /** @var array<string, array{windowStart: float, current: int, previous: int}> */
    private array $windows = [];

    public function __construct(private int $limit, private float $windowSeconds, ?Closure $clock = null)
    {
        if ($limit < 1 || $windowSeconds <= 0) {
            throw new InvalidArgumentException('Limit and window must be positive');
        }
        parent::__construct($clock);
    }

    public function Attempt(string $key): RateLimitResult
    {
        $now = $this->Now();
        $windowStart = floor($now / $this->windowSeconds) * $this->windowSeconds;
        $state = $this->windows[$key] ?? ['windowStart' => $windowStart, 'current' => 0, 'previous' => 0];

        // Roll windows forward. If more than one full window passed, the previous count is 0.
        if ($state['windowStart'] < $windowStart) {
            $gap = (int) round(($windowStart - $state['windowStart']) / $this->windowSeconds);
            $state['previous'] = $gap === 1 ? $state['current'] : 0;
            $state['current'] = 0;
            $state['windowStart'] = $windowStart;
        }

        $elapsedFraction = ($now - $windowStart) / $this->windowSeconds;
        $estimate = $state['previous'] * (1 - $elapsedFraction) + $state['current'];

        if ($estimate + 1 <= $this->limit) {
            $state['current']++;
            $this->windows[$key] = $state;
            $remaining = (int) floor($this->limit - ($estimate + 1));
            return new RateLimitResult(true, max(0, $remaining), 0.0);
        }

        $this->windows[$key] = $state;
        return new RateLimitResult(false, 0, $this->RetryAfter($state, $now, $windowStart));
    }

    public function Limit(): int
    {
        return $this->limit;
    }

    /** Solve previous * (1 - t / window) + current + 1 <= limit for the earliest time t. */
    private function RetryAfter(array $state, float $now, float $windowStart): float
    {
        $windowEnd = $windowStart + $this->windowSeconds;
        if ($state['previous'] > 0 && $state['current'] + 1 <= $this->limit) {
            $fractionNeeded = 1 - ($this->limit - $state['current'] - 1) / $state['previous'];
            return max(0.0, $windowStart + $fractionNeeded * $this->windowSeconds - $now);
        }
        // Current window alone is full: wait until it becomes the (decaying) previous window.
        return max(0.0, $windowEnd - $now);
    }
}

/** Middleware-style wrapper: one limiter per route, keyed by client IP or user id. */
class RateLimitMiddleware
{
    public function __construct(private RateLimiterInterface $limiter)
    {
    }

    public function Handle(array $request, Closure $next): array
    {
        $key = $request['userId'] ?? ('ip:' . ($request['ip'] ?? 'unknown'));
        $result = $this->limiter->Attempt((string) $key);

        if (!$result->allowed) {
            return [
                'status' => 429,
                'headers' => $result->Headers($this->limiter->Limit()),
                'body' => ['error' => 'Too many requests'],
            ];
        }

        $response = $next($request);
        $response['headers'] = array_merge($response['headers'] ?? [], $result->Headers($this->limiter->Limit()));
        return $response;
    }
}

// ---------------------------------------------------------------------------
// Demo and self-checks: php RateLimiter.php
// ---------------------------------------------------------------------------
if (PHP_SAPI === 'cli' && isset($argv[0]) && realpath($argv[0]) === __FILE__) {
    $check = function (string $label, bool $passed): void {
        echo ($passed ? '  PASS  ' : '  FAIL  ') . $label . PHP_EOL;
        if (!$passed) {
            exit(1);
        }
    };
    $now = 1000.0;
    $clock = function () use (&$now): float {
        return $now;
    };

    echo "TokenBucketLimiter (5 burst, 1 per second)" . PHP_EOL;
    $bucket = new TokenBucketLimiter(5, 1.0, $clock);
    $allowed = 0;
    for ($i = 0; $i < 8; $i++) {
        $allowed += $bucket->Attempt('203.0.113.9')->allowed ? 1 : 0;
    }
    $check('a burst of 8 lets exactly 5 through', $allowed === 5);
    $blocked = $bucket->Attempt('203.0.113.9');
    $check('blocked call says retry in about 1 second', !$blocked->allowed && abs($blocked->retryAfter - 1.0) < 1e-9);
    $check('another client has its own bucket', $bucket->Attempt('198.51.100.4')->allowed);
    $now += 2.5;
    $refilled = 0;
    for ($i = 0; $i < 5; $i++) {
        $refilled += $bucket->Attempt('203.0.113.9')->allowed ? 1 : 0;
    }
    $check('after 2.5 seconds, 2 tokens have refilled', $refilled === 2);
    $now += 100;
    $check('bucket never refills above capacity', $bucket->Attempt('203.0.113.9')->remaining === 4);

    echo "SlidingWindowLimiter (10 per 60 seconds)" . PHP_EOL;
    $now = 6000.0;                          // exactly the start of a window
    $window = new SlidingWindowLimiter(10, 60, $clock);
    $now += 50;                             // late in window 1
    for ($i = 0; $i < 10; $i++) {
        $window->Attempt('user:7');
    }
    $check('11th call in the same window is blocked', !$window->Attempt('user:7')->allowed);
    $now += 15;                             // 5 seconds into window 2
    // A fixed window would reset here and allow 10 more instantly (20 in 15 seconds).
    // Sliding estimate = 10 * (1 - 5/60) + 0 = 9.17, so even one more would exceed 10.
    $check('no burst across the window boundary', !$window->Attempt('user:7')->allowed);
    $now += 10;                             // 15 seconds in: 10 * 0.75 = 7.5, so 2 more fit
    $passed = 0;
    for ($i = 0; $i < 5; $i++) {
        $passed += $window->Attempt('user:7')->allowed ? 1 : 0;
    }
    $check('capacity comes back gradually as the old window slides out', $passed === 2);
    $now += 200;
    $check('after a long gap the client starts fresh', $window->Attempt('user:7')->remaining === 9);

    echo "RateLimitMiddleware" . PHP_EOL;
    $now = 0.0;
    $login = new RateLimitMiddleware(new TokenBucketLimiter(3, 0.05, $clock));
    $handler = fn(array $request): array => ['status' => 200, 'body' => ['ok' => true]];
    $statuses = [];
    for ($i = 0; $i < 4; $i++) {
        $statuses[] = $login->Handle(['ip' => '192.0.2.1'], $handler)['status'];
    }
    $check('4th login attempt gets HTTP 429', $statuses === [200, 200, 200, 429]);
    $response = $login->Handle(['ip' => '192.0.2.1'], $handler);
    $check('429 carries a Retry-After header', ($response['headers']['Retry-After'] ?? null) === '20');

    echo "All checks passed." . PHP_EOL;
}
