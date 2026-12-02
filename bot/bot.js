// bot.js — v4 (патчи применены)
require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api');
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const https = require('https');
const db = require('./db-adapter');
const { parseDeliveryRatingCallback } = require('./delivery-rating');
const { isTrustedAdminSender, bindWebAppOrderIdentity } = require('./telegram-update-guards');
const { createTelegramUpdateInbox } = require('./telegram-update-inbox');
const { createTrackedUpdateProcessor } = require('./telegram-update-processor');

// ═══════════════════════════════════════════
// КОНФИГ
// ═══════════════════════════════════════════

const app = express();
app.set('trust proxy', 1);

let server = null;   // заполняется в db.init().then(...)

const token           = process.env.BOT_TOKEN;
const ADMIN_CHAT_ID   = process.env.ADMIN_CHAT_ID;
const ADMIN_BOT_TOKEN = process.env.ADMIN_BOT_TOKEN;
const PORT            = process.env.PORT || 3000;
const WEB_APP_URL     = process.env.WEB_APP_URL;
const WEBHOOK_BASE    = process.env.WEBHOOK_URL;
const WEBHOOK_PATH    = '/webhook/main';
const WEBHOOK_SECRET  = process.env.WEBHOOK_SECRET;
const ADMIN_API_KEY   = process.env.ADMIN_API_KEY;
const STATIC_DIR      = process.env.STATIC_DIR || path.join(__dirname, '..', 'public');
const TRUST_CLIENT_PRICES = process.env.TRUST_CLIENT_PRICES === 'true';
const { assertSafePricingConfig } = require('./security-config');
const rawInitDataTtl = process.env.INIT_DATA_TTL_SEC;
const parsedInitDataTtl = rawInitDataTtl === undefined ? 3600 : Number(rawInitDataTtl);
const INIT_DATA_TTL_SEC = Number.isSafeInteger(parsedInitDataTtl) && parsedInitDataTtl > 0 && parsedInitDataTtl <= 86400
    ? parsedInitDataTtl : 3600;
if (rawInitDataTtl !== undefined && INIT_DATA_TTL_SEC !== parsedInitDataTtl) {
    console.warn('[SECURITY] INIT_DATA_TTL_SEC некорректен; используется безопасное значение по умолчанию 3600 секунд');
}

try {
    assertSafePricingConfig(process.env);
} catch (error) {
    console.error('[SECURITY]', error.message);
    process.exit(1);
}
const TZ = 'Europe/Moscow';

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || [
    'https://berluskone-bos.github.io',
    'https://gulf-western-shop.github.io',
    'https://avtopromoyl.vercel.app',
    'https://web.telegram.org',
    'https://gulf-bot-production.up.railway.app',
    'http://localhost:3000',
    'http://localhost:5173'
].join(',')).split(',').map(s => s.trim()).filter(Boolean);

// ═══════════════════════════════════════════
// ПРОВЕРКА КОНФИГА
// ═══════════════════════════════════════════

console.log('');
console.log('═══════════════════════════════════════════');
console.log('  АВТОПРОМОЙЛ — ЗАПУСК БОТА (v4)');
console.log('═══════════════════════════════════════════');
console.log('');

function requireEnv(name, value) {
    if (!value) {
        console.error(`[ОШИБКА] ${name} не задан!`);
        process.exit(1);
    }
    console.log(`[OK] ${name}: задан`);
}

requireEnv('BOT_TOKEN', token);
requireEnv('WEB_APP_URL', WEB_APP_URL);
requireEnv('WEBHOOK_URL', WEBHOOK_BASE);
requireEnv('WEBHOOK_SECRET', WEBHOOK_SECRET);

if (!/^[A-Za-z0-9_-]{1,256}$/.test(WEBHOOK_SECRET)) {
    console.error('[ОШИБКА] WEBHOOK_SECRET: допустимы только A-Z a-z 0-9 _ - (1–256 символов)');
    process.exit(1);
}

if (!ADMIN_CHAT_ID) console.warn('[ВНИМАНИЕ] ADMIN_CHAT_ID не задан — уведомления о заказах не будут отправляться');
else                console.log('[OK] ADMIN_CHAT_ID: задан');

if (!ADMIN_BOT_TOKEN) console.warn('[ВНИМАНИЕ] ADMIN_BOT_TOKEN не задан — уведомления пойдут через основной бот');
else                  console.log('[OK] ADMIN_BOT_TOKEN: задан');


// ─── Проверка контракта db-adapter ───
const hasGetProduct   = typeof db.getProductById === 'function';
const hasGetDiscount  = typeof db.getDiscountByCode === 'function';
const hasCancelByNum  = typeof db.cancelOrderByNumber === 'function';
const hasUpdateStatus = typeof db.updateOrderStatus === 'function';

if (!TRUST_CLIENT_PRICES && !hasGetProduct) {
    console.error('[ОШИБКА] db-adapter.getProductById отсутствует — нельзя безопасно валидировать цены.');
    console.error('        Либо реализуйте метод, либо запустите с TRUST_CLIENT_PRICES=true (НЕБЕЗОПАСНО).');
    process.exit(1);
}
if (!hasCancelByNum && !hasUpdateStatus) {
    console.error('[ОШИБКА] db-adapter должен иметь cancelOrderByNumber или updateOrderStatus.');
    process.exit(1);
}
if (!TRUST_CLIENT_PRICES) {
    console.log('[OK] Цены валидируются по БД (getProductById)');
} else {
    console.warn('[!!!] TRUST_CLIENT_PRICES=true — цены берутся от клиента. Только для отладки!');
}
if (!hasGetDiscount) {
    console.warn('[ВНИМАНИЕ] db.getDiscountByCode отсутствует — промокоды работать не будут');
}
if (hasCancelByNum) {
    console.log('[OK] Отмена заказа: cancelOrderByNumber(order_number)');
} else {
    console.warn('[ВНИМАНИЕ] Отмена через updateOrderStatus("AP-...", "CANCELLED") —');
    console.warn('           убедитесь, что адаптер принимает order_number, а не числовой PK');
}
console.log('');

// ═══════════════════════════════════════════
// ХЕЛПЕРЫ
// ═══════════════════════════════════════════

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function sanitizeLog(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/[\u0000-\u001F\u007F]/g, '?')
        .replace(/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g, '[REDACTED_TELEGRAM_TOKEN]')
        .replace(/postgres(?:ql)?:\/\/[^@\s]+@/gi, 'postgres://[REDACTED]@')
        .replace(/(?:\+7|8)[\s()\-]*\d{3}[\s()\-]*\d{3}[\s\-]*\d{2}[\s\-]*\d{2}/g, '[REDACTED_PHONE]')
        .slice(0, 500);
}

