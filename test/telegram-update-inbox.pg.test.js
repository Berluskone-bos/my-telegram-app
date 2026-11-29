'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const DB = require('./test-db').testDatabaseUrl();
const skip = DB ? false : 'нет TEST_DATABASE_URL';

test('Telegram update inbox: duplicate protection, lease recovery, retry and bot isolation', { skip }, async (t) => {
    process.env.DATABASE_URL = DB;
    const { pool, initDB } = require('../bot/db');
    await initDB();
    const { createTelegramUpdateInbox } = require('../bot/telegram-update-inbox');
    const inbox = createTelegramUpdateInbox(pool, { leaseMs: 5_000, retentionMs: 60_000 });
    const updateId = String(Date.now());
    const payloadFor = id => ({ update_id: Number(id), message: { text: 'private test payload' } });

    t.after(async () => {
        await pool.query('DELETE FROM telegram_update_inbox WHERE update_id = ANY($1::bigint[])', [[updateId, String(Number(updateId) + 1), String(Number(updateId) + 2)]]);
        await pool.end();
    });

    const first = await inbox.claim('main', updateId, payloadFor(updateId));
    assert.equal(first.status, 'claimed');
    assert.equal(first.attempts, 1);
    assert.equal(await inbox.renew('main', updateId, first.leaseToken), true, 'активный обработчик продлевает lease');

    const concurrent = await inbox.claim('main', updateId, payloadFor(updateId));
    assert.equal(concurrent.status, 'busy', 'активная аренда блокирует параллельный обработчик');

    assert.equal(await inbox.complete('main', updateId, first.leaseToken), true);
    assert.equal(await inbox.complete('main', updateId, first.leaseToken), false, 'старый lease token нельзя применить повторно');
    assert.equal(await inbox.renew('main', updateId, first.leaseToken), false, 'завершённый update нельзя продлить');

    const duplicate = await inbox.claim('main', updateId, payloadFor(updateId));
    assert.equal(duplicate.status, 'done', 'завершённое обновление не запускается повторно');

    const retryId = String(Number(updateId) + 1);
    const failed = await inbox.claim('courier', retryId, payloadFor(retryId));
    assert.equal(failed.status, 'claimed');
    assert.equal(await inbox.fail('courier', retryId, failed.leaseToken, Object.assign(new Error('safe test error'), { code: 'TEST_RETRY' })), true);

    const retry = await inbox.claim('courier', retryId, payloadFor(retryId));
    assert.equal(retry.status, 'claimed');
    assert.equal(retry.attempts, 2);
    assert.equal(await inbox.complete('courier', retryId, failed.leaseToken), false, 'устаревший токен не завершает новую попытку');
    assert.equal(await inbox.complete('courier', retryId, retry.leaseToken), true);

    const isolated = await inbox.claim('main', retryId, payloadFor(retryId));
    assert.equal(isolated.status, 'claimed', 'одинаковые update_id разных ботов независимы');
    assert.equal(await inbox.fail('main', retryId, isolated.leaseToken, new Error('cleanup')), true);

    const leaseId = String(Number(updateId) + 2);
    const leased = await inbox.claim('main', leaseId, payloadFor(leaseId));
    await pool.query(
        "UPDATE telegram_update_inbox SET locked_until = NOW() - INTERVAL '1 second' WHERE bot_name = 'main' AND update_id = $1",
        [leaseId]
    );
    const recovered = await inbox.claim('main', leaseId, payloadFor(leaseId));
    assert.equal(recovered.status, 'claimed', 'истёкшую аренду можно безопасно перехватить');
    assert.equal(recovered.attempts, 2);
    await inbox.fail('main', leaseId, recovered.leaseToken, new Error('cleanup'));
    assert.equal(await inbox.complete('main', leaseId, leased.leaseToken), false);

    const row = await pool.query(
        'SELECT payload, status FROM telegram_update_inbox WHERE bot_name = $1 AND update_id = $2',
        ['main', updateId]
    );
    assert.equal(row.rows[0].status, 'done');
    assert.equal(row.rows[0].payload, null, 'payload очищается после успешной обработки');
});
