'use strict';

function assertSafePricingConfig(env = process.env) {
    if (env.TRUST_CLIENT_PRICES === 'true' && env.NODE_ENV === 'production') {
        throw new Error('TRUST_CLIENT_PRICES запрещён в production: цены должны проверяться по базе данных.');
    }
}

module.exports = { assertSafePricingConfig };