function safeEq(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function formatDateTime(d = new Date()) {
    return new Intl.DateTimeFormat('ru-RU', {
        timeZone: TZ,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).format(d);
}

// ID заказа: YYMMDD + 8 случайных цифр ≈ 10^8/день.
// Коллизии при N заказах: N(N-1)/2 · 10⁻⁸.
//   500/сутки  → ~1.25·10⁻³ (0.13%)
//   5000/сутки → ~1.25·10⁻¹ (12.5%) — тогда нужен UNIQUE + перегенерация.
function generateOrderId() {
    const d = new Date();
    const datePart = String(d.getFullYear()).slice(-2)
        + String(d.getMonth() + 1).padStart(2, '0')
        + String(d.getDate()).padStart(2, '0');
    const randPart = String(crypto.randomInt(0, 100_000_000)).padStart(8, '0');
    return datePart + randPart; // 12 цифр
}
const ORDER_ID_RE = /^[0-9]{12}$/;

// ─── Telegram initData ───
const { verifyInitData: verifyInitDataCore } = require('./telegram-auth');
function verifyInitData(initData, botToken) {
    return verifyInitDataCore(initData, botToken, { ttlSec: INIT_DATA_TTL_SEC });
}

// ─── Shared PostgreSQL API rate limits ───
// Existing per-route thresholds are preserved, but counters now span all Railway replicas.
const { createApiRateLimit, createPostgresRateLimit } = require('./partsapi-protection');
const apiPool = require('./db').pool;
const rateLimit = createApiRateLimit(apiPool, token);
const globalApiRateLimit = createPostgresRateLimit(apiPool, 600, 60_000, token, 'api-global');

// ─── Дедупликация повторных заказов (в памяти процесса; при нескольких экземплярах нужен общий кэш) ───
const recentOrders = new Map();
setInterval(() => { const n = Date.now(); for (const [k, v] of recentOrders) if (n - v.at > 120_000) recentOrders.delete(k); }, 60_000).unref();

// ─── Дедупликация update_id ───
// Durable inbox is initialized with the bot below; no process-local update_id map.

// ═══════════════════════════════════════════
// ВАЛИДАЦИЯ ЗАКАЗА
// ═══════════════════════════════════════════

const PHONE_RE = /^(\+7|8|7)?[\s\-()]*\d{3}[\s\-()]*\d{3}[\s\-()]*\d{2}[\s\-()]*\d{2}$/;

const { parseReferralCode, referralCodeFor, bonusToSpend } = require('./referral');
const { trackerItem: trackerItemFor, handleWidgetQuery } = require('./tracker');

async function validateOrder(raw, userId = null) {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'invalid body' };

    const items = Array.isArray(raw.items) ? raw.items : null;
    if (!items || items.length === 0 || items.length > 50) {
        return { ok: false, error: 'invalid items count' };
    }

    const cleanItems = [];
    let subtotal = 0;

    for (const it of items) {
        const productId = Number(it && (it.productId ?? it.id));
        const qty       = Number(it && it.qty);
        if (!Number.isInteger(productId) || productId <= 0) return { ok: false, error: 'bad productId' };
        if (!Number.isInteger(qty) || qty < 1 || qty > 100) return { ok: false, error: 'bad qty' };

        let name, volume, price;

        if (TRUST_CLIENT_PRICES) {
            // отладочная ветка — не для прода
            price = Number(it.price);
            if (!Number.isFinite(price) || price <= 0 || price > 10_000_000) {
                return { ok: false, error: 'bad price' };
            }
            name   = String(it.name   || '').trim().slice(0, 200);
            volume = String(it.volume || '').trim().slice(0, 50);
        } else {
            // цена — ТОЛЬКО из БД
            const prod = await db.getProductById(productId);
            if (!prod) return { ok: false, error: `unknown product ${productId}` };
            price = Number(prod.price);
            if (!Number.isFinite(price) || price <= 0) return { ok: false, error: 'bad product price in DB' };
            name   = String(prod.name   || prod.title || '').slice(0, 200);
            volume = String(prod.volume || '').slice(0, 50);
        }

        if (!name) return { ok: false, error: 'empty product name' };

        subtotal += price * qty;
        cleanItems.push({ productId, name, volume, price, qty });
    }

    // Скидка считается только здесь. Два источника: шкала по обороту клиента и промокод.
    // Они не суммируются: действует большая, промокод «сгорает» только если он реально дал выигрыш.
    let promoPct = 0, promoCode = null;
    const rawCode = String(raw.discountCode || raw.promoCode || '').trim().slice(0, 50);
    // Реферальный код друга (REF-<ID>) скидки не даёт: он только привязывает заказ к приглашающему (см. referral.js)
    const referrerCandidate = parseReferralCode(rawCode);
    if (rawCode && hasGetDiscount && !referrerCandidate) {
        const promo = await db.getDiscountByCode(rawCode);
        const pct = promo ? Number(promo.percent) : NaN;   // NUMERIC из pg приходит строкой
        if (Number.isFinite(pct) && pct >= 0 && pct <= 100) { promoPct = pct; promoCode = rawCode; }
    }
    let loyaltyPct = 0;
    if (userId && typeof db.getLoyalty === 'function') {
        try { loyaltyPct = (await db.getLoyalty(userId)).percent || 0; }
        catch (e) { console.error('[validateOrder] loyalty:', sanitizeLog(e.message)); }
    }
    const { discount, discountCode, discountSource } = require('./discount').resolveDiscount({ promoPct, promoCode, loyaltyPct });

    const goodsTotal = Math.round(subtotal * (1 - discount / 100) * 100) / 100;

    // Телефон — сначала полная проверка, потом усечение
    const phoneRaw = String(raw.phone || '').trim();
    if (!PHONE_RE.test(phoneRaw)) return { ok: false, error: 'bad phone' };
    const phone = phoneRaw.slice(0, 30);

    // Реферальный код: проверяем приглашающего (не сам покупатель, клиент существует, телефон не совпадает)
    let referrerId = null, referralCode = null, referralReason = null;
    if (referrerCandidate) {
        const r = await db.resolveReferrer(referrerCandidate, userId, phone);
        if (r.ok) { referrerId = r.referrerId; referralCode = referralCodeFor(r.referrerId); }
        else if (r.reason === 'own_code') return { ok: false, error: 'own_referral_code' };
        else referralReason = r.reason;
    }

    const address = String(raw.address || '').trim().slice(0, 500);
    if (address.length < 5) return { ok: false, error: 'bad address' };

    const zone         = raw.zone === 'lo' ? 'lo' : 'spb';
    const deliveryType = raw.deliveryType === 'pickup' ? 'pickup' : 'delivery';
    // Доставка считается ТОЛЬКО на сервере по таблице delivery_zones (клиент шлёт лишь выбранную зону)
    let deliveryCost = 0, deliveryNote = null;
    if (deliveryType === 'delivery') {
        if (zone === 'spb') {
            const z = await db.getZoneByCode('spb');
            if (z) deliveryCost = goodsTotal >= Number(z.free_threshold) ? 0 : Number(z.base_cost);
        } else {
            deliveryNote = 'Стоимость доставки по ЛО рассчитает менеджер';   // тарифы ЛО не утверждены
        }
    }
    // Оплата бонусами (1 бонус = 1 ₽): не более заданной доли стоимости товаров и не более баланса
    let bonusUsed = 0;
    if (raw.useBonuses === true && userId) {
        const s = await db.getSettings();
        bonusUsed = bonusToSpend({ goodsTotal, balance: await db.getBonusBalance(userId), maxSharePct: s.bonus_max_share_pct, wantUse: true });
    }
    const total = Math.round((goodsTotal - bonusUsed + deliveryCost) * 100) / 100;
    const payment      = ['cash', 'card', 'online'].includes(raw.payment) ? raw.payment : 'cash';

    return {
        ok: true,
        data: {
            userName:     String(raw.userName || '').slice(0, 100),
            phone,
            address,
            zone,
            city:         String(raw.city      || '').slice(0, 100),
            street:       String(raw.street    || '').slice(0, 200),
            house:        String(raw.house     || '').slice(0, 20),
            building:     String(raw.building  || '').slice(0, 20),
            structure:    String(raw.structure || '').slice(0, 20),
            letter:       String(raw.letter    || '').slice(0, 20),
            entrance:     String(raw.entrance  || '').slice(0, 20),
            floor:        String(raw.floor     || '').slice(0, 20),
            apartment:    String(raw.apartment || '').slice(0, 20),
            items:        cleanItems,
            total,
            subtotal,
            discount,
            discountCode,
            discountSource,
            deliveryCost,
            deliveryNote,
            deliveryType,
            payment,
            bonusUsed,
            referrerId,
            referralCode,
            referralReason,
            comment:      String(raw.comment   || '').slice(0, 500),
            userId:       null   // заполняется из доверенного источника
        }
    };
}

// ═══════════════════════════════════════════
// БОТ
// ═══════════════════════════════════════════

const bot = new TelegramBot(token, { polling: false });
const telegramProcessor = createTrackedUpdateProcessor(bot);
const telegramInbox = createTelegramUpdateInbox(require('./db').pool);
console.log('Бот запущен (webhook mode)...');

async function setupBotOnStart() {
    try {
        await bot.setMyCommands([
            { command: 'start',  description: 'Открыть магазин' },
            { command: 'shop',   description: 'Открыть магазин' },
            { command: 'orders', description: 'Мои заказы' },
            { command: 'help',   description: 'Помощь' }
        ]);
        await bot.setChatMenuButton({
            menu_button: { type: 'web_app', text: 'Открыть магазин', web_app: { url: WEB_APP_URL } }
        });
        await bot.setMyDescription(
            'Магазин автотоваров АВТОПРОМОЙЛ\n\n' +
            'Откройте магазин через кнопку меню или команду /shop\n\n' +
            '- Моторные масла\n- Трансмиссионные масла\n- Фильтры\n' +
            '- Присадки\n- Антифризы\n- Тормозные жидкости\n\n' +
            'Доставка по СПб и ЛО'
        );
        console.log('[OK] Настройки бота применены');
    } catch (err) {
        console.error('[ОШИБКА] Настройка бота:', sanitizeLog(err.message));
    }
}

// ═══════════════════════════════════════════
// КОМАНДЫ
// ═══════════════════════════════════════════

bot.onText(/^\/start(?:@[\w_]+)?(?:\s|$)/, (msg) => {
    const chatId = msg.chat.id;
    const userName = (msg.from && msg.from.first_name) ? msg.from.first_name : 'Покупатель';
    bot.sendMessage(chatId,
        `<b>Добро пожаловать в АВТОПРОМОЙЛ, ${escapeHtml(userName)}!</b>\n\n` +
        `Мы предлагаем качественные автомасла и расходники с доставкой по Санкт-Петербургу и Ленинградской области.\n\n` +
        `<b>Наш ассортимент:</b>\n` +
        `- Моторные масла\n- Трансмиссионные масла\n- Фильтры\n` +
        `- Присадки и жидкости\n- Антифризы\n- Тормозные жидкости\n\n` +
        `Нажмите кнопку ниже, чтобы открыть магазин.`,
        {
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [[{ text: 'Открыть магазин', web_app: { url: WEB_APP_URL } }]] }
        }
    ).catch(e => console.error('[/start]', sanitizeLog(e.message)));
});

