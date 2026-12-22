<?php

/**
 * TokenService: access / refresh tokens with rotation and theft detection
 * -----------------------------------------------------------------------
 * Problem
 *   A stateless JWT is fast to check, but anyone who copies it can use it
 *   until it expires. A long-lived refresh token is worse: if it leaks, the
 *   attacker can mint new access tokens forever and the real user never knows.
 *
 * Solution
 *   1. Access tokens are short-lived HS256 JWTs, signed with HMAC-SHA256.
 *      The header's "alg" is pinned, so "alg: none" style tricks are rejected.
 *   2. The user's id, email and a fingerprint of the client (User-Agent hash)
 *      are encrypted with AES-256-GCM into a private "ctx" claim. The middleware
 *      decrypts it and checks it against the token's subject, the current user
 *      record and the calling client, so a token copied to another client, or
 *      left over after an email change, is refused.
 *   3. Refresh tokens are random opaque strings. Only their SHA-256 hash is
 *      stored, so a database leak does not leak usable tokens.
 *   4. Refresh tokens rotate on every use and belong to a "family" (one login).
 *      If an already-used refresh token is presented again, someone has a copy,
 *      so the whole family is revoked and both parties must log in again.
 *
 * Complexity
 *   Issue, verify and refresh are O(1): a few hash-map lookups plus constant
 *   crypto work. Storage is O(number of active refresh tokens).
 *
 * Run: php TokenService.php
 */

namespace Lib\Auth;

use Closure;
use RuntimeException;

class AuthException extends RuntimeException
{
}

interface TokenStoreInterface
{
    public function SaveRefreshToken(string $tokenHash, array $record): void;

    public function FindRefreshToken(string $tokenHash): ?array;

    public function MarkRefreshTokenUsed(string $tokenHash): void;

    public function RevokeFamily(string $familyId): void;

    public function IsFamilyRevoked(string $familyId): bool;
}

/**
 * In production this would be a DB table or Redis. Kept in memory so the
 * sample runs on its own.
 */
class InMemoryTokenStore implements TokenStoreInterface
{
    private array $refreshTokens = [];
    private array $revokedFamilies = [];

    public function SaveRefreshToken(string $tokenHash, array $record): void
    {
        $this->refreshTokens[$tokenHash] = $record;
    }

    public function FindRefreshToken(string $tokenHash): ?array
    {
        return $this->refreshTokens[$tokenHash] ?? null;
    }

    public function MarkRefreshTokenUsed(string $tokenHash): void
    {
        if (isset($this->refreshTokens[$tokenHash])) {
            $this->refreshTokens[$tokenHash]['used'] = true;
        }
    }

    public function RevokeFamily(string $familyId): void
    {
        $this->revokedFamilies[$familyId] = true;
    }

    public function IsFamilyRevoked(string $familyId): bool
    {
        return isset($this->revokedFamilies[$familyId]);
    }
}

class TokenService
{
    private const AccessTtl = 900;            // 15 minutes
    private const RefreshTtl = 1209600;       // 14 days
    private const Cipher = 'aes-256-gcm';

    private string $signingKey;
    private string $encryptionKey;
    private Closure $clock;

    public function __construct(
        string $secret,
        private TokenStoreInterface $store = new InMemoryTokenStore(),
        ?Closure $clock = null
    ) {
        if (strlen($secret) < 32) {
            throw new AuthException('Secret must be at least 32 characters');
        }
        // Two independent keys from one secret, so signing and encryption never share a key.
        $this->signingKey = hash_hkdf('sha256', $secret, 32, 'token-signing');
        $this->encryptionKey = hash_hkdf('sha256', $secret, 32, 'token-context');
        $this->clock = $clock ?? fn(): int => time();
    }

    /** Called after a successful login. Starts a new token family. */
    public function IssueTokens(int $userId, string $email, string $userAgent): array
    {
        $familyId = bin2hex(random_bytes(16));
        return $this->IssuePair($userId, $email, $userAgent, $familyId);
    }

    /** Exchanges a refresh token for a new pair and retires the old one. */
    public function Refresh(string $refreshToken, string $userAgent): array
    {
        $tokenHash = hash('sha256', $refreshToken);
        $record = $this->store->FindRefreshToken($tokenHash);

        if ($record === null) {
            throw new AuthException('Unknown refresh token');
        }
        if ($this->store->IsFamilyRevoked($record['familyId'])) {
            throw new AuthException('Session has been revoked');
        }
        if ($record['used'] === true) {
            // The same refresh token came back twice: one of the two callers stole it.
            $this->store->RevokeFamily($record['familyId']);
            throw new AuthException('Refresh token reuse detected, session revoked');
        }
        if ($record['expiresAt'] <= $this->Now()) {
            throw new AuthException('Refresh token expired');
        }
        if (!hash_equals($record['clientHash'], $this->Fingerprint($userAgent))) {
            $this->store->RevokeFamily($record['familyId']);
            throw new AuthException('Refresh token used from a different client, session revoked');
        }

        $this->store->MarkRefreshTokenUsed($tokenHash);
        return $this->IssuePair($record['userId'], $record['email'], $userAgent, $record['familyId']);
    }

