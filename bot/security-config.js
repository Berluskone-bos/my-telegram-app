'use strict';

function assertSafePricingConfig(env = process.env) {
    if (env.TRUST_CLIENT_PRICES === 'true') {
        throw new Error('TRUST_CLIENT_PRICES больше не поддерживается: удалите эту переменную. Цены всегда проверяются по базе данных.');
    }
}

module.exports = { assertSafePricingConfig };