bot.onText(/^\/shop(?:@[\w_]+)?(?:\s|$)/, (msg) => {
    bot.sendMessage(msg.chat.id, 'Нажмите кнопку, чтобы открыть магазин:', {
        reply_markup: { inline_keyboard: [[{ text: 'Открыть магазин АВТОПРОМОЙЛ', web_app: { url: WEB_APP_URL } }]] }
    }).catch(e => console.error('[/shop]', sanitizeLog(e.message)));
});

bot.onText(/^\/help(?:@[\w_]+)?(?:\s|$)/, (msg) => {
    bot.sendMessage(msg.chat.id,
        `<b>Помощь</b>\n\n` +
        `<b>Команды:</b>\n/start — Приветствие и открытие магазина\n/shop — Открыть магазин\n/orders — Мои заказы\n/help — Эта справка\n\n` +
        `<b>Как сделать заказ:</b>\n1. Откройте магазин\n2. Выберите товары\n3. Добавьте в корзину\n4. Укажите адрес и телефон\n5. Подтвердите заказ\n\n` +
        `<b>Доставка:</b>\n- СПб (в пределах КАД) — бесплатно от 5000 руб.\n- ЛО — по тарифам ТК\n\n` +
        `<b>Оплата:</b>\n- Наличные при получении\n- Перевод на карту\n\n` +
        `<b>Документы:</b>\n<a href="https://berluskone-bos.github.io/my-telegram-app/privacy.html">Политика конфиденциальности</a>\n\n` +
        `<b>Контакты:</b>\n8-800-555-35-35\n@avtopromol_support`,
        { parse_mode: 'HTML' }
    ).catch(e => console.error('[/help]', sanitizeLog(e.message)));
});

bot.onText(/^\/orders(?:@[\w_]+)?(?:\s|$)/, (msg) => {
    bot.sendMessage(msg.chat.id,
        `<b>Ваши заказы</b>\n\nОткройте магазин → "Профиль" → "История заказов".`,
        {
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [[{ text: 'Открыть историю заказов', web_app: { url: WEB_APP_URL } }]] }
        }
    ).catch(e => console.error('[/orders]', sanitizeLog(e.message)));
});

// ═══════════════════════════════════════════
// CALLBACK_QUERY
// ═══════════════════════════════════════════

