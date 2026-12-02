'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const bot = fs.readFileSync(path.join(__dirname, '..', 'bot', 'bot.js'), 'utf8');
const notifier = fs.readFileSync(path.join(__dirname, '..', 'bot', 'services', 'notifier.js'), 'utf8');

test('администраторское уведомление содержит один полный адрес без повторов', () => {
    assert.ok(bot.includes("const addressBase = String(order.address || '').trim()"));
    assert.ok(bot.includes('const missingAddressParts = addressParts.filter'));
    assert.ok(bot.includes('const address = [addressBase, ...missingAddressParts]'));
    assert.ok(bot.includes('<b>Адрес:</b> ${escapeHtml(address)}'));
    assert.ok(!bot.includes('addressLines'));
});

test('уведомление о результате доставки заканчивается без лишней пустой строки', () => {
    assert.ok(notifier.includes("text += 'Спасибо за покупку!';"));
    assert.ok(!notifier.includes("text += '\\nСпасибо за покупку!';"));
});
