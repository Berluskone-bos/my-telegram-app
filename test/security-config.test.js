'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { assertSafePricingConfig } = require('../bot/security-config');

test('client-price trust is rejected in every environment', () => {
    for (const NODE_ENV of ['production', 'test', 'development', undefined]) {
        assert.throws(
            () => assertSafePricingConfig({ NODE_ENV, TRUST_CLIENT_PRICES: 'true' }),
            /TRUST_CLIENT_PRICES больше не поддерживается/
        );
    }
});

test('database-authoritative pricing is allowed when legacy flag is absent or false', () => {
    assert.doesNotThrow(() => assertSafePricingConfig({ NODE_ENV: 'production' }));
    assert.doesNotThrow(() => assertSafePricingConfig({ NODE_ENV: 'production', TRUST_CLIENT_PRICES: 'false' }));
    assert.doesNotThrow(() => assertSafePricingConfig({ NODE_ENV: 'test' }));
});

test('main bot exits before startup when legacy client-price trust flag is enabled', () => {
    const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'bot', 'bot.js')], {
        encoding: 'utf8',
        timeout: 5000,
        env: {
            ...process.env,
            NODE_ENV: 'test',
            TRUST_CLIENT_PRICES: 'true',
            DATABASE_URL: '',
            BOT_TOKEN: '',
            ADMIN_BOT_TOKEN: ''
        }
    });
    assert.equal(result.status, 1, 'main bot must exit with status 1');
    assert.match(result.stderr, /TRUST_CLIENT_PRICES больше не поддерживается/);
});