bot.on('callback_query', async (query) => {
    try {
        const data = query.data;
        if (!data || typeof data !== 'string') return;

        // Формат: rate_<courierId>_<routeStopId>_<rating>. Старые кнопки без stopId отклоняются.
        if (data.startsWith('rate_')) {
            const parsed = parseDeliveryRatingCallback(data);
            if (!parsed || !query.from || !query.from.id) {
                await bot.answerCallbackQuery(query.id, { text: 'Кнопка оценки недействительна', show_alert: true }).catch(() => {});
                return;
            }
            const { courierId, stopId, rating } = parsed;
            let result;
            try {
                result = await db.rateCourierForStop(stopId, courierId, query.from.id, rating);
            } catch (e) {
                console.error('[rate_] db:', sanitizeLog(e.message));
                await bot.answerCallbackQuery(query.id, { text: 'Ошибка сохранения' }).catch(() => {});
                return;
            }
            const messages = {
                not_allowed: 'Эту доставку нельзя оценить с вашего аккаунта',
                not_delivered: 'Оценить можно только доставленный заказ',
                already_rated: 'Вы уже оценили эту доставку',
                invalid: 'Некорректная оценка'
            };
            const message = result.status === 'rated' ? 'Спасибо за оценку!' : (messages[result.status] || 'Не удалось принять оценку');
            await bot.answerCallbackQuery(query.id, {
                text: message,
                show_alert: result.status !== 'rated'
            }).catch(() => {});
            if (query.message && query.message.chat) {
                await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
                    chat_id: query.message.chat.id, message_id: query.message.message_id
                }).catch(() => {});
                if (result.status === 'rated') {
                    await bot.sendMessage(query.message.chat.id, 'Спасибо за оценку доставки!').catch(() => {});
                }
            }
            return;
        }

        // ─── cancel_<orderId12> — только админ ───
        if (data.startsWith('cancel_')) {
            if (!isTrustedAdminSender(query, ADMIN_CHAT_ID)) {
                await bot.answerCallbackQuery(query.id, { text: 'Нет доступа' }).catch(() => {});
                return;
            }
            const id = data.slice('cancel_'.length);
            // Новые кнопки несут внутренний номер (до 9 цифр), старые — номер заказа без «AP-» (12–14 цифр)
            if (!/^[0-9]{1,14}$/.test(id)) {
                await bot.answerCallbackQuery(query.id, { text: 'Некорректный номер' }).catch(() => {});
                return;
            }
            const orderNumber = id.length > 9 ? 'AP-' + id : null;

            let ok = false;
            try {
                if (orderNumber) ok = await db.cancelOrderByNumber(orderNumber);
                else {
                    const r = await db.updateOrderStatus(Number(id), 'CANCELLED');
                    if (r === false) {
                        await bot.answerCallbackQuery(query.id, { text: 'Заказ не найден' }).catch(() => {});
                        return;
                    }
                    ok = r === true;
                }
                if (!ok) {
                    await bot.answerCallbackQuery(query.id, { text: 'Заказ уже отменён, выдан при самовывозе, доставлен или не найден' }).catch(() => {});
                    if (query.message && query.message.chat) {
                        await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
                            chat_id: query.message.chat.id, message_id: query.message.message_id
                        }).catch(() => {});
                    }
                    return;
                }
            } catch (e) {
                console.error('[cancel_] db:', sanitizeLog(e.message));
                await bot.answerCallbackQuery(query.id, { text: 'Ошибка отмены' }).catch(() => {});
                return;
            }

            await bot.answerCallbackQuery(query.id, { text: 'Заказ отменён' }).catch(() => {});
            if (query.message && query.message.chat) {
                await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
                    chat_id: query.message.chat.id, message_id: query.message.message_id
                }).catch(() => {});
                // без parse_mode — экранирование не нужно
                await bot.sendMessage(query.message.chat.id, `Заказ отменён: ${orderNumber || 'внутренний номер ' + id}. Клиенту и курьеру сообщения отправлены.`).catch(() => {});
            }
            return;
        }
    } catch (e) {
        console.error('[callback_query]', sanitizeLog(e.message));
    }
});

// ═══════════════════════════════════════════
// web_app_data
// ═══════════════════════════════════════════

bot.on('message', async (msg) => {
    if (!msg.web_app_data) return;
    const chatId = msg.chat && msg.chat.id;
    const identity = bindWebAppOrderIdentity({}, msg);
    if (!identity) {
        if (chatId !== undefined) await bot.sendMessage(chatId, 'Не удалось подтвердить отправителя заказа. Откройте магазин в личном чате с ботом.').catch(() => {});
        return;
    }

    let payload;
    try {
        payload = JSON.parse(msg.web_app_data.data);
    } catch (e) {
        console.error('[web_app_data] parse:', sanitizeLog(e.message));
        await bot.sendMessage(chatId, 'Произошла ошибка при обработке заказа. Попробуйте ещё раз.').catch(() => {});
        return;
    }

    if (!payload || payload.type !== 'order') return;

    let v;
    try {
        v = await validateOrder(payload, identity.userId);
    } catch (e) {
        console.error('[web_app_data] validate:', sanitizeLog(e.message));
        await bot.sendMessage(chatId, 'Ошибка обработки заказа.').catch(() => {});
        return;
    }
    if (!v.ok) {
        console.warn('[web_app_data] отклонён:', v.error);
        await bot.sendMessage(chatId, 'Некорректные данные заказа. Оформите заново.').catch(() => {});
        return;
    }

    // №1 — userId из подтверждённого private Telegram sender, не из JSON Mini App.
    Object.assign(v.data, bindWebAppOrderIdentity(v.data, msg));

    await handleNewOrder(chatId, v.data).catch(e =>
        console.error('[handleNewOrder]', sanitizeLog(e.message)));
});

// ═══════════════════════════════════════════
// СОХРАНЕНИЕ И УВЕДОМЛЕНИЯ
// ═══════════════════════════════════════════

async function saveOrderToDb(orderId, order) {
    try {
        const result = await db.createOrder({
            order_number: 'AP-' + orderId,
            user_id:      order.userId || null,
            user_name:    order.userName || '',
            phone:        order.phone || '',
            address:      order.address || '',
            zone:         order.zone || 'spb',
            city:         order.city || '',
            street:       order.street || '',
            house:        order.house || '',
            building:     order.building || '',
            structure:    order.structure || '',
            letter:       order.letter || '',
            entrance:     order.entrance || '',
            floor:        order.floor || '',
            apartment:    order.apartment || '',
            items:        order.items || [],
            total:        order.total || 0,
            subtotal:     order.subtotal || 0,
            discount:     order.discount || 0,
            delivery_cost: order.deliveryCost || 0,
            idempotency_key: order.idempotencyKey || null,
            discount_code: order.discountCode || null,   // №2
            referrer_id:  order.referrerId || null,
            referral_code: order.referralCode || null,
            bonus_used:   order.bonusUsed || 0,
            delivery_type: order.deliveryType || 'delivery',
            payment:      order.payment || 'cash',
            comment:      order.comment || '',
            status:         'NEW',
            payment_status: 'PENDING',
            buildNotifications: (row) => buildOrderNotifications(orderId, order, row)
        });
        if (result && result.duplicate) return { duplicate: result.order_number, total: Number(result.total) };
        return result ? result.id : null;
    } catch (e) {
        console.error('[saveOrderToDb]', sanitizeLog(e.message));
        if (e.transient || (db.isTransientDbError && db.isTransientDbError(e))) return 'DB_UNAVAILABLE';
        if (e.code === 'PROMO_EXHAUSTED') return 'PROMO_EXHAUSTED';
        if (e.code === 'OUT_OF_STOCK') return { outOfStock: e.product || '' };
        if (e.code === 'BONUS_INSUFFICIENT') return 'BONUS_INSUFFICIENT';
        return null;
    }
}

