const TelegramBot = require('node-telegram-bot-api');
const express = require('express');
const Geocoder = require('./services/geocoder');
const MapLinks = require('./services/map-links');
const RouteOptimizer = require('./services/route-optimizer');
const Notifier = require('./services/notifier');
const db = require('./db-adapter');
const queue = require('./notify-queue');
const { checkStopActive, CANCELLED_BUTTON, CANCELLED_BUTTON_OLD } = require('./cancel-flow');
const { trackerEvent, hasTracker } = require('./tracker');
const { buildRouteCard, buildReasonPicker, REASONS } = require('./courier-card');
const widgets = require('./widgets');
const { createRouteService } = require('./route-service');
const { registerOrderStatsRoutes } = require('./order-stats');
const { validateProductPayload, validateExpectedStock } = require('./product-validation');
const { filterProductsForRole, validateStockUpdate } = require('./admin-product-visibility');
const { requirePermission, requireOrderStatusPermission, hasPermission } = require('./admin-permissions');
const { filterOrderListItem, filterOrderDetails } = require('./admin-order-visibility');
const { filterCouriersForRole, filterRoutesForRole, filterRouteForRole } = require('./admin-dispatch-visibility');
const { telegramCommandPattern, isPrivateCourierMessage, isPrivateCourierCallback } = require('./courier-chat-guard');
const { getCourierAccessMessage, isActiveCourier } = require('./courier-access');
const { validateCourierRegistration, validateCourierVehicleUpdate } = require('./courier-input-validation');
const { createTelegramStateStore } = require('./telegram-state-store');
const { createTelegramUpdateInbox } = require('./telegram-update-inbox');
const { createTrackedUpdateProcessor } = require('./telegram-update-processor');
const telegramState = createTelegramStateStore(require('./db').pool, { botName: 'courier', ttlMs: 15 * 60_000 });
const crypto = require('crypto');
const { validateImage, createPresignedUrl } = require('./product-image-storage');

// Конфигурация
const COURIER_BOT_TOKEN = process.env.COURIER_BOT_TOKEN;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID;
// Кто может нажимать админские кнопки: ТОЛЬКО перечисленные Telegram user ID (ADMIN_USER_IDS=123,456).
// ID чата для уведомлений (ADMIN_CHAT_ID) правом доступа не является. Если список не задан и
// ADMIN_CHAT_ID - личный чат (положительное число = ID пользователя), доступ только у него.
const ADMIN_USER_IDS = (process.env.ADMIN_USER_IDS || (Number(ADMIN_CHAT_ID) > 0 ? String(ADMIN_CHAT_ID) : ''))
    .split(',').map(s => s.trim()).filter(Boolean);
function isTrustedAdmin(userId) { return userId != null && ADMIN_USER_IDS.includes(String(userId)); }
const { escapeHtml } = require('./services/notifier');
const YANDEX_GEO_KEY = process.env.YANDEX_GEO_KEY || '';

function errorCode(err) {
    const code = err && (err.code || err.name);
    return typeof code === 'string' ? code.slice(0, 40) : 'unknown';
}

const geocoder = new Geocoder(YANDEX_GEO_KEY);
// Маршрут из нескольких заказов: порядок, время приезда, сообщения клиентам (см. route-service.js)
const routeSvc = createRouteService({ db, geocoder: YANDEX_GEO_KEY ? geocoder : null, queue });
// Очередь уведомлений: отправка с повторами (см. outbox.js). Запуск идемпотентный: можно вызывать из обоих модулей.
db.init().then(() => queue.instance().start()).catch(e => console.error('[OUTBOX] запуск не удался:', errorCode(e)));
const notifier = new Notifier(process.env.BOT_TOKEN || '', COURIER_BOT_TOKEN, ADMIN_CHAT_ID, process.env.ADMIN_BOT_TOKEN || '');

// ===== Безопасность =====
function requireEnv(name) {
    if (!process.env[name]) {
        console.error(`[КРИТИЧЕСКАЯ ОШИБКА] Переменная окружения ${name} не установлена`);
        process.exit(1);
    }
    return process.env[name];
}
const WEBHOOK_SECRET = requireEnv('WEBHOOK_SECRET');

// Вход администратора: сессия в HttpOnly-cookie (см. admin-auth.js). Ключ из заголовка больше не принимается.
function verifyAdmin(req, res, next) { return require('./admin-auth').instance().verifyAdmin(req, res, next); }
// Простое ограничение запросов (в памяти процесса): 30 запросов/мин с одного IP
const _pubBuckets = new Map();
function publicLimiter(req, res, next) {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown', now = Date.now();
    let b = _pubBuckets.get(ip);
    if (!b || now > b.resetAt) {
        if (!b && _pubBuckets.size >= 10_000) {
            const oldestIp = _pubBuckets.keys().next().value;
            if (oldestIp !== undefined) _pubBuckets.delete(oldestIp);
        }
        b = { count: 0, resetAt: now + 60_000 };
        _pubBuckets.set(ip, b);
    }
    if (++b.count > 30) {
        res.set('Retry-After', String(Math.max(1, Math.ceil((b.resetAt - now) / 1000))));
        return res.status(429).json({ error: 'Too many requests' });
    }
    next();
}
setInterval(() => { const n = Date.now(); for (const [k, v] of _pubBuckets) if (n > v.resetAt) _pubBuckets.delete(k); }, 60_000).unref();
function verifyWebhookSecret(req, res, next) {
    // Telegram сам шлёт этот заголовок, если вебхук зарегистрирован с secret_token
    const secret = req.headers['x-telegram-bot-api-secret-token'];
    const a = Buffer.from(String(secret || '')), b = Buffer.from(WEBHOOK_SECRET);
    if (!secret || a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) {
        console.log(`[SECURITY] Неверный или отсутствующий webhook secret: ${secret ? '***' : 'missing'}`);
        return res.status(403).json({ error: 'Forbidden: invalid webhook secret' });
    }
    next();
}

let bot;
if (COURIER_BOT_TOKEN) {
    bot = new TelegramBot(COURIER_BOT_TOKEN, { polling: false });
}
const telegramProcessor = bot ? createTrackedUpdateProcessor(bot) : null;
const telegramInbox = bot ? createTelegramUpdateInbox(require('./db').pool) : null;

// Админ-бот для обработки кнопок
let adminBot;
if (process.env.ADMIN_BOT_TOKEN) {
    // polling:false — опрос запускает poll-guard под замком в базе (только один экземпляр на всю базу, см. bot/poll-guard.js).
    // Тайм-аут запроса: «тихо» умершее соединение закончится ошибкой, а не зависанием. family:4 — Railway не выпускает IPv6,
    // без этого Node перебирает адреса и при сбое выдаёт непонятный AggregateError.
    adminBot = new TelegramBot(process.env.ADMIN_BOT_TOKEN, { polling: false, request: { timeout: 30_000, family: 4 } });
    adminBot.on('polling_error', () => { /* ошибки опроса пишет poll-guard (раз в минуту, с причиной и записью о восстановлении) */ });
    adminBot.on('callback_query', async (query) => {
        const data = query.data;
        // Только владелец админ-чата может подтверждать курьеров и отменять заказы
        if (!isTrustedAdmin(query.from?.id)) {
            adminBot.answerCallbackQuery(query.id, { text: 'Нет доступа' }).catch(() => {});
            return;
        }
        if (data && data.startsWith('activate_courier_')) {
            const activation = require('./courier-activation').parseCourierActivation(data);
            const cid = activation && activation.id;
            if (!activation) {
                adminBot.answerCallbackQuery(query.id, { text: 'Некорректный номер курьера' });
                return;
            }
            try {
                const updated = await db.activateCourier(cid, activation.token);
                if (!updated) {
                    adminBot.answerCallbackQuery(query.id, { text: 'Заявка уже обработана или устарела' });
                    return;
                }
                adminBot.answerCallbackQuery(query.id, { text: 'Курьер активирован' });
                adminBot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: query.message.chat.id, message_id: query.message.message_id }).catch(() => {});
            } catch (e) { adminBot.answerCallbackQuery(query.id, { text: 'Ошибка активации' }); }
            return;
        }
        if (data && data.startsWith('cancel_')) {
            const raw = data.slice('cancel_'.length);
            if (!/^[0-9]{1,14}$/.test(raw)) {
                adminBot.answerCallbackQuery(query.id, { text: 'Некорректный номер' });
                return;
            }
            try {
                // Новые кнопки несут внутренний номер (до 9 цифр). Старые сообщения — номер заказа без «AP-» (12–14 цифр).
                let orderId = Number(raw);
                if (raw.length > 9) {
                    const r = await require('./db').pool.query('SELECT id FROM orders WHERE order_number = $1', ['AP-' + raw]);
                    orderId = r.rows[0] ? r.rows[0].id : 0;
                }
                const done = orderId ? await db.updateOrderStatus(orderId, 'CANCELLED') : false;
                if (done === false) {
                    adminBot.answerCallbackQuery(query.id, { text: 'Заказ не найден' });
                    return;
                }
                if (done !== true) { // ALREADY, доставлен или завершён: повторно никого не уведомляем
                    adminBot.answerCallbackQuery(query.id, { text: done === 'ALREADY' ? 'Заказ уже отменён' : 'Заказ нельзя отменить в этом статусе' });
                    adminBot.editMessageReplyMarkup({ inline_keyboard: [] }, {
                        chat_id: query.message.chat.id, message_id: query.message.message_id
                    }).catch(() => {});
                    return;
                }
                const order = await db.getOrderById(orderId);
                adminBot.answerCallbackQuery(query.id, { text: 'Заказ отменён' });
                adminBot.editMessageReplyMarkup({ inline_keyboard: [] }, {
                    chat_id: query.message.chat.id, message_id: query.message.message_id
                }).catch(() => {});
                adminBot.sendMessage(query.message.chat.id, `Заказ ${order?.order_number || orderId} отменён. Клиенту и курьеру (если заказ был на маршруте) сообщения отправлены.`).catch(() => {});
                // Сообщения клиенту и курьеру уже поставлены в очередь внутри отмены (см. cancel-flow.js)
            } catch (e) {
                console.error('[ADMIN BOT] Cancel error:', errorCode(e));
                adminBot.answerCallbackQuery(query.id, { text: 'Ошибка отмены' });
            }
        }
    });
    // /summary — сводка дня карточкой; дальше она сама обновляется (summary.js)
    adminBot.onText(/^\/summary(?:@[\w_]+)?(?:\s|$)/, async (msg) => {
        if (!isTrustedAdmin(msg.from?.id)) return;
        try { await summarySvc().send(); }
        catch (e) { console.error('[СВОДКА]', errorCode(e)); adminBot.sendMessage(msg.chat.id, 'Не удалось собрать сводку.').catch(() => {}); }
    });
    console.log('[OK] Админ-бот запущен (polling)');
}
let _summary = null;
function summarySvc() {
    if (!_summary) {
        _summary = require('./summary').createSummaryService({ db, pool: require('./db').pool, queue, chatId: ADMIN_CHAT_ID });
        _summary.start();
    }
    return _summary;
}
if (adminBot && ADMIN_CHAT_ID) summarySvc();      // после перезапуска карточка продолжает обновляться

// Опрос Telegram админ-ботом (кнопки «Отменить», «Активировать курьера», команда /summary). ADMIN_POLLING=off — не опрашивать (тесты, второй сервис).
let adminPolling = null;
if (adminBot && process.env.ADMIN_POLLING !== 'off') {
    adminPolling = require('./poll-guard').startGuardedPolling(adminBot, { name: 'ADMIN BOT', pool: require('./db').pool });
}
const getAdminPollingStatus = () => adminPolling ? adminPolling.status() : { name: 'ADMIN BOT', enabled: false };
const stopAdminPolling = () => adminPolling ? adminPolling.stop() : Promise.resolve();

// ====== Утилиты ======

function notifyAdmin(text, buttons = null, dedupKey = null, db = null, throwOnError = true) {
    if (!ADMIN_CHAT_ID) return Promise.resolve();
    return queue.notify('admin', ADMIN_CHAT_ID, text, { buttons, dedupKey: dedupKey || undefined, db, throwOnError });
}

const trackerPool = () => require('./db').pool;

// Состояния диалогов и причины недоставки хранятся в PostgreSQL и общие для экземпляров бота.

// Показывает карточку маршрута: правит то же сообщение, а если Telegram не дал — отправляет новое.
// Карточка одна на маршрут: все заказы пронумерованы, текущий отмечен стрелкой (courier-card.js).
async function renderRouteCard(chatId, messageId, routeId, wantedStopId = null) {
    const courier = await db.getCourierByTelegramId(chatId);
    const route = courier ? await db.getRouteByIdForCourier(routeId, courier.id) : null;
    if (!route) return false;
    const card = buildRouteCard(route, wantedStopId);
    const opts = { parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: card.keyboard } };
    if (messageId) {
        try { await bot.editMessageText(card.text, { chat_id: chatId, message_id: messageId, ...opts }); return true; }
        catch (e) {
            if (/not modified/i.test(String(e && e.message))) return true;
            console.error('[ROUTE] Не удалось обновить карточку маршрута:', errorCode(e));
        }
    }
    try { await bot.sendMessage(chatId, card.text, opts); return true; }
    catch (e) { console.error('[ROUTE] Не удалось отправить карточку маршрута:', errorCode(e)); return false; }
}

function generateRouteNumber() {
    return 'RL-' + String(Date.now()).slice(-4);
}

// Данные и действия выдаём только активному курьеру (деактивированный теряет доступ сразу)
async function getActiveCourier(user) {
    const c = await db.getCourierByTelegramId(user.id);
    return isActiveCourier(c) ? c : null;
}

async function getCourier(user) {
    return await db.getCourierByTelegramId(user.id);
}

async function requireActiveCourier(user, chatId) {
    const courier = await getCourier(user);
    const message = getCourierAccessMessage(courier);
    if (message) {
        await bot.sendMessage(chatId, message);
        return null;
    }
    return courier;
}

const { getTodayRoutes: getTodayRoutesForDb } = require('./courier-date');

async function getTodayRoutes(courierId) {
    return getTodayRoutesForDb(db, courierId);
}

async function getActiveRoute(courierId) {
    const routes = await getTodayRoutes(courierId);
    return routes.find(r => ['assigned', 'in_progress'].includes(r.status));
}

