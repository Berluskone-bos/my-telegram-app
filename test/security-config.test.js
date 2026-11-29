'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { assertSafePricingConfig } = require('../bot/security-config');

test('pricing configuration rejects trusting client prices in production', () => {
    assert.throws(
        () => assertSafePricingConfig({ NODE_ENV: 'production', TRUST_CLIENT_PRICES: 'true' }),
        /TRUST_CLIENT_PRICES запрещён в production/
    );
});

test('pricing configuration allows database-authoritative pricing in production', () => {
    assert.doesNotThrow(() => assertSafePricingConfig({ NODE_ENV: 'production', TRUST_CLIENT_PRICES: 'false' }));
    assert.doesNotThrow(() => assertSafePricingConfig({ NODE_ENV: 'production' }));
});

test('pricing configuration permits explicit client-price trust outside production', () => {
    assert.doesNotThrow(() => assertSafePricingConfig({ NODE_ENV: 'test', TRUST_CLIENT_PRICES: 'true' }));
    assert.doesNotThrow(() => assertSafePricingConfig({ NODE_ENV: 'development', TRUST_CLIENT_PRICES: 'true' }));
});

test('main bot exits before startup when production trusts client prices', () => {
    const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'bot', 'bot.js')], {
        encoding: 'utf8',
        timeout: 5000,
        env: {
            ...process.env,
            NODE_ENV: 'production',
            TRUST_CLIENT_PRICES: 'true',
            DATABASE_URL: '',
            BOT_TOKEN: '',
            ADMIN_BOT_TOKEN: ''
        }
    });
    assert.equal(result.status, 1, 'main bot must exit with status 1');
    assert.match(result.stderr, /TRUST_CLIENT_PRICES запрещён в production/);
});