function buildItemsList(items) {
    return items
        .map(i => `- ${escapeHtml(i.name)} (${escapeHtml(i.volume)}) x ${i.qty} = ` +
                  `${(i.price * i.qty).toLocaleString('ru-RU')} руб.`)
        .join('\n');
}

function paymentLabel(p) {
    return ({ cash: 'Наличные при получении', card: 'Перевод на карту', online: 'Онлайн' })[p] || 'Не указано';
}

function deliveryLabel(t) {
    return t === 'pickup' ? 'Самовывоз' : 'Доставка';
}

// Сообщения о новом заказе: клиенту и админу. Не отправляются сразу, а кладутся в очередь
// в той же транзакции, что и заказ (см. outbox.js): сбой Telegram не приводит к потере уведомления.
function buildCustomerOrderMessage(orderId, order) {
    return `<b>Заказ принят!</b>\n\n` +
        `<b>Номер:</b> #${escapeHtml('AP-' + orderId)}\n` +
        `<b>Товары:</b>\n${buildItemsList(order.items)}\n\n` +
        `<b>Итого:</b> ${Number(order.total).toLocaleString('ru-RU')} руб.` +
        (order.discount > 0 ? ` (скидка ${order.discount}%)` : '') + `\n` +
        `<b>Доставка:</b> ${escapeHtml(deliveryLabel(order.deliveryType))}\n` +
        `<b>Адрес:</b> ${escapeHtml(order.address)}\n` +
        `<b>Телефон:</b> ${escapeHtml(order.phone)}\n\n` +
        `Мы свяжемся с вами для подтверждения заказа.`;
}

function buildAdminOrderMessage(orderId, order) {
    const zoneName = order.zone === 'spb' ? 'Санкт-Петербург (КАД)' : 'Ленинградская область';

    const addressBase = String(order.address || '').trim().replace(/\\bэт\\.?\\s*(\\d+)\\b/gi, 'этаж $1');
    const addressBaseNormalized = addressBase.toLocaleLowerCase('ru').replace(/ё/g, 'е');
    const addressParts = [
        { text: order.city && `г. ${order.city}`, patterns: [order.city] },
        { text: order.street && `ул. ${order.street}`, patterns: [`ул. ${order.street}`, `улица ${order.street}`, order.street] },
        { text: order.house && `д. ${order.house}`, patterns: [`д. ${order.house}`, `дом ${order.house}`, `дом № ${order.house}`] },
        { text: order.building && `корп. ${order.building}`, patterns: [`корп. ${order.building}`, `корпус ${order.building}`] },
        { text: order.structure && `стр. ${order.structure}`, patterns: [`стр. ${order.structure}`, `строение ${order.structure}`, `стр-ние ${order.structure}`] },
        { text: order.letter && `лит. ${order.letter}`, patterns: [`лит. ${order.letter}`, `литера ${order.letter}`] },
        { text: order.entrance && `подъезд ${order.entrance}`, patterns: [`подъезд ${order.entrance}`] },
        { text: order.floor && `этаж ${order.floor}`, patterns: [`этаж ${order.floor}`, `эт. ${order.floor}`, `эт ${order.floor}`] },
        { text: order.apartment && `кв. ${order.apartment}`, patterns: [`кв. ${order.apartment}`, `квартира ${order.apartment}`] }
    ].filter(part => part.text);
    const missingAddressParts = addressParts.filter(part =>
        !part.patterns.filter(Boolean).some(pattern =>
            addressBaseNormalized.includes(String(pattern).toLocaleLowerCase('ru').replace(/ё/g, 'е'))
        )
    ).map(part => part.text);
    const address = [addressBase, ...missingAddressParts].filter(Boolean).join(', ') || 'Не указан';

    // №9 — единый формат номера с префиксом AP-
    let msg =
        `<b>НОВЫЙ ЗАКАЗ #${escapeHtml('AP-' + orderId)}</b>\n\n` +
        `<b>Клиент:</b> ${escapeHtml(order.userName || 'Не указано')}\n` +
        `<b>Телефон:</b> ${escapeHtml(order.phone)}\n` +
        `<b>Адрес:</b> ${escapeHtml(address)}\n` +
        `<b>Зона:</b> ${escapeHtml(zoneName)}\n` +
        `<b>Способ:</b> ${escapeHtml(deliveryLabel(order.deliveryType))}\n\n` +
        `<b>Товары:</b>\n${buildItemsList(order.items)}\n\n` +
        `<b>Подытог:</b> ${order.subtotal.toLocaleString('ru-RU')} руб.\n`;
    if (order.discount > 0) {
        msg += `<b>Скидка:</b> ${order.discount}%` +
               (order.discountCode ? ` (промокод ${escapeHtml(order.discountCode)})` : '') + `\n`;
    }
    msg += `<b>Итого:</b> ${order.total.toLocaleString('ru-RU')} руб.\n\n` +
           `<b>Оплата:</b> ${escapeHtml(paymentLabel(order.payment))}\n` +
           `<b>Дата:</b> ${escapeHtml(formatDateTime())}`;
    if (order.comment) {
        msg += `\n\n<b>Комментарий:</b> ${escapeHtml(order.comment)}`;
    }
    return msg;
}

// row — сохранённая строка заказа: кнопка «Отменить» должна нести внутренний номер (id), а не номер для клиента
function buildOrderNotifications(orderId, order, row) {
    const list = [];
    if (order.userId) {
        list.push({ bot: 'client', dedupKey: `order-client:${row.id}`,
            payload: { chat_id: String(order.userId), parse_mode: 'HTML', text: buildCustomerOrderMessage(orderId, order) } });
        // карточка-трекер: уходит сразу после текста о заказе; выключается WIDGETS_ENABLED=0
        const card = trackerItemFor({ chatId: order.userId, orderNumber: 'AP-' + orderId, dependsOn: `order-client:${row.id}` });
        if (card) list.push(card);
    } else {
        console.warn('[ЗАКАЗ] Telegram user ID отсутствует — сообщение покупателю не будет отправлено');
    }
    if (ADMIN_CHAT_ID) {
        list.push({ bot: 'admin', dedupKey: `order-admin:${row.id}`,
            payload: { chat_id: String(ADMIN_CHAT_ID), parse_mode: 'HTML', text: buildAdminOrderMessage(orderId, order),
                reply_markup: { inline_keyboard: [[{ text: 'Отменить заказ', callback_data: `cancel_${row.id}` }]] } } });
    } else {
        console.log('[ВНИМАНИЕ] ADMIN_CHAT_ID не задан — уведомление админу пропущено');
    }
    return list;
}

async function handleNewOrder(chatId, order) {
    const orderId = generateOrderId();
    const dbOrderId = await saveOrderToDb(orderId, order);

    if (dbOrderId === null || typeof dbOrderId === 'object' || ['PROMO_EXHAUSTED', 'BONUS_INSUFFICIENT', 'DB_UNAVAILABLE'].includes(dbOrderId)) {
        console.error('[handleNewOrder] Не сохранён в БД — клиенту честный отказ');
        await bot.sendMessage(chatId,
            'Не удалось сохранить заказ. Попробуйте ещё раз или свяжитесь с нами.'
        ).catch(() => {});
        return;
    }
    console.log(`[ЗАКАЗ] #AP-${orderId} сохранён (dbId=${dbOrderId}), итого=${order.total}`);
    // Сообщения клиенту и админу уже в очереди (записаны вместе с заказом) и уйдут с повторами при сбое.
}

