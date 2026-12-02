'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const bot = fs.readFileSync(path.join(__dirname, '..', 'bot', 'bot.js'), 'utf8');
const notifier = fs.readFileSync(path.join(__dirname, '..', 'bot', 'services', 'notifier.js'), 'utf8');

test('администраторское уведомление содержит один адрес с fallback для старых заказов', () => {
    assert.match(bot, /const address = order\.address \|\| structuredAddress \|\| 'Не указан';/);
    assert.match(bot, /<b>Адрес:<\/b> \$\{escapeHtml\(address\)\}/);
    assert.doesNotMatch(bot, /addressLines/);
});

test('уведомление о результате доставки заканчивается без лишней пустой строки', () => {
    assert.match(notifier, /text \+= 'Спасибо за покупку!';/);
    assert.doesNotMatch(notifier, /text \+= '\\nСпасибо за покупку!'/);
});
