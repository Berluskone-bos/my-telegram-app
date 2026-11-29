'use strict';
// Handler-level negative tests for the separate admin Telegram bot.
// Requires TEST_DATABASE_URL; uses a fake Telegram transport and the real callback handler.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const DB = require('./test-db').testDatabaseUrl();
const skip = DB ? false : 'нет TEST_DATABASE_URL';

test('admin bot: spoofed Telegram sender cannot activate courier or cancel order', { skip }, async (t) => {
    Object.assign(process.env, {
        DATABASE_URL: DB,
        WEBHOOK_SECRET: 's'.repeat(32),
        BOT_TOKEN: '1:main-test',
        WEB_APP_URL: 'https://x.y',
        WEBHOOK_URL: 'https://x.y',
        ADMIN_CHAT_ID: '4242',
        ADMIN_USER_IDS: '4242',
        ADMIN_BOT_TOKEN: '2:admin-test',
        OUTBOX_DISABLED: '1',
        ADMIN_POLLING: 'off'
    });
    delete process.env.COURIER_BOT_TOKEN;

    const handlers = {};
    const calls = [];
    class FakeBot {
        on(event, handler) { handlers[event] = handler; }
        onText() {}
        once() {}
        answerCallbackQuery(...args) { calls.push(['answerCallbackQuery', ...args]); return Promise.resolve(true); }
        editMessageReplyMarkup(...args) { calls.push(['editMessageReplyMarkup', ...args]); return Promise.resolve(true); }
        sendMessage(...args) { calls.push(['sendMessage', ...args]); return Promise.resolve({ message_id: 1 }); }
        getMe() { return Promise.resolve({ id: 2, username: 'admin_test' }); }
        setMyCommands() { return Promise.resolve(true); }
    }

    const originalLoad = Module._load;
    Module._load = function (request, ...rest) {
        return request === 'node-telegram-bot-api' ? FakeBot : originalLoad.call(this, request, ...rest);
    };
    t.after(() => { Module._load = originalLoad; });

    const { pool, initDB } = require('../bot/db');
    const db = require('../bot/db-adapter');
    await initDB();

    const suffix = Date.now();
    const order = await db.createOrder({
        order_number: `AP-admin_guard_${suffix}`,
        user_id: 777321,
        user_name: 'Тест',
        name: 'Тест',
        phone: '1',
        address: 'Тестовый адрес',
        zone: 'spb',
        city: 'Санкт-Петербург',
        street: 'Тестовая',
        house: '1',
        items: [],
        subtotal: 100,
        total: 100,
        idempotency_key: `admin_guard_${suffix}`
    });
    assert.ok(order && order.id);
    assert.equal(await db.updateOrderStatus(order.id, 'CONFIRMED'), true);

    let activationCalls = 0;
    let cancelCalls = 0;
    const originalActivate = db.activateCourier;
    const originalUpdate = db.updateOrderStatus;
    db.activateCourier = async (...args) => { activationCalls++; return originalActivate.apply(db, args); };
    db.updateOrderStatus = async (...args) => { cancelCalls++; return originalUpdate.apply(db, args); };
    t.after(async () => {
        db.activateCourier = originalActivate;
        db.updateOrderStatus = originalUpdate;
        await pool.query('DELETE FROM notification_outbox WHERE payload::text LIKE $1', [`%admin_guard_${suffix}%`]);
        await pool.query('DELETE FROM orders WHERE id = $1', [order.id]);
        await pool.end();
    });

    require('../bot/courier-bot');
    assert.equal(typeof handlers.callback_query, 'function', 'admin callback handler registered');

    // A valid-looking activation callback from an untrusted sender must stop before DB.
    await handlers.callback_query({
        id: 'spoof-activate',
        data: 'activate_courier_123_0123456789abcdef0123456789abcdef',
        from: { id: 9999 },
        message: { chat: { id: 4242 }, message_id: 10 }
    });
    assert.equal(activationCalls, 0, 'spoofed sender never reaches activateCourier');

    // A valid-looking cancellation callback from an untrusted sender must not update the order.
    await handlers.callback_query({
        id: 'spoof-cancel',
        data: `cancel_${order.id}`,
        from: { id: 9999 },
        message: { chat: { id: 4242 }, message_id: 11 }
    });
    assert.equal(cancelCalls, 0, 'spoofed sender never reaches updateOrderStatus');

    const stored = (await pool.query('SELECT status FROM orders WHERE id = $1', [order.id])).rows[0];
    assert.equal(stored.status, 'CONFIRMED', 'заказ остался без изменений');
    assert.equal(calls.filter(call => call[0] === 'editMessageReplyMarkup' || call[0] === 'sendMessage').length, 0,
        'посторонний callback не запускает побочные Telegram-действия');
    assert.ok(calls.filter(call => call[0] === 'answerCallbackQuery').length >= 2,
        'оба callback получают отказ');
});