// ═══════════════════════════════════════════
// EXPRESS MIDDLEWARE
// ═══════════════════════════════════════════

// Security headers
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    // №3 — Telegram Web/Desktop грузят Mini App во фрейме.
    // DENY + frame-ancestors 'none' её заблокировали бы.
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy',
        "default-src 'self'; " +
        "img-src 'self' data: https:; " +
        // 'unsafe-inline' — пока не вынесены инлайн-скрипты STATIC_DIR
        "style-src 'self' 'unsafe-inline'; " +
        "script-src 'self' 'unsafe-inline' https://telegram.org; " +
        // connect-src сужен; если фронт ходит на сторонний хост — добавьте его явно
        "connect-src 'self' https://api.telegram.org https://*.telegram.org; " +
        "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org"
    );
    next();
});

// Единая точка входа в админку — /admin из admin-auth.js.
// Старый URL /admin.html перенаправляется на защищённый обработчик страницы,
// который устанавливает отдельные CSP, X-Frame-Options и X-Robots-Tag.
app.get('/admin.html', (req, res) => res.redirect(302, '/admin'));
app.get('/js/admin-dashboard.js', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, '..', 'js', 'admin-dashboard.js'), err => {
        if (err && !res.headersSent) next(err);
    });
});

// Фоновые изображения админ-панели хранятся в корневом img/, а не в STATIC_DIR (public).
// Отдаём только явно разрешённые изображения, не открывая весь каталог исходников.
for (const backgroundAsset of ['car-watermark.webp', 'avtopromoil-admin-background.webp', 'avtopromoil-mobile-background.webp', 'logo_3d_transparent.png']) {
    app.get('/img/' + backgroundAsset, (req, res, next) => {
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.sendFile(path.join(__dirname, '..', 'img', backgroundAsset), err => {
            if (err && !res.headersSent) next(err);
        });
    });
}

// Статика
if (fs.existsSync(STATIC_DIR)) {
    app.use(express.static(STATIC_DIR, { dotfiles: 'deny', index: false }));
    console.log('[OK] Статика из:', STATIC_DIR);
} else if (process.env.STATIC_DIR) {
    // Предупреждаем только если папку задали явно и она не найдена. Интерфейс отдаёт GitHub Pages, сервер статику не раздаёт.
    console.warn('[ВНИМАНИЕ] STATIC_DIR задан, но не найден:', STATIC_DIR);
}

// №5 — CORS ДО express.json, чтобы 400/413 дошли до браузера с заголовками
app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && ALLOWED_ORIGINS.includes(origin)) {
        res.header('Access-Control-Allow-Origin', origin);
        res.header('Vary', 'Origin');
        res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        res.header('Access-Control-Allow-Headers', 'Content-Type, X-Telegram-Init-Data, Idempotency-Key');
        res.header('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

// Apply the shared API ceiling before JSON parsing and route handlers.
// CORS preflight has already returned above and does not consume the API request budget.
// Shared safety ceiling for every /api endpoint, including admin and courier routes
// that do not declare a narrower per-route policy. Exempt OPTIONS at the CORS layer above.
app.use('/api', globalApiRateLimit);

app.use(express.json({ limit: '256kb' }));
app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
        return res.status(400).json({ success: false, error: 'Invalid JSON' });
    }
    if (err && err.type === 'entity.too.large') {
        return res.status(413).json({ success: false, error: 'Payload too large' });
    }
    next(err);
});


// ═══════════════════════════════════════════
// КУРЬЕР-БОТ
// ═══════════════════════════════════════════

try {
    // Вход в админку (/admin, /api/admin/*): сессии и журнал действий
    const adminAuth = require('./admin-auth').instance();
    adminAuth.registerRoutes(app);
    require('./admin-dashboard').registerAdminDashboardRoutes(app, {
        pool: require('./db').pool,
        verifyAdmin: adminAuth.verifyAdmin
    });
    require('./workspace-calendar').registerWorkspaceCalendarRoutes(app, {
        pool: require('./db').pool,
        verifyAdmin: adminAuth.verifyAdmin
    });
    adminAuth.cleanup();
    setInterval(() => adminAuth.cleanup(), 6 * 3600e3).unref();
    if (!ADMIN_API_KEY) console.log('[INFO] ADMIN_API_KEY не задан — общий вход по ключу отключён; индивидуальные учётные записи сотрудников работают');
    else if (ADMIN_API_KEY.length < 16) console.warn('[ВНИМАНИЕ] ADMIN_API_KEY используется как резервный общий вход и короче 16 символов');
    console.log('[OK] Вход в админку подключён: /admin');
} catch (e) {
    console.error('[ОШИБКА] Вход в админку не подключён:', sanitizeLog(e.message));
}

try {
    const { registerOilRoutes } = require('./oil-routes');
    const { pool: dbPool } = require('./db');
    const { createPostgresRateLimit } = require('./partsapi-protection');
    const oilRateLimit = createPostgresRateLimit(dbPool, 30, 60_000);
    registerOilRoutes(app, {
        pool: dbPool, rateLimit, distributedRateLimit: oilRateLimit,
        verifyAdmin: require('./admin-auth').instance().verifyAdmin
    });
    console.log('[OK] Подбор масла подключён');
} catch (e) {
    console.warn('[ВНИМАНИЕ] Подбор масла не загружен:', sanitizeLog(e.message));
}

try {
    const { registerCourierRoutes } = require('./courier-bot');
    registerCourierRoutes(app);
    console.log('[OK] Курьер-бот API подключён');
} catch (e) {
    console.warn('[ВНИМАНИЕ] Курьер-бот не загружен:', sanitizeLog(e.message));
}

// ═══════════════════════════════════════════
// API ПРОФИЛЯ — доступ только по проверенному Telegram initData
// ═══════════════════════════════════════════

// В профиле только имя и телефон. Имя всегда берётся из Telegram (подписанные данные), а не из тела запроса.
function normalizeProfile(raw, user) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const phone = typeof raw.phone === 'string' ? raw.phone.trim().slice(0, 30) : '';
    if (phone && !PHONE_RE.test(phone)) return null;
    return { name: telegramName(user), phone };
}

function telegramName(user) {
    return [user && user.first_name, user && user.last_name].filter(Boolean).join(' ').trim().slice(0, 100);
}

function authenticatedTelegramUser(req) {
    const auth = verifyInitData(req.header('X-Telegram-Init-Data'), token);
    if (!auth || !auth.user || !auth.user.id) return null;
    return auth.user;
}

app.get('/api/profile', rateLimit(60, 60_000), async (req, res) => {
    try {
        const user = authenticatedTelegramUser(req);
        if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
        res.set('Cache-Control', 'no-store');
        const stored = await db.getCustomerProfile(String(user.id));
        return res.json({ success: true, profile: { name: telegramName(user), phone: stored ? stored.phone : '' } });
    } catch (e) {
        console.error('[API /profile GET]:', sanitizeLog(e.message));
        return res.status(500).json({ success: false, error: 'Internal error' });
    }
});

