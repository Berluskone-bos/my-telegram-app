'use strict';

const crypto = require('crypto');
let rateLimitCleanupTick = 0;
let dailyUsageCleanupTick = 0;

function hashClientIp(ip, secret) {
    if (!secret) throw new Error('Rate-limit HMAC secret is not configured');
    return crypto.createHmac('sha256', secret).update(String(ip || 'unknown')).digest('hex');
}

// PostgreSQL fixed-window limiter. The upsert is atomic across processes and Railway replicas.
// The raw client IP is never persisted; only an HMAC digest is stored.
function createPostgresRateLimit(pool, max, windowMs, secret = process.env.BOT_TOKEN, scope = 'oil-public') {
    if (!Number.isSafeInteger(max) || max < 1) throw new TypeError('max must be a positive integer');
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) throw new TypeError('windowMs must be a positive integer');
    if (!secret) throw new Error('Rate-limit HMAC secret is not configured');

    return async function postgresRateLimit(req, res, next) {
        const ip = req.ip || req.socket?.remoteAddress || 'unknown';
        const ipHash = hashClientIp(ip, secret);
        const resolvedScope = typeof scope === 'function' ? scope(req) : scope;
        if (typeof resolvedScope !== 'string' || !resolvedScope || resolvedScope.length > 64) {
            return res.status(503).json({ success: false, error: 'Service temporarily unavailable', retry: true });
        }
        try {
            const result = await pool.query(
                `INSERT INTO api_rate_limits (scope, ip_hash, window_started_at, request_count, updated_at)
                 VALUES ($1, $2, NOW(), 1, NOW())
                 ON CONFLICT (scope, ip_hash) DO UPDATE SET
                   window_started_at = CASE
                     WHEN api_rate_limits.window_started_at + ($4 * INTERVAL '1 millisecond') <= NOW() THEN NOW()
                     ELSE api_rate_limits.window_started_at
                   END,
                   request_count = CASE
                     WHEN api_rate_limits.window_started_at + ($4 * INTERVAL '1 millisecond') <= NOW() THEN 1
                     ELSE LEAST(api_rate_limits.request_count + 1, $3 + 1)
                   END,
                   updated_at = NOW()
                 RETURNING request_count,
                   GREATEST(1, CEIL(EXTRACT(EPOCH FROM
                     (window_started_at + ($4 * INTERVAL '1 millisecond') - NOW()))))::int AS retry_after`,
                [resolvedScope, ipHash, max, windowMs]
            );

            if (++rateLimitCleanupTick % 250 === 0) {
                pool.query("DELETE FROM api_rate_limits WHERE updated_at < NOW() - INTERVAL '1 day'").catch(() => {});
            }
            if (Number(result.rows[0].request_count) > max) {
                res.set('Retry-After', String(result.rows[0].retry_after));
                return res.status(429).json({ success: false, error: 'Too many requests' });
            }
            return next();
        } catch (error) {
            // Fail closed: if the shared limiter is unavailable, do not bypass the protection.
            console.error('[SECURITY] PostgreSQL rate limiter unavailable:', String(error.message).slice(0, 180));
            return res.status(503).json({ success: false, error: 'Service temporarily unavailable', retry: true });
        }
    };
}


/**
 * Build per-route PostgreSQL rate limiters for the existing API policy declarations.
 * The route pattern, not a concrete URL (which may contain customer/order IDs), forms the scope.
 * Different endpoints keep independent thresholds while sharing counters across app replicas.
 */
function createApiRateLimit(pool, secret = process.env.BOT_TOKEN) {
    if (!secret) throw new Error('API rate-limit HMAC secret is not configured');
    return function apiRateLimit(max, windowMs) {
        return createPostgresRateLimit(pool, max, windowMs, secret, req => {
            const routePattern = req.route && req.route.path;
            const routeIdentity = [
                String(req.method || 'GET').toUpperCase(),
                String(req.baseUrl || ''),
                String(routePattern || 'unmatched-route')
            ].join(':');
            const digest = crypto.createHash('sha256').update(routeIdentity).digest('hex').slice(0, 48);
            return 'api-' + digest;
        });
    };
}


async function reserveDailyRequest(pool, method, dailyLimit) {
    if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 1) {
        throw new TypeError('dailyLimit must be a positive integer');
    }
    const result = await pool.query(
        `INSERT INTO partsapi_daily_usage (method, usage_date, request_count)
         VALUES ($1, CURRENT_DATE, 1)
         ON CONFLICT (method, usage_date) DO UPDATE
           SET request_count = partsapi_daily_usage.request_count + 1
           WHERE partsapi_daily_usage.request_count < $2
         RETURNING request_count`,
        [method, dailyLimit]
    );
    if (++dailyUsageCleanupTick % 500 === 0) {
        pool.query("DELETE FROM partsapi_daily_usage WHERE usage_date < CURRENT_DATE - 90").catch(() => {});
    }
    return result.rowCount === 1;
}

module.exports = { createPostgresRateLimit, createApiRateLimit, hashClientIp, reserveDailyRequest };
