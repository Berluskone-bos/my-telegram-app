'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isTrustedAdminSender, bindWebAppOrderIdentity } = require('../bot/telegram-update-guards');

test('main bot admin cancellation accepts only the configured sender in their own private chat', () => {
    const privateQuery = {
        from: { id: 4242 },
        message: { chat: { id: 4242, type: 'private' } }
    };
    assert.equal(isTrustedAdminSender(privateQuery, '4242'), true);
    assert.equal(isTrustedAdminSender({
        from: { id: 9999 }, message: { chat: { id: 4242, type: 'private' } }
    }, '4242'), false);
    assert.equal(isTrustedAdminSender({
        from: { id: 4242 }, message: { chat: { id: -1004242, type: 'supergroup' } }
    }, '4242'), false, 'trusted sender in a group chat is not an authorized private callback');
    assert.equal(isTrustedAdminSender({
        from: { id: 4242 }, message: { chat: { id: 9999, type: 'private' } }
    }, '4242'), false, 'trusted sender cannot use a callback posted into another private chat');
    assert.equal(isTrustedAdminSender({ from: { id: 4242 } }, '4242'), false,
        'callback without a message/chat context fails closed');
    assert.equal(isTrustedAdminSender({ from: {} }, '4242'), false);
    assert.equal(isTrustedAdminSender(privateQuery, ''), false);
    assert.equal(isTrustedAdminSender(null, '4242'), false);
});

test('Web App order identity overrides payload userId and userName with the private Telegram sender', () => {
    const bound = bindWebAppOrderIdentity(
        { type: 'order', userId: 9999, userName: 'Клиент из payload' },
        { from: { id: 777005, first_name: 'Тест' }, chat: { id: 777005, type: 'private' } }
    );
    assert.equal(bound.userId, 777005);
    assert.equal(bound.userName, 'Тест');
});

test('Web App order identity rejects missing sender, group chat and chat/from mismatch', () => {
    assert.equal(bindWebAppOrderIdentity({ userId: 9999 }, { chat: { id: 777005, type: 'private' } }), null);
    assert.equal(bindWebAppOrderIdentity({ userId: 9999 }, { from: { id: 777005 }, chat: { id: -100777005, type: 'supergroup' } }), null);
    assert.equal(bindWebAppOrderIdentity({ userId: 9999 }, { from: { id: 777005 }, chat: { id: 888888, type: 'private' } }), null);
    assert.equal(bindWebAppOrderIdentity({ userId: 9999 }, { from: { id: '777005' }, chat: { id: 777005, type: 'private' } }), null);
});
