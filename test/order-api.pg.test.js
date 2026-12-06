'use strict';
// Нужна база: TEST_DATABASE_URL. Запускает настоящий сервер bot.js (Telegram подменён заглушкой) и оформляет заказ через API.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DB = require('./test-db').testDatabaseUrl();
const skip = DB ? false : 'нет TEST_DATABASE_URL';

function signedInitData(botToken, user) {
    const f = { auth_date: String(Math.floor(Date.now() / 1000)), query_id: 'AAH', user: JSON.stringify(user) };
    const check = Object.keys(f).sort().map(k => `${k}=${f[k]}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    f.hash = crypto.createHmac('sha256', secret).update(check).digest('hex');
    return new URLSearchParams(f).toString();
}

test('заказ через API: сообщения клиенту и админу попадают в очередь, кнопка отмены несёт внутренний номер', { skip }, async (t) => {
    process.env.DATABASE_URL = DB;
    const { pool, initDB } = require('../bot/db');
    await initDB();
    await pool.query('DELETE FROM notification_outbox');
    const pid = (await pool.query("INSERT INTO products(name, price, active, stock) VALUES ('API-oil', 700, true, 100) RETURNING id")).rows[0].id;
    const port = 3900 + Math.floor(Math.random() * 90);
    const token = '1:apitest';
    const child = spawn(process.execPath, ['-r', path.join(__dirname, 'fake-telegram-preload.js'), path.join(__dirname, '..', 'bot', 'bot.js')], {
        env: { ...process.env, PORT: String(port), DATABASE_URL: DB, BOT_TOKEN: token, WEB_APP_URL: 'https://x.y', WEBHOOK_URL: 'https://x.y',
               WEBHOOK_SECRET: 's'.repeat(32), ADMIN_CHAT_ID: '4242', OUTBOX_DISABLED: '1', NODE_ENV: 'test' },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
    t.after(async () => {
        child.kill();
        await pool.query('DELETE FROM notification_outbox');
        await pool.query("DELETE FROM orders WHERE user_id IN (777005, 777006)");
        await pool.query("DELETE FROM customer_profiles WHERE user_id IN (777005, 777006)");
        await pool.query('DELETE FROM products WHERE id = $1', [pid]);
        await pool.end();
    });
    for (let i = 0; i < 80; i++) {
        try { if ((await fetch(`http://127.0.0.1:${port}/health`)).status < 500) break; } catch { /* ещё не запустился */ }
        await new Promise(r => setTimeout(r, 250));
        if (i === 79) assert.fail('сервер не запустился:\n' + log.slice(-1500));
    }

    const endpoint = `http://127.0.0.1:${port}/api/order`;
    const signedUser = signedInitData(token, { id: 777005, first_name: 'Тест' });
    await pool.query(
        "INSERT INTO customer_profiles (user_id, name, phone) VALUES ('777006', 'Чужой профиль', '+79990006666') ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone"
    );
    const profileGet = await fetch(`http://127.0.0.1:${port}/api/profile?userId=777006`, {
        headers: { 'X-Telegram-Init-Data': signedUser }
    });
    assert.equal(profileGet.status, 200);
    assert.equal(profileGet.headers.get('cache-control'), 'no-store', 'профиль с телефоном не должен кэшироваться');
    assert.equal((await profileGet.json()).profile.phone, '', 'query userId не меняет владельца профиля на чужой ID');
    const profilePut = await fetch(`http://127.0.0.1:${port}/api/profile`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signedUser },
        body: JSON.stringify({ userId: 777006, name: 'Поддельное имя', phone: '+79991112233' })
    });
    assert.equal(profilePut.status, 200);
    assert.equal(profilePut.headers.get('cache-control'), 'no-store', 'ответ сохранения профиля не должен кэшироваться');
    const savedProfile = await profilePut.json();
    assert.equal(savedProfile.profile.name, 'Тест', 'имя профиля берётся из подписанного Telegram sender, не из body');
    assert.equal(savedProfile.profile.phone, '+79991112233');
    const foreignProfile = (await pool.query(
        'SELECT name, phone FROM customer_profiles WHERE user_id = $1', ['777006']
    )).rows[0];
    assert.deepEqual(foreignProfile, { name: 'Чужой профиль', phone: '+79990006666' },
        'поддельный userId в query/body не позволяет читать или изменять чужой профиль');

    const missingAuth = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ productId: pid, qty: 1 }], phone: '+79991112233', address: 'Санкт-Петербург, ул. Тестовая, д. 5' })
    });
    assert.equal(missingAuth.status, 401, 'заказ без Telegram initData отклоняется');

    const invalidAuth = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': 'user=%7B%22id%22%3A777005%7D&auth_date=1&hash=invalid' },
        body: JSON.stringify({ items: [{ productId: pid, qty: 1 }], phone: '+79991112233', address: 'Санкт-Петербург, ул. Тестовая, д. 5' })
    });
    assert.equal(invalidAuth.status, 401, 'заказ с неподписанными данными отклоняется');

    const bulkDelete = await fetch(`http://127.0.0.1:${port}/api/orders`, { method: 'DELETE' });
    assert.equal(bulkDelete.status, 404, 'массовое удаление заказов через публичный API отключено');

    const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signedInitData(token, { id: 777005, first_name: 'Тест' }), 'Idempotency-Key': 'shared-cross-user-test-key' },
        body: JSON.stringify({ userId: 777006, userName: 'Поддельное имя', items: [{ productId: pid, qty: 2 }], phone: '+79991112233', address: 'Санкт-Петербург, ул. Тестовая, д. 5, корп. 2, эт. 3', city: 'Санкт-Петербург', street: 'Тестовая',
            house: '5', building: '2', structure: '4', floor: '3', zone: 'spb', deliveryType: 'delivery', payment: 'cash' })
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body) + '\n' + log.slice(-800));
    assert.match(body.orderId, /^AP-\d{12,14}$/);

    const order = (await pool.query('SELECT id, user_id, user_name, building, floor FROM orders WHERE order_number = $1', [body.orderId])).rows[0];
    assert.equal(String(order.user_id), '777005', 'владелец заказа берётся из подписанного Telegram initData, а не из userId в теле запроса');
    assert.equal(order.user_name, 'Тест', 'имя заказа берётся из подписанного профиля Telegram, а не из тела запроса');
    assert.equal(order.building, '2'); assert.equal(order.floor, '3');
    const rows = (await pool.query('SELECT bot, status, payload FROM notification_outbox ORDER BY id')).rows;
    // клиенту: текст о заказе и сразу за ним карточка-трекер (виджет); админу: текст с кнопкой отмены
    assert.deepEqual(rows.map(r => r.bot), ['client', 'client', 'admin']);
    assert.ok(rows.every(r => r.status === 'pending'));
    assert.equal(rows[0].payload.chat_id, '777005');
    assert.match(rows[0].payload.text, new RegExp(body.orderId));
    assert.equal(rows[1].payload.chat_id, '777005');
    assert.ok(rows[1].payload.html && rows[1].payload.allow_queries === true, 'карточка-трекер');
    assert.equal(rows[2].payload.chat_id, '4242');
    assert.match(rows[2].payload.text, /корп\. 2/); assert.match(rows[2].payload.text, /стр\. 4/); assert.match(rows[2].payload.text, /этаж 3/);
    assert.equal(rows[2].payload.reply_markup.inline_keyboard[0][0].callback_data, `cancel_${order.id}`);
    const tr = (await pool.query(`SELECT active, state FROM widget_messages WHERE kind = 'tracker' AND ref = $1`, [body.orderId])).rows[0];
    assert.ok(tr && tr.active, 'запись о карточке создана вместе с заказом');

    // Одинаковый Idempotency-Key принадлежит пространству конкретного Telegram-пользователя.
    // Пользователь B не должен получить order_number/total пользователя A.
    const foreignKeyReuse = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signedInitData(token, { id: 777006, first_name: 'Другой' }), 'Idempotency-Key': 'shared-cross-user-test-key' },
        body: JSON.stringify({ userId: 777005, userName: 'Подмена', items: [{ productId: pid, qty: 1 }], phone: '+79990006666',
            address: 'Другой адрес', city: 'Санкт-Петербург', street: 'Другая', house: '6', zone: 'spb', deliveryType: 'delivery', payment: 'cash' })
    });
    const foreignKeyBody = await foreignKeyReuse.json();
    assert.equal(foreignKeyReuse.status, 200, JSON.stringify(foreignKeyBody));
    assert.notEqual(foreignKeyBody.orderId, body.orderId, 'тот же ключ у другого пользователя создаёт отдельный заказ');
    const foreignKeyOrder = (await pool.query('SELECT user_id FROM orders WHERE order_number = $1', [foreignKeyBody.orderId])).rows[0];
    assert.equal(String(foreignKeyOrder.user_id), '777006', 'владелец второго заказа определяется только из подписанного initData');

    // Для пользователя A тот же ключ возвращает только его собственный заказ, даже если тело отличается.
    const ownerReplay = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signedInitData(token, { id: 777005, first_name: 'Тест' }), 'Idempotency-Key': 'shared-cross-user-test-key' },
        body: JSON.stringify({ items: [{ productId: pid, qty: 1 }], phone: '+79991110000', address: 'Изменённый адрес',
            city: 'Санкт-Петербург', street: 'Новая', house: '99', zone: 'spb', deliveryType: 'delivery', payment: 'cash' })
    });
    const ownerReplayBody = await ownerReplay.json();
    assert.equal(ownerReplay.status, 200, JSON.stringify(ownerReplayBody));
    assert.equal(ownerReplayBody.orderId, body.orderId, 'повтор ключа возвращает исходный заказ владельца A');
    assert.equal(ownerReplayBody.duplicate, true);
});
