<?php

/**
 * PaymentService: idempotent payments, signed webhooks and a status state machine
 * ------------------------------------------------------------------------------
 * Problem
 *   Real payment flows break in ways a happy-path demo never shows:
 *     - The user double-clicks "Pay", or the mobile app retries after a timeout,
 *       and the customer is charged twice.
 *     - The gateway sends the same webhook several times, or sends them out
 *       of order ("failed" arriving after "success").
 *     - Anyone can POST to the webhook URL and pretend a payment succeeded,
 *       or change the amount.
 *     - Money stored as float (0.1 + 0.2 != 0.3) gives wrong totals.
 *
 * Solution
 *   1. Adapter pattern: the app talks to PaymentGatewayInterface only, so a
 *      gateway (PhonePe, Razorpay, Stripe...) can be swapped without touching
 *      the checkout code.
 *   2. Idempotency keys: the client sends one key per checkout attempt. The
 *      same key returns the same payment and never charges twice; the same key
 *      with a different amount is rejected as a client bug.
 *   3. Webhooks are verified with HMAC-SHA256 (constant-time compare), their
 *      amount is checked against our record, and each event id is processed
 *      at most once.
 *   4. A state machine (enum) allows only valid moves:
 *      Created -> Pending -> Paid -> Refunded, and Pending -> Failed.
 *      A late or replayed event that would move a Paid order back to Failed is
 *      ignored instead of corrupting the order.
 *   5. Amounts are integers in the smallest unit (paise, fils, cents).
 *
 * Complexity
 *   Every operation is O(1) with hash-map lookups. In a database the same
 *   guarantees come from unique indexes on idempotency_key and event_id, plus
 *   a conditional UPDATE ... WHERE status = :expected for the state change.
 *
 * Run: php PaymentService.php
 */

namespace Lib\Payment;

use DomainException;
use RuntimeException;

enum PaymentStatus: string
{
    case Created = 'created';
    case Pending = 'pending';
    case Paid = 'paid';
    case Failed = 'failed';
    case Refunded = 'refunded';

    /** @return PaymentStatus[] */
    public function AllowedNext(): array
    {
        return match ($this) {
            self::Created => [self::Pending, self::Failed],
            self::Pending => [self::Paid, self::Failed],
            self::Paid => [self::Refunded],
            self::Failed, self::Refunded => [],
        };
    }

    public function CanMoveTo(PaymentStatus $next): bool
    {
        return in_array($next, $this->AllowedNext(), true);
    }
}

class InvalidTransitionException extends DomainException
{
}

class Payment
{
    public PaymentStatus $status = PaymentStatus::Created;
    public ?string $gatewayReference = null;
    public array $history = [];

    public function __construct(
        public readonly string $id,
        public readonly string $orderId,
        public readonly int $amount,
        public readonly string $currency,
        public readonly string $idempotencyKey
    ) {
        $this->history[] = PaymentStatus::Created->value;
    }

    public function TransitionTo(PaymentStatus $next): void
    {
        if (!$this->status->CanMoveTo($next)) {
            throw new InvalidTransitionException(
                "Cannot move payment {$this->id} from {$this->status->value} to {$next->value}"
            );
        }
        $this->status = $next;
        $this->history[] = $next->value;
    }
}

interface PaymentGatewayInterface
{
    public function Name(): string;

    /** Starts the charge at the gateway and returns the gateway's reference id. */
    public function CreateCharge(Payment $payment): string;

    public function VerifyWebhookSignature(string $rawBody, string $signature): bool;
}

/**
 * A stand-in gateway so the sample runs offline. A real adapter would make the
 * HTTP call in CreateCharge and use the gateway's own signature scheme.
 */
class FakeGateway implements PaymentGatewayInterface
{
    public int $chargeCalls = 0;
    private int $sequence = 0;

    public function __construct(private string $webhookSecret)
    {
    }

    public function Name(): string
    {
        return 'fake-gateway';
    }

    public function CreateCharge(Payment $payment): string
    {
        $this->chargeCalls++;
        return 'GW' . str_pad((string) ++$this->sequence, 6, '0', STR_PAD_LEFT);
    }

    public function VerifyWebhookSignature(string $rawBody, string $signature): bool
    {
        return hash_equals(hash_hmac('sha256', $rawBody, $this->webhookSecret), $signature);
    }

    /** Test helper: builds a webhook exactly as the gateway would send it. */
    public function BuildWebhook(string $eventId, string $type, string $reference, int $amount): array
    {
        $body = json_encode(['id' => $eventId, 'type' => $type, 'reference' => $reference, 'amount' => $amount]);
        return [$body, hash_hmac('sha256', $body, $this->webhookSecret)];
    }
}

class PaymentService
{
    private const EventToStatus = [
        'payment.success' => PaymentStatus::Paid,
        'payment.failed' => PaymentStatus::Failed,
        'refund.success' => PaymentStatus::Refunded,
    ];

    /** @var array<string, Payment> keyed by idempotency key */
    private array $byIdempotencyKey = [];
    /** @var array<string, Payment> keyed by gateway reference */
    private array $byReference = [];
    /** @var array<string, true> webhook event ids already handled */
    private array $processedEvents = [];
    private array $log = [];

    public function __construct(private PaymentGatewayInterface $gateway)
    {
    }