// ====== /car — Изменить авто и регномер ======
if (bot) {
    bot.onText(telegramCommandPattern('car'), async (msg) => {
        if (!isPrivateCourierMessage(msg)) return;
        const chatId = msg.chat.id;
        await telegramState.clear(chatId, msg.from.id);
        const courier = await requireActiveCourier(msg.from, chatId);
        if (!courier) return;
        await bot.sendMessage(chatId,
            `Текущий транспорт: <b>${escapeHtml(courier.vehicle_type || '—')}</b>\nРег.номер: <b>${escapeHtml(courier.license_plate || '—')}</b>\n\nОтправьте новый текст в формате:\n<b>Тип транспорта</b> (легковая/грузовая/пешком)\n<b>Рег. номер</b> (например: А 123 БВ 77)\n\nПример:\nлегковая\nА 777 ББ 97`,
            { parse_mode: 'HTML' }
        );
        await telegramState.set(chatId, msg.from.id, 'car', { courierId: courier.id });
    });

// ====== /start — Регистрация ======
if (bot) {
    bot.onText(telegramCommandPattern('start'), async (msg) => {
        if (!isPrivateCourierMessage(msg)) return;
        const chatId = msg.chat.id, user = msg.from;
        await telegramState.clear(chatId, user.id);
        const courier = await getCourier(user);
        if (courier) {
            if (courier.archived_at || !courier.is_active) {
                try {
                    const requested = await db.requestCourierReactivation(user.id, crypto.randomBytes(16).toString('hex'));
                    if (!requested) {
                        await bot.sendMessage(chatId, 'Не удалось создать заявку на восстановление доступа. Обратитесь к администратору.');
                        return;
                    }
                    if (requested.status === 'active') {
                        await showMainScreen(chatId, requested.courier);
                        return;
                    }
                    const pending = requested.courier;
                    const activationButtons = adminBot && ADMIN_CHAT_ID
                        ? [[{ text: 'Подтвердить восстановление курьера', callback_data: `activate_courier_${pending.id}_${pending.activation_token}` }]]
                        : null;
                    await notifyAdmin(
                        `[КУРЬЕР] Запрос на восстановление доступа: ${escapeHtml(pending.name)} (@${escapeHtml(pending.telegram_user || '-')})\nТел: ${escapeHtml(pending.phone || '—')}\nСтатус записи: ${pending.archived_at ? 'архивная' : 'деактивирована'}\nТребуется подтверждение администратора.`,
                        activationButtons,
                        `courier-reactivation:${pending.id}:${pending.activation_token}`,
                        null,
                        true
                    );
                    await bot.sendMessage(chatId, 'Запрос на восстановление доступа отправлен администратору. Доступ к маршрутам откроется после подтверждения.');
                } catch (e) {
                    console.error('[COURIER] reactivation request failed:', errorCode(e));
                    await bot.sendMessage(chatId, 'Не удалось отправить запрос на восстановление. Попробуйте позже.');
                }
                return;
            }
            await showMainScreen(chatId, courier);
            return;
        }
        await bot.sendMessage(chatId,
            'Добро пожаловать в систему доставки АВТОПРОМОЙЛ!\n\n' +
            'Для регистрации отправьте ваши данные в формате:\n\n' +
            '<b>Имя Фамилия</b>\n<b>Телефон</b>\n<b>Транспорт</b> (легковая/грузовая/пешком)\n\n' +
            'Пример:\nИванов Иван\n+79001234567\nлегковая',
            { parse_mode: 'HTML' }
        );
        await telegramState.set(chatId, user.id, 'registration', { username: user.username || '' });
    });

// ====== Главный экран курьера ======

async function showMainScreen(chatId, courier) {
    const todayRoutes = await getTodayRoutes(courier.id);
    const activeRoute = await getActiveRoute(courier.id);
    const stops = activeRoute ? (activeRoute.stops || []) : [];
    const totalStops = stops.length;
    const delivered = stops.filter(s => s.status === 'delivered').length;
    const failed = stops.filter(s => s.status === 'failed').length;
    const remaining = stops.filter(s => s.status === 'pending' || s.status === 'in_progress').length;

    let text = `<b>АВТОПРОМОЙЛ — Курьер</b>\n\n`;
    text += `Добрый день, ${escapeHtml(courier.name)}!\n\n`;
    text += `<b>Сегодня:</b>\n`;
    text += `Доставок: ${totalStops}\n`;
    text += `Выполнено: ${delivered}\n`;
    text += `Осталось: ${remaining}\n`;

    if (activeRoute) {
        text += `\n<b>Маршрут ${activeRoute.route_number}</b>\n`;
        text += `Статус: ${activeRoute.status === 'in_progress' ? 'В пути' : 'Назначен'}\n`;
    }

    const buttons = [];
    if (activeRoute && stops.length > 0) {
        if (activeRoute.status === 'assigned') {
            buttons.push([{ text: 'Поехал!', callback_data: `startroute_${activeRoute.id}` }]);
        }
        buttons.push([{ text: 'Маршрутный лист', callback_data: `showroute_${activeRoute.id}` }]);
        buttons.push([{ text: 'Не могу продолжить маршрут', callback_data: `reportroute_${activeRoute.id}` }]);
    }
    buttons.push([{ text: 'Обновить', callback_data: 'refresh_main' }]);

    bot.sendMessage(chatId, text, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: buttons }
    });
}

// ====== /today — Сегодняшние доставки ======

bot.onText(telegramCommandPattern('today'), async (msg) => {
    if (!isPrivateCourierMessage(msg)) return;
    const chatId = msg.chat.id;
    const courier = await requireActiveCourier(msg.from, chatId);
    if (!courier) return;

    const todayRoutes = await getTodayRoutes(courier.id);
    if (todayRoutes.length === 0) {
        bot.sendMessage(chatId, 'На сегодня доставок нет.');
        return;
    }

    let text = `<b>Доставки на сегодня</b>\n\n`;

    todayRoutes.forEach(route => {
        const stops = route.stops || [];
        const delivered = stops.filter(s => s.status === 'delivered').length;
        const routeLabel = route.status === 'transferred' ? ' — передан другому курьеру' : '';
        text += `<b>${escapeHtml(route.route_number)}</b> — ${stops.length} остановок (${delivered} доставлено)${routeLabel}\n`;
        stops.forEach((stop, idx) => {
            const icon = stop.status === 'delivered' ? '[OK]' : stop.status === 'failed' ? '[X]' : stop.status === 'transferred' ? '[ПЕРЕДАН]' : `[${idx + 1}]`;
            text += `  ${icon} ${escapeHtml(stop.order_number || '')} ${escapeHtml(stop.address)}\n`;
        });
        text += '\n';
    });

    bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
});

// ====== /route — Маршрутный лист (детальный) ======

bot.onText(telegramCommandPattern('route'), async (msg) => {
    if (!isPrivateCourierMessage(msg)) return;
    const chatId = msg.chat.id;
    const courier = await requireActiveCourier(msg.from, chatId);
    if (!courier) return;

    const activeRoute = await getActiveRoute(courier.id);
    if (!activeRoute) {
        bot.sendMessage(chatId, 'На сегодня маршрутов нет.');
        return;
    }

    sendRouteDetails(chatId, activeRoute);
});

async function sendRouteDetails(chatId, route) {
    // Начатый маршрут показываем рабочей карточкой (те же номера и кнопки, что при старте маршрута).
    if (route.status === 'in_progress') { await renderRouteCard(chatId, null, route.id, null); return; }
    const stops = route.stops || [];
    const completed = stops.filter(s => s.status === 'delivered').length;
    const failed = stops.filter(s => s.status === 'failed').length;

    let text = `<b>Маршрут ${escapeHtml(route.route_number)}</b>\n`;
    text += `Дата: ${escapeHtml(route.route_date)}\n`;
    const routeStatusLabel = ({ assigned: 'Назначен', in_progress: 'В пути', completed: 'Завершён', transferred: 'Передан другому курьеру' })[route.status] || route.status;
    text += `Статус: ${escapeHtml(routeStatusLabel)}\n`;
    if (route.status === 'transferred') text += 'Этот маршрут закрыт. Оставшиеся заказы переданы другому курьеру; старые действия недоступны.\n';
    text += `Остановок: ${stops.length} | Доставлено: ${completed} | Не доставлено: ${failed}\n\n`;

    stops.forEach((stop, idx) => {
        const statusIcon = stop.status === 'delivered' ? '[ДОСТАВЛЕН]' :
                          stop.status === 'failed' ? '[НЕ ДОСТАВЛЕН]' :
                          stop.status === 'cancelled' ? '[ОТМЕНЁН]' :
                          stop.status === 'transferred' ? '[ПЕРЕДАН]' : `[${stop.stop_number || idx + 1}]`;
        text += `<b>${statusIcon} ${escapeHtml(stop.order_number || '')}</b>\n`;
        text += `Адрес: ${escapeHtml(stop.address)}\n`;
        if (stop.items_count) text += `Товаров: ${escapeHtml(stop.items_count)}\n`;
        if (stop.amount_to_pay > 0) {
            text += `Сумма: ${escapeHtml(stop.amount_to_pay)} руб. [${stop.payment_status === 'paid' ? 'ОПЛАЧЕНО' : 'ОПЛАТА НА МЕСТЕ'}]\n`;
        }
        if (stop.phone) text += `Телефон: ${escapeHtml(stop.phone)}\n`;
        if (stop.time_window) text += `Окно: ${escapeHtml(stop.time_window)}\n`;
        if (stop.eta_at && stop.status === 'pending') text += `Ориентировочно: к ${require('./services/route-planner').formatEta(stop.eta_at).clock}\n`;
        if (stop.comment) text += `Комментарий: ${escapeHtml(stop.comment)}\n`;
        text += '\n';
    });

    // До старта маршрута кнопок «Доставлено/Не доставлено» нет (сервер всё равно ответит «Сначала начните маршрут»):
    // остаются только ссылки на навигацию. Телефон указан в тексте (кнопки tel: Telegram не принимает).
    const buttons = [];
    stops.forEach((stop) => {
        if (['pending', 'accepted'].includes(stop.status)) {
            const hasPoint = stop.lat && stop.lon;
            buttons.push([
                { text: `№${stop.stop_number} Навигатор`, url: hasPoint ? MapLinks.yandex(stop.address, parseFloat(stop.lat), parseFloat(stop.lon)) : MapLinks.yandex(stop.address) },
                { text: `№${stop.stop_number} 2GIS`, url: hasPoint ? MapLinks.gis2(parseFloat(stop.lat), parseFloat(stop.lon)) : 'https://2gis.ru' }
            ]);
        }
    });

    // Порядок точек строит система при назначении маршрута; кнопки «Построить маршрут» больше нет
    // (старый подбор считал по прямой линии и мог противоречить порядку, о котором уже знают клиенты).
    bot.sendMessage(chatId, text, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: buttons }
    });
}

// ====== /done — Быстрая отметка доставки ======

bot.onText(telegramCommandPattern('done'), async (msg) => {
    if (!isPrivateCourierMessage(msg)) return;
    const chatId = msg.chat.id;
    const courier = await requireActiveCourier(msg.from, chatId);
    if (!courier) return;

    const activeRoute = await getActiveRoute(courier.id);
    if (!activeRoute) {
        bot.sendMessage(chatId, 'Нет активного маршрута.');
        return;
    }

    if (activeRoute.status !== 'in_progress') {
        bot.sendMessage(chatId, 'Маршрут ещё не начат. Примите заказы и нажмите «Начать маршрут» (команда /route покажет список).');
        return;
    }
    // Отметки делаются в карточке маршрута: заказ выбирается кнопкой «Выбрать №…», дальше «В пути» → «У клиента» → «Доставлен».
    await renderRouteCard(chatId, null, activeRoute.id, null);
});

// ====== /status — Статистика ======

bot.onText(telegramCommandPattern('status'), async (msg) => {
    if (!isPrivateCourierMessage(msg)) return;
    const chatId = msg.chat.id;
    const courier = await requireActiveCourier(msg.from, chatId);
    if (!courier) return;

    const todayRoutes = await getTodayRoutes(courier.id);
    let totalDelivered = 0, totalFailed = 0, totalCash = 0;

    todayRoutes.forEach(r => {
        totalDelivered += r.completed || 0;
        totalFailed += r.failed || 0;
        totalCash += r.cash_collected || 0;
    });

    bot.sendMessage(chatId,
        `<b>Статус смены</b>\n\n` +
        `Курьер: ${escapeHtml(courier.name)}\n` +
        `Маршрутов сегодня: ${todayRoutes.length}\n` +
        `Доставлено: ${totalDelivered}\n` +
        `Не доставлено: ${totalFailed}\n` +
        `Собрано наличных: ${totalCash} руб.`,
        { parse_mode: 'HTML' }
    );
});

// ====== /help ======

bot.onText(telegramCommandPattern('help'), (msg) => {
    if (!isPrivateCourierMessage(msg)) return;
    bot.sendMessage(msg.chat.id,
        '<b>Команды курьера</b>\n\n' +
        '/start — регистрация / главный экран\n' +
        '/route — текущий маршрутный лист\n' +
        '/today — сегодняшние доставки\n' +
        '/done — быстрая отметка доставки\n' +
        '/status — статус смены\n' +
        '/help — эта справка\n\n' +
        'По вопросам: @avtopromol_support',
        { parse_mode: 'HTML' }
    );
});

// ====== Обработка callback-кнопок ======

