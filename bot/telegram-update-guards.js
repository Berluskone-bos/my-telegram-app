'use strict';

// Telegram callback authorization and Web App identity binding.
// Telegram sender identity is trusted only in a private chat bound to that sender.
function isTrustedAdminSender(query, adminChatId) {
    const senderId = query && query.from && query.from.id;
    const chat = query && query.message && query.message.chat;
    return Boolean(
        adminChatId &&
        senderId !== undefined &&
        String(senderId) === String(adminChatId) &&
        chat &&
        chat.type === 'private' &&
        String(chat.id) === String(senderId)
    );
}

function bindWebAppOrderIdentity(payload, msg) {
    const senderId = msg && msg.from && msg.from.id;
    const chat = msg && msg.chat;
    if (!Number.isSafeInteger(senderId) || senderId <= 0) return null;
    if (!chat || chat.type !== 'private' || String(chat.id) !== String(senderId)) return null;

    const bound = { ...(payload || {}), userId: senderId };
    const senderName = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ');
    if (senderName) bound.userName = senderName;
    return bound;
}

module.exports = { isTrustedAdminSender, bindWebAppOrderIdentity };
