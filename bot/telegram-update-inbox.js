'use strict';

const crypto = require('node:crypto');

const DEFAULT_LEASE_MS = 5 * 60_000;
const DEFAULT_RETENTION_MS = 24 * 60 * 60_000;

function createTelegramUpdateInbox(pool, {
    leaseMs = DEFAULT_LEASE_MS,
    retentionMs = DEFAULT_RETENTION_MS
} = {}) {
    if (!pool || typeof pool.query !== 'function') throw new TypeError('pool.query is required');
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 5_000 || leaseMs > 30 * 60_000) {
        throw new TypeError('leaseMs must be between 5 seconds and 30 minutes');
    }
    if (!Number.isSafeInteger(retentionMs) || retentionMs < leaseMs || retentionMs > 30 * 24 * 60 * 60_000) {
        throw new TypeError('retentionMs must be between leaseMs and 30 days');
    }

    function validate(botName, updateId, payload) {
        if (typeof botName !== 'string' || !/^[a-z0-9_-]{1,32}$/i.test(botName)) {
            throw new TypeError('botName must be a short stable identifier');
        }
        if (updateId === null || updateId === undefined || !/^[1-9]\d{0,19}$/.test(String(updateId))) {
            throw new TypeError('updateId must be a positive Telegram update identifier');
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new TypeError('payload must be a Telegram update object');
        }
        const serialized = JSON.stringify(payload);
        if (Buffer.byteLength(serialized, 'utf8') > 1_000_000) {
            throw new RangeError('Telegram update payload is too large');
        }
        return { botName, updateId: String(updateId), serialized };
    }

    async function claim(botName, updateId, payload) {
        const input = validate(botName, updateId, payload);
        const leaseToken = crypto.randomUUID();

        // Expired rows are removed before the unique-key insert so update IDs can be
        // safely forgotten after the documented retention window.
        await pool.query('DELETE FROM telegram_update_inbox WHERE expires_at <= NOW()');

        const result = await pool.query(
            `INSERT INTO telegram_update_inbox
                (bot_name, update_id, payload, status, attempts, lease_token, locked_until, expires_at, created_at, updated_at)
             VALUES ($1, $2, $3::jsonb, 'processing', 1, $4::uuid,
                     NOW() + ($5::bigint * INTERVAL '1 millisecond'),
                     NOW() + ($6::bigint * INTERVAL '1 millisecond'), NOW(), NOW())
             ON CONFLICT (bot_name, update_id)
             DO UPDATE SET payload = EXCLUDED.payload,
                           status = 'processing',
                           attempts = telegram_update_inbox.attempts + 1,
                           lease_token = EXCLUDED.lease_token,
                           locked_until = EXCLUDED.locked_until,
                           expires_at = EXCLUDED.expires_at,
                           last_error_code = NULL,
                           updated_at = NOW()
             WHERE telegram_update_inbox.status = 'failed'
                OR (telegram_update_inbox.status = 'processing' AND telegram_update_inbox.locked_until <= NOW())
             RETURNING attempts`,
            [input.botName, input.updateId, input.serialized, leaseToken, leaseMs, retentionMs]
        );

        if (result.rowCount) {
            return { status: 'claimed', leaseToken, attempts: result.rows[0].attempts };
        }

        const existing = await pool.query(
            'SELECT status, locked_until FROM telegram_update_inbox WHERE bot_name = $1 AND update_id = $2',
            [input.botName, input.updateId]
        );
        if (!existing.rowCount) {
            // The row may have expired between cleanup and lookup; let Telegram retry.
            return { status: 'busy' };
        }
        return { status: existing.rows[0].status === 'done' ? 'done' : 'busy' };
    }

    async function renew(botName, updateId, leaseToken) {
        const result = await pool.query(
            `UPDATE telegram_update_inbox
                SET locked_until = NOW() + ($4::bigint * INTERVAL '1 millisecond'), updated_at = NOW()
              WHERE bot_name = $1 AND update_id = $2 AND lease_token = $3::uuid AND status = 'processing'`,
            [botName, String(updateId), leaseToken, leaseMs]
        );
        return result.rowCount === 1;
    }

    async function complete(botName, updateId, leaseToken) {
        const result = await pool.query(
            `UPDATE telegram_update_inbox
                SET status = 'done', payload = NULL, lease_token = NULL, locked_until = NULL,
                    processed_at = NOW(), updated_at = NOW(),
                    expires_at = NOW() + ($4::bigint * INTERVAL '1 millisecond')
              WHERE bot_name = $1 AND update_id = $2 AND lease_token = $3::uuid AND status = 'processing'`,
            [botName, String(updateId), leaseToken, retentionMs]
        );
        return result.rowCount === 1;
    }

    async function fail(botName, updateId, leaseToken, error) {
        const code = String(error && (error.code || error.name) || 'handler_error').replace(/[^a-z0-9_.-]/gi, '_').slice(0, 64);
        const result = await pool.query(
            `UPDATE telegram_update_inbox
                SET status = 'failed', payload = NULL, lease_token = NULL, locked_until = NULL,
                    last_error_code = $4, updated_at = NOW()
              WHERE bot_name = $1 AND update_id = $2 AND lease_token = $3::uuid AND status = 'processing'`,
            [botName, String(updateId), leaseToken, code]
        );
        return result.rowCount === 1;
    }

    return { claim, renew, complete, fail };
}

module.exports = {
    createTelegramUpdateInbox,
    DEFAULT_LEASE_MS,
    DEFAULT_RETENTION_MS
};