if (bot) {
bot.on('callback_query', async (query) => {
 try {
    if (!isPrivateCourierCallback(query)) {
        bot.answerCallbackQuery(query.id, { text: 'Откройте личный чат с курьерским ботом' }).catch(() => {});
        return;
    }
    const chatId = query.message.chat.id;
    const data = query.data;
    console.log('[CALLBACK] Получено действие курьера');

    // ── Авторизация: маршрут и остановка должны принадлежать этому курьеру ──
    const ROUTE_ACTIONS = ['showroute_', 'startroute_', 'deliver_', 'optimizeroute_', 'reportroute_', 'routeissue_', 'delivered_', 'quickdelivered_', 'failed_', 'failreason_', 'pickstop_', 'handoffitem_', 'handoffconfirm_'];
    const routeOnlyMatch = /^(showroute|startroute|optimizeroute|reportroute)_(\d{1,15})$/.exec(data);
    const handoffItemMatch = /^handoffitem_(\d{1,15})_(\d{1,15})$/.exec(data);
    const handoffConfirmMatch = /^handoffconfirm_(\d{1,15})$/.exec(data);
    const routeIssueMatch = /^routeissue_(\d{1,15})_(breakdown|fuel|accident|other)$/.exec(data);
    const deliveryFlowMatch = /^deliver_(\d{1,15})_(\d{1,15})_(accept|enroute|arrived|done)$/.exec(data);
    const legacyStopMatch = /^(delivered|quickdelivered|failed|pickstop)_(\d{1,15})_(\d{1,15})$/.exec(data);
    const failureReasonMatch = /^failreason_(\d{1,15})_(\d{1,15})_([^_]{1,32})$/.exec(data);
    const isRouteAction = ROUTE_ACTIONS.some(a => data.startsWith(a));
    const validFailureReason = failureReasonMatch &&
        (failureReasonMatch[3] === 'other' || Object.prototype.hasOwnProperty.call(REASONS, failureReasonMatch[3]) || Object.values(REASONS).includes(failureReasonMatch[3]));
    if (isRouteAction && !routeOnlyMatch && !routeIssueMatch && !deliveryFlowMatch && !legacyStopMatch && !validFailureReason && !handoffItemMatch && !handoffConfirmMatch) {
        bot.answerCallbackQuery(query.id, { text: 'Некорректное действие. Обновите маршрут.', show_alert: true }).catch(() => {});
        return;
    }
    if (routeOnlyMatch || routeIssueMatch || deliveryFlowMatch || legacyStopMatch || validFailureReason || handoffItemMatch || handoffConfirmMatch) {
        const rId = Number(routeOnlyMatch ? routeOnlyMatch[2]
            : routeIssueMatch ? routeIssueMatch[1]
                : failureReasonMatch ? failureReasonMatch[1]
                    : deliveryFlowMatch ? deliveryFlowMatch[1]
                        : handoffItemMatch ? handoffItemMatch[1]
                            : handoffConfirmMatch ? handoffConfirmMatch[1] : legacyStopMatch[2]);
        const hasStop = !!(deliveryFlowMatch || legacyStopMatch || failureReasonMatch || handoffItemMatch);
        const sId = hasStop
            ? Number(failureReasonMatch ? failureReasonMatch[2]
                : deliveryFlowMatch ? deliveryFlowMatch[2]
                    : handoffItemMatch ? handoffItemMatch[2] : legacyStopMatch[3])
            : null;
        if (!Number.isSafeInteger(rId) || rId <= 0 || (hasStop && (!Number.isSafeInteger(sId) || sId <= 0))) {
            bot.answerCallbackQuery(query.id, { text: 'Некорректный номер маршрута или остановки', show_alert: true }).catch(() => {});
            return;
        }
        const me = await db.getCourierByTelegramId(query.from.id);
        const accessMessage = getCourierAccessMessage(me);
        if (accessMessage) {
            bot.answerCallbackQuery(query.id, { text: accessMessage, show_alert: true }).catch(() => {});
            return;
        }
        const rt = me ? await db.getRouteByIdForCourier(rId, me.id) : null;
        const owns = me && me.is_active && rt && String(rt.courier_id) === String(me.id)
            && (sId === null || (rt.stops || []).some(s => s.id === sId));
        if (!owns) {
            console.warn('[SECURITY] Отклонено действие без прав на маршрут');
            bot.answerCallbackQuery(query.id, { text: 'Нет доступа к этому маршруту' }).catch(() => {});
            return;
        }
        const isAccept = data.startsWith('deliver_') && data.endsWith('_accept');
        // Сначала проверяем отмену: старые кнопки отменённого заказа должны сообщать об отмене,
        // а не маскировать её предупреждением о незапущенном маршруте.
        if (sId !== null) {
            const chk = await checkStopActive(require('./db').pool, sId);
            if (!chk.active) {
                bot.answerCallbackQuery(query.id, { text: chk.reason === 'cancelled' ? 'Заказ отменён. Везти его не нужно.' : 'Остановка не найдена', show_alert: true }).catch(() => {});
                if (chk.reason === 'cancelled' && query.message) {
                    bot.editMessageReplyMarkup({ inline_keyboard: CANCELLED_BUTTON }, { chat_id: chatId, message_id: query.message.message_id })
                        .catch(() => bot.editMessageReplyMarkup({ inline_keyboard: CANCELLED_BUTTON_OLD }, { chat_id: chatId, message_id: query.message.message_id }).catch(() => {}));
                }
                return;
            }
        }
        if (!isAccept && ['delivered_', 'quickdelivered_', 'failed_', 'failreason_'].some(a => data.startsWith(a)) && rt.status !== 'in_progress') {
            bot.answerCallbackQuery(query.id, { text: 'Сначала необходимо начать весь маршрут', show_alert: true }).catch(() => {});
            return;
        }
    }

    if (handoffItemMatch) {
        const routeId = Number(handoffItemMatch[1]), stopId = Number(handoffItemMatch[2]);
        const courier = await db.getCourierByTelegramId(query.from.id);
        const result = await db.markRouteHandoffStopReceived(routeId, stopId, { expectedCourierId: courier.id });
        if (!['received', 'already'].includes(result.status)) {
            bot.answerCallbackQuery(query.id, { text: result.status === 'already_confirmed'
                ? 'Сверка уже подтверждена' : 'Не удалось отметить получение: ' + result.status, show_alert: true }).catch(() => {});
            return;
        }
        const remainingButtons = (query.message.reply_markup?.inline_keyboard || [])
            .filter(row => !row.some(button => button.callback_data === data));
        try { await bot.editMessageReplyMarkup({ inline_keyboard: remainingButtons }, { chat_id: chatId, message_id: query.message.message_id }); }
        catch (e) { console.error('[HANDOFF] Не удалось обновить карточку отправления:', errorCode(e)); }
        bot.answerCallbackQuery(query.id, {
            text: `Получено отправлений: ${result.received} из ${result.total}`
        }).catch(() => {});
        return;
    }

    if (handoffConfirmMatch) {
        const routeId = Number(handoffConfirmMatch[1]);
        const courier = await db.getCourierByTelegramId(query.from.id);
        const result = await db.confirmRouteHandoff(routeId, { expectedCourierId: courier.id });
        if (result.status === 'incomplete') {
            bot.answerCallbackQuery(query.id, {
                text: `Сверены не все отправления: ${result.received} из ${result.total}`,
                show_alert: true
            }).catch(() => {});
            return;
        }
        if (!['confirmed', 'already'].includes(result.status)) {
            bot.answerCallbackQuery(query.id, { text: 'Не удалось подтвердить получение: ' + result.status, show_alert: true }).catch(() => {});
            return;
        }
        const remainingButtons = (query.message.reply_markup?.inline_keyboard || [])
            .filter(row => !row.some(button => button.callback_data === data));
        try { await bot.editMessageReplyMarkup({ inline_keyboard: remainingButtons }, { chat_id: chatId, message_id: query.message.message_id }); }
        catch (e) { console.error('[HANDOFF] Не удалось обновить маршрутный лист:', errorCode(e)); }
        await bot.sendMessage(chatId,
            `Сверка завершена: получено ${result.received} из ${result.total} отправлений. Теперь можно принимать заказы и начинать маршрут.`);
        const confirmedRoute = await db.getRouteById(routeId).catch(() => null);
        await notifyAdmin(
            `[ПЕРЕДАЧА] ${escapeHtml(confirmedRoute?.route_number || routeId)}: курьер ${escapeHtml(courier.name || '')} подтвердил получение всех ${result.total} отправлений.`,
            null, `route-handoff-confirmed:${routeId}`, null, true
        ).catch(e => console.error('[HANDOFF] Не удалось уведомить диспетчера:', errorCode(e)));
        bot.answerCallbackQuery(query.id, { text: 'Получение всех отправлений подтверждено' }).catch(() => {});
        return;
    }

    if (data.startsWith('reportroute_')) {
        const routeId = Number(data.split('_')[1]);
        const keyboard = [[
            { text: 'Поломка автомобиля', callback_data: `routeissue_${routeId}_breakdown` },
            { text: 'Закончилось топливо', callback_data: `routeissue_${routeId}_fuel` }
        ], [
            { text: 'ДТП', callback_data: `routeissue_${routeId}_accident` },
            { text: 'Другая причина', callback_data: `routeissue_${routeId}_other` }
        ]];
        await bot.sendMessage(chatId, 'Почему вы не можете продолжить маршрут?', { reply_markup: { inline_keyboard: keyboard } });
        bot.answerCallbackQuery(query.id);
        return;
    }

    if (data.startsWith('routeissue_')) {
        const reasons = { breakdown: 'Поломка автомобиля', fuel: 'Закончилось топливо', accident: 'ДТП', other: 'Другая причина' };
        const [, routeId, reason] = data.split('_');
        const courier = await db.getCourierByTelegramId(query.from.id);
        const route = courier ? await db.getRouteByIdForCourier(Number(routeId), courier.id) : null;
        if (!route || !['assigned', 'in_progress'].includes(route.status)) {
            bot.answerCallbackQuery(query.id, { text: 'Маршрут уже недоступен', show_alert: true }).catch(() => {});
            return;
        }
        const remaining = (route.stops || []).filter(s => ['pending', 'accepted', 'in_progress'].includes(s.status)).length;
        if (!remaining) { bot.answerCallbackQuery(query.id, { text: 'В маршруте нет оставшихся заказов', show_alert: true }).catch(() => {}); return; }
        await telegramState.clearPendingReason(chatId, query.from.id);
        await telegramState.set(chatId, query.from.id, 'route_issue_location', { routeId: route.id, reason });
        await bot.sendMessage(chatId,
            'Укажите место, где второй курьер сможет забрать заказы.\n\nОтправьте геопозицию через скрепку → «Геопозиция» или напишите точный адрес/ориентир. Не отправляйте геопозицию текущего клиента, если вы находитесь не там.');
        bot.answerCallbackQuery(query.id, { text: 'Ожидаю место передачи' }).catch(() => {});
        return;
    }
    if (data.startsWith('showroute_')) {
        const routeId = parseInt(data.split('_')[1]);
        const courier = await db.getCourierByTelegramId(query.from.id);
        const route = courier ? await db.getRouteByIdForCourier(routeId, courier.id) : null;
        if (route) sendRouteDetails(chatId, route);
        bot.answerCallbackQuery(query.id);
        return;
    }

    if (data === 'refresh_main') {
        const courier = await requireActiveCourier(query.from, chatId);
        if (courier) await showMainScreen(chatId, courier);
        bot.answerCallbackQuery(query.id);
        return;
    }

    if (data.startsWith('startroute_')) {
        const routeId = parseInt(data.split('_')[1]);
        bot.answerCallbackQuery(query.id, { text: 'Проверяю готовность маршрута…' }).catch(() => {});
        await handleStartRoute(chatId, routeId, query.from);
        return;
    }

    // ====== Новый flow доставки: accept → enroute → arrived → done ======
    if (data.startsWith('deliver_')) {
        const parts = data.split('_');
        const routeId = parseInt(parts[1]);
        const stopId = parseInt(parts[2]);
        const action = parts[3];
        await handleDeliveryFlow(chatId, routeId, stopId, action, query);
        return;
    }

    if (data.startsWith('optimizeroute_')) {
        const routeId = parseInt(data.split('_')[1]);
        handleOptimizeRoute(chatId, routeId);
        bot.answerCallbackQuery(query.id);
        return;
    }

    // Кнопки «Доставлено» из старых сообщений: тот же путь, что и у «Доставлен» в карточке (одна транзакция, без дублей).
    if (data.startsWith('delivered_') || data.startsWith('quickdelivered_')) {
        const [, routeId, stopId] = data.split('_');
        await handleDeliveryFlow(chatId, parseInt(routeId), parseInt(stopId), 'done', query);
        return;
    }

    // Курьер сам выбирает, какой заказ везёт; порядок точек и состояние остальных не меняются.
    if (data.startsWith('pickstop_')) {
        const [, routeId, stopId] = data.split('_');
        await telegramState.clearPendingReason(chatId, query.from.id);
        await renderRouteCard(chatId, query.message?.message_id, parseInt(routeId), parseInt(stopId));
        bot.answerCallbackQuery(query.id).catch(() => {});
        return;
    }

    if (data.startsWith('failed_')) {
        const [, routeId, stopId] = data.split('_');
        await showFailureReasons(chatId, parseInt(routeId), parseInt(stopId), query.message?.message_id);
        bot.answerCallbackQuery(query.id).catch(() => {});
        return;
    }

    if (data.startsWith('failreason_')) {
        const parts = data.split('_');
        const routeId = parseInt(parts[1]);
        const stopId = parseInt(parts[2]);
        const code = parts.slice(3).join('_');
        // Короткие коды причин (лимит Telegram на callback_data — 64 байта); полный текст — из старых сообщений.
        const reason = code === 'other' ? 'Другое' : (REASONS[code] || code);
        // Callback приходит из самого сообщения с выбором причины; reply_to_message Telegram не гарантирует.
        const originMessageId = query.message?.message_id || null;
        await handleDeliveryResult(routeId, stopId, 'failed', chatId, query.id, reason, originMessageId, query.from?.id);
        return;
    }

    if (data === 'noop_cancelled') {
        bot.answerCallbackQuery(query.id, { text: 'Заказ отменён. Везти его не нужно.', show_alert: true }).catch(() => {});
        return;
    }

    if (data === 'noop') {
        bot.answerCallbackQuery(query.id, { text: 'Заказ уже доставлен' });
        return;
    }

 } catch (e) {
    console.error('[ОШИБКА] Callback query:', e && (e.code || e.name) || 'unknown');
    try { bot.answerCallbackQuery(query.id, { text: 'Не удалось обработать действие' }); } catch (_) {}
 }
});
} // end if (bot) callback_query

// ====== Старт маршрута ======

