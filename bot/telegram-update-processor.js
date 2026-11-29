'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');

function createTrackedUpdateProcessor(bot) {
    if (!bot || typeof bot.on !== 'function') {
        throw new TypeError('A Telegram bot with event registration is required');
    }

    const contextStorage = new AsyncLocalStorage();
    const originalOn = bot.on;
    const originalOnText = typeof bot.onText === 'function' ? bot.onText : null;
    const originalProcessUpdate = typeof bot.processUpdate === 'function' ? bot.processUpdate.bind(bot) : null;

    function wrapHandler(handler) {
        if (typeof handler !== 'function') throw new TypeError('Telegram handler must be a function');
        return function trackedTelegramHandler(...args) {
            const context = contextStorage.getStore();
            let result;
            try {
                result = handler.apply(this, args);
            } catch (error) {
                if (context) {
                    context.errors.push(error);
                    return undefined;
                }
                throw error;
            }

            if (context && result && typeof result.then === 'function') {
                const pending = Promise.resolve(result);
                context.pending.add(pending);
                pending.then(
                    () => context.pending.delete(pending),
                    error => {
                        context.errors.push(error);
                        context.pending.delete(pending);
                    }
                );
            }
            return result;
        };
    }

    bot.on = function trackedOn(event, handler) {
        return originalOn.call(this, event, wrapHandler(handler));
    };

    if (originalOnText) {
        bot.onText = function trackedOnText(regexp, handler) {
            return originalOnText.call(this, regexp, wrapHandler(handler));
        };
    }

    async function processUpdate(update) {
        if (!originalProcessUpdate) throw new TypeError('bot.processUpdate is required for webhook dispatch');
        const context = { pending: new Set(), errors: [] };
        await contextStorage.run(context, async () => {
            try {
                await originalProcessUpdate(update);
            } catch (error) {
                context.errors.push(error);
            }
            // EventEmitter does not await async listeners. Drain every promise
            // registered synchronously while processUpdate dispatched this update,
            // even if dispatch itself raised an error after starting a handler.
            while (context.pending.size) {
                await Promise.allSettled(Array.from(context.pending));
            }
        });
        if (context.errors.length) throw context.errors[0];
    }

    return { processUpdate };
}

module.exports = { createTrackedUpdateProcessor };
