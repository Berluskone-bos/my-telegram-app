'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const DB = require('./test-db').testDatabaseUrl();

test('PartsAPI protection: PostgreSQL limiter is shared and daily budget is atomic', {
    skip: DB ? false : 'нет TEST_DATABASE_URL'
}, async t => {
    process.env.DATABASE_URL = DB;
    const { pool, initDB } = require('../bot/db');
    await initDB();
    const { createPostgresRateLimit, createApiRateLimit, hashClientIp, reserveDailyRequest } = require('../bot/partsapi-protection');
    const secret = 'partsapi-protection-test-secret';
    const suffix = Date.now().toString(36);
    const scope = ('test-oil-' + suffix).slice(0, 64);
    const ip = '198.51.100.' + (parseInt(suffix.slice(-2), 36) % 200 + 1);
    const ipHash = hashClientIp(ip, secret);
    const method = ('test_' + suffix).slice(0, 50);
    const globalScope = ('test-api-global-' + suffix).slice(0, 64);
    const catalogScope = 'api-' + crypto.createHash('sha256').update('GET::/api/catalog').digest('hex').slice(0, 48);
    const profileScope = 'api-' + crypto.createHash('sha256').update('GET::/api/profile').digest('hex').slice(0, 48);
    const orderScope = 'api-' + crypto.createHash('sha256').update('PUT::/api/orders/:id/status').digest('hex').slice(0, 48);

    t.after(async () => {
        await pool.query('DELETE FROM api_rate_limits WHERE (scope = $1 OR scope = $2 OR scope = $3 OR scope = $4 OR scope = $5) AND ip_hash = $6', [scope, globalScope, catalogScope, profileScope, orderScope, ipHash]);
        await pool.query('DELETE FROM partsapi_daily_usage WHERE method = $1', [method]);
        await pool.query('DELETE FROM api_request_log WHERE method = $1', [method]);
        await pool.end();
    });

    const firstReplica = createPostgresRateLimit(pool, 3, 60_000, secret, scope);
    const secondReplica = createPostgresRateLimit(pool, 3, 60_000, secret, scope);
    async function hit(limiter, request = {}) {
        let nextCalled = false;
        let statusCode = 200;
        const headers = {};
        const response = {
            set(name, value) { headers[name] = value; return this; },
            status(value) { statusCode = value; return this; },
            json(body) { this.body = body; return this; }
        };
        await limiter({ ip, ...request }, response, () => { nextCalled = true; });
        return { nextCalled, statusCode, headers, body: response.body };
    }

    const requests = await Promise.all([
        hit(firstReplica), hit(secondReplica), hit(firstReplica), hit(secondReplica),
        hit(firstReplica), hit(secondReplica), hit(firstReplica), hit(secondReplica)
    ]);
    assert.equal(requests.filter(r => r.nextCalled).length, 3, 'all replicas share one 3-request window');
    assert.equal(requests.filter(r => r.statusCode === 429).length, 5);
    assert.ok(requests.filter(r => r.statusCode === 429).every(r => Number(r.headers['Retry-After']) >= 1));
    const stored = await pool.query('SELECT ip_hash FROM api_rate_limits WHERE scope = $1', [scope]);
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0].ip_hash, ipHash);
    assert.equal(stored.rows[0].ip_hash.includes(ip), false, 'raw IP is not stored');

    // The API factory gives independent route-pattern buckets, shared by separate app instances.
    const apiFactoryA = createApiRateLimit(pool, secret);
    const apiFactoryB = createApiRateLimit(pool, secret);
    const catalogA = apiFactoryA(2, 60_000);
    const catalogB = apiFactoryB(2, 60_000);
    const profileA = apiFactoryA(2, 60_000);
    const routeHit = (limiter, routePath) => hit(limiter, {
        method: 'GET', baseUrl: '', route: { path: routePath }, path: routePath
    });
    const catalogRequests = await Promise.all([
        routeHit(catalogA, '/api/catalog'),
        routeHit(catalogB, '/api/catalog'),
        routeHit(catalogA, '/api/catalog'),
        routeHit(catalogB, '/api/catalog')
    ]);
    assert.equal(catalogRequests.filter(r => r.nextCalled).length, 2,
        'same route pattern shares its threshold across API instances');
    assert.equal(catalogRequests.filter(r => r.statusCode === 429).length, 2);
    assert.equal((await routeHit(profileA, '/api/profile')).nextCalled, true,
        'different route patterns keep independent policy buckets');

    const orderA = apiFactoryA(1, 60_000);
    const orderB = apiFactoryB(1, 60_000);
    const orderFirst = await hit(orderA, {
        method: 'PUT', baseUrl: '', route: { path: '/api/orders/:id/status' }, path: '/api/orders/1001/status'
    });
    const orderSecond = await hit(orderB, {
        method: 'PUT', baseUrl: '', route: { path: '/api/orders/:id/status' }, path: '/api/orders/2002/status'
    });
    assert.equal(orderFirst.nextCalled, true);
    assert.equal(orderSecond.statusCode, 429,
        'concrete resource IDs do not create a fresh rate-limit bucket');

    // A broad global API ceiling is also shared across instances and covers routes without local limits.
    const globalA = createPostgresRateLimit(pool, 3, 60_000, secret, globalScope);
    const globalB = createPostgresRateLimit(pool, 3, 60_000, secret, globalScope);
    const globalRequests = await Promise.all([
        hit(globalA), hit(globalB), hit(globalA), hit(globalB), hit(globalA)
    ]);
    assert.equal(globalRequests.filter(r => r.nextCalled).length, 3);
    assert.equal(globalRequests.filter(r => r.statusCode === 429).length, 2);

    // Migration backfills today's prior logical calls before enforcing the new attempt counter.
    await pool.query('INSERT INTO api_request_log (method, ok) VALUES ($1, true), ($1, true)', [method]);
    await initDB();
    const reservations = await Promise.all(
        Array.from({ length: 20 }, () => reserveDailyRequest(pool, method, 5))
    );
    assert.equal(reservations.filter(Boolean).length, 3, 'two prior calls plus reservations cannot exceed daily cap');
    const usage = await pool.query(
        'SELECT request_count FROM partsapi_daily_usage WHERE method = $1 AND usage_date = CURRENT_DATE',
        [method]
    );
    assert.equal(Number(usage.rows[0].request_count), 5);

    // A prior-day counter does not consume today's allowance.
    await pool.query(
        'UPDATE partsapi_daily_usage SET usage_date = CURRENT_DATE - 1 WHERE method = $1 AND usage_date = CURRENT_DATE',
        [method]
    );
    assert.equal(await reserveDailyRequest(pool, method, 5), true);
    const today = await pool.query(
        'SELECT request_count FROM partsapi_daily_usage WHERE method = $1 AND usage_date = CURRENT_DATE',
        [method]
    );
    assert.equal(Number(today.rows[0].request_count), 1);

});

test('PartsAPI cache hit does not reserve a paid daily request', async () => {
    const { cachedApi } = require('../bot/partsapi-cache');
    const calls = [];
    const pool = {
        async query(sql) {
            calls.push(sql);
            return { rows: [{ response: { cached: true } }], rowCount: 1 };
        }
    };
    const result = await cachedApi(pool, 'toModels', { brandId: 7 });
    assert.deepEqual(result, { data: { cached: true }, fromCache: true });
    assert.equal(calls.length, 1, 'only the cache SELECT runs; no budget reservation is made');
});

test('PostgreSQL API limiter fails closed with retry hint when database is unavailable', async () => {
    const { createPostgresRateLimit } = require('../bot/partsapi-protection');
    const limiter = createPostgresRateLimit({
        async query() { throw new Error('ECONNREFUSED'); }
    }, 10, 60_000, 'rate-limit-test-secret', 'api-unavailable-test');
    let nextCalled = false;
    let statusCode = 200;
    let body;
    const response = {
        set() { return this; },
        status(value) { statusCode = value; return this; },
        json(value) { body = value; return this; }
    };
    await limiter({ ip: '198.51.100.10' }, response, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(statusCode, 503);
    assert.equal(body.retry, true);
});
