'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const DB = require('./test-db').testDatabaseUrl();
const skip = DB ? false : 'нет TEST_DATABASE_URL';

test('courier message handlers: чужой sender не потребляет регистрацию и не меняет профиль', { skip }, async (t) => {
    Object.assign(process.env, { DATABASE_URL: DB, WEBHOOK_SECRET: 's'.repeat(32), BOT_TOKEN: '1:client-test', WEB_APP_URL: 'https://example.test', WEBHOOK_URL: 'https://example.test', ADMIN_CHAT_ID: '1', COURIER_BOT_TOKEN: '2:courier-test', ADMIN_POLLING: 'off', OUTBOX_DISABLED: '1' });
    delete process.env.ADMIN_BOT_TOKEN;
    const instances = [];
    class FakeBot {
        constructor(token) { this.token = token; this.events = new Map(); this.textHandlers = []; this.calls = []; instances.push(this); }
        on(event, handler) { const list = this.events.get(event) || []; list.push(handler); this.events.set(event, list); }
        once(event, handler) { this.on(event, handler); }
        onText(regex, handler) { this.textHandlers.push({ regex, handler }); }
        processUpdate() { /* this test invokes registered handlers directly */ }
        getMe() { return Promise.resolve({ id: 2, username: 'APCourier_Bot' }); }
        setMyCommands() { return Promise.resolve(true); }
        setWebHook() { return Promise.resolve(true); }
        sendMessage(...args) { this.calls.push(['sendMessage', ...args]); return Promise.resolve({ message_id: 100 }); }
        answerCallbackQuery(...args) { this.calls.push(['answerCallbackQuery', ...args]); return Promise.resolve(true); }
        editMessageText(...args) { this.calls.push(['editMessageText', ...args]); return Promise.resolve(true); }
        editMessageReplyMarkup(...args) { this.calls.push(['editMessageReplyMarkup', ...args]); return Promise.resolve(true); }
    }
    const Module = require('node:module'); const originalLoad = Module._load;
    Module._load = function (request, ...rest) { return request === 'node-telegram-bot-api' ? FakeBot : originalLoad.call(this, request, ...rest); };
    t.after(() => { Module._load = originalLoad; });
    const { pool, initDB } = require('../bot/db');
    const dbAdapter = require('../bot/db-adapter');
    const { createTelegramStateStore } = require('../bot/telegram-state-store');
    await initDB();
    const stateStore = createTelegramStateStore(pool, { botName: 'courier' });
    require('../bot/courier-bot');
    const courierBot = instances.find(bot => String(bot.token).startsWith('2:'));
    assert.ok(courierBot, 'курьерский бот создан');
    const [messageHandler] = courierBot.events.get('message') || [];
    const [photoHandler] = courierBot.events.get('photo') || [];
    assert.equal(typeof messageHandler, 'function'); assert.equal(typeof photoHandler, 'function');
    const ownerId = 910000000000 + (Date.now() % 1000000000); const attackerId = ownerId + 1;
    let registeredCourierId = null;
    let photoOrderId = null;
    let photoRouteId = null;
    const originalCreateCourier = dbAdapter.createCourier;
    const originalUpdateCourier = dbAdapter.updateCourier;
    t.after(() => { dbAdapter.createCourier = originalCreateCourier; dbAdapter.updateCourier = originalUpdateCourier; });
    const msg = (fromId, chatId, text) => ({ message_id: 1, from: { id: fromId, first_name: 'Тест', username: 'test_user' }, chat: { id: chatId, type: 'private' }, text });
    const runCommand = async (command, update) => { const match = courierBot.textHandlers.find(item => item.regex.test(command)); assert.ok(match, 'команда зарегистрирована: ' + command); await match.handler(update); await messageHandler(update); };
    const runMessage = async update => messageHandler(update);
    t.after(async () => { if (photoRouteId) { await pool.query('DELETE FROM route_stops WHERE route_id = $1', [photoRouteId]); await pool.query('DELETE FROM delivery_routes WHERE id = $1', [photoRouteId]); } if (photoOrderId) await pool.query('DELETE FROM orders WHERE id = $1', [photoOrderId]); if (registeredCourierId) await pool.query('DELETE FROM notification_outbox WHERE dedup_key = $1', ['courier-registration:' + registeredCourierId]); await pool.query("DELETE FROM telegram_bot_states WHERE bot_name = 'courier' AND (chat_id = ANY($1::bigint[]) OR user_id = ANY($1::bigint[]))", [[ownerId, attackerId]]); await pool.query('DELETE FROM couriers WHERE telegram_id = ANY($1::bigint[])', [[ownerId, attackerId]]); await pool.end(); });
    await runCommand('/start', msg(ownerId, ownerId, '/start'));
    await runMessage(msg(attackerId, attackerId, 'Злоумышленник\n+79991234567\nавто'));
    assert.equal((await pool.query('SELECT 1 FROM couriers WHERE telegram_id = $1', [attackerId])).rowCount, 0, 'чужое сообщение не создаёт курьера');
    assert.equal((await pool.query('SELECT 1 FROM couriers WHERE telegram_id = $1', [ownerId])).rowCount, 0, 'чужое сообщение не потребляет состояние владельца');
    await runMessage(msg(attackerId, ownerId, 'Подмена\n+79991234567\nавто'));
    assert.equal((await pool.query('SELECT 1 FROM couriers WHERE telegram_id = $1', [ownerId])).rowCount, 0, 'несовпадающие chat/from не создают запись');
    // A transient DB failure during registration must preserve state for webhook replay.
    let failCreateOnce = true;
    dbAdapter.createCourier = async (...args) => {
        if (failCreateOnce) {
            failCreateOnce = false;
            throw Object.assign(new Error('simulated registration ECONNRESET'), { code: 'ECONNRESET' });
        }
        return originalCreateCourier.apply(dbAdapter, args);
    };
    const registrationMessage = msg(ownerId, ownerId, 'Иванов Иван\n+7 (999) 123-45-67\nлегковая');
    await assert.rejects(runMessage(registrationMessage), /simulated registration ECONNRESET/);
    assert.equal((await stateStore.get(ownerId, ownerId))?.type, 'registration', 'регистрация сохраняется после временной ошибки БД');
    await runMessage(registrationMessage);
    dbAdapter.createCourier = originalCreateCourier;
    const registered = (await pool.query('SELECT id, name, phone, is_active FROM couriers WHERE telegram_id = $1', [ownerId])).rows[0];
    assert.ok(registered, 'только владелец завершает регистрацию'); registeredCourierId = registered.id; assert.equal(registered.name, 'Иванов Иван'); assert.equal(registered.is_active, false, 'регистрация не активирует курьера');
    await pool.query('UPDATE couriers SET is_active = true WHERE id = $1', [registered.id]);
    await runCommand('/car', msg(ownerId, ownerId, '/car'));
    await runMessage(msg(attackerId, attackerId, 'грузовой')); await runMessage(msg(attackerId, ownerId, 'грузовой'));
    assert.equal((await pool.query('SELECT vehicle_type FROM couriers WHERE id = $1', [registered.id])).rows[0].vehicle_type, 'легковая', 'чужой sender не меняет профиль');
    // Vehicle update is idempotent: a transient failure leaves the state, replay commits it.
    let failUpdateOnce = true;
    dbAdapter.updateCourier = async (...args) => {
        if (failUpdateOnce) {
            failUpdateOnce = false;
            throw Object.assign(new Error('simulated vehicle ECONNRESET'), { code: 'ECONNRESET' });
        }
        return originalUpdateCourier.apply(dbAdapter, args);
    };
    await runCommand('/car', msg(ownerId, ownerId, '/car'));
    const vehicleMessage = msg(ownerId, ownerId, 'пешком');
    await assert.rejects(runMessage(vehicleMessage), /simulated vehicle ECONNRESET/);
    assert.equal((await stateStore.get(ownerId, ownerId))?.type, 'car', 'состояние смены транспорта остаётся после ошибки');
    await runMessage(vehicleMessage);
    dbAdapter.updateCourier = originalUpdateCourier;
    assert.equal(await stateStore.get(ownerId, ownerId), null, 'после успешной смены транспорта состояние очищено');
    assert.equal((await pool.query('SELECT vehicle_type FROM couriers WHERE id = $1', [registered.id])).rows[0].vehicle_type, 'пешком', 'повтор обновляет профиль владельца');
    // Полный photo-order flow: фото можно привязать только к pending stop активного маршрута владельца.
    const photoOrder = await dbAdapter.createOrder({
        order_number: 'AP-photo-' + Date.now(), user_id: ownerId, user_name: 'Тестовый клиент',
        name: 'Тестовый товар', phone: '+79990000000', address: 'Тестовый адрес фото',
        zone: 'spb', city: 'Санкт-Петербург', street: 'Тестовая', house: '1',
        items: [], subtotal: 100, total: 100, idempotency_key: 'courier-photo-' + ownerId
    });
    photoOrderId = photoOrder.id;
    for (const status of ['CONFIRMED', 'ASSEMBLING', 'READY_FOR_SHIPMENT']) {
        assert.equal(await dbAdapter.updateOrderStatus(photoOrder.id, status), true);
    }
    const mskDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date());
    const photoRoute = await dbAdapter.createRoute({
        route_number: 'PH-' + String(ownerId).slice(-8), route_date: mskDate,
        courier_id: registered.id, status: 'assigned', total_orders: 1, enforceReadyOrders: true,
        stops: [{
            order_id: String(photoOrder.id), order_number: photoOrder.order_number,
            address: photoOrder.address, phone: photoOrder.phone, client_name: photoOrder.user_name,
            client_chat_id: ownerId, amount_to_pay: 0, payment_status: 'paid',
            status: 'pending', comment: ''
        }]
    });
    photoRouteId = photoRoute.id;
    courierBot.calls.length = 0;
    await photoHandler({
        message_id: 501, from: { id: ownerId, first_name: 'Иван' },
        chat: { id: ownerId, type: 'private' },
        photo: [{ file_id: 'small-photo' }, { file_id: 'trusted-photo-file-id' }]
    });
    assert.ok(courierBot.calls.some(call => call[0] === 'sendMessage' && /К какому заказу привязать/.test(call[2])),
        'владелец получает запрос номера заказа после фото');
    assert.equal((await stateStore.get(ownerId, ownerId))?.payload?.fileId, 'trusted-photo-file-id',
        'сохраняется file_id фотографии максимального размера');
    await messageHandler(msg(attackerId, ownerId, photoOrder.order_number));
    assert.equal((await pool.query('SELECT photo_file_id FROM route_stops WHERE route_id = $1', [photoRoute.id])).rows[0].photo_file_id,
        null, 'чужой sender не может завершить привязку фотографии');
    assert.equal((await stateStore.get(ownerId, ownerId))?.type, 'photo_order',
        'чужое сообщение не потребляет состояние владельца');

    // Временная ошибка БД не должна терять состояние photo_order: повтор того же сообщения завершает привязку.
    let failPhotoOnce = true;
    const originalUpdateStopPhoto = dbAdapter.updateStopPhoto;
    t.after(() => { dbAdapter.updateStopPhoto = originalUpdateStopPhoto; });
    dbAdapter.updateStopPhoto = async (...args) => {
        if (failPhotoOnce) {
            failPhotoOnce = false;
            throw Object.assign(new Error('simulated photo ECONNRESET'), { code: 'ECONNRESET' });
        }
        return originalUpdateStopPhoto.apply(dbAdapter, args);
    };
    const bindPhotoMessage = msg(ownerId, ownerId, photoOrder.order_number);
    await assert.rejects(messageHandler(bindPhotoMessage), /simulated photo ECONNRESET/);
    assert.equal((await stateStore.get(ownerId, ownerId))?.type, 'photo_order',
        'состояние привязки фото сохраняется после временной ошибки БД');
    await messageHandler(bindPhotoMessage);
    dbAdapter.updateStopPhoto = originalUpdateStopPhoto;
    assert.equal((await pool.query('SELECT photo_file_id FROM route_stops WHERE route_id = $1', [photoRoute.id])).rows[0].photo_file_id,
        'trusted-photo-file-id', 'после повтора фото привязано к остановке активного маршрута');
    assert.equal(await stateStore.get(ownerId, ownerId), null, 'после успешной привязки состояние очищено');

    courierBot.calls.length = 0;
    await photoHandler({ from: { id: attackerId }, chat: { id: ownerId, type: 'private' }, photo: [{ file_id: 'forged-photo' }] });
    assert.equal(courierBot.calls.some(call => call[0] === 'sendMessage'), false, 'чужой sender не начинает photo-order flow в чужом чате');
});
