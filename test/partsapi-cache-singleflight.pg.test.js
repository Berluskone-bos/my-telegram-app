'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const DB = require('./test-db').testDatabaseUrl();

test('PartsAPI cache misses are single-flight across independent app instances', {
    skip: DB ? false : 'нет TEST_DATABASE_URL'
}, async t => {
    const previous = {
        databaseUrl: process.env.DATABASE_URL,
        apiKey: process.env.PARTSAPI_KEY_TOMODELS,
        fetch: global.fetch
    };
    process.env.DATABASE_URL = DB;
    process.env.PARTSAPI_KEY_TOMODELS = 'partsapi-singleflight-test-key';

    const { pool: setupPool, initDB } = require('../bot/db');
    await initDB();
    const poolA = new Pool({ connectionString: DB });
    const poolB = new Pool({ connectionString: DB });
    const modulePath = require.resolve('../bot/partsapi-cache');
    delete require.cache[modulePath];
    const cacheA = require('../bot/partsapi-cache');
    delete require.cache[modulePath];
    const cacheB = require('../bot/partsapi-cache');

    const suffix = Date.now().toString(36);
    const successParams = { brandId: 'sf-' + suffix };
    const failureParams = { brandId: 'sf-fail-' + suffix };
    const expiredParams = { brandId: 'sf-expired-' + suffix };
    const keyFor = params => cacheA.buildCacheKey('toModels', Object.entries(params).map(([k, v]) => [k, String(v)]));
    const successKey = keyFor(successParams);
    const failureKey = keyFor(failureParams);
    const expiredKey = keyFor(expiredParams);

    t.after(async () => {
        for (const key of [successKey, failureKey, expiredKey]) {
            await setupPool.query('DELETE FROM api_cache WHERE cache_key = $1', [key]);
            await setupPool.query('DELETE FROM partsapi_cache_locks WHERE cache_key = $1', [key]);
        }
        await setupPool.query("DELETE FROM partsapi_daily_usage WHERE method = 'toModels' AND usage_date = CURRENT_DATE");
        await setupPool.query("DELETE FROM api_request_log WHERE method = 'toModels'");
        await poolA.end();
        await poolB.end();
        await setupPool.end();
        if (previous.databaseUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = previous.databaseUrl;
        if (previous.apiKey === undefined) delete process.env.PARTSAPI_KEY_TOMODELS;
        else process.env.PARTSAPI_KEY_TOMODELS = previous.apiKey;
        if (previous.fetch === undefined) delete global.fetch;
        else global.fetch = previous.fetch;
    });

    let calls = 0;
    let announceFetch;
    const fetchStarted = new Promise(resolve => { announceFetch = resolve; });
    global.fetch = async () => {
        calls++;
        announceFetch();
        await new Promise(resolve => setTimeout(resolve, 350));
        return { ok: true, status: 200, json: async () => [{ id: 'model-1', name: 'Model' }] };
    };

    const first = cacheA.cachedApi(poolA, 'toModels', successParams);
    await fetchStarted; // the first process owns the database lease and is inside the provider call
    const second = cacheB.cachedApi(poolB, 'toModels', successParams);
    const [firstResult, secondResult] = await Promise.all([first, second]);

    assert.equal(calls, 1, 'two independent processes issue only one provider request');
    assert.deepEqual(firstResult.data, secondResult.data);
    assert.deepEqual([firstResult.fromCache, secondResult.fromCache].sort(), [false, true]);
    assert.equal((await poolA.query('SELECT 1 FROM partsapi_cache_locks WHERE cache_key = $1', [successKey])).rowCount, 0,
        'successful owner releases its lease after writing the cache');

    // A failed leader releases its lease; already-waiting callers return retryable
    // errors instead of immediately starting another sequence of paid retries.
    calls = 0;
    let announceFailureFetch;
    const failureStarted = new Promise(resolve => { announceFailureFetch = resolve; });
    global.fetch = async () => {
        calls++;
        announceFailureFetch();
        await new Promise(resolve => setTimeout(resolve, 40));
        throw new Error('simulated upstream outage');
    };
    const leader = cacheA.cachedApi(poolA, 'toModels', failureParams);
    await failureStarted;
    const waiter = cacheB.cachedApi(poolB, 'toModels', failureParams);
    const failed = await Promise.allSettled([leader, waiter]);
    assert.equal(calls, 3, 'only the lease owner performs its three bounded attempts');
    assert.equal(failed.filter(x => x.status === 'rejected').length, 2);
    assert.equal(failed.find(x => x.status === 'rejected' && x.reason.user)?.reason.status, 503,
        'waiter gets a retryable service response after leader failure');
    assert.equal((await poolA.query('SELECT 1 FROM api_cache WHERE cache_key = $1', [failureKey])).rowCount, 0,
        'provider errors are not cached');

    // A lease left by a crashed process can be taken over after its expiry.
    const expiredOwner = crypto.randomUUID();
    await poolA.query(
        'INSERT INTO partsapi_cache_locks (cache_key, owner_id, locked_until) VALUES ($1, $2, NOW() - INTERVAL \'1 second\')',
        [expiredKey, expiredOwner]
    );
    calls = 0;
    global.fetch = async () => {
        calls++;
        return { ok: true, status: 200, json: async () => [{ id: 'recovered', name: 'Recovered' }] };
    };
    const recovered = await cacheB.cachedApi(poolB, 'toModels', expiredParams);
    assert.equal(calls, 1);
    assert.equal(recovered.fromCache, false);
    assert.equal((await poolB.query('SELECT 1 FROM partsapi_cache_locks WHERE cache_key = $1', [expiredKey])).rowCount, 0);
});
