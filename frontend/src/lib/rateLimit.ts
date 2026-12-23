import { NextResponse } from 'next/server';
import { captureException } from './debug';

// ---------------------------------------------------------------------------
// Limiter mode — Issue #229 / #254
// ---------------------------------------------------------------------------

/**
 * Distinct states that callers and health checks can act on:
 *
 *   distributed            – Upstash is configured and reachable; limits are
 *                            shared across all serverless instances.
 *   in-memory-fallback     – Upstash is configured but temporarily unreachable;
 *                            per-instance fallback is active for this invocation.
 *   in-memory-unconfigured – UPSTASH_REDIS_* env vars were never set; the
 *                            deployment is always per-instance (security gap in
 *                            production).
 *   fail-closed            – Upstash is configured but unreachable on mainnet;
 *                            sensitive endpoints reject rather than downgrade.
 */
export type RateLimiterMode =
    | 'distributed'
    | 'in-memory-fallback'
    | 'in-memory-unconfigured'
    | 'fail-closed';

/** Current limiter backend mode for this serverless instance. */
let currentMode: RateLimiterMode = 'in-memory-unconfigured';

/** Timestamp of the most recent distributed-limiter outage, if any. */
let lastOutageAt: number | null = null;

/** Returns the active limiter mode. Safe to call from any server context. */
export function getRateLimiterMode(): RateLimiterMode {
    return currentMode;
}

/**
 * Snapshot of distributed limiter health for admin/health endpoints.
 * `degraded` is true whenever the limiter is not operating in distributed mode.
 */
export function getRateLimiterHealth(): {
    mode: RateLimiterMode;
    degraded: boolean;
    lastOutageAt: number | null;
} {
    return {
        mode: currentMode,
        degraded: currentMode !== 'distributed',
        lastOutageAt,
    };
}

/**
 * Whether the deployment is running on mainnet. On mainnet we must never
 * silently downgrade to per-instance limiting when Redis is unavailable.
 */
export function isMainnetDeployment(): boolean {
    const network = (process.env.NEXT_PUBLIC_STELLAR_NETWORK || process.env.STELLAR_NETWORK || '').toLowerCase();
    return network === 'mainnet' || network === 'public';
}

type RateLimitOptions = {
    windowSeconds: number;
    maxRequests: number;
    prefix?: string;
    /**
     * Bucket the limit on this value instead of the client IP. Use for
     * per-user quotas on authenticated routes, where a single account must not
     * be able to sidestep its quota by rotating source addresses.
     */
    identifier?: string;
    /**
     * Number of quota units to consume for this request (defaults to 1).
     * Used by batch endpoints to charge proportionally to batch size.
     */
    cost?: number;
    /**
     * Mark this limit as sensitive. On mainnet, a Redis outage causes the
     * request to fail closed instead of falling back to per-instance memory.
     */
    sensitive?: boolean;
};

type RateLimitResult = {
    success: boolean;
    remaining: number;
    retryAfter: number;
};

export type RateLimitBucket = { count: number; resetAt: number };

export type RateLimitStore = {
    increment: (key: string, windowSeconds: number, cost?: number) => Promise<{ count: number; resetAt: number }>;
    reset?: () => void;
};

const fixedBuckets = new Map<string, RateLimitBucket>();

const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
let lastCleanup = Date.now();

/**
 * Trusted-proxy configuration (Issue #253).
 *
 * Forwarding headers (`x-forwarded-for`, `x-real-ip`) are attacker-controlled
 * unless the request is known to have traversed a trusted proxy hop. We only
 * honour them when the deployment explicitly opts in via
 * `TRUSTED_PROXY_HOPS` (number of trusted hops, e.g. `1` for a single reverse
 * proxy) or when the platform is known to sanitise the headers itself
 * (`VERCEL=1`, which overwrites `x-forwarded-for` at the edge).
 *
 * Deployment assumption: on any other deployment (bare Node server, Docker,
 * self-hosted behind an unconfigured proxy) the app is reached directly and
 * forwarding headers are ignored, so spoofed values cannot mint fresh buckets.
 */
function getTrustedProxyHops(): number {
    const raw = process.env.TRUSTED_PROXY_HOPS;
    if (raw === undefined || raw.trim() === '') return 0;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < 0) return 0;
    return parsed;
}

function isPlatformVerifiedProxy(): boolean {
    return process.env.VERCEL === '1';
}

/**
 * Resolves the client IP from forwarding headers, walking from the rightmost
 * (closest to the app) entry leftwards by the number of trusted hops. Returns
 * null when no trustworthy forwarded value is available.
 */
function resolveForwardedIp(request: Request, trustedHops: number): string | null {
    const forwardedFor = request.headers.get('x-forwarded-for');
    if (forwardedFor) {
        const parts = forwardedFor
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean);
        if (parts.length > 0) {
            // The rightmost entries are appended by the trusted proxies closest
            // to us; the leftmost entries are client-supplied and spoofable.
            const index = Math.max(0, parts.length - trustedHops);
            const candidate = parts[index];
            if (candidate) return candidate;
        }
    }

    const realIp = request.headers.get('x-real-ip');
    if (realIp?.trim()) {
        return realIp.trim();
    }

    return null;
}

