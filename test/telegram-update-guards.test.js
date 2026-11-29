'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isTrustedAdminSender, bindWebAppOrderIdentity } = require('../bot/telegram-update-guards');

test('main bot admin cancellation accepts only the configured Telegram sender', () => {
    assert.equal(isTrustedAdminSender({ from: { id: 4242 } }, '4242'), true);
    assert.equal(isTrustedAdminSender({ from: { id: 9999 } }, '4242'), false);
    assert.equal(isTrustedAdminSender({ from: {} }, '4242'), false);
    assert.equal(isTrustedAdminSender({ from: { id: 4242 } }, ''), false);
    assert.equal(isTrustedAdminSender(null, '4242'), false);
});

test('Web App order identity overrides payload userId with the private Telegram sender', () => {
    const bound = bindWebAppOrderIdentity(
        { type: 'order', userId: 9999, userName: 'Клиент из payload' },
        { from: { id: 777005, first_name: 'Тест' }, chat: { id: 777005, type: 'private' } }
    );
    assert.equal(bound.userId, 777005);
    assert.equal(bound.userName, 'Клиент из payload');
});

test('Web App order identity rejects missing sender, group chat and chat/from mismatch', () => {
    assert.equal(bindWebAppOrderIdentity({ userId: 9999 }, { chat: { id: 777005, type: 'private' } }), null);
    assert.equal(bindWebAppOrderIdentity({ userId: 9999 }, { from: { id: 777005 }, chat: { id: -100777005, type: 'supergroup' } }), null);
    assert.equal(bindWebAppOrderIdentity({ userId: 9999 }, { from: { id: 777005 }, chat: { id: 888888, type: 'private' } }), null);
    assert.equal(bindWebAppOrderIdentity({ userId: 9999 }, { from: { id: '777005' }, chat: { id: 777005, type: 'private' } }), null);
});