    public function Pay(string $orderId, int $amount, string $currency, string $idempotencyKey): Payment
    {
        if ($amount <= 0) {
            throw new DomainException('Amount must be a positive integer in the smallest currency unit');
        }

        $existing = $this->byIdempotencyKey[$idempotencyKey] ?? null;
        if ($existing !== null) {
            if ($existing->orderId !== $orderId || $existing->amount !== $amount || $existing->currency !== $currency) {
                throw new DomainException('Idempotency key was already used for a different request');
            }
            return $existing;   // safe retry: same answer, no second charge
        }

        $payment = new Payment(bin2hex(random_bytes(8)), $orderId, $amount, $currency, $idempotencyKey);
        $this->byIdempotencyKey[$idempotencyKey] = $payment;

        try {
            $payment->gatewayReference = $this->gateway->CreateCharge($payment);
            $this->byReference[$payment->gatewayReference] = $payment;
            $payment->TransitionTo(PaymentStatus::Pending);
        } catch (RuntimeException $e) {
            $payment->TransitionTo(PaymentStatus::Failed);
            $this->log[] = "charge error for {$payment->id}: {$e->getMessage()}";
        }
        return $payment;
    }

    /**
     * @return string 'processed' | 'duplicate' | 'ignored'
     * Throws only when the webhook itself cannot be trusted.
     */
    public function HandleWebhook(string $rawBody, string $signature): string
    {
        if (!$this->gateway->VerifyWebhookSignature($rawBody, $signature)) {
            throw new DomainException('Invalid webhook signature');
        }

        $event = json_decode($rawBody, true);
        if (!is_array($event) || !isset($event['id'], $event['type'], $event['reference'], $event['amount'])) {
            throw new DomainException('Malformed webhook');
        }
        if (isset($this->processedEvents[$event['id']])) {
            return 'duplicate';
        }

        $payment = $this->byReference[$event['reference']] ?? null;
        $nextStatus = self::EventToStatus[$event['type']] ?? null;
        if ($payment === null || $nextStatus === null) {
            $this->processedEvents[$event['id']] = true;
            $this->log[] = "ignored unknown event {$event['id']}";
            return 'ignored';
        }
        if ((int) $event['amount'] !== $payment->amount) {
            throw new DomainException("Amount mismatch for payment {$payment->id}");
        }

        $this->processedEvents[$event['id']] = true;
        try {
            $payment->TransitionTo($nextStatus);
        } catch (InvalidTransitionException $e) {
            // Out-of-order or replayed event. Keep the current state; the gateway
            // must still get HTTP 200, or it will keep retrying forever.
            $this->log[] = $e->getMessage();
            return 'ignored';
        }
        return 'processed';
    }

    public function Log(): array
    {
        return $this->log;
    }
}

// ---------------------------------------------------------------------------
// Demo and self-checks: php PaymentService.php
// ---------------------------------------------------------------------------
if (PHP_SAPI === 'cli' && isset($argv[0]) && realpath($argv[0]) === __FILE__) {
    $check = function (string $label, bool $passed): void {
        echo ($passed ? '  PASS  ' : '  FAIL  ') . $label . PHP_EOL;
        if (!$passed) {
            exit(1);
        }
    };
    $rejects = function (callable $fn): bool {
        try {
            $fn();
        } catch (DomainException) {
            return true;
        }
        return false;
    };

    echo "PaymentService" . PHP_EOL;
    $gateway = new FakeGateway('whsec_demo_secret');
    $service = new PaymentService($gateway);

    $first = $service->Pay('ORD-1001', 249900, 'INR', 'checkout-abc');   // Rs 2,499.00 in paise
    $retry = $service->Pay('ORD-1001', 249900, 'INR', 'checkout-abc');   // double click / network retry
    $check('a retried request returns the same payment', $first === $retry);
    $check('the gateway was charged only once', $gateway->chargeCalls === 1);
    $check('same key with a different amount is rejected', $rejects(fn() => $service->Pay('ORD-1001', 1, 'INR', 'checkout-abc')));
    $check('payment is pending until the gateway confirms', $first->status === PaymentStatus::Pending);

    [$body, $signature] = $gateway->BuildWebhook('evt_1', 'payment.success', $first->gatewayReference, 249900);
    $check('forged webhook signature is rejected', $rejects(fn() => $service->HandleWebhook($body, str_repeat('0', 64))));
    $check('valid success webhook marks the payment paid', $service->HandleWebhook($body, $signature) === 'processed');
    $check('the same webhook delivered again is a no-op', $service->HandleWebhook($body, $signature) === 'duplicate');

    [$lateBody, $lateSig] = $gateway->BuildWebhook('evt_2', 'payment.failed', $first->gatewayReference, 249900);
    $check('a late "failed" event cannot undo a paid order', $service->HandleWebhook($lateBody, $lateSig) === 'ignored'
        && $first->status === PaymentStatus::Paid);

    [$badBody, $badSig] = $gateway->BuildWebhook('evt_3', 'refund.success', $first->gatewayReference, 100);
    $check('a webhook with the wrong amount is refused', $rejects(fn() => $service->HandleWebhook($badBody, $badSig)));

    [$refundBody, $refundSig] = $gateway->BuildWebhook('evt_4', 'refund.success', $first->gatewayReference, 249900);
    $service->HandleWebhook($refundBody, $refundSig);
    $check('refund follows paid', $first->history === ['created', 'pending', 'paid', 'refunded']);

    $check('Failed is a final state', PaymentStatus::Failed->AllowedNext() === []);

    echo "Audit log:" . PHP_EOL . '  ' . implode(PHP_EOL . '  ', $service->Log()) . PHP_EOL;
    echo "All checks passed." . PHP_EOL;
}
