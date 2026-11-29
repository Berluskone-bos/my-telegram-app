'use strict';

const DEFAULT_TTL_MS = 15 * 60_000;

function createTelegramStateStore(pool, { botName, ttlMs = DEFAULT_TTL_MS } = {}) {
    if (!pool || typeof pool.query !== 'function') throw new TypeError('pool.query is required');
    if (typeof botName !== 'string' || !/^[a-z0-9_-]{1,32}$/i.test(botName)) {
        throw new TypeError('botName must be a short stable identifier');
    }
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 24 * 60 * 60_000) {
        throw new TypeError('ttlMs must be between 1 second and 24 hours');
    }

    const key = (value, label) => {
        if (value === null || value === undefined || !/^-?\d{1,20}$/.test(String(value))) {
            throw new TypeError(label + ' must be a numeric Telegram ID');
        }
        return String(value);
    };

    async function setState(chatId, userId, stateKey, type, payload) {
        const chat = key(chatId, 'chatId'), user = key(userId, 'userId');
        const result = await pool.query(
            `INSERT INTO telegram_bot_states
                (bot_name, chat_id, user_id, state_key, state_type, payload, updated_at, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW(), NOW() + ($7::bigint * INTERVAL '1 millisecond'))
             ON CONFLICT (bot_name, chat_id, user_id, state_key)
             DO UPDATE SET state_type = EXCLUDED.state_type, payload = EXCLUDED.payload,
                           updated_at = NOW(), expires_at = EXCLUDED.expires_at
             RETURNING state_type, payload, updated_at`,
            [botName, chat, user, stateKey, type, JSON.stringify(payload || {}), ttlMs]
        );
        return { type: result.rows[0].state_type, payload: result.rows[0].payload, createdAt: result.rows[0].updated_at.getTime() };
    }

    async function getState(chatId, userId, stateKey) {
        const chat = key(chatId, 'chatId'), user = key(userId, 'userId');
        const result = await pool.query(
            `SELECT state_type, payload, updated_at
               FROM telegram_bot_states
              WHERE bot_name = $1 AND chat_id = $2 AND user_id = $3
                AND state_key = $4 AND expires_at > NOW()`,
            [botName, chat, user, stateKey]
        );
        if (!result.rowCount) {
            await pool.query(
                `DELETE FROM telegram_bot_states
                  WHERE bot_name = $1 AND chat_id = $2 AND user_id = $3
                    AND state_key = $4 AND expires_at <= NOW()`,
                [botName, chat, user, stateKey]
            );
            return null;
        }
        const row = result.rows[0];
        return { type: row.state_type, payload: row.payload, createdAt: row.updated_at.getTime() };
    }

    async function takeState(chatId, userId, stateKey) {
        const chat = key(chatId, 'chatId'), user = key(userId, 'userId');
        const result = await pool.query(
            `DELETE FROM telegram_bot_states
              WHERE bot_name = $1 AND chat_id = $2 AND user_id = $3
                AND state_key = $4 AND expires_at > NOW()
              RETURNING state_type, payload, updated_at`,
            [botName, chat, user, stateKey]
        );
        if (!result.rowCount) {
            await pool.query(
                `DELETE FROM telegram_bot_states
                  WHERE bot_name = $1 AND chat_id = $2 AND user_id = $3
                    AND state_key = $4 AND expires_at <= NOW()`,
                [botName, chat, user, stateKey]
            );
            return null;
        }
        const row = result.rows[0];
        return { type: row.state_type, payload: row.payload, createdAt: row.updated_at.getTime() };
    }

    async function clearState(chatId, userId, stateKey) {
        const chat = key(chatId, 'chatId'), user = key(userId, 'userId');
        const result = await pool.query(
            'DELETE FROM telegram_bot_states WHERE bot_name = $1 AND chat_id = $2 AND user_id = $3 AND state_key = $4',
            [botName, chat, user, stateKey]
        );
        return result.rowCount > 0;
    }

    return {
        set: (chatId, userId, type, payload = {}) => setState(chatId, userId, 'conversation', type, payload),
        get: (chatId, userId) => getState(chatId, userId, 'conversation'),
        take: (chatId, userId) => takeState(chatId, userId, 'conversation'),
        clear: (chatId, userId) => clearState(chatId, userId, 'conversation'),
        setPendingReason: (chatId, userId, payload = {}) => setState(chatId, userId, 'pending_reason', 'delivery_reason', payload),
        getPendingReason: (chatId, userId) => getState(chatId, userId, 'pending_reason'),
        takePendingReason: (chatId, userId) => takeState(chatId, userId, 'pending_reason'),
        clearPendingReason: (chatId, userId) => clearState(chatId, userId, 'pending_reason')
    };
}

module.exports = { createTelegramStateStore, DEFAULT_TTL_MS };
