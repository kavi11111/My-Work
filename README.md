# My Work

Code samples from my work as a full-stack developer (PHP, Laravel, JavaScript, TypeScript, React, Angular, Node).
Each new sample states the problem at the top, explains the approach and its complexity, and runs its own tests.

## Production code

| File | What it does |
| --- | --- |
| [`authInterceptor.ts`](authInterceptor.ts) | Axios interceptor: attaches the access token, and when a request fails because the token expired, refreshes it once and replays every request that was waiting. |
| [`ConversionsAPI.php`](ConversionsAPI.php) | Builds and sends server-side tracking events to the Meta (Facebook) Conversions API. |
| [`EventQueue.php`](EventQueue.php) | Buffers tracking events and writes them to MySQL in batched, parameterised inserts. |
| [`GoogleAnalytics.php`](GoogleAnalytics.php) | Sends server-side events to the Google Analytics 4 Measurement Protocol. |
| [`Status.php`](Status.php) | Status values for queued events. |

## Problem-solving samples

### PHP (object-oriented, PHP 8.1+, no dependencies)

| File | Problem | Approach |
| --- | --- | --- |
| [`TokenService.php`](TokenService.php) | Stolen access or refresh tokens can be replayed by an attacker. | HS256 JWT built from scratch, user id, email and client fingerprint encrypted (AES-256-GCM) into the token and checked in middleware, rotating refresh tokens with reuse detection that revokes the whole session. |
| [`RateLimiter.php`](RateLimiter.php) | Brute force on login/OTP, and one client using all API capacity. | Token bucket and sliding-window counter behind one interface, O(1) per request, plus a middleware that returns HTTP 429 with `Retry-After`. |
| [`LRUCache.php`](LRUCache.php) | Cache hot queries in a fixed amount of memory. | Hash map + doubly linked list for O(1) get/put/evict, per-item TTL and a `Remember()` helper. |
| [`PaymentService.php`](PaymentService.php) | Double charges, duplicate or out-of-order webhooks, forged webhooks. | Gateway adapter interface, idempotency keys, HMAC-verified webhooks, event de-duplication and an enum state machine. |

### JavaScript (Node 18+, no dependencies)

| File | Problem | Approach |
| --- | --- | --- |
| [`TaskQueue.js`](TaskQueue.js) | Call a slow API thousands of times without flooding it. | Concurrency limit, priorities, exponential backoff with jitter, per-attempt timeout with `AbortSignal`. |
| [`debounceThrottle.js`](debounceThrottle.js) | Search box and scroll handlers firing far too often. | `debounce` with leading/trailing/`maxWait`, `cancel`/`flush`, and `throttle` built on the same core; tested with a fake clock. |
| [`Intervals.js`](Intervals.js) | Booking: merge busy times, count meeting rooms, find a slot when everyone is free. | Sort + sweep, and a min-heap of end times. O(n log n). |
| [`ShortestPath.js`](ShortestPath.js) | Fastest delivery route, closed roads, nearest of several warehouses. | Dijkstra with a binary heap and lazy deletion, multi-source search, checked against Floyd-Warshall. O((V + E) log V). |
| [`MinHeap.js`](MinHeap.js) | JavaScript has no priority queue. | Generic binary heap with a custom comparator, O(n) heapify. |

## Running the samples

```bash
php TokenService.php
php RateLimiter.php
php LRUCache.php
php PaymentService.php

node TaskQueue.js
node debounceThrottle.js
node Intervals.js
node ShortestPath.js
node MinHeap.js
```