async function handleStartRoute(chatId, routeId, user) {
    const courier = user?.id ? await db.getCourierByTelegramId(user.id) : null;
    const courierName = String(courier?.name || [user?.first_name, user?.last_name].filter(Boolean).join(' ') || user?.username || 'не указан').trim();
    const route = courier ? await db.getRouteByIdForCourier(routeId, courier.id) : null;
    if (!route || !courier || !courier.is_active || courier.archived_at || String(route.courier_id) !== String(courier.id)) {
        bot.sendMessage(chatId, 'Доступ к этому маршруту закрыт. Обратитесь к администратору.').catch(() => {});
        return;
    }
    const started = await db.startRouteIfAllAccepted(routeId, {
        expectedCourierId: courier.id,
        afterStart: async ({ client, route: startedRoute, stops }) => {
            await notifyAdmin(
                `[МАРШРУТ] ${escapeHtml(startedRoute.route_number)} начат курьером ${escapeHtml(courierName)}`,
                null, `route-started:${routeId}`, client, true);
            // Уведомление с рабочей карточкой фиксируется в той же транзакции, что и старт маршрута.
            const startedStops = (stops || []).map(stop => ({
                ...stop, status: stop.status === 'accepted' ? 'in_progress' : stop.status
            }));
            const card = buildRouteCard({ ...startedRoute, stops: startedStops }, null);
            await queue.notify('courier', chatId, card.text, {
                buttons: card.keyboard, dedupKey: `route-start-card:${routeId}`, db: client, throwOnError: true
            });
        }
    });
    if (started.status === 'handoff_required') {
        bot.sendMessage(chatId, 'Сначала сверьте все отправления и подтвердите их получение. Начать маршрут пока нельзя.');
        return;
    }
    if (started.status === 'not_ready') {
        bot.sendMessage(chatId, `Сначала примите все заказы маршрута. Осталось принять: ${started.waiting}.`);
        return;
    }
    if (started.status === 'already') {
        bot.sendMessage(chatId, 'Этот маршрут уже начат.');
        return;
    }
    if (started.status !== 'started') {
        bot.sendMessage(chatId, 'Не удалось начать маршрут: нет активных заказов или маршрут недоступен.');
        return;
    }

    try {
        // Пересчитываем ETA без массовой рассылки клиентам: каждый клиент получит
        // «Курьер в пути» только когда курьер начнёт именно его заказ.
        // Пересчёт ETA не влияет на доступность уже поставленной в outbox карточки.
        await routeSvc.refreshEtas({ routeId, expectedCourierId: courier.id, notifyNew: false }).catch(e => {
            console.error('[ROUTE] Не удалось обновить ETA после старта:', errorCode(e));
        });
    } catch (e) {
        console.error('[ROUTE] Не удалось отправить единый маршрут:', errorCode(e));
        bot.sendMessage(chatId, 'Маршрут начат, но не удалось показать маршрутную карточку. Откройте /route для просмотра.');
    }
}

// ====== Flow доставки: accept → enroute → arrived → done ======

async function handleDeliveryFlow(chatId, routeId, stopId, action, query) {
    const msgId = query.message.message_id;
    // Для чтения маршрута сначала определяем курьера по Telegram ID, затем ограничиваем SQL его активным владением.
    const courierForNotice = query?.from?.id ? await db.getCourierByTelegramId(query.from.id) : null;
    const currentRoute = courierForNotice ? await db.getRouteByIdForCourier(routeId, courierForNotice.id) : null;
    if (!courierForNotice || !courierForNotice.is_active || courierForNotice.archived_at || !currentRoute || String(currentRoute.courier_id) !== String(courierForNotice.id)) {
        bot.answerCallbackQuery(query.id, { text: getCourierAccessMessage(courierForNotice) || 'Нет доступа к этому маршруту', show_alert: true }).catch(() => {});
        return;
    }
    const courierName = String(courierForNotice?.name || [query?.from?.first_name, query?.from?.last_name].filter(Boolean).join(' ') || query?.from?.username || 'не указан').trim();
    if (action !== 'accept' && currentRoute.status !== 'in_progress') {
        bot.answerCallbackQuery(query.id, { text: 'Сначала курьер должен начать весь маршрут', show_alert: true }).catch(() => {});
        return;
    }
    stopId = parseInt(stopId); // Гарантируем что stopId — число
    console.log(`[DELIVER] action=${action}, routeId=${routeId}, stopId=${stopId}`);

    // Курьер сам выбирает, какой заказ везёт: порядок точек не навязываем. Проверяем только, что заказ ещё в работе
    // и что курьер не «у клиента» по другому заказу (его сначала нужно закрыть: «Доставлен» или «Не доставлено»).
    if (['enroute', 'arrived', 'done'].includes(action)) {
        const stops = currentRoute.stops || [];
        const stop = stops.find(s => Number(s.id) === stopId);
        if (!stop || ['delivered', 'failed', 'cancelled'].includes(stop.status)) {
            const text = !stop ? 'Остановка не найдена.'
                : stop.status === 'delivered' ? `Заказ №${stop.stop_number} уже доставлен.`
                : stop.status === 'failed' ? `Заказ №${stop.stop_number} уже отмечен как недоставленный.`
                : 'Заказ отменён. Везти его не нужно.';
            bot.answerCallbackQuery(query.id, { text, show_alert: true }).catch(() => {});
            await renderRouteCard(chatId, msgId, routeId, null);
            return;
        }
        if (action !== 'done') {
            // Читаем актуальную остановку напрямую из БД, а не из снимка currentRoute.
            const atClient = await db.getRouteStopAtClient(routeId, stopId, courierForNotice.id);
            if (atClient) {
                bot.answerCallbackQuery(query.id, {
                    text: `Сначала закончите заказ №${atClient.stop_number} (${atClient.order_number || ''}): вы у клиента. Нажмите «Доставлен» или «Не доставлено».`,
                    show_alert: true
                }).catch(() => {});
                await renderRouteCard(chatId, msgId, routeId, atClient.id);
                return;
            }
        }
    }

    if (action === 'accept') {
        const accepted = await db.acceptRouteStop(routeId, stopId, {
            expectedCourierId: courierForNotice.id,
            afterAccept: async ({ client, stop: acceptedStop, route: acceptedRoute, stops }) => {
                const who = courierName;
                await notifyAdmin(
                    `[ДОСТАВКА] ${escapeHtml(acceptedRoute.route_number || '')} | курьер принял заказ (забрал со склада)\n` +
                    `Заказ: ${escapeHtml(acceptedStop.order_number || '')} (точка ${acceptedStop.stop_number} из ${acceptedRoute.total_orders || ''})\nАдрес: ${escapeHtml(acceptedStop.address || '')}` +
                    (who ? `\nКурьер: ${escapeHtml(who)}` : ''),
                    null, `admin-step-accept:${stopId}`, client, true);

                // Прогресс приёма и кнопка старта — часть той же транзакции, что и принятие остановки.
                const activeStops = (stops || []).filter(s => !['cancelled', 'delivered', 'failed'].includes(s.status));
                const waiting = activeStops.filter(s => s.status !== 'accepted' && s.status !== 'in_progress').length;
                const acceptedCount = activeStops.length - waiting;
                if (activeStops.length > 0 && waiting === 0) {
                    await queue.notify('courier', chatId,
                        `Все заказы маршрута ${escapeHtml(acceptedRoute.route_number)} приняты (${acceptedCount} из ${activeStops.length}). Можно выезжать.`,
                        { buttons: [[{ text: 'Начать маршрут', callback_data: `startroute_${routeId}` }]],
                            dedupKey: `route-all-accepted:${routeId}`, db: client, throwOnError: true });
                } else if (activeStops.length > 0) {
                    await queue.notify('courier', chatId,
                        `Заказ принят. Принято ${acceptedCount} из ${activeStops.length}. Осталось принять: ${waiting}.`,
                        { dedupKey: `route-accept-progress:${stopId}`, db: client, throwOnError: true });
                }
            }
        });
        if (!['accepted', 'already'].includes(accepted.status)) {
            const message = accepted.status === 'handoff_required'
                ? 'Сначала получите и сверьте все отправления, затем подтвердите получение.'
                : 'Не удалось принять заказ: ' + accepted.status;
            bot.answerCallbackQuery(query.id, { text: message, show_alert: true }).catch(() => {});
            return;
        }
        // До общего старта маршрута у принятого заказа не должно быть кнопки «У клиента».
        // Действия доставки появятся отдельной карточкой после нажатия «Начать маршрут».
        const nextButtons = [
            ...(query.message.reply_markup?.inline_keyboard?.filter(row => row.some(b => b.url)) || [])
        ];
        try { await bot.editMessageReplyMarkup({ inline_keyboard: nextButtons }, { chat_id: chatId, message_id: msgId }); }
        catch (e) { console.error('[DELIVER] edit error:', errorCode(e)); }
        bot.answerCallbackQuery(query.id, { text: accepted.status === 'already' ? 'Заказ уже принят' : 'Заказ принят. Примите остальные заказы маршрута.' }).catch(() => {});

        // Прогресс приёма и кнопка старта уже записаны в outbox внутри транзакции acceptRouteStop.
    }

    else if (action === 'enroute') {
        // Этап и обязательные уведомления клиенту/администратору фиксируются одной транзакцией.
        // courierForNotice загружен один раз в начале обработки действия.
        const changed = await db.setStopStage(stopId, 'enroute', {
            expectedCourierId: courierForNotice.id,
            expectedRouteId: routeId,
            afterUpdate: async ({ client, stop, route }) => {
                const who = courierName;
                await notifyAdmin(
                    `[ДОСТАВКА] ${escapeHtml(route.route_number || '')} | курьер выехал к клиенту\nЗаказ: ${escapeHtml(stop.order_number || '')} (точка ${stop.stop_number} из ${route.stop_count || 0})\nАдрес: ${escapeHtml(stop.address || '')}` +
                    (who ? `\nКурьер: ${escapeHtml(who)}` : ''),
                    null, `admin-step-enroute:${stopId}`, client, true);
                if (stop.client_chat_id) {
                    const phone = String(courierForNotice?.phone || '').trim();
                    const contact = phone
                        ? `Для уточнения времени прибытия позвоните курьеру ${escapeHtml(courierForNotice?.name || '')}: ${escapeHtml(phone)}.`
                        : 'Телефон курьера пока не указан. Для уточнения времени прибытия свяжитесь с нами.';
                    await queue.notify('client', stop.client_chat_id,
                        `<b>Заказ ${escapeHtml(stop.order_number)}</b>\n\nСтатус: <b>Курьер выехал</b>\nКурьер везёт ваш заказ.\n${contact}`,
                        { dedupKey: `stop-enroute:${stopId}`, db: client, throwOnError: true });
                }
            }
        });
        if (!changed) {
            const atClient = await db.getRouteStopAtClient(routeId, stopId, courierForNotice.id);
            if (atClient) {
                bot.answerCallbackQuery(query.id, {
                    text: `Сначала закончите заказ №${atClient.stop_number} (${atClient.order_number || ''}): вы у клиента. Нажмите «Доставлен» или «Не доставлено».`,
                    show_alert: true
                }).catch(() => {});
                await renderRouteCard(chatId, msgId, routeId, atClient.id);
                return;
            }
        }
        await renderRouteCard(chatId, msgId, routeId, stopId);
        bot.answerCallbackQuery(query.id, { text: changed ? 'Вы в пути. Клиент уведомлён.' : 'Этот шаг уже отмечен.' }).catch(() => {});
        if (!changed) return;

        // После commit обновляем внутреннюю карточку заказа; клиентское сообщение уже в outbox.
        try {
            const route = await db.getRouteByIdForCourier(routeId, courierForNotice.id);
            const stop = route?.stops?.find(s => parseInt(s.id) === parseInt(stopId));
            try {
                // Обновляем только внутренние ориентиры курьера; ETA клиенту не отправляем.
                await routeSvc.refreshEtas({ routeId, expectedCourierId: courierForNotice.id, firstStopId: stopId });
            } catch (e) { console.error('[DELIVER] обновление маршрутного листа не удалось:', errorCode(e)); }
            const courier = courierForNotice;
            if (stop?.order_number && stop.status !== 'cancelled') {
                // Карточка заказа обновляется без ETA, а отдельное сообщение сообщает только о выезде.
                await trackerEvent(trackerPool(), stop.order_number, { stage: 'enroute', eta: '', courier: courier?.name || '' }).catch(() => {});
            }
        } catch (e) { console.error('[DELIVER] notify error:', errorCode(e)); }
    }

    else if (action === 'arrived') {
        const changed = await db.setStopStage(stopId, 'arrived', {
            expectedCourierId: courierForNotice.id,
            expectedRouteId: routeId,
            afterUpdate: async ({ client, stop, route }) => {
                const who = courierName;
                await notifyAdmin(
                    `[ДОСТАВКА] ${escapeHtml(route.route_number || '')} | курьер приехал к клиенту\nЗаказ: ${escapeHtml(stop.order_number || '')} (точка ${stop.stop_number} из ${route.stop_count || 0})\nАдрес: ${escapeHtml(stop.address || '')}` +
                    (who ? `\nКурьер: ${escapeHtml(who)}` : ''),
                    null, `admin-step-arrived:${stopId}`, client, true);
                if (stop.client_chat_id) {
                    await queue.notify('client', stop.client_chat_id,
                        `<b>Заказ ${escapeHtml(stop.order_number)}</b>\n\nСтатус: <b>Курьер приехал</b>\nКурьер у вас, встречайте заказ.`,
                        { dedupKey: `stop-arrived:${stopId}`, db: client, throwOnError: true });
                }
            }
        });
        if (!changed) {
            const atClient = await db.getRouteStopAtClient(routeId, stopId, courierForNotice.id);
            if (atClient) {
                bot.answerCallbackQuery(query.id, {
                    text: `Сначала закончите заказ №${atClient.stop_number} (${atClient.order_number || ''}): вы у клиента. Нажмите «Доставлен» или «Не доставлено».`,
                    show_alert: true
                }).catch(() => {});
                await renderRouteCard(chatId, msgId, routeId, atClient.id);
                return;
            }
        }
        await renderRouteCard(chatId, msgId, routeId, stopId);
        bot.answerCallbackQuery(query.id, { text: changed ? 'Клиент уведомлён. Подтвердите передачу заказа.' : 'Этот шаг уже отмечен.' }).catch(() => {});
        if (!changed) return;

        // Клиентское уведомление уже записано в outbox вместе с этапом остановки.
        try {
            const route = await db.getRouteByIdForCourier(routeId, courierForNotice.id);
            const stop = route?.stops?.find(s => parseInt(s.id) === parseInt(stopId));
            if (stop?.order_number && stop.status !== 'cancelled') {
                await trackerEvent(trackerPool(), stop.order_number, { stage: 'arrived', eta: '' }).catch(() => {});
            }
        } catch (e) { console.error('[DELIVER] tracker update error:', errorCode(e)); }
    }

    else if (action === 'done') {
        // Сначала атомарно фиксируем доставку. Только первый callback получает status=completed.
        let completion;
        try {
            completion = await db.completeDeliveryStop(stopId, {
                expectedCourierId: courierForNotice.id,
                expectedRouteId: routeId,
                afterComplete: async ({ client, stop: deliveredStop, route: deliveredRoute }) => {
                    const who = courierName;
                    await notifyAdmin(
                        `[ДОСТАВКА] ${escapeHtml(deliveredRoute.route_number || '')} | заказ доставлен\n` +
                        `Заказ: ${escapeHtml(deliveredStop.order_number || '')} (точка ${deliveredStop.stop_number} из ${deliveredRoute.total_orders || ''})\nАдрес: ${escapeHtml(deliveredStop.address || '')}` +
                        (who ? `\nКурьер: ${escapeHtml(who)}` : ''),
                        null, `admin-step-done:${stopId}`, client, true);
                }
            });
        } catch (e) {
            console.error('[DELIVER] completion transaction failed:', errorCode(e));
            bot.answerCallbackQuery(query.id, { text: 'Не удалось завершить доставку. Повторите позже.', show_alert: true }).catch(() => {});
            return;
        }

        if (completion.status !== 'completed') {
            const messages = {
                already: 'Доставка уже отмечена.',
                cancelled: 'Заказ отменён. Доставку завершить нельзя.',
                not_found: 'Остановка не найдена.',
                forbidden: 'Нельзя завершить доставку в текущем статусе.'
            };
            bot.answerCallbackQuery(query.id, {
                text: messages[completion.status] || 'Действие не выполнено.',
                show_alert: completion.status !== 'already'
            }).catch(() => {});
            await renderRouteCard(chatId, msgId, routeId, null);
            return;
        }

        // Карточка: этот заказ «доставлен», выбранным становится следующий (тот, к которому уже едет курьер, или первый по порядку).
        await renderRouteCard(chatId, msgId, routeId, null);
        bot.answerCallbackQuery(query.id, { text: 'Заказ доставлен!' }).catch(() => {});

        routeSvc.refreshEtas({ routeId, expectedCourierId: courierForNotice.id, notifyNew: false }).catch(e => console.error('[DELIVER] пересчёт времени не удался:', errorCode(e)));

        // Клиентское уведомление уже записано в outbox в той же транзакции, что и доставка.
        // Здесь обновляем карточку и, если её нет, один раз ставим отдельный запрос оценки.
        try {
            const route = await db.getRouteByIdForCourier(routeId, courierForNotice.id);
            const stop = route?.stops?.find(s => parseInt(s.id) === stopId);
            if (stop?.client_chat_id && stop.status !== 'cancelled') {
                const onCard = await trackerEvent(trackerPool(), stop.order_number, { stage: 'delivered', eta: '', canRate: true }).catch(() => false);
                const courier = onCard ? null : (await db.getCouriers()).find(c => c.id === route?.courier_id);
                if (courier) {
                    const rateButtons = [[1,2,3,4,5].map(n => ({
                        text: String(n),
                        callback_data: `rate_${courier.id}_${stop.id}_${n}`
                    }))];
                    await queue.notify('client', stop.client_chat_id, 'Пожалуйста, оцените доставку:', {
                        buttons: rateButtons,
                        dedupKey: `stop-rating:${stopId}`,
                        delaySec: 3, throwOnError: true
                    });
                }
            }
        } catch (e) { console.error('[DELIVER] client card/rating update error:', errorCode(e)); }
    }
}