    /**
     * Returns the verified identity, or throws AuthException.
     * Every check uses constant-time comparison where secrets are involved.
     */
    public function VerifyAccessToken(string $token, string $userAgent): array
    {
        $parts = explode('.', $token);
        if (count($parts) !== 3) {
            throw new AuthException('Malformed token');
        }
        [$encodedHeader, $encodedPayload, $encodedSignature] = $parts;

        $header = json_decode(self::Base64UrlDecode($encodedHeader), true);
        if (!is_array($header) || ($header['alg'] ?? null) !== 'HS256' || ($header['typ'] ?? null) !== 'JWT') {
            throw new AuthException('Unsupported token header');
        }

        $expected = self::Base64UrlEncode(hash_hmac('sha256', "$encodedHeader.$encodedPayload", $this->signingKey, true));
        if (!hash_equals($expected, $encodedSignature)) {
            throw new AuthException('Invalid signature');
        }

        $payload = json_decode(self::Base64UrlDecode($encodedPayload), true);
        if (!is_array($payload) || !isset($payload['sub'], $payload['exp'], $payload['fam'], $payload['ctx'])) {
            throw new AuthException('Missing claims');
        }
        if ($payload['exp'] <= $this->Now()) {
            throw new AuthException('Access token expired');
        }
        if ($this->store->IsFamilyRevoked($payload['fam'])) {
            throw new AuthException('Session has been revoked');
        }

        $context = $this->Decrypt($payload['ctx']);
        if ($context['uid'] !== $payload['sub']) {
            throw new AuthException('Token subject mismatch');
        }
        if (!hash_equals($context['fp'], $this->Fingerprint($userAgent))) {
            throw new AuthException('Token used from a different client');
        }

        return ['userId' => $context['uid'], 'email' => $context['email']];
    }

    /** Logout: kills the refresh token family and every access token issued from it. */
    public function Logout(string $refreshToken): void
    {
        $record = $this->store->FindRefreshToken(hash('sha256', $refreshToken));
        if ($record !== null) {
            $this->store->RevokeFamily($record['familyId']);
        }
    }

    private function IssuePair(int $userId, string $email, string $userAgent, string $familyId): array
    {
        $now = $this->Now();
        $fingerprint = $this->Fingerprint($userAgent);

        $accessToken = $this->Sign([
            'sub' => $userId,
            'iat' => $now,
            'exp' => $now + self::AccessTtl,
            'fam' => $familyId,
            'ctx' => $this->Encrypt(['uid' => $userId, 'email' => $email, 'fp' => $fingerprint]),
        ]);

        $refreshToken = bin2hex(random_bytes(32));
        $this->store->SaveRefreshToken(hash('sha256', $refreshToken), [
            'userId' => $userId,
            'email' => $email,
            'familyId' => $familyId,
            'clientHash' => $fingerprint,
            'expiresAt' => $now + self::RefreshTtl,
            'used' => false,
        ]);

        return [
            'accessToken' => $accessToken,
            'refreshToken' => $refreshToken,
            'expiresIn' => self::AccessTtl,
        ];
    }

    private function Sign(array $payload): string
    {
        $header = self::Base64UrlEncode(json_encode(['alg' => 'HS256', 'typ' => 'JWT']));
        $body = self::Base64UrlEncode(json_encode($payload));
        $signature = self::Base64UrlEncode(hash_hmac('sha256', "$header.$body", $this->signingKey, true));
        return "$header.$body.$signature";
    }

    private function Encrypt(array $data): string
    {
        $iv = random_bytes(12);
        $tag = '';
        $cipherText = openssl_encrypt(json_encode($data), self::Cipher, $this->encryptionKey, OPENSSL_RAW_DATA, $iv, $tag);
        if ($cipherText === false) {
            throw new AuthException('Unable to encrypt token context');
        }
        return self::Base64UrlEncode($iv . $tag . $cipherText);
    }

    private function Decrypt(string $encoded): array
    {
        $raw = self::Base64UrlDecode($encoded);
        if (strlen($raw) < 29) {
            throw new AuthException('Invalid token context');
        }
        $iv = substr($raw, 0, 12);
        $tag = substr($raw, 12, 16);
        $plain = openssl_decrypt(substr($raw, 28), self::Cipher, $this->encryptionKey, OPENSSL_RAW_DATA, $iv, $tag);
        $data = $plain === false ? null : json_decode($plain, true);
        if (!is_array($data) || !isset($data['uid'], $data['email'], $data['fp'])) {
            throw new AuthException('Invalid token context');
        }
        return $data;
    }

    private function Fingerprint(string $userAgent): string
    {
        return hash_hmac('sha256', $userAgent, $this->signingKey);
    }

    private function Now(): int
    {
        return ($this->clock)();
    }

    private static function Base64UrlEncode(string $data): string
    {
        return rtrim(strtr(base64_encode($data), '+/', '-_'), '=');
    }

