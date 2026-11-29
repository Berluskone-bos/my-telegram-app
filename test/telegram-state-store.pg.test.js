'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const DB = require('./test-db').testDatabaseUrl();
const skip = DB ? false : 'нет TEST_DATABASE_URL';

test('Telegram state store: shared state, owner scoping, atomic take and expiry', { skip }, async (t) => {
    process.env.DATABASE_URL = DB;
    const { pool, initDB } = require('../bot/db');
    await initDB();
    const { createTelegramStateStore } = require('../bot/telegram-state-store');
    const suffix = Date.now();
    const chatId = 920000000000 + (suffix % 1000000000);
    const userId = chatId;
    const otherUserId = userId + 1;
    const storeA = createTelegramStateStore(pool, { botName: 'courier', ttlMs: 15 * 60_000 });
    const storeB = createTelegramStateStore(pool, { botName: 'courier', ttlMs: 15 * 60_000 });
    const otherBot = createTelegramStateStore(pool, { botName: 'main', ttlMs: 15 * 60_000 });

    t.after(async () => {
        await pool.query('DELETE FROM telegram_bot_states WHERE chat_id = $1 OR chat_id = $2', [chatId, otherUserId]);
        await pool.end();
    });

    await storeA.set(chatId, userId, 'registration', { username: 'owner' });
    assert.deepEqual(await storeB.get(chatId, userId), {
        type: 'registration',
        payload: { username: 'owner' },
        createdAt: (await storeB.get(chatId, userId)).createdAt
    }, 'другой экземпляр читает состояние из PostgreSQL');
    assert.equal(await storeB.get(chatId, otherUserId), null, 'состояние не доступно другому Telegram user ID');
    assert.equal(await otherBot.get(chatId, userId), null, 'состояние изолировано по bot_name');

    const taken = await Promise.all([storeA.take(chatId, userId), storeB.take(chatId, userId)]);
    assert.equal(taken.filter(Boolean).length, 1, 'атомарный take выдаёт состояние только одному обработчику');
    assert.equal(await storeA.get(chatId, userId), null, 'после take состояние удалено');

    await storeA.setPendingReason(chatId, userId, { routeId: 17, stopId: 23, courierTelegramId: userId });
    assert.deepEqual((await storeB.getPendingReason(chatId, userId)).payload, {
        routeId: 17, stopId: 23, courierTelegramId: userId
    }, 'причина недоставки доступна после переключения экземпляра');
    assert.equal(await storeB.takePendingReason(chatId, otherUserId), null, 'чужой пользователь не забирает pending reason');
    assert.equal(await storeA.clearPendingReason(chatId, userId), true);
    assert.equal(await storeB.getPendingReason(chatId, userId), null);

    await storeA.set(chatId, userId, 'expired', { value: true });
    await pool.query(
        "UPDATE telegram_bot_states SET expires_at = NOW() - INTERVAL '1 second' WHERE bot_name = 'courier' AND chat_id = $1 AND user_id = $2 AND state_key = 'conversation'",
        [chatId, userId]
    );
    assert.equal(await storeB.get(chatId, userId), null, 'просроченное состояние не возвращается');
});