app.put('/api/profile', rateLimit(20, 60_000), async (req, res) => {
    try {
        const user = authenticatedTelegramUser(req);
        if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });
        res.set('Cache-Control', 'no-store');
        const profile = normalizeProfile(req.body, user);
        if (!profile) return res.status(400).json({ success: false, error: 'Invalid profile data' });
        const saved = await db.upsertCustomerProfile(String(user.id), profile);
        return res.json({ success: true, profile: saved });
    } catch (e) {
        console.error('[API /profile PUT]:', sanitizeLog(e.message));
        return res.status(500).json({ success: false, error: 'Internal error' });
    }
});

// История заказов клиента (GET /api/orders/my, POST /api/orders/my/hide) — bot/order-history-routes.js
require('./order-history-routes').registerOrderHistoryRoutes(app, { db, rateLimit, authenticatedTelegramUser, sanitizeLog });
// Бонусы и реферальный код (GET /api/bonuses, GET /api/referral/check) — bot/referral-routes.js
require('./referral-routes').registerReferralRoutes(app, { db, rateLimit, authenticatedTelegramUser, sanitizeLog });
// Скидка клиента по обороту (GET /api/loyalty) — bot/loyalty-routes.js
require('./loyalty-routes').registerLoyaltyRoutes(app, { db, rateLimit, authenticatedTelegramUser, sanitizeLog });

// ═══════════════════════════════════════════
// API /api/order
// ═══════════════════════════════════════════

// Публичный каталог (без закупочных данных): магазин и админка работают с одной базой
app.get('/api/catalog', rateLimit(120, 60_000), async (req, res) => {
    try {
        // Каталог часто меняется через админку. Не отдаём 304 из-за старого ETag/кэша WebView.
        res.set({
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
            'Pragma': 'no-cache',
            'Expires': '0'
        });
        const products = await db.getPublicCatalog();
        console.info(`[API /catalog] returned ${products.length} active products`);
        res.status(200).json(products);
    } catch (e) {
        console.error('[API /catalog]', sanitizeLog(e.message));
        res.status(500).json({ error: 'Internal error' });
    }
});

app.post('/api/order', rateLimit(20, 60_000), async (req, res) => {
    try {
        const initData = req.header('X-Telegram-Init-Data');
        const auth = verifyInitData(initData, token);

        // Заказ разрешён только с действительной подписью Telegram. Обход через env-флаг запрещён.
        if (!auth || !auth.user || !auth.user.id) {
            console.warn('[API /order] 401: отсутствует или невалиден initData');
            return res.status(401).json({ success: false, error: 'Unauthorized' });
        }

        let v;
        try {
            v = await validateOrder(req.body, auth.user.id);
        } catch (e) {
            // №14 — validateOrder бросает только при сбое БД, не при плохих данных
            console.error('[API /order] validate (инфраструктура):', sanitizeLog(e.message));
            res.set('Retry-After', '3');
            return res.status(503).json({ success: false, error: 'Service temporarily unavailable', retry: true });
        }
        if (!v.ok) {
            return res.status(400).json({ success: false, error: 'Invalid order: ' + v.error });
        }

        // Идентификатор и имя клиента берём только из подписанных Telegram initData.
        v.data.userId = auth.user.id;
        v.data.userName = telegramName(auth.user);

        // Идемпотентность: тот же заказ от того же клиента в течение 60 с (двойной тап, повтор после сбоя сети)
        const dedupKey = require('crypto').createHash('sha256')
            .update(JSON.stringify([v.data.userId || req.ip, v.data.items, v.data.phone, v.data.address, v.data.deliveryType, v.data.payment, v.data.total, v.data.referrerId || null])).digest('hex');
        const prev = recentOrders.get(dedupKey);
        if (prev && Date.now() - prev.at < 60_000) {
            return res.json({ success: true, orderId: prev.orderId, duplicate: true, total: prev.total });
        }

        // Идемпотентность на уровне БД: тот же ключ операции = тот же заказ
        const idemKey = String(req.header('Idempotency-Key') || '').replace(/[^\w-]/g, '').slice(0, 64) || null;
        if (idemKey && v.data.userId) {
            const same = await db.getOrderByIdempotencyKey(v.data.userId, idemKey).catch(() => null);
            if (same) return res.json({ success: true, orderId: same.order_number, duplicate: true, total: Number(same.total) });
            v.data.idempotencyKey = idemKey;
        }
        const orderId = generateOrderId();
        const dbOrderId = await saveOrderToDb(orderId, v.data);
        if (dbOrderId && dbOrderId.duplicate) {
            // параллельный повтор того же запроса: заказ уже создан соседним запросом
            return res.json({ success: true, orderId: dbOrderId.duplicate, duplicate: true, total: dbOrderId.total });
        }
        if (dbOrderId === 'DB_UNAVAILABLE') {
            // база временно недоступна: заказ не записан (или исход неизвестен и нет ключа) — клиент повторит с тем же ключом
            res.set('Retry-After', '3');
            return res.status(503).json({ success: false, error: 'db_unavailable', retry: true });
        }
        if (dbOrderId && dbOrderId.outOfStock !== undefined) {
            return res.status(409).json({ success: false, error: 'out_of_stock', product: dbOrderId.outOfStock });
        }
        if (dbOrderId === 'PROMO_EXHAUSTED') {
            return res.status(409).json({ success: false, error: 'Promo code limit reached' });
        }
        if (dbOrderId === 'BONUS_INSUFFICIENT') {
            return res.status(409).json({ success: false, error: 'bonus_insufficient' });
        }
        if (dbOrderId === null) {
            return res.status(500).json({ success: false, error: 'Failed to save order' });
        }

        // Сообщения клиенту и админу уже поставлены в очередь вместе с заказом (см. saveOrderToDb)

        recentOrders.set(dedupKey, { at: Date.now(), orderId: 'AP-' + orderId, total: v.data.total });
        return res.json({ success: true, orderId: 'AP-' + orderId, total: v.data.total, discount: v.data.discount, discountSource: v.data.discountSource,
            bonusUsed: v.data.bonusUsed, referralApplied: !!v.data.referrerId, referralReason: v.data.referralReason });
    } catch (e) {
        console.error('[API /order] fatal:', sanitizeLog(e.message));
        return res.status(500).json({ success: false, error: 'Internal error' });
    }
});

// ═══════════════════════════════════════════
// WEBHOOK
// ═══════════════════════════════════════════

