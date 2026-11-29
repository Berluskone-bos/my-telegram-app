'use strict';
// Подключается через `node -r`: вместо node-telegram-bot-api — заглушка без сетевых вызовов.
// Поддерживает dispatch webhook updates в реальные handlers bot.js.
const Module = require('node:module');
class FakeBot {
    constructor() {
        this.handlers = new Map();
        return new Proxy(this, { get: (t, k) => (k in t ? t[k] : (k === 'then' ? undefined : () => Promise.resolve(true))) });
    }
    on(event, handler) {
        const list = this.handlers.get(event) || [];
        list.push(handler);
        this.handlers.set(event, list);
    }
    once(event, handler) { this.on(event, handler); }
    onText() {}
    processUpdate(update) {
        const event = update && update.callback_query ? 'callback_query' : (update && update.message ? 'message' : null);
        if (!event) return;
        for (const handler of this.handlers.get(event) || []) {
            Promise.resolve().then(() => handler(update[event])).catch(() => {});
        }
    }
}
const orig = Module._load;
Module._load = function (req, ...rest) { return req === 'node-telegram-bot-api' ? FakeBot : orig.call(this, req, ...rest); };
