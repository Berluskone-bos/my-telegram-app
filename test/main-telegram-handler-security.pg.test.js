'use strict';
// Handler-level Telegram security tests for the main bot.
// Requires TEST_DATABASE_URL and dispatches real webhook updates into bot.js handlers.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DB = require('./test-db').testDatabaseUrl();
const skip = DB ? false : 'нет TEST_DATABASE_URL';

test('main Telegram bot: чужой cancel отклонён; Web App owner берётся только из private sender', { skip }, async (t) => {
    process.env.DATABASE_URL = DB;
    const { pool, initDB } = require('../bot/db');
    const db = require('../bot/db-adapter');
    await initDB();

    const suffix = Date.now();
    const productId = (await pool.query(
        "INSERT INTO products(name, price, active, stock) VALUES ($1, 700, true, 100) RETURNING id",
        [`TG-handler-${suffix}`]
    )).rows[0].id;
    const order = await db.createOrder({
        order_number: `AP-TG-cancel-${suffix}`,
        user_id: 777101,
        user_name: 'Клиент',
        name: 'Тест',
        phone: '1',
        address: 'Санкт-Петербург, тестовый адрес',
        zone: 'spb',
        city: 'Санкт-Петербург',
        street: 'Тестовая',
        house: '1',
        items: [],
        subtotal: 100,
        total: 100,
        idempotency_key: `tg_cancel_${suffix}`
    });
    assert.ok(order && order.id);
    assert.equal(await db.updateOrderStatus(order.id, 'CONFIRMED'), true);
    let ratingCourierId = null, ratingOrderId = null, ratingRouteId = null;

    // Ask the OS for an unused ephemeral port; random fixed ranges can collide with other test workers.
    const port = 0;
    const token = '1:telegram-handler-test';
    const secret = 's'.repeat(32);
    const child = spawn(process.execPath, ['-r', path.join(__dirname, 'fake-telegram-preload.js'), path.join(__dirname, '..', 'bot', 'bot.js')], {
        env: {
            ...process.env,
            PORT: String(port),
            DATABASE_URL: DB,
            BOT_TOKEN: token,
            WEB_APP_URL: 'https://x.y',
            WEBHOOK_URL: 'https://x.y',
            WEBHOOK_SECRET: secret,
            ADMIN_CHAT_ID: '4242',
            ADMIN_BOT_TOKEN: '',
            OUTBOX_DISABLED: '1',
            NODE_ENV: 'test'
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    child.stdout.on('data', d => log += d);
    child.stderr.on('data', d => log += d);
    t.after(async () => {
        child.kill();
        await pool.query("DELETE FROM telegram_update_inbox WHERE bot_name = 'main' AND update_id = ANY($1::bigint[])", [[910001, 910002, 910003, 910004, 910005, 910006, 910007, 910008]]);
        if (ratingRouteId) { await pool.query('DELETE FROM route_stops WHERE route_id = $1', [ratingRouteId]); await pool.query('DELETE FROM delivery_routes WHERE id = $1', [ratingRouteId]); }
        if (ratingOrderId) await pool.query('DELETE FROM orders WHERE id = $1', [ratingOrderId]);
        if (ratingCourierId) await pool.query('DELETE FROM couriers WHERE id = $1', [ratingCourierId]);
        await pool.query("DELETE FROM notification_outbox WHERE payload::text LIKE $1", [`%777005%`]);
        await pool.query("DELETE FROM notification_outbox WHERE dedup_key IN (SELECT 'order-admin:' || id FROM orders WHERE user_id = 777005)");
        await pool.query("DELETE FROM widget_messages WHERE kind = 'tracker' AND ref IN (SELECT order_number FROM orders WHERE user_id = 777005)");
        await pool.query('DELETE FROM orders WHERE id = $1 OR user_id IN (777005, 777006, 777007, 777008)', [order.id]);
        await pool.query('DELETE FROM products WHERE id = $1', [productId]);
        await pool.end();
    });

    let base = null;
    for (let i = 0; i < 80; i++) {
        const boundPort = /Веб-сервер: http:\/\/localhost:(\d+)/.exec(log)?.[1];
        if (boundPort) base = `http://127.0.0.1:${boundPort}`;
        try {
            if (base && (await fetch(base + '/health')).status < 500) break;
        } catch { /* сервер ещё запускается */ }
        await new Promise(resolve => setTimeout(resolve, 250));
        if (i === 79) assert.fail('сервер не запустился:\n' + log.slice(-2000));
    }

    async function sendUpdate(update) {
        const response = await fetch(base + '/webhook/main', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret },
            body: JSON.stringify(update)
        });
        assert.equal(response.status, 200);
    }
    async function waitFor(fn, message) {
        for (let i = 0; i < 40; i++) {
            const value = await fn();
            if (value) return value;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.fail(message + '\n' + log.slice(-2000));
    }

    // Поддельный sender не должен отменить заказ даже при валидном callback_data.
    await sendUpdate({
        update_id: 910001,
        callback_query: {
            id: 'foreign-cancel',
            data: `cancel_${order.id}`,
            from: { id: 9999 },
            message: { message_id: 10, chat: { id: 4242, type: 'private' } }
        }
    });
    await new Promise(resolve => setTimeout(resolve, 250));
    const unchanged = (await pool.query('SELECT status FROM orders WHERE id = $1', [order.id])).rows[0];
    assert.equal(unchanged.status, 'CONFIRMED', 'чужой callback не меняет статус заказа');

    // Even the configured admin sender cannot use a cancellation button outside their own private chat.
    await sendUpdate({
        update_id: 910006,
        callback_query: {
            id: 'trusted-sender-group-cancel',
            data: `cancel_${order.id}`,
            from: { id: 4242 },
            message: { message_id: 11, chat: { id: -1004242, type: 'supergroup' } }
        }
    });
    await new Promise(resolve => setTimeout(resolve, 250));
    const unchangedAfterGroup = (await pool.query('SELECT status FROM orders WHERE id = $1', [order.id])).rows[0];
    assert.equal(unchangedAfterGroup.status, 'CONFIRMED',
        'даже доверенный sender не может отменять заказ через callback из group chat');

    // Rating callback must be bound to the Telegram owner of the delivered order,
    // not merely to a syntactically valid courier/stop pair.
    const ratingOwnerId = 880000000000 + (suffix % 1000000000);
    const ratingAttackerId = ratingOwnerId + 1;
    const ratingCourier = await db.createCourier({
        name: 'Тестовый курьер оценки', phone: '+79990000001',
        telegram_id: ratingOwnerId + 2, telegram_user: 'rating-test',
        vehicle_type: 'авто', zones: ['spb'], is_active: true
    });
    ratingCourierId = ratingCourier.id;
    const ratingOrder = await db.createOrder({
        order_number: 'AP-TG-rate-' + suffix, user_id: ratingOwnerId, user_name: 'Владелец оценки',
        name: 'Тестовый товар', phone: '+79990000002', address: 'Тестовый адрес оценки',
        zone: 'spb', city: 'Санкт-Петербург', street: 'Тестовая', house: '2',
        items: [], subtotal: 100, total: 100, idempotency_key: 'tg_rate_' + suffix
    });
    ratingOrderId = ratingOrder.id;
    const mskDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date());
    const ratingRoute = await db.createRoute({
        route_number: 'RT-' + suffix, route_date: mskDate,
        courier_id: ratingCourier.id, status: 'assigned', total_orders: 1,
        stops: [{
            order_id: String(ratingOrder.id), order_number: ratingOrder.order_number,
            address: ratingOrder.address, phone: ratingOrder.phone, client_name: ratingOrder.user_name,
            client_chat_id: ratingOwnerId, amount_to_pay: 0, payment_status: 'paid',
            status: 'pending', comment: ''
        }]
    });
    ratingRouteId = ratingRoute.id;
    const ratingStopId = ratingRoute.stops[0].id;
    await pool.query("UPDATE orders SET status = 'DELIVERED' WHERE id = $1", [ratingOrder.id]);
    await pool.query("UPDATE route_stops SET status = 'delivered' WHERE id = $1", [ratingStopId]);

    await sendUpdate({
        update_id: 910007,
        callback_query: {
            id: 'foreign-rating',
            data: `rate_${ratingCourier.id}_${ratingStopId}_5`,
            from: { id: ratingAttackerId },
            message: { message_id: 30, chat: { id: ratingAttackerId, type: 'private' } }
        }
    });
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal((await pool.query('SELECT client_rating FROM route_stops WHERE id = $1', [ratingStopId])).rows[0].client_rating,
        null, 'чужой Telegram sender не может оценить доставку владельца');
    assert.equal((await pool.query('SELECT rating_count FROM couriers WHERE id = $1', [ratingCourier.id])).rows[0].rating_count,
        0, 'отклонённая чужая оценка не меняет рейтинг курьера');

    await sendUpdate({
        update_id: 910008,
        callback_query: {
            id: 'owner-rating',
            data: `rate_${ratingCourier.id}_${ratingStopId}_5`,
            from: { id: ratingOwnerId },
            message: { message_id: 31, chat: { id: ratingOwnerId, type: 'private' } }
        }
    });
    const savedRating = await waitFor(async () => (await pool.query(
        'SELECT client_rating FROM route_stops WHERE id = $1 AND client_rating = 5', [ratingStopId]
    )).rows[0], 'владелец не смог оценить доставленный заказ');
    assert.equal(Number(savedRating.client_rating), 5);
    assert.equal((await pool.query('SELECT rating_count FROM couriers WHERE id = $1', [ratingCourier.id])).rows[0].rating_count,
        1, 'оценка владельца учитывается ровно один раз');

    const payload = {
        type: 'order',
        userId: 999999,
        userName: 'Поддельное имя',
        chat_id: 999999,
        items: [{ productId, qty: 1 }],
        phone: '+79991112233',
        address: 'Санкт-Петербург, ул. Тестовая, д. 5',
        city: 'Санкт-Петербург',
        street: 'Тестовая',
        house: '5',
        zone: 'spb',
        deliveryType: 'pickup',
        payment: 'cash'
    };
    const before = Number((await pool.query(
        'SELECT COUNT(*)::int AS n FROM orders WHERE user_id IN (777005, 777006, 777007, 777008)'
    )).rows[0].n);

    // Валидный private message: userId и userName из JSON игнорируются.
    await sendUpdate({
        update_id: 910002,
        message: {
            message_id: 20,
            from: { id: 777005, first_name: 'Доверенный', last_name: 'Клиент' },
            chat: { id: 777005, type: 'private' },
            web_app_data: { data: JSON.stringify(payload) }
        }
    });
    const created = await waitFor(async () => (await pool.query(
        "SELECT id, user_id, user_name FROM orders WHERE user_id = 777005 AND order_number NOT LIKE 'AP-TG-cancel-%' ORDER BY id DESC LIMIT 1"
    )).rows[0], 'заказ от доверенного Web App sender не создан');
    assert.equal(String(created.user_id), '777005', 'владелец взят из msg.from.id');
    assert.equal(created.user_name, 'Доверенный Клиент', 'имя взято из Telegram sender, не из JSON payload');

    // Outbox recipients must use the authenticated Telegram identity and server configuration,
    // never userId/chat_id supplied inside the untrusted Web App JSON.
    const clientNotice = (await pool.query(
        `SELECT payload->>'chat_id' AS chat_id FROM notification_outbox WHERE dedup_key = $1`,
        ['order-client:' + created.id]
    )).rows[0];
    assert.ok(clientNotice, 'client order notification is durably queued');
    assert.equal(clientNotice.chat_id, '777005', 'client outbox recipient is the private Telegram sender, not spoofed userId/chat_id');
    const adminNotice = (await pool.query(
        `SELECT payload->>'chat_id' AS chat_id FROM notification_outbox WHERE dedup_key = $1`,
        ['order-admin:' + created.id]
    )).rows[0];
    assert.ok(adminNotice, 'admin order notification is durably queued');
    assert.equal(adminNotice.chat_id, '4242', 'admin recipient comes from server-side ADMIN_CHAT_ID');

    // Нет sender, несовпадающий private chat и group chat не должны создавать заказ.
    await sendUpdate({
        update_id: 910003,
        message: {
            message_id: 21,
            chat: { id: 777006, type: 'private' },
            web_app_data: { data: JSON.stringify(payload) }
        }
    });
    await sendUpdate({
        update_id: 910004,
        message: {
            message_id: 22,
            from: { id: 777007, first_name: 'Mismatch' },
            chat: { id: 777006, type: 'private' },
            web_app_data: { data: JSON.stringify(payload) }
        }
    });
    await sendUpdate({
        update_id: 910005,
        message: {
            message_id: 23,
            from: { id: 777008, first_name: 'Group' },
            chat: { id: -100777008, type: 'group' },
            web_app_data: { data: JSON.stringify(payload) }
        }
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    const after = Number((await pool.query(
        'SELECT COUNT(*)::int AS n FROM orders WHERE user_id IN (777005, 777006, 777007, 777008)'
    )).rows[0].n);
    assert.equal(after, before + 1, 'из четырёх Web App updates создан только один допустимый заказ');
});