app.post(WEBHOOK_PATH, async (req, res) => {
    const secret = req.header('X-Telegram-Bot-Api-Secret-Token');
    if (!secret || !safeEq(secret, WEBHOOK_SECRET)) {
        console.warn('[WEBHOOK] 403: неверный secret');
        return res.sendStatus(403);
    }

    const update = req.body;
    const updateId = update && update.update_id;
    if (!Number.isSafeInteger(updateId) || updateId <= 0) {
        return res.status(400).json({ error: 'Invalid Telegram update' });
    }

    let claim;
    try {
        claim = await telegramInbox.claim('main', updateId, update);
    } catch (error) {
        console.error('[WEBHOOK] inbox unavailable:', sanitizeLog(error.message));
        return res.sendStatus(503);
    }
    if (claim.status === 'done') return res.sendStatus(200);
    if (claim.status !== 'claimed') return res.sendStatus(503);

    const heartbeat = setInterval(() => {
        telegramInbox.renew('main', updateId, claim.leaseToken).then(renewed => {
            if (!renewed) console.warn('[WEBHOOK] processing lease is no longer owned for update', updateId);
        }).catch(error => console.error('[WEBHOOK] lease heartbeat failed:', sanitizeLog(error.message)));
    }, 60_000);
    heartbeat.unref?.();

    try {
        if (update.widget_query) {
            // widget_query is not supported by node-telegram-bot-api; await its real handler.
            const notifyQueue = require('./notify-queue').instance();
            await handleWidgetQuery(update.widget_query, {
                pool: notifyQueue.pool,
                db,
                call: (method, params) => notifyQueue.send('client', method, params)
            });
        } else {
            await telegramProcessor.processUpdate(update);
        }
        const completed = await telegramInbox.complete('main', updateId, claim.leaseToken);
        if (!completed) {
            console.warn('[WEBHOOK] lease lost before completion for update', updateId);
            return res.sendStatus(503);
        }
        return res.sendStatus(200);
    } catch (error) {
        await telegramInbox.fail('main', updateId, claim.leaseToken, error).catch(() => false);
        console.error('[WEBHOOK] update failed:', sanitizeLog(error.message));
        return res.sendStatus(500);
    } finally {
        clearInterval(heartbeat);
    }
});

// ═══════════════════════════════════════════
// СЛУЖЕБНЫЕ
// ═══════════════════════════════════════════

app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

require('./webhook-info-route').registerWebhookInfoRoute(app, {
    bot,
    rateLimit,
    verifyAdmin: require('./admin-auth').instance().verifyAdmin,
    sanitizeLog
});

// Финальный обработчик ошибок Express
app.use((err, req, res, _next) => {
    console.error('[EXPRESS]', sanitizeLog(err.message));
    if (res.headersSent) return;
    res.status(500).json({ success: false, error: 'Internal error' });
});

// ═══════════════════════════════════════════
// СТАРТ
// ═══════════════════════════════════════════

db.init().then(async () => {
    if (typeof db.seedProductsFromCatalog === 'function') {
        await db.seedProductsFromCatalog();
    }

    require('./notify-queue').instance().start();

    server = app.listen(PORT, async () => {
        console.log(`Веб-сервер: http://localhost:${server.address().port}`);

        const webhookUrl = WEBHOOK_BASE.replace(/\/+$/, '') + WEBHOOK_PATH;
        // Сеть до Telegram бывает недоступна секунды: повторяем с паузами (2, 4, 8, 16 с), и только потом просим перезапуск.
        const setHook = async () => {
            // widget_query нужен для нажатий в карточках. Если Telegram не примет такой список — ставим вебхук как раньше.
            try {
                await bot.setWebHook(webhookUrl, { secret_token: WEBHOOK_SECRET, allowed_updates: JSON.stringify(['message', 'callback_query', 'widget_query']) });
            } catch (e1) {
                if (/ETELEGRAM/.test(String(e1.code)) === false && !/400|Bad Request/i.test(String(e1.message))) throw e1;
                console.warn('[ВНИМАНИЕ] webhook с widget_query не принят:', sanitizeLog(e1.message), '— ставлю без списка');
                await bot.setWebHook(webhookUrl, { secret_token: WEBHOOK_SECRET });
            }
        };
        try {
            for (let attempt = 1; ; attempt++) {
                try { await setHook(); break; }
                catch (e) {
                    if (attempt >= 5) throw e;
                    const wait = 2000 * 2 ** (attempt - 1);
                    console.warn(`[ВНИМАНИЕ] setWebHook не удался (попытка ${attempt}/5): ${sanitizeLog(e.message)} — повтор через ${wait / 1000} с`);
                    await new Promise(r => setTimeout(r, wait));
                }
            }
            console.log(`[OK] Webhook установлен: ${webhookUrl}`);
        } catch (e) {
            console.error('[FATAL] setWebHook:', sanitizeLog(e.message));
            // без webhook бот слеп — пусть оркестратор перезапустит
            process.exit(1);
        }

        await setupBotOnStart();

        console.log('');
        console.log('═══════════════════════════════════════════');
        console.log('  БОТ ГОТОВ');
        console.log('═══════════════════════════════════════════');
        console.log('  initData: обязателен (TTL ' + INIT_DATA_TTL_SEC + 's)');
        console.log('  Цены: ' + (TRUST_CLIENT_PRICES ? 'от клиента (!)' : 'из БД'));
        console.log('  Rate-limit /api/order: 20/min');
        console.log('  Durable Telegram update inbox: 24 часа');
        console.log('');
    });
}).catch(e => {
    console.error('[FATAL] db.init:', sanitizeLog(e.message));
    process.exit(1);
});

// ═══════════════════════════════════════════
// КРИТИЧЕСКИЕ ОШИБКИ
// ═══════════════════════════════════════════

const fatalTimes = [];
function registerFatal() {
    const now = Date.now();
    fatalTimes.push(now);
    while (fatalTimes.length && now - fatalTimes[0] > 60_000) fatalTimes.shift();
    return fatalTimes.length;
}

process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', sanitizeLog(String((reason && reason.message) || reason)));
    if (registerFatal() >= 5) {
        console.error('[FATAL] 5 unhandled rejection за минуту — выход');
        setTimeout(() => process.exit(1), 500).unref();
    }
});

process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', sanitizeLog(err.message), sanitizeLog(err.stack));
    console.error('[FATAL] Состояние процесса неопределено — выход');
    setTimeout(() => process.exit(1), 500).unref();
});

let shuttingDown = false;
// Порядок остановки: перестаём принимать запросы → ждём текущие → останавливаем опрос админ-бота и очередь уведомлений →
// закрываем соединения с базой (иначе PostgreSQL пишет «unexpected EOF» / «Connection reset by peer» при каждом деплое).
async function closeResources() {
    try { require('./notify-queue').instance().stop(); } catch { /* очередь не запускалась */ }
    try { await require('./courier-bot').stopAdminPolling(); } catch { /* опрос не запускался */ }
    try { await Promise.race([require('./db').pool.end(), new Promise(r => setTimeout(r, 3000))]); } catch { /* уже закрыт */ }
}
function shutdown(code) {
    if (shuttingDown) return;
    shuttingDown = true;
    setTimeout(() => process.exit(code), 9000).unref();  // Railway drain ~10 с
    const finish = () => closeResources().finally(() => process.exit(code));
    if (server) server.close(finish);
    else finish();
}

process.on('SIGINT',  () => { console.log('\nSIGINT — остановка');  shutdown(0); });
process.on('SIGTERM', () => { console.log('\nSIGTERM — остановка'); shutdown(0); });