    private static function Base64UrlDecode(string $data): string
    {
        $decoded = base64_decode(strtr($data, '-_', '+/'), true);
        return $decoded === false ? '' : $decoded;
    }
}

/**
 * Middleware: runs before every protected API. It verifies the token, then
 * checks the user still exists and still has the email baked into the token.
 */
class AuthMiddleware
{
    /** @param Closure(int): ?array $findUser returns ['id' => int, 'email' => string] or null */
    public function __construct(private TokenService $tokens, private Closure $findUser)
    {
    }

    public function Handle(array $request, Closure $next): array
    {
        $header = $request['headers']['Authorization'] ?? '';
        if (!preg_match('/^Bearer\s+(\S+)$/', $header, $matches)) {
            return self::Unauthorized('Missing bearer token');
        }

        try {
            $identity = $this->tokens->VerifyAccessToken($matches[1], $request['headers']['User-Agent'] ?? '');
        } catch (AuthException $e) {
            return self::Unauthorized($e->getMessage());
        }

        $user = ($this->findUser)($identity['userId']);
        if ($user === null || !hash_equals($user['email'], $identity['email'])) {
            return self::Unauthorized('User changed since token was issued');
        }

        $request['user'] = $user;
        return $next($request);
    }

    private static function Unauthorized(string $reason): array
    {
        return ['status' => 401, 'body' => ['error' => $reason]];
    }
}

// ---------------------------------------------------------------------------
// Demo and self-checks: php TokenService.php
// ---------------------------------------------------------------------------
if (PHP_SAPI === 'cli' && isset($argv[0]) && realpath($argv[0]) === __FILE__) {
    $check = function (string $label, bool $passed): void {
        echo ($passed ? '  PASS  ' : '  FAIL  ') . $label . PHP_EOL;
        if (!$passed) {
            exit(1);
        }
    };
    $throws = function (callable $fn, string $contains): bool {
        try {
            $fn();
        } catch (AuthException $e) {
            return str_contains($e->getMessage(), $contains);
        }
        return false;
    };

    $now = 1_700_000_000;
    $clock = function () use (&$now): int {
        return $now;
    };
    $users = [7 => ['id' => 7, 'email' => 'kavi@example.com']];
    $service = new TokenService(str_repeat('s3cr3t-', 6), new InMemoryTokenStore(), $clock);
    $middleware = new AuthMiddleware($service, function (int $id) use (&$users): ?array {
        return $users[$id] ?? null;
    });
    $browser = 'Mozilla/5.0 (Windows NT 10.0) Chrome/131';
    $api = fn(array $request): array => ['status' => 200, 'body' => ['hello' => $request['user']['email']]];

    echo "TokenService" . PHP_EOL;
    $pair = $service->IssueTokens(7, 'kavi@example.com', $browser);
    $call = fn(string $token, string $ua) => $middleware->Handle(
        ['headers' => ['Authorization' => "Bearer $token", 'User-Agent' => $ua]],
        $api
    );

    $check('valid token reaches the API', $call($pair['accessToken'], $browser)['status'] === 200);
    $check('same token from another client is refused', $call($pair['accessToken'], 'curl/8.0')['status'] === 401);

    $tampered = explode('.', $pair['accessToken']);
    $tampered[1] = rtrim(strtr(base64_encode(json_encode(['sub' => 1, 'exp' => $now + 999, 'fam' => 'x', 'ctx' => 'x'])), '+/', '-_'), '=');
    $check('edited payload fails the signature check', $call(implode('.', $tampered), $browser)['status'] === 401);

    $none = rtrim(strtr(base64_encode(json_encode(['alg' => 'none', 'typ' => 'JWT'])), '+/', '-_'), '=');
    $check('"alg: none" header is rejected', $throws(fn() => $service->VerifyAccessToken($none . '.' . $tampered[1] . '.', $browser), 'header'));

    $users[7]['email'] = 'new@example.com';
    $check('token is refused after the email changes', $call($pair['accessToken'], $browser)['status'] === 401);
    $users[7]['email'] = 'kavi@example.com';

    $now += 901;
    $check('access token expires after 15 minutes', $throws(fn() => $service->VerifyAccessToken($pair['accessToken'], $browser), 'expired'));

    $second = $service->Refresh($pair['refreshToken'], $browser);
    $check('refresh gives a new working access token', $call($second['accessToken'], $browser)['status'] === 200);
    $check('refresh token rotates (new value)', $second['refreshToken'] !== $pair['refreshToken']);

    $check('reusing the old refresh token is detected', $throws(fn() => $service->Refresh($pair['refreshToken'], $browser), 'reuse detected'));
    $check('after reuse, the whole family is revoked', $call($second['accessToken'], $browser)['status'] === 401);
    $check('...including the newest refresh token', $throws(fn() => $service->Refresh($second['refreshToken'], $browser), 'revoked'));

    $fresh = $service->IssueTokens(7, 'kavi@example.com', $browser);
    $service->Logout($fresh['refreshToken']);
    $check('logout revokes the live access token too', $call($fresh['accessToken'], $browser)['status'] === 401);

    echo "All checks passed." . PHP_EOL;
}