function buildNavButtons(route, stop, nextState) {
    const buttons = [];

    // Кнопки навигации (всегда показываем если есть координаты)
    if (stop.lat && stop.lon) {
        const yandexUrl = MapLinks.yandex(stop.address, parseFloat(stop.lat), parseFloat(stop.lon));
        const gis2Url = MapLinks.gis2(parseFloat(stop.lat), parseFloat(stop.lon));
        buttons.push([
            { text: 'Яндекс Карты', url: yandexUrl },
            { text: '2GIS', url: gis2Url }
        ]);
    }

    // Кнопка действия в зависимости от состояния
    if (nextState === 'enroute') {
        buttons.push([{ text: 'В пути', callback_data: `deliver_${route.id}_${stop.id}_enroute` }]);
    } else if (nextState === 'arrived') {
        buttons.push([{ text: 'У клиента', callback_data: `deliver_${route.id}_${stop.id}_arrived` }]);
    } else if (nextState === 'done') {
        buttons.push([{ text: 'Доставлен', callback_data: `deliver_${route.id}_${stop.id}_done` }]);
    }

    // Кнопка "Не доставлено" (кроме финального состояния)
    if (nextState !== 'done') {
        buttons.push([{ text: 'Не доставлено', callback_data: `failed_${route.id}_${stop.id}` }]);
    }

    return buttons;
}

// ====== Причины не доставки ======

async function showFailureReasons(chatId, routeId, stopId, messageId = null) {
    const courier = await db.getCourierByTelegramId(chatId);
    const route = courier ? await db.getRouteByIdForCourier(routeId, courier.id) : null;
    if (!route) return;
    // Список причин показываем в том же сообщении, что и карточка: новых сообщений не появляется.
    const picker = buildReasonPicker(route, stopId);
    const opts = { parse_mode: 'HTML', reply_markup: { inline_keyboard: picker.keyboard } };
    if (messageId) {
        try { await bot.editMessageText(picker.text, { chat_id: chatId, message_id: messageId, ...opts }); return; }
        catch (e) {
            if (/not modified/i.test(String(e && e.message))) return;
            console.error('[ROUTE] Не удалось показать причины в карточке:', errorCode(e));
        }
    }
    await bot.sendMessage(chatId, picker.text, opts);
}

// ====== Обработка результата: заказ не доставлен ======
// «Доставлен» обрабатывает handleDeliveryFlow (action done). Здесь — только недоставка.

async function handleDeliveryResult(routeId, stopId, status, chatId, callbackQueryId, reason = '', routeMessageId = null, courierTelegramId = null) {
    const toast = (text, alert = false) => callbackQueryId
        ? bot.answerCallbackQuery(callbackQueryId, { text, show_alert: alert }).catch(() => {}) : null;
    // Повторная object-level проверка обязательна и для отложенного текстового ответа:
    // между выбором «Другое» и сообщением курьера аккаунт могли отключить или маршрут переназначить.
    const courier = courierTelegramId ? await db.getCourierByTelegramId(courierTelegramId) : null;
    const accessMessage = getCourierAccessMessage(courier);
    if (accessMessage) {
        if (callbackQueryId) toast(accessMessage, true);
        else bot.sendMessage(chatId, accessMessage).catch(() => {});
        return { ok: false, retryable: false };
    }
    const route = courier ? await db.getRouteByIdForCourier(routeId, courier.id) : null;
    if (!courier || !courier.is_active || !route || String(route.courier_id) !== String(courier.id)) {
        if (callbackQueryId) toast('Нет доступа к этому маршруту', true);
        else bot.sendMessage(chatId, 'Доступ к этому маршруту закрыт. Обратитесь к администратору.').catch(() => {});
        return { ok: false, retryable: false };
    }
    if (!route) { toast('Маршрут не найден'); return { ok: false, retryable: false }; }
    const stop = (route.stops || []).find(s => s.id === stopId);
    if (!stop) { toast('Остановка не найдена'); return { ok: false, retryable: false }; }
    if (stop.status === 'cancelled') {
        if (callbackQueryId) toast('Заказ отменён. Везти его не нужно.', true);
        else bot.sendMessage(chatId, `Заказ ${stop.order_number || ''} отменён, причина недоставки не нужна.`).catch(() => {});
        return { ok: false, retryable: false };
    }
    if (status !== 'failed') return { ok: false, retryable: false };

    if (reason === 'Другое') {
        // Просим написать причину; ответ ловит общий обработчик только от того же Telegram user ID.
        await telegramState.setPendingReason(chatId, courierTelegramId, { routeId, stopId, messageId: routeMessageId, courierTelegramId, at: Date.now() });
        toast('Напишите причину одним сообщением');
        const text = `<b>Заказ №${stop.stop_number} ${escapeHtml(stop.order_number || '')}: причина недоставки</b>\nНапишите причину ответным сообщением.`;
        const opts = { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: 'Назад, заказ не отмечать', callback_data: `pickstop_${routeId}_${stopId}` }]] } };
        if (routeMessageId) { try { await bot.editMessageText(text, { chat_id: chatId, message_id: routeMessageId, ...opts }); return; } catch (e) { /* пришлём новое */ } }
        await bot.sendMessage(chatId, text, opts);
        return { ok: false, retryable: false };
    }

    let failure;
    try {
        const safeReason = String(reason || 'Не указана').slice(0, 300);
        failure = await db.failDeliveryStop(stopId, safeReason, {
            expectedCourierId: courier.id,
            expectedRouteId: routeId,
            afterFailure: async ({ client, stop: failedStop, route: failedRoute }) => {
                await notifyAdmin(
                    `[ДОСТАВКА] ${escapeHtml(failedRoute.route_number)} | НЕ ДОСТАВЛЕНО (точка ${failedStop.stop_number} из ${failedRoute.total_orders || ''})\n` +
                    `Заказ: ${escapeHtml(failedStop.order_number || '')}\nАдрес: ${escapeHtml(failedStop.address)}\nПричина: ${escapeHtml(safeReason)}\n` +
                    'Статус заказа в админке: «Не доставлен». Решите: отправить повторно или отменить.',
                    null, `admin-step-failed:${stopId}`, client, true);
                if (failedStop.client_chat_id) {
                    await trackerEvent(client, failedStop.order_number, { stage: 'failed', eta: '' });
                    await queue.notify('client', failedStop.client_chat_id,
                        `<b>Заказ ${escapeHtml(failedStop.order_number)}</b>\n\nВаш заказ <b>не доставлен</b>.\nПричина: ${escapeHtml(safeReason)}`,
                        { dedupKey: `stop-failed:${stopId}`, db: client, throwOnError: true });
                }
            }
        });
    } catch (e) {
        console.error('[DELIVER] failure transaction failed:', errorCode(e));
        toast('Не удалось сохранить недоставку. Повторите позже.', true);
        // Callback queries cannot be retried by Telegram reliably after the toast,
        // but text replies are webhook updates: propagate the failure so the durable
        // inbox returns HTTP 500 and Telegram retries the same update.
        if (!callbackQueryId) throw e;
        return { ok: false, retryable: true };
    }
    if (!['failed', 'already'].includes(failure.status)) {
        const messages = {
            not_found: 'Остановка не найдена.',
            cancelled: 'Заказ отменён. Недоставку фиксировать нельзя.',
            forbidden: 'Остановка уже завершена или ещё не начата.',
            route_not_started: 'Сначала необходимо начать весь маршрут.'
        };
        toast(messages[failure.status] || 'Не удалось отметить недоставку.', true);
        return { ok: false, retryable: false };
    }

    // Та же карточка: заказ отмечен «НЕ ДОСТАВЛЕН», текущим становится следующий активный заказ.
    const shown = await renderRouteCard(chatId, routeMessageId, routeId, null);
    try { await routeSvc.refreshEtas({ routeId, expectedCourierId: courier.id, notifyNew: false }); }
    catch (e) { console.error('[DELIVER] пересчёт времени после недоставки не удался:', errorCode(e)); }

    toast(failure.status === 'already' ? 'Недоставка уже отмечена.'
        : (shown ? `Заказ №${stop.stop_number} отмечен как не доставленный.` : 'Недоставка сохранена, но карточку не удалось обновить. Откройте /route.'));
    return { ok: true, retryable: false };
}

