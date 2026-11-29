'use strict';

// Курьерский бот работает только в личном чате: ID личного чата Telegram совпадает с user ID.
// Команда должна занимать начало сообщения и завершаться пробелом/концом строки.
// Поддерживаем стандартный Telegram суффикс @botname, но не допускаем частичные совпадения.
function telegramCommandPattern(command) {
    if (typeof command !== 'string' || !/^[a-z0-9_]{1,32}$/i.test(command)) {
        throw new TypeError('Invalid Telegram command name');
    }
    return new RegExp('^\\\\/' + command + '(?:@[a-z0-9_]+)?(?:\\\\s|$)', 'i');
}

function isPrivateCourierMessage(message) {
    return Boolean(message
        && message.chat
        && message.chat.type === 'private'
        && message.from
        && String(message.chat.id) === String(message.from.id));
}

function isPrivateCourierCallback(query) {
    return Boolean(query
        && query.message
        && query.message.chat
        && query.message.chat.type === 'private'
        && query.from
        && String(query.message.chat.id) === String(query.from.id));
}

function isSameTelegramSender(message, originalMessage) {
    return Boolean(message && message.from && originalMessage && originalMessage.from
        && String(message.from.id) === String(originalMessage.from.id));
}

module.exports = { telegramCommandPattern, isPrivateCourierMessage, isPrivateCourierCallback, isSameTelegramSender };
