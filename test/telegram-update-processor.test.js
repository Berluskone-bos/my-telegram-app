'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { createTrackedUpdateProcessor } = require('../bot/telegram-update-processor');

class FakeTelegramBot extends EventEmitter {
    constructor() {
        super();
        this.textHandlers = [];
    }
    onText(regexp, handler) {
        this.textHandlers.push({ regexp, handler });
        return this;
    }
    processUpdate(update) {
        if (update.message) {
            this.emit('message', update.message);
            for (const entry of this.textHandlers) {
                if (entry.regexp.test(update.message.text || '')) entry.handler(update.message, []);
            }
        }
    }
}

test('tracked Telegram processor awaits async event and text handlers', async () => {
    const bot = new FakeTelegramBot();
    const processor = createTrackedUpdateProcessor(bot);
    const completed = [];
    bot.on('message', async (message) => {
        await new Promise(resolve => setTimeout(resolve, 15));
        completed.push('message:' + message.text);
    });
    bot.onText(/^\/start$/, async (message) => {
        await new Promise(resolve => setTimeout(resolve, 5));
        completed.push('text:' + message.text);
    });

    await processor.processUpdate({ message: { text: '/start' } });
    assert.deepEqual(completed.sort(), ['message:/start', 'text:/start']);
});

test('tracked Telegram processor propagates async handler failures', async () => {
    const bot = new FakeTelegramBot();
    const processor = createTrackedUpdateProcessor(bot);
    bot.on('message', async () => { throw Object.assign(new Error('handler failed'), { code: 'TEST_FAILURE' }); });
    await assert.rejects(
        processor.processUpdate({ message: { text: 'failure' } }),
        error => error.code === 'TEST_FAILURE'
    );
});

test('tracked Telegram processor isolates concurrent update contexts', async () => {
    const bot = new FakeTelegramBot();
    const processor = createTrackedUpdateProcessor(bot);
    const finished = [];
    bot.on('message', async (message) => {
        await new Promise(resolve => setTimeout(resolve, message.delay));
        finished.push(message.text);
    });

    await Promise.all([
        processor.processUpdate({ message: { text: 'slow', delay: 20 } }),
        processor.processUpdate({ message: { text: 'fast', delay: 1 } })
    ]);
    assert.deepEqual(finished, ['fast', 'slow']);
});