// Единый диспетчер входящих сообщений. Состояние диалога привязано к паре chat_id + from.id;
// сообщение постороннего пользователя не снимает и не потребляет чужое ожидание.
if (bot) {
    bot.on('message', async (msg) => {
        if (!isPrivateCourierMessage(msg) || !msg.from || !msg.chat) return;
        const chatId = msg.chat.id;
        const telegramId = msg.from.id;
        const command = typeof msg.text === 'string' && /^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s|$)/i.exec(msg.text);
        if (command) {
            await telegramState.clearPendingReason(chatId, telegramId);
            if (!['start', 'car'].includes(command[1].toLowerCase())) await telegramState.clear(chatId, telegramId);
            return;
        }

        const conversation = await telegramState.get(chatId, telegramId);
        if (conversation) {
            const text = typeof msg.text === 'string' ? msg.text.trim() : '';
            if (conversation.type === 'route_issue_location') {
                const courier = await db.getCourierByTelegramId(telegramId);
                const route = courier ? await db.getRouteByIdForCourier(conversation.payload.routeId, courier.id) : null;
                if (!route || !['assigned', 'in_progress'].includes(route.status)) {
                    await bot.sendMessage(chatId, 'Маршрут уже изменился или передан. Обратитесь к диспетчеру.');
                    await telegramState.clear(chatId, telegramId);
                    return;
                }
                const remaining = (route.stops || []).filter(s => ['pending', 'accepted', 'in_progress'].includes(s.status)).length;
                if (!remaining) {
                    await bot.sendMessage(chatId, 'В маршруте уже нет оставшихся заказов.');
                    await telegramState.clear(chatId, telegramId);
                    return;
                }
                const locationText = text.slice(0, 300);
                const location = msg.location
                    ? `геопозиция: ${Number(msg.location.latitude).toFixed(6)}, ${Number(msg.location.longitude).toFixed(6)} (https://yandex.ru/maps/?text=${msg.location.latitude},${msg.location.longitude})`
                    : locationText;
                if (!location) {
                    await bot.sendMessage(chatId, 'Не получил место передачи. Отправьте геопозицию или напишите адрес/ориентир.');
                    await telegramState.set(chatId, telegramId, 'route_issue_location', conversation.payload);
                    return;
                }
                const reasons = { breakdown: 'Поломка автомобиля', fuel: 'Закончилось топливо', accident: 'ДТП', other: 'Другая причина' };
                const report = await db.recordRouteTransferRequest(route.id, courier.id, conversation.payload.reason, location);
                if (!['requested', 'already_requested'].includes(report.status)) {
                    await bot.sendMessage(chatId, 'Не удалось зафиксировать запрос передачи: маршрут уже изменился. Обратитесь к диспетчеру.');
                    await telegramState.clear(chatId, telegramId);
                    return;
                }
                await notifyAdmin(
                    `<b>Курьер не может продолжить маршрут</b>\nКурьер: ${escapeHtml(courier.name)}\nМаршрут: ${escapeHtml(route.route_number)} (ID ${route.id})\nОсталось заказов: ${remaining}\nПричина: ${escapeHtml(reasons[conversation.payload.reason] || conversation.payload.reason)}\nМесто передачи: ${escapeHtml(location)}\n\nОткройте раздел «Доставка» в админ-панели и назначьте свободного курьера.`,
                    null, `route-issue:${route.id}:${conversation.payload.reason}`, null, true
                );
                await bot.sendMessage(chatId, 'Диспетчер уведомлён и получил место передачи. Ожидайте подтверждения.');
                await telegramState.clear(chatId, telegramId);
                return;
            }
            if (conversation.type === 'registration') {
                const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
                if (lines.length < 2 || lines.length > 3) {
                    await bot.sendMessage(chatId, 'Укажите данные в 2–3 строках: имя, телефон и (необязательно) транспорт. Попробуйте ещё раз или начните заново командой /start.');
                    await telegramState.set(chatId, telegramId, 'registration', conversation.payload);
                    return;
                }
                const vehicleType = lines[2] || 'легковая';
                const validationError = validateCourierRegistration({ name: lines[0], phone: lines[1], vehicleType });
                if (validationError) {
                    await bot.sendMessage(chatId, validationError + '\nПроверьте данные и отправьте заявку ещё раз.');
                    await telegramState.set(chatId, telegramId, 'registration', conversation.payload);
                    return;
                }
                // A webhook replay after a committed registration must not create a second courier.
                // The unique Telegram ID is the idempotency key for this operation.
                const existingCourier = await db.getCourierByTelegramId(telegramId);
                if (existingCourier) {
                    await bot.sendMessage(chatId, 'Заявка уже зарегистрирована. Ожидайте подтверждения администратора.');
                    await telegramState.clear(chatId, telegramId);
                    return;
                }
                try {
                    const activationToken = crypto.randomBytes(16).toString('hex');
                    await db.createCourier({
                        name: lines[0], phone: lines[1], telegram_id: telegramId,
                        telegram_user: conversation.payload.username || '',
                        vehicle_type: vehicleType, zones: ['spb'],
                        is_active: false, activation_token: activationToken,
                        max_orders: 10, rating: 0, rating_count: 0
                    }, {
                        afterCreate: async ({ client, courier: created }) => {
                            const regText = `[КУРЬЕР] Заявка: ${escapeHtml(created.name)} (@${escapeHtml(conversation.payload.username || '-')})\nТел: ${escapeHtml(created.phone)}\nТранспорт: ${escapeHtml(created.vehicle_type)}\nАккаунт НЕ активен до подтверждения.`;
                            const activationButtons = adminBot && ADMIN_CHAT_ID
                                ? [[{ text: 'Активировать курьера', callback_data: `activate_courier_${created.id}_${activationToken}` }]]
                                : null;
                            await notifyAdmin(regText, activationButtons, `courier-registration:${created.id}`, client, true);
                        }
                    });
                    await bot.sendMessage(chatId, 'Регистрация завершена! Заявка передана администратору. Аккаунт будет активирован после проверки.');
                    await telegramState.clear(chatId, telegramId);
                } catch (e) {
                    // A concurrent/replayed update may race with a committed createCourier.
                    // Treat the existing Telegram binding as success; otherwise propagate so
                    // the durable inbox retries while the registration state is still present.
                    const createdByReplay = await db.getCourierByTelegramId(telegramId);
                    if (createdByReplay) {
                        await bot.sendMessage(chatId, 'Заявка уже зарегистрирована. Ожидайте подтверждения администратора.');
                        await telegramState.clear(chatId, telegramId);
                        return;
                    }
                    console.error('[COURIER] registration transaction failed:', errorCode(e));
                    throw e;
                }
                return;
            }
            if (conversation.type === 'car') {
                const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
                if (!lines.length || lines.length > 2) {
                    await bot.sendMessage(chatId, 'Укажите тип транспорта и (необязательно) регистрационный номер. Повторите команду /car.');
                    await telegramState.set(chatId, telegramId, 'car', conversation.payload);
                    return;
                }
                const validationError = validateCourierVehicleUpdate({ vehicleType: lines[0], licensePlate: lines[1] });
                if (validationError) {
                    await bot.sendMessage(chatId, validationError + '\nПроверьте данные и отправьте ещё раз.');
                    await telegramState.set(chatId, telegramId, 'car', conversation.payload);
                    return;
                }
                const updates = { vehicle_type: lines[0] };
                if (lines[1]) updates.license_plate = lines[1];
                const updated = await db.updateCourier(conversation.payload.courierId, updates, telegramId);
                if (!updated) {
                    await bot.sendMessage(chatId, 'Не удалось обновить профиль: аккаунт курьера отключён или данные маршрута изменились. Обратитесь к администратору.');
                    await telegramState.clear(chatId, telegramId);
                    return;
                }
                await bot.sendMessage(chatId, `Обновлено!\nТранспорт: ${updated.vehicle_type || '—'}\nРег.номер: ${updated.license_plate || '—'}`);
                await telegramState.clear(chatId, telegramId);
                return;
            }
            if (conversation.type === 'photo_order') {
                const orderNumber = text;
                if (!conversation.payload.orderNumbers.includes(orderNumber)) {
                    await bot.sendMessage(chatId, 'Заказ не найден среди открытых остановок этого маршрута. Отправьте корректный номер или /route для отмены.');
                    await telegramState.set(chatId, telegramId, 'photo_order', conversation.payload);
                    return;
                }
                const saved = await db.updateStopPhoto(conversation.payload.routeId,
                    (await db.getRouteByIdForCourier(conversation.payload.routeId, conversation.payload.courierId))?.stops
                        ?.find(stop => stop.order_number === orderNumber)?.id,
                    conversation.payload.fileId, conversation.payload.courierId);
                if (!saved) {
                    await bot.sendMessage(chatId, 'Не удалось привязать фото: маршрут или доступ курьера изменился. Откройте /route и повторите.');
                    await telegramState.clear(chatId, telegramId);
                    return;
                }
                await bot.sendMessage(chatId, `Фото привязано к заказу ${orderNumber}`);
                await telegramState.clear(chatId, telegramId);
                return;
            }
            // Unknown/obsolete conversation type is terminal; do not retain stale state forever.
            await telegramState.clear(chatId, telegramId);
        }

        if (!msg.text) return;
        // Keep the pending reason until the DB transition is committed. If the process
        // crashes or PostgreSQL is temporarily unavailable, Telegram can retry this
        // update and the same reason is still available. failDeliveryStop is idempotent
        // for distinct duplicate messages, so concurrent retries cannot duplicate effects.
        const pendingState = await telegramState.getPendingReason(chatId, telegramId);
        const pending = pendingState?.payload;
        if (!pending || !Number.isFinite(Number(pending.at)) || Date.now() - Number(pending.at) > 15 * 60_000) return;
        if (String(telegramId) !== String(pending.courierTelegramId || '')) return;
        const reason = msg.text.trim().slice(0, 300);
        const result = await handleDeliveryResult(pending.routeId, pending.stopId, 'failed', chatId, null,
            reason === 'Другое' ? 'Другое (без пояснения)' : reason, pending.messageId, telegramId);
        if (!result?.retryable) await telegramState.clearPendingReason(chatId, telegramId);
    });
}

// ====== Оптимизация маршрута ======

async function handleOptimizeRoute(chatId, routeId) {
    // Порядок точек строит система при назначении маршрута (route-service.js). Кнопка осталась в старых сообщениях:
    // показываем актуальный маршрутный лист с временем вместо старого подбора по прямой линии.
    const courier = await db.getCourierByTelegramId(chatId);
    const route = courier ? await db.getRouteByIdForCourier(routeId, courier.id) : null;
    if (!route) return;
    bot.sendMessage(chatId, 'Порядок точек уже рассчитан системой по дорогам. Вот актуальный маршрутный лист:');
    sendRouteDetails(chatId, route);
}

// ====== Обработка фото ======
if (bot) {
    bot.on('photo', async (msg) => {
        if (!isPrivateCourierMessage(msg)) return;
        const chatId = msg.chat.id;
        const courier = await getActiveCourier(msg.from);
        if (!courier) return;
        const activeRoute = await getActiveRoute(courier.id);
        if (!activeRoute) return;
        const pendingStops = (activeRoute.stops || []).filter(stop => stop.status === 'pending');
        if (!pendingStops.length) return;
        const photo = msg.photo[msg.photo.length - 1];
        await bot.sendMessage(chatId, 'Фото получено. К какому заказу привязать?\n\nОтправьте номер заказа (например: AP-000001) или нажмите /route для отмены.');
        await telegramState.set(chatId, msg.from.id, 'photo_order', {
            courierId: courier.id, routeId: activeRoute.id, fileId: photo.file_id,
            orderNumbers: pendingStops.map(stop => stop.order_number)
        });
    });
}

// ====== Настройка команд ======

async function setupCourierBotCommands() {
    try {
        await bot.setMyCommands([
            { command: 'start', description: 'Регистрация / главный экран' },
            { command: 'route', description: 'Текущий маршрутный лист' },
            { command: 'today', description: 'Сегодняшние доставки' },
            { command: 'done', description: 'Отметить доставку выполненной' },
            { command: 'status', description: 'Статус смены' },
            { command: 'help', description: 'Справка' }
        ]);
        console.log('[OK] Команды курьер-бота установлены');
    } catch (e) {
        console.error('[ОШИБКА] Настройка команд курьер-бота:', errorCode(e));
    }
}

setupCourierBotCommands();
} // end if (bot)

// ====== API для диспетчера ======

