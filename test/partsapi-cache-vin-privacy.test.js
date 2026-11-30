'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.VIN_CACHE_HMAC_KEY = 'test-only-vin-cache-secret';
const { buildCacheKey } = require('../bot/partsapi-cache');

test('VINdecode cache key does not contain the raw VIN', () => {
    const vin = 'WVWZZZ1JZXW000001';
    const key = buildCacheKey('VINdecode', [['vin', vin], ['lang', 'ru']]);
    assert.equal(key.includes(vin), false);
    assert.match(key, /^VINdecode\|lang=ru&vin=hmac:[a-f0-9]{64}$/);
});

test('VIN cache key is deterministic and separates different VINs', () => {
    const first = buildCacheKey('VINdecode', [['vin', 'WVWZZZ1JZXW000001'], ['lang', 'ru']]);
    const same = buildCacheKey('VINdecode', [['lang', 'ru'], ['vin', 'WVWZZZ1JZXW000001']]);
    const other = buildCacheKey('VINdecode', [['vin', 'WVWZZZ1JZXW000002'], ['lang', 'ru']]);
    assert.equal(first, same);
    assert.notEqual(first, other);
});

test('non-VIN PartsAPI cache keys retain their existing format', () => {
    assert.equal(buildCacheKey('toModels', [['brandId', 42]]), 'toModels|brandId=42');
});