export const getClientIp = (request: Request): string => {
    const trustedHops = getTrustedProxyHops();
    const platformVerified = isPlatformVerifiedProxy();

    if (trustedHops > 0 || platformVerified) {
        const forwarded = resolveForwardedIp(request, Math.max(trustedHops, 1));
        if (forwarded) {
            return forwarded;
        }
    }

    const requestWithIp = request as Request & { ip?: string | null };
    if (requestWithIp.ip?.trim()) {
        return requestWithIp.ip.trim();
    }

    return 'unknown';
};

/**
 * Performs a real round-trip against the active limiter backend and updates
 * the reported mode. Returns the resulting mode. Intended for the admin
 * rate-limit health route so that "distributed" reflects a verified write,
 * not just configuration presence.
 */
export async function probeRateLimiter(): Promise<RateLimiterMode> {
    const probeKey = `health:probe:${Date.now()}`;
    try {
        await activeStore.increment(probeKey, 5);
    } catch (err) {
        captureException(err, { context: 'rateLimit.probe' });
        lastOutageAt = Date.now();
        currentMode = isMainnetDeployment() ? 'fail-closed' : 'in-memory-fallback';
    }
    return currentMode;
}

export const getClientIpUnused = (request: Request): string => {
    const forwardedFor = request.headers.get('x-forwarded-for');
    if (forwardedFor) {
        const [firstIp] = forwardedFor.split(',');
        if (firstIp?.trim()) {
            return firstIp.trim();
        }
    }

    const realIp = request.headers.get('x-real-ip');
    if (realIp?.trim()) {
        return realIp.trim();
    }

    const requestWithIp = request as Request & { ip?: string | null };
    if (requestWithIp.ip?.trim()) {
        return requestWithIp.ip.trim();
    }

    return 'unknown';
};

function cleanupStaleBuckets(now: number, store = fixedBuckets) {
    for (const [key, bucket] of store.entries()) {
        if (bucket.resetAt <= now) {
            store.delete(key);
        }
    }
    lastCleanup = now;
}

export function createInMemoryRateLimitStore(
    store: Map<string, RateLimitBucket> = new Map(),
): RateLimitStore {
    return {
        async increment(key: string, windowSeconds: number, cost = 1) {
            const weight = Math.max(1, Math.floor(cost));
            const now = Date.now();
            if (now - lastCleanup > CLEANUP_INTERVAL_MS) {
                cleanupStaleBuckets(now, store);
            }

            const existing = store.get(key);
            if (!existing || existing.resetAt <= now) {
                const bucket = { count: weight, resetAt: now + windowSeconds * 1000 };
                store.set(key, bucket);
                return bucket;
            }

            existing.count += weight;
            store.set(key, existing);
            return existing;
        },
        reset() {
            store.clear();
            lastCleanup = Date.now();
        },
    };
}

export function createUpstashRateLimitStore(): RateLimitStore | null {
    const url = process.env.UPSTASH_REDIS_REST_URL?.replace(/\/$/, '');
    const token = process.env.UPSTASH_REDIS_REST_TOKEN;
    if (!url || !token) return null;

    // Capture at store-creation time so a later env mutation cannot change which
    // endpoint is in use for this store instance.
    const restUrl = url;
    const restToken = token;

    // Fallback in-memory store used transparently when Redis is temporarily
    // unreachable so individual requests are never outright dropped due to an
    // infrastructure hiccup. On mainnet this fallback is NOT used for
    // sensitive limits — those fail closed instead (see increment below).
    const fallback = createInMemoryRateLimitStore();

    return {
        async increment(key: string, windowSeconds: number, cost = 1) {
            const weight = Math.max(1, Math.floor(cost));
            try {
                const response = await fetch(`${restUrl}/pipeline`, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${restToken}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify([
                        weight === 1 ? ['INCR', key] : ['INCRBY', key, weight],
                        ['EXPIRE', key, windowSeconds, 'NX'],
                        ['TTL', key],
                    ]),
                });

                if (!response.ok) {
                    throw new Error(`Upstash responded ${response.status}`);
                }

                const [countResult, , ttlResult] = await response.json() as Array<{ result?: unknown }>;
                const count = Number(countResult?.result ?? weight);
                const ttl = Number(ttlResult?.result ?? windowSeconds);

                // Upstash is reachable — mark limiter as distributed.
                currentMode = 'distributed';

                return {
                    count,
                    resetAt: Date.now() + Math.max(1, ttl) * 1000,
                };
            } catch (err) {
                // Degrade gracefully: log and fall back to per-instance memory store.
                // This means limits may not be globally enforced during an outage, but
                // legitimate traffic is never blocked by a Redis error.
                // Mark as fallback so health checks and admin console can surface this.
                lastOutageAt = Date.now();
                currentMode = isMainnetDeployment() ? 'fail-closed' : 'in-memory-fallback';
                captureException(err, { context: 'rateLimit.increment', fallback: 'in-memory' });
                return fallback.increment(key, windowSeconds, weight);
            }
        },
        // Flush all rate-limit keys in the configured Upstash database.
        // Uses SCAN + DEL to avoid blocking the server with a FLUSHDB.
        // Intended for test harnesses and ops tooli

/* … truncated 8138 chars — edit only what you need near the top … */