function registerCourierRoutes(app) {
    app.use(express.json());

    // Webhook endpoint for courier bot
    if (bot && COURIER_BOT_TOKEN) {
        const webhookPath = '/webhook/courier';
        const webhookUrl = (process.env.WEBHOOK_URL || 'https://gulf-bot-production.up.railway.app').replace(/\/+$/, '') + webhookPath;  // WEBHOOK_URL — это база без пути
        
        app.post(webhookPath, verifyWebhookSecret, async (req, res) => {
            // Содержимое Telegram update может включать личные данные — не пишем его в логи.
            const update = req.body;
            const updateId = update && update.update_id;
            if (!Number.isSafeInteger(updateId) || updateId <= 0) {
                return res.status(400).json({ error: 'Invalid Telegram update' });
            }

            let claim;
            try {
                claim = await telegramInbox.claim('courier', updateId, update);
            } catch (error) {
                console.error('[COURIER WEBHOOK] inbox unavailable:', errorCode(error));
                return res.sendStatus(503);
            }
            if (claim.status === 'done') return res.sendStatus(200);
            if (claim.status !== 'claimed') return res.sendStatus(503);

            const heartbeat = setInterval(() => {
                telegramInbox.renew('courier', updateId, claim.leaseToken).then(renewed => {
                    if (!renewed) console.warn('[COURIER WEBHOOK] processing lease is no longer owned for update', updateId);
                }).catch(error => console.error('[COURIER WEBHOOK] lease heartbeat failed:', errorCode(error)));
            }, 60_000);
            heartbeat.unref?.();

            try {
                await telegramProcessor.processUpdate(update);
                const completed = await telegramInbox.complete('courier', updateId, claim.leaseToken);
                if (!completed) {
                    console.warn('[COURIER WEBHOOK] lease lost before completion for update', updateId);
                    return res.sendStatus(503);
                }
                return res.sendStatus(200);
            } catch (error) {
                await telegramInbox.fail('courier', updateId, claim.leaseToken, error).catch(() => false);
                console.error('[COURIER WEBHOOK] update failed:', errorCode(error));
                return res.sendStatus(500);
            } finally {
                clearInterval(heartbeat);
            }
        });

        // Set webhook on startup
        bot.setWebHook(webhookUrl, { secret_token: WEBHOOK_SECRET }).then(() => {
            console.log(`[OK] Courier webhook set: ${webhookUrl}`);
        }).catch(e => {
            console.error('[ОШИБКА] Courier webhook:', errorCode(e));
        });
    }

    app.get('/api/health', (req, res) => {
        res.json({ status: 'ok', bots: ['AutoPromoilBot', 'APCourier_Bot'], timestamp: new Date().toISOString() });
    });

    // Состояние системы для владельца (вкладка «Журнал» в админке): связь с базой, очередь уведомлений админ-чату, опрос админ-бота.
    app.get('/api/admin/system-status', verifyAdmin, requirePermission('settings.manage'), async (req, res) => {
        const out = { time: new Date().toISOString(), uptimeSec: Math.round(process.uptime()), db: { ok: false }, outbox: {}, adminPolling: getAdminPollingStatus() };
        try {
            const pool = require('./db').pool;
            const t0 = Date.now();
            await pool.query('SELECT 1');
            out.db = { ok: true, pingMs: Date.now() - t0, pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount } };
            const r = await pool.query(`SELECT status, COUNT(*)::int AS c FROM notification_outbox WHERE created_at > NOW() - INTERVAL '7 days' GROUP BY status`);
            out.outbox = Object.fromEntries(r.rows.map(x => [x.status, x.c]));
            const old = await pool.query(`SELECT COALESCE(EXTRACT(EPOCH FROM NOW() - MIN(created_at)), 0)::int AS age FROM notification_outbox WHERE status IN ('pending','sending')`);
            out.outbox.oldestPendingSec = old.rows[0].age;
            const lastAdmin = await pool.query(`SELECT sent_at, last_error FROM notification_outbox WHERE bot = 'admin' AND status = 'sent' ORDER BY sent_at DESC LIMIT 1`);
            out.lastAdminNotificationAt = lastAdmin.rows[0] ? lastAdmin.rows[0].sent_at : null;
            const fail = await pool.query(`SELECT id, created_at, last_error FROM notification_outbox WHERE status = 'failed' ORDER BY id DESC LIMIT 1`);
            out.lastFailed = fail.rows[0] ? {
                id: String(fail.rows[0].id), at: fail.rows[0].created_at,
                error: String(fail.rows[0].last_error || '').slice(0, 200)
            } : null;
            // Для ручного восстановления показываем только технические метаданные, никогда не payload с ПДн.
            const failedItems = await pool.query(
                `SELECT id, bot, method, created_at, last_error
                   FROM notification_outbox WHERE status = 'failed' ORDER BY id DESC LIMIT 10`);
            out.failedItems = failedItems.rows.map(x => ({
                id: String(x.id), bot: String(x.bot), method: String(x.method),
                at: x.created_at, error: String(x.last_error || '').slice(0, 200)
            }));
            const w = require('./widgets').widgetsPausedUntil();
            out.widgetsPausedUntil = w > Date.now() ? new Date(w).toISOString() : null;
        } catch (e) {
            out.db = { ok: false, error: errorCode(e) };
        }
        res.json(out);
    });

    // Ручной повтор уведомления после исправления причины отказа (например, токена или доступа к чату).
    // Доступ только владельцу/администратору; строка outbox и dedup_key сохраняются.
    app.post('/api/admin/outbox/:id/retry', verifyAdmin, requirePermission('settings.manage'), async (req, res) => {
        const rawId = String(req.params.id || '');
        if (!/^\d{1,15}$/.test(rawId)) return res.status(400).json({ error: 'Некорректный ID уведомления' });
        const id = Number(rawId);
        if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Некорректный ID уведомления' });
        try {
            const q = queue.instance();
            const retried = await q.retryFailed(id);
            if (!retried) {
                const found = await q.pool.query('SELECT status FROM notification_outbox WHERE id = $1', [id]);
                if (!found.rowCount) return res.status(404).json({ error: 'Уведомление не найдено' });
                return res.status(409).json({ error: 'Повтор разрешён только для уведомлений со статусом failed', status: found.rows[0].status });
            }
            return res.status(202).json({ success: true, id, status: 'pending' });
        } catch (e) {
            console.error('[API /admin/outbox/retry]', errorCode(e));
            return res.status(500).json({ error: 'Не удалось поставить уведомление на повтор' });
        }
    });

    app.get('/api/couriers', verifyAdmin, requirePermission('routes.manage'), async (req, res) => {
        try { res.json(filterCouriersForRole(await db.getCouriers(), req.admin && req.admin.role)); } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });
    // Управление заявками и действующими курьерами доступно только администраторам панели.
    app.get('/api/admin/couriers', verifyAdmin, requirePermission('staff.manage'), async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            const rows = await db.getCouriers();
            // Не отдаём в браузер activation_token, Telegram ID и внутренние поля.
            res.json(rows.map(c => ({
                id: c.id, name: c.name, phone: c.phone, telegram_user: c.telegram_user,
                vehicle_type: c.vehicle_type, is_active: c.is_active,
                archived_at: c.archived_at, activation_requested: !!c.activation_token
            })));
        } catch (e) {
            console.error('[API /admin/couriers]', errorCode(e));
            res.status(500).json({ error: 'Не удалось загрузить курьеров' });
        }
    });

    app.patch('/api/admin/couriers/:id', verifyAdmin, requirePermission('staff.manage'), async (req, res) => {
        const rawId = String(req.params.id || '');
        if (!/^\d{1,10}$/.test(rawId)) return res.status(400).json({ error: 'Некорректный ID курьера' });
        const id = Number(rawId);
        if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Некорректный ID курьера' });
        if (!req.body || typeof req.body.is_active !== 'boolean') {
            return res.status(400).json({ error: 'Нужно указать is_active: true или false' });
        }
        try {
            const courier = await db.setCourierActive(id, req.body.is_active);
            if (!courier) return res.status(404).json({ error: 'Курьер не найден или уже удалён' });
            res.json({ success: true, courier });
        } catch (e) {
            if (e.code === 'COURIER_HAS_ACTIVE_ROUTE') return res.status(409).json({ error: e.message });
            console.error('[API PATCH /admin/couriers]', errorCode(e));
            res.status(500).json({ error: 'Не удалось изменить доступ курьера' });
        }
    });

    app.post('/api/admin/couriers/:id/reactivate', verifyAdmin, requirePermission('staff.manage'), async (req, res) => {
        const rawId = String(req.params.id || '');
        if (!/^\d{1,10}$/.test(rawId)) return res.status(400).json({ error: 'Некорректный ID курьера' });
        const id = Number(rawId);
        if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Некорректный ID курьера' });
        try {
            const courier = await db.approveCourierReactivation(id);
            if (!courier) return res.status(409).json({ error: 'Нет ожидающей заявки на восстановление или она уже обработана' });
            res.set('Cache-Control', 'no-store');
            return res.json({ success: true, courier: { id: courier.id, is_active: courier.is_active, archived_at: courier.archived_at } });
        } catch (e) {
            console.error('[API POST /admin/couriers/reactivate]', errorCode(e));
            return res.status(500).json({ error: 'Не удалось восстановить доступ курьера' });
        }
    });

    app.delete('/api/admin/couriers/:id', verifyAdmin, requirePermission('staff.manage'), async (req, res) => {
        const rawId = String(req.params.id || '');
        if (!/^\d{1,10}$/.test(rawId)) return res.status(400).json({ error: 'Некорректный ID курьера' });
        const id = Number(rawId);
        if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Некорректный ID курьера' });
        try {
            const courier = await db.archiveCourier(id);
            if (!courier) return res.status(404).json({ error: 'Курьер не найден' });
            res.json({ success: true, archived: true });
        } catch (e) {
            if (e.code === 'COURIER_HAS_ACTIVE_ROUTE') return res.status(409).json({ error: e.message });
            console.error('[API DELETE /admin/couriers]', errorCode(e));
            res.status(500).json({ error: 'Не удалось удалить курьера' });
        }
    });


    // Аварийная передача оставшихся остановок другому курьеру.
    app.post('/api/routes/:id/transfer', verifyAdmin, requirePermission('routes.manage'), async (req, res) => {
        const rawRouteId = String(req.params.id || ''), rawCourierId = String(req.body?.courier_id ?? '');
        if (!/^\d{1,15}$/.test(rawRouteId) || !/^\d{1,15}$/.test(rawCourierId)) return res.status(400).json({ error: 'Некорректный ID маршрута или курьера' });
        const routeId = Number(rawRouteId), courierId = Number(rawCourierId);
        if (!Number.isSafeInteger(routeId) || routeId <= 0 || !Number.isSafeInteger(courierId) || courierId <= 0) return res.status(400).json({ error: 'Некорректный ID маршрута или курьера' });
        const reason = req.body?.reason;
        if (!['breakdown', 'fuel', 'accident', 'other'].includes(reason)) return res.status(400).json({ error: 'Выберите причину передачи' });
        try {
            const couriers = await db.getCouriers();
            const courier = couriers.find(x => Number(x.id) === courierId && x.is_active && !x.archived_at);
            if (!courier) return res.status(409).json({ error: 'Новый курьер не активен или не найден' });
            const sourceRoute = await db.getRouteById(routeId);
            if (!sourceRoute) return res.status(404).json({ error: 'Исходный маршрут не найден' });
            const handoffLocation = String(req.body?.handoff_location || '').trim();
            if (!handoffLocation || handoffLocation.length > 500) return res.status(400).json({ error: 'Укажите место получения заказов (не более 500 символов)' });
            const out = await routeSvc.transferRemainingRoute({
                sourceRouteId: routeId, sourceCourierId: Number(sourceRoute.courier_id), targetCourier: courier, reason, handoffLocation,
                actorLogin: req.admin?.login || req.admin?.username || null,
                notifyAdmin: (t, options = {}) => notifyAdmin(t, null, options.dedupKey, options.db, true)
            });
            return res.json({ success: true, route: filterRouteForRole(out.route, req.admin && req.admin.role), transferred_count: out.transferredCount, sequence: out.sequence });
        } catch (e) {
            const status = { BAD_REQUEST: 400, NOT_FOUND: 404, CONFLICT: 409 }[e.code] || 500;
            console.error('[API /routes/:id/transfer]', errorCode(e));
            return res.status(status).json({ error: status === 500 ? 'Не удалось передать маршрут' : e.message });
        }
    });

    // который проверяет READY_FOR_SHIPMENT, исключает самовывоз и защищает от двойного назначения.
    app.post('/api/routes', verifyAdmin, requirePermission('routes.manage'), (req, res) => {
        return res.status(410).json({ error: 'Используйте построение маршрутного листа через /api/routes/build' });
    });;

    app.post('/api/routes/:id/assign', verifyAdmin, requirePermission('routes.manage'), (req, res) => {
        return res.status(410).json({ error: 'Повторное назначение маршрута отключено. Создайте маршрут через /api/routes/build' });
    });;

    // Собрать маршрут из нескольких заказов: система строит порядок и время, курьер получает маршрутный лист
    app.post('/api/routes/build', verifyAdmin, requirePermission('routes.manage'), async (req, res) => {
        try {
            const { order_ids, courier_id } = req.body || {};
            const rawCourierId = String(courier_id == null ? '' : courier_id);
            if (!/^\d{1,15}$/.test(rawCourierId)) return res.status(400).json({ error: 'Некорректный ID курьера' });
            const courierId = Number(rawCourierId);
            if (!Number.isSafeInteger(courierId) || courierId <= 0) return res.status(400).json({ error: 'Некорректный ID курьера' });
            if (!Array.isArray(order_ids) || order_ids.length < 1 || order_ids.length > 30 ||
                !order_ids.every(id => (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ||
                    (typeof id === 'string' && /^\d{1,15}$/.test(id)))) {
                return res.status(400).json({ error: 'Некорректный список заказов (1–30 ID)' });
            }
            const courier = (await db.getCouriers()).find(c => Number(c.id) === courierId);
            if (!courier) return res.status(404).json({ error: 'Курьер не найден' });
            if (!courier.is_active) return res.status(409).json({ error: 'Курьер не активен' });
            const out = await routeSvc.buildRoute({ orderIds: order_ids, courier, notifyAdmin: (t, options = {}) => notifyAdmin(t, null, options.dedupKey, options.db, true) });
            res.json({ success: true, route: filterRouteForRole(out.route, req.admin && req.admin.role), plan: out.plan, sequence: out.sequence });
        } catch (e) {
            const status = { BAD_REQUEST: 400, NOT_FOUND: 404, CONFLICT: 409, COURIER_INACTIVE: 409 }[e.code];
            if (status) return res.status(status).json({ error: e.message });
            console.error('[API /routes/build]', errorCode(e)); res.status(500).json({ error: 'Internal error' });
        }
    });

    app.get('/api/routes', verifyAdmin, requirePermission('routes.manage'), async (req, res) => {
        try { res.json(filterRoutesForRole(await db.getRoutes(), req.admin && req.admin.role)); } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });

    registerOrderStatsRoutes(app, { db, verifyAdmin });

    app.get('/api/orders', verifyAdmin, requirePermission('orders.view'), async (req, res) => {
        try {
            const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
            const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
            const sort = req.query.sort === 'id' ? 'id' : 'created_at';
            const direction = req.query.direction === 'asc' ? 'asc' : 'desc';
            const result = await db.getOrdersPage(page, limit, sort, direction, { excludeFutureScheduled: req.query.view === 'board' });
            result.items = result.items.map(order => filterOrderListItem(order, req.admin && req.admin.role));
            res.set('Cache-Control', 'no-store');
            res.json(result);
        } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });

    app.get('/api/orders/customers', verifyAdmin, requirePermission('customers.view'), async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            res.json(await db.getOrderCustomers());
        } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });

    app.get('/api/orders/:id', verifyAdmin, requirePermission('orders.view'), async (req, res) => {
        const rawId = String(req.params.id || '');
        if (!/^\d{1,15}$/.test(rawId)) return res.status(400).json({ error: 'bad id' });
        const id = Number(rawId);
        if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' });
        try {
            const order = await db.getOrderById(id);
            if (!order) return res.status(404).json({ error: 'Order not found' });
            res.set('Cache-Control', 'no-store');
            res.json(filterOrderDetails(order, req.admin && req.admin.role));
        } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });

    app.get('/api/zones', verifyAdmin, requirePermission('settings.manage'), async (req, res) => {
        try { res.json(await db.getZones()); } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });

    app.get('/api/geocode', verifyAdmin, requirePermission('settings.manage'), async (req, res) => {
        const address = req.query.address;
        if (!address) return res.status(400).json({ error: 'address required' });
        try {
            const result = await geocoder.geocode(address);
            res.json(result ? { found: true, ...result } : { found: false });
        } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });

    app.get('/api/map-links', verifyAdmin, requirePermission('settings.manage'), (req, res) => {
        const { address, lat, lon } = req.query;
        if (!address && (!lat || !lon)) return res.status(400).json({ error: 'address or lat/lon required' });
        res.json(MapLinks.all(address || '', parseFloat(lat), parseFloat(lon)));
    });

    app.post('/api/map-links/route', verifyAdmin, requirePermission('routes.manage'), (req, res) => {
        const { stops } = req.body || {};
        if (!Array.isArray(stops) || stops.length < 2 || stops.length > 30 ||
            !stops.every(s => s && typeof s === 'object' && !Array.isArray(s) &&
                s.lat !== null && s.lat !== undefined && String(s.lat).trim() !== '' &&
                s.lon !== null && s.lon !== undefined && String(s.lon).trim() !== '' &&
                Number.isFinite(Number(s.lat)) && Number(s.lat) >= -90 && Number(s.lat) <= 90 &&
                Number.isFinite(Number(s.lon)) && Number(s.lon) >= -180 && Number(s.lon) <= 180)) {
            return res.status(400).json({ error: 'Нужны 2–30 точек с корректными координатами' });
        }
        res.json(MapLinks.allRoute(stops));
    });

    app.post('/api/routes/:id/optimize', verifyAdmin, requirePermission('settings.manage'), async (req, res) => {
        const rawRouteId = String(req.params.id || '');
        if (!/^\d{1,15}$/.test(rawRouteId)) return res.status(400).json({ error: 'Некорректный ID маршрута' });
        const routeId = Number(rawRouteId);
        if (!Number.isSafeInteger(routeId) || routeId <= 0) return res.status(400).json({ error: 'Некорректный ID маршрута' });
        try {
            const route = await db.getRouteById(routeId);
            if (!route) return res.status(404).json({ error: 'Route not found' });
            const stops = route.stops || [];
            if (stops.length < 2) return res.json({ message: 'Nothing to optimize', stops });
            const { start_lat, start_lon } = req.body;
            const optimized = RouteOptimizer.optimizeRoute(stops, start_lat || 59.9343, start_lon || 30.3351);
            const distance = RouteOptimizer.calcDistance(optimized, start_lat || 59.9343, start_lon || 30.3351);
            res.json({ route_number: route.route_number, stops: optimized, total_distance_km: distance });
        } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });

    app.get('/api/dispatch/stats', verifyAdmin, requirePermission('routes.manage'), async (req, res) => {
        try {
            const date = req.query.date || new Date().toISOString().split('T')[0];
            const stats = await db.getDayStats(date);
            // Операционная роль видит ход доставки, но не финансовые суммы маршрутов.
            // Доступ к денежным итогам контролируется отдельным sales.view.
            if (!hasPermission(req.admin && req.admin.role, 'sales.view')) {
                stats.cash_to_collect = null;
                stats.cash_collected = null;
            }
            res.json(stats);
        } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });

    // Возвращает полные записи заказов для вкладки диспетчеризации; доступ только у роли с settings.manage.
    // routes.manage сам по себе недостаточен: оператору не нужен полный набор полей orders.
    app.get('/api/dispatch/unassigned-orders', verifyAdmin, requirePermission('settings.manage'), async (req, res) => {
        try { res.json(await db.getOrders()); } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });

    app.get('/api/analytics', verifyAdmin, requirePermission('settings.manage'), async (req, res) => {
        try {
            const from = req.query.date_from || new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
            const to = req.query.date_to || new Date().toISOString().split('T')[0];
            res.json(await db.getAnalytics(from, to));
        } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });

    // ====== Admin: управление заказами ======
    app.put('/api/orders/:id/status', verifyAdmin, requireOrderStatusPermission, async (req, res) => {
        try {
            const { status } = req.body;
            const valid = ['NEW', 'CONFIRMED', 'ASSEMBLING', 'READY_FOR_SHIPMENT', 'READY_FOR_PICKUP', 'PICKED_UP', 'CANCELLED'];
            if (!valid.includes(status)) return res.status(400).json({ error: 'Invalid status' });
            const rawOrderId = String(req.params.id || '');
            if (!/^\d{1,15}$/.test(rawOrderId)) return res.status(400).json({ error: 'Некорректный ID заказа' });
            const orderId = Number(rawOrderId);
            if (!Number.isSafeInteger(orderId) || orderId <= 0) return res.status(400).json({ error: 'Некорректный ID заказа' });
            const changed = await db.updateOrderStatus(orderId, status, {
                afterUpdate: async ({ order, client }) => {
                    const statusLabels = {
                        NEW: 'Новый', CONFIRMED: 'Подтверждён', ASSEMBLING: 'Сборка',
                        READY_FOR_SHIPMENT: 'Готов к отправке', READY_FOR_PICKUP: 'Готов к выдаче',
                        PICKED_UP: 'Выдан клиенту', SHIPPING: 'В доставке',
                        DELIVERY_FAILED: 'Не доставлен', DELIVERED: 'Доставлен',
                        COMPLETED: 'Выполнен', CANCELLED: 'Отменён'
                    };
                    const label = statusLabels[status];
                    if (!label) return;

                    const cancelBtn = status !== 'CANCELLED' && status !== 'COMPLETED' && status !== 'PICKED_UP'
                        ? [[{ text: 'Отменить заказ', callback_data: `cancel_${orderId}` }]]
                        : null;
                    await notifyAdmin(
                        `<b>Смена статуса</b>\n\n` +
                        `Заказ: <b>${escapeHtml(order.order_number)}</b>\n` +
                        `Клиент: ${escapeHtml(order.user_name || '-') }\n` +
                        `Телефон: ${escapeHtml(order.phone || '-') }\n` +
                        `Адрес: ${escapeHtml(order.address || '-') }\n` +
                        `Сумма: ${parseFloat(order.total || 0).toLocaleString()} руб.\n` +
                        `Статус: <b>${label}</b>`,
                        cancelBtn, `admin-order-status:${order.id}:${status}`, client, true
                    );

                    // Отмену клиенту и курьеру уже ставит cancel-flow в этой же транзакции.
                    if (order.user_id && status !== 'CANCELLED') {
                        const stageMap = { NEW: 'accepted', CONFIRMED: 'accepted', ASSEMBLING: 'assembling', SHIPPING: 'shipping', DELIVERED: 'delivered', COMPLETED: 'delivered', READY_FOR_PICKUP: 'accepted', PICKED_UP: 'delivered' };
                        const finalSt = status === 'DELIVERED' || status === 'COMPLETED';
                        const pickupNotice = status === 'READY_FOR_PICKUP' || status === 'PICKED_UP';
                        const onCard = stageMap[status]
                            ? await trackerEvent(client, order.order_number, {
                                stage: stageMap[status],
                                ...(finalSt ? { eta: '', canRate: true } : {}),
                                ...(status === 'PICKED_UP' ? { eta: '', canRate: false } : {})
                            })
                            : false;
                        if (!onCard || finalSt || pickupNotice) {
                            await queue.notify('client', order.user_id,
                                `<b>Заказ ${escapeHtml(order.order_number)}</b>\n\nСтатус: <b>${label}</b>`,
                                { dedupKey: `client-order-status:${order.id}:${status}`, db: client, throwOnError: true });
                        }
                    }
                }
            });
            if (changed === 'CANCELLED_LOCKED') return res.status(409).json({ error: 'Отменённый заказ нельзя вернуть в работу. Оформите новый заказ.' });
            if (changed === 'TRANSITION_FORBIDDEN') return res.status(409).json({ error: 'Недопустимая смена статуса: доставленный или завершённый заказ нельзя вернуть в работу.' });
            if (!changed) return res.status(404).json({ error: 'Заказ не найден' });
            // Тот же статус уже стоял: повторных сообщений и повторной работы с маршрутом не нужно
            if (changed === 'ALREADY') return res.json({ success: true, unchanged: true });

            // DELIVERED/COMPLETED намеренно отсутствуют в valid: завершение доставки
            // доступно только через courier callback + completeDeliveryStop() в транзакции.
            res.json({ success: true });
        } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });

    // Назначить курьера на заказ
    // Совместимый endpoint одиночного назначения: использует тот же маршрутный процесс, что и пакетная отправка.
    app.post('/api/orders/:id/assign', verifyAdmin, requirePermission('routes.manage'), async (req, res) => {
        const rawOrderId = String(req.params.id || '');
        if (!/^\d{1,15}$/.test(rawOrderId)) return res.status(400).json({ error: 'Некорректный номер заказа' });
        const orderId = Number(rawOrderId);
        if (!Number.isSafeInteger(orderId) || orderId <= 0) return res.status(400).json({ error: 'Некорректный номер заказа' });
        try {
            const rawCourierId = req.body && req.body.courier_id;
            let courierId = null;
            if (rawCourierId !== undefined && rawCourierId !== null && rawCourierId !== '') {
                const courierIdText = String(rawCourierId);
                if (!/^\d{1,15}$/.test(courierIdText)) return res.status(400).json({ error: 'Некорректный ID курьера' });
                courierId = Number(courierIdText);
                if (!Number.isSafeInteger(courierId) || courierId <= 0) return res.status(400).json({ error: 'Некорректный ID курьера' });
            }
            const couriers = await db.getCouriers();
            if (courierId === null) {
                const active = couriers.filter(x => x.is_active);
                if (active.length === 1) courierId = Number(active[0].id);
                else return res.status(400).json({ error: 'Выберите курьера' });
            }
            const courier = couriers.find(x => Number(x.id) === courierId && x.is_active);
            if (!courier) return res.status(404).json({ error: 'Активный курьер не найден' });
            const out = await routeSvc.buildRoute({ orderIds: [orderId], courier, notifyAdmin: (t, options = {}) => notifyAdmin(t, null, options.dedupKey, options.db, true) });
            return res.json({ success: true, route: filterRouteForRole(out.route, req.admin && req.admin.role), plan: out.plan, sequence: out.sequence });
        } catch (e) {
            const status = { BAD_REQUEST: 400, NOT_FOUND: 404, CONFLICT: 409, COURIER_INACTIVE: 409 }[e.code];
            if (status) return res.status(status).json({ error: e.message });
            console.error('[API /orders/assign]', errorCode(e));
            return res.status(500).json({ error: 'Internal error' });
        }
    });;

    // ====== Admin: управление товарами ======
    // Загрузка изображений: файл принимает API, а в S3 отправляет сервер — браузеру не выдаются ключи хранилища.
    app.post('/api/products/images', verifyAdmin, requirePermission('settings.manage'),
        express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '5mb' }), async (req, res) => {
            const contentType = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
            const checked = validateImage(req.body, contentType);
            if (!checked.ok) return res.status(400).json({ error: checked.error });
            const objectKey = 'products/' + crypto.randomUUID() + '.' + checked.extension;
            try {
                const signed = createPresignedUrl({ operation: 'put', objectKey, contentType });
                const uploaded = await fetch(signed.url, { method: signed.method, headers: signed.headers, body: req.body });
                if (!uploaded.ok) {
                    console.error('[PRODUCT_IMAGE] upload failed:', uploaded.status);
                    return res.status(502).json({ error: 'Не удалось сохранить фотографию в хранилище' });
                }
                const image = 'https://' + req.get('host') + '/api/product-images/' + objectKey;
                return res.status(201).json({ image });
            } catch (e) {
                console.error('[PRODUCT_IMAGE]', errorCode(e));
                return res.status(e.code === 'IMAGE_STORAGE_NOT_CONFIGURED' ? 503 : 500)
                    .json({ error: e.code === 'IMAGE_STORAGE_NOT_CONFIGURED' ? 'Хранилище фотографий ещё не подключено' : 'Не удалось загрузить фотографию' });
            }
        });

    // Каталог публичный: отдаём короткоживущую подписанную ссылку, не раскрывая ключи S3.
    app.get('/api/product-images/*', async (req, res) => {
        const objectKey = String(req.params[0] || '');
        if (!/^products\/[a-f0-9-]+\.(jpg|png|webp)$/.test(objectKey)) return res.status(404).end();
        try {
            const signed = createPresignedUrl({ operation: 'get', objectKey, expiresIn: 600 });
            res.set('Cache-Control', 'private, max-age=300');
            return res.redirect(302, signed.url);
        } catch (e) {
            console.error('[PRODUCT_IMAGE]', errorCode(e));
            return res.status(503).end();
        }
    });

    app.get('/api/products', verifyAdmin, requirePermission('products.view'), async (req, res) => {
        try {
            let catalog = await db.getAllProducts();
            // Если БД пуста — подгружаем из catalog.json (например, при локальном запуске без БД)
            if (!catalog || catalog.length === 0) {
                try {
                    const fs = require('fs');
                    const path = require('path');
                    const filePath = path.join(__dirname, '..', 'data', 'catalog.json');
                    if (fs.existsSync(filePath)) {
                        const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
                        const fallbackProducts = raw.products || raw.catalog || raw.items || [];
                        catalog = fallbackProducts.map(p => ({
                            ...p,
                            price: parseFloat(p.price) || 0,
                            old_price: parseFloat(p.old_price) || 0,
                            volume: p.volume || '',
                            image: p.image || p.main_image || ''
                        }));
                    }
                } catch (e) {
                    console.warn('[ПРЕДУПРЕЖДЕНИЕ] Не удалось загрузить catalog.json:', errorCode(e));
                }
            }
            res.json(filterProductsForRole(catalog, req.admin && req.admin.role));
        } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });

    app.get('/api/products/:id/stock-movements', verifyAdmin, requirePermission('inventory.view'), async (req, res) => {
        const rawId = String(req.params.id || '');
        if (!/^\d{1,15}$/.test(rawId)) return res.status(400).json({ error: 'bad id' });
        const id = Number(rawId);
        if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' });
        try {
            const movements = await db.getStockMovements(id, req.query.limit);
            res.set('Cache-Control', 'no-store');
            return res.json(movements);
        } catch (e) {
            console.error('[API]', errorCode(e));
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    app.patch('/api/products/:id/stock', verifyAdmin, requirePermission('inventory.manage'), async (req, res) => {
        const rawId = String(req.params.id || '');
        if (!/^\d{1,15}$/.test(rawId)) return res.status(400).json({ error: 'bad id' });
        const id = Number(rawId);
        if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' });
        const validated = validateStockUpdate(req.body);
        if (!validated.ok) return res.status(400).json({ error: validated.error });
        try {
            const product = await db.updateProduct(id, validated.data, { expectedStock: validated.expectedStock, actorId: req.admin && req.admin.userId, actorRole: req.admin && req.admin.role, reason: 'Ручная корректировка остатка через складскую форму' });
            if (!product) return res.status(404).json({ error: 'not found' });
            res.json(filterProductsForRole([product], req.admin && req.admin.role)[0]);
        } catch (e) {
            if (e.code === 'STOCK_CONFLICT') return res.status(409).json({ error: 'Остаток уже изменился. Обновите список товаров и повторите корректировку.' });
            console.error('[API]', errorCode(e));
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    app.post('/api/products', verifyAdmin, requirePermission('settings.manage'), async (req, res) => {
        const validated = validateProductPayload(req.body);
        if (!validated.ok) return res.status(400).json({ error: validated.error });
        try {
            let product = await db.createProduct(validated.data, { actorId: req.admin && req.admin.userId, actorRole: req.admin && req.admin.role });
            if (validated.data.coming_soon === true) product = await db.updateProduct(product.id, { coming_soon: true });
            res.status(201).json(product);
        } catch (e) { { console.error('[API]', errorCode(e)); res.status(500).json({ error: 'Internal error' }); }; }
    });

    // Удаление из каталога — мягкое: товар скрывается, а заказы и история остатков сохраняются.
    app.delete('/api/products/:id', verifyAdmin, requirePermission('settings.manage'), async (req, res) => {
        const rawId = String(req.params.id || '');
        if (!/^\d{1,15}$/.test(rawId)) return res.status(400).json({ error: 'bad id' });
        const id = Number(rawId);
        if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' });
        try {
            const product = await db.updateProduct(id, { active: false });
            if (!product) return res.status(404).json({ error: 'not found' });
            return res.json({ ok: true, product });
        } catch (e) {
            console.error('[API]', errorCode(e));
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    app.put('/api/products/:id', verifyAdmin, requirePermission('settings.manage'), async (req, res) => {
        const rawId = String(req.params.id || '');
        if (!/^\d{1,15}$/.test(rawId)) return res.status(400).json({ error: 'bad id' });
        const id = Number(rawId);
        if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' });
        const validated = validateProductPayload(req.body, { partial: true });
        if (!validated.ok) return res.status(400).json({ error: validated.error });
        let expectedStock;
        if (Object.prototype.hasOwnProperty.call(validated.data, 'stock')) {
            if (!Object.prototype.hasOwnProperty.call(req.body || {}, 'expected_stock')) {
                return res.status(400).json({ error: 'Для изменения остатка обязательно передать expected_stock' });
            }
            const expected = validateExpectedStock(req.body.expected_stock);
            if (!expected.ok) return res.status(400).json({ error: expected.error });
            expectedStock = expected.value;
        }
        try {
            const product = await db.updateProduct(id, validated.data, { expectedStock, actorId: req.admin && req.admin.userId, actorRole: req.admin && req.admin.role, reason: 'Ручная корректировка остатка через карточку товара' });
            if (!product) return res.status(404).json({ error: 'not found' });
            res.json(product);
        } catch (e) {
            if (e.code === 'STOCK_CONFLICT') return res.status(409).json({ error: 'Остаток уже изменился. Обновите список товаров и повторите корректировку.' });
            console.error('[API]', errorCode(e));
            return res.status(500).json({ error: 'Internal error' });
        }
    });
}
}

module.exports = { registerCourierRoutes, verifyAdmin, getAdminPollingStatus, stopAdminPolling };

console.log('APCourier_Bot module loaded');
