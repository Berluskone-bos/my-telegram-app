'use strict';
// Нужна база: TEST_DATABASE_URL. Маршрут из нескольких заказов: порядок, рассылка курьеру, время приезда клиентам.
const test = require('node:test');
const assert = require('node:assert/strict');

const DB = require('./test-db').testDatabaseUrl();
const skip = DB ? false : 'нет TEST_DATABASE_URL';

test('маршрут из 4 заказов: порядок по времени в пути, лист курьеру, сообщения клиентам 2–4 и обновление при сдвиге', { skip }, async (t) => {
    Object.assign(process.env, { DATABASE_URL: DB, WEBHOOK_SECRET: 's'.repeat(32), BOT_TOKEN: '1:x', WEB_APP_URL: 'https://x.y', WEBHOOK_URL: 'https://x.y', ADMIN_CHAT_ID: '1', OUTBOX_DISABLED: '1' });
    const { pool, initDB } = require('../bot/db');
    const A = require('../bot/db-adapter');
    const db = typeof A === 'function' ? new A(pool) : (A.default || A);
    const realPlanner = require('../bot/services/route-planner');
    const { createRouteService } = require('../bot/route-service');
    await initDB();
    await pool.query('DELETE FROM route_stops'); await pool.query('DELETE FROM delivery_routes');
    await pool.query("DELETE FROM orders WHERE order_number LIKE 'AP-rs%'");

    // Только четыре адреса доставок. Фиктивной точки склада в матрице нет; один из кратчайших открытых путей (при равенстве — C, A, B, D).
    const coords = { 'адрес A': [59.90, 30.30], 'адрес B': [59.91, 30.31], 'адрес C': [59.92, 30.32], 'адрес D': [59.93, 30.33] };
    const geocoder = { geocode: async (addr) => ({ lat: coords[addr][0], lon: coords[addr][1] }) };
    let fetchCalls = 0;
    // «Дорога»: вдоль неё точки стоят в порядке D, B, A, C; время в пути = 600 с на каждый участок между соседними
    const along = { '59.93': 0, '59.91': 1, '59.9': 2, '59.92': 3 };
    const planner = { ...realPlanner, planRoute: (o) => realPlanner.planRoute({ ...o, fetchImpl: async (url) => {
        fetchCalls++;
        const lats = url.split('/driving/')[1].split('?')[0].split(';').map(p => String(Number(p.split(',')[1])));
        const durations = lats.map(a => lats.map(b => Math.abs(along[a] - along[b]) * 600));
        return { ok: true, json: async () => ({ code: 'Ok', durations }) };
    } }) };
    const sent = [];
    const actualQueue = require('../bot/notify-queue');
    const queue = { notify: async (bot, chat, text, opts = {}) => {
        await new Promise(resolve => setImmediate(resolve));
        sent.push({ bot, chat: String(chat), text, opts });
        return actualQueue.notify(bot, chat, text, opts);
    } };
    const clock = { t: new Date('2026-11-15T00:00:00Z') };     // воскресенье 03:00 МСК: коэффициент 1.0
    const svc = createRouteService({ db, geocoder, queue, planner, env: { SERVICE_MINUTES: '5', WAREHOUSE_LAT: '59.94', WAREHOUSE_LON: '30.34' }, now: () => clock.t });

    const courier = await db.createCourier({ name: 'Курьер-маршрут', phone: '1', telegram_id: 900010, telegram_user: 'r', vehicle_type: 'авто' });
    t.after(async () => {
        await pool.query('DELETE FROM notification_outbox');
        await pool.query('DELETE FROM route_stops'); await pool.query('DELETE FROM delivery_routes');
        await pool.query("DELETE FROM orders WHERE order_number LIKE 'AP-rs%'");
        await pool.query('DELETE FROM couriers WHERE id = $1', [courier.id]);
        await pool.end();
    });
    const mk = (key, addr, extra = {}) => db.createOrder({ order_number: 'AP-rs' + key, user_id: 880100 + Number(key), user_name: 'К' + key, phone: '1', address: addr,
        zone: 'spb', city: 'c', street: 's', house: '1', items: [], subtotal: 1, total: 100, idempotency_key: 'rs' + key, ...extra });
    const oA = await mk('1', 'адрес A'), oB = await mk('2', 'адрес B'), oC = await mk('3', 'адрес C'), oD = await mk('4', 'адрес D');
    for (const o of [oA, oB, oC, oD]) {
        await db.updateOrderStatus(o.id, 'CONFIRMED');
        await db.updateOrderStatus(o.id, 'ASSEMBLING');
        await db.updateOrderStatus(o.id, 'READY_FOR_SHIPMENT');
    }

    // проверки отказов
    await assert.rejects(svc.buildRoute({ orderIds: [], courier }), (e) => e.code === 'BAD_REQUEST');
    const pickup = await mk('5', 'адрес A', { delivery_type: 'pickup' });
    await assert.rejects(svc.buildRoute({ orderIds: [pickup.id], courier }), (e) => e.code === 'CONFLICT' && /самовывоз/.test(e.message));
    await db.updateOrderStatus(pickup.id, 'CONFIRMED');
    await db.updateOrderStatus(pickup.id, 'ASSEMBLING');
    assert.equal(await db.updateOrderStatus(pickup.id, 'READY_FOR_SHIPMENT'), 'TRANSITION_FORBIDDEN', 'самовывоз нельзя перевести в курьерскую готовность');
    await db.updateOrderStatus(pickup.id, 'READY_FOR_PICKUP');
    assert.equal(await db.updateOrderStatus(pickup.id, 'PICKED_UP'), true);
    assert.equal((await pool.query('SELECT status FROM orders WHERE id = $1', [pickup.id])).rows[0].status, 'PICKED_UP');
    const pickupTimeline = await pool.query(
        'SELECT to_status, changed_at FROM order_status_events WHERE order_id = $1 ORDER BY changed_at, id',
        [pickup.id]
    );
    assert.deepEqual(pickupTimeline.rows.map(row => row.to_status), [
        'NEW', 'CONFIRMED', 'ASSEMBLING', 'READY_FOR_PICKUP', 'PICKED_UP'
    ], 'the database records every pickup stage, including the initial order state');
    assert.ok(pickupTimeline.rows.every(row => row.changed_at instanceof Date),
        'every stage has a timezone-aware timestamp');
    assert.ok(pickupTimeline.rows.every((row, index, rows) => index === 0 || row.changed_at >= rows[index - 1].changed_at),
        'stage timestamps are chronological');
    const pickupBoardPage = await db.getOrdersPage(1, 100, 'created_at', 'desc');
    const pickupBoardOrder = pickupBoardPage.items.find(order => Number(order.id) === Number(pickup.id));
    assert.deepEqual(pickupBoardOrder.status_history.map(event => event.status), [
        'NEW', 'CONFIRMED', 'ASSEMBLING', 'READY_FOR_PICKUP', 'PICKED_UP'
    ], 'the board API returns the persisted stage history for timestamp rendering');
    const cancelled = await mk('6', 'адрес A'); await db.updateOrderStatus(cancelled.id, 'CANCELLED');
    await assert.rejects(svc.buildRoute({ orderIds: [cancelled.id], courier }), (e) => e.code === 'CONFLICT');

    const scheduled = await mk('11', 'адрес A');
    await db.updateOrderStatus(scheduled.id, 'CONFIRMED');
    await db.updateOrderStatus(scheduled.id, 'ASSEMBLING');
    await db.updateOrderStatus(scheduled.id, 'READY_FOR_SHIPMENT');
    await pool.query("UPDATE orders SET scheduled_delivery_date = '2026-11-16'::date WHERE id = $1", [scheduled.id]);
    await assert.rejects(
        svc.buildRoute({ orderIds: [scheduled.id], courier }),
        (e) => e.code === 'CONFLICT' && /запланирован на 16\.11\.2026/.test(e.message),
        'a future-scheduled order cannot be assigned to a courier before its Moscow delivery date'
    );

    const boardScheduled = await mk('12', 'адрес A');
    for (const status of ['CONFIRMED', 'ASSEMBLING', 'READY_FOR_SHIPMENT']) await db.updateOrderStatus(boardScheduled.id, status);
    await pool.query(
        "UPDATE orders SET scheduled_delivery_date = (NOW() AT TIME ZONE 'Europe/Moscow')::date + 1 WHERE id = $1",
        [boardScheduled.id]
    );
    const boardBeforeDate = await db.getOrdersPage(1, 100, 'created_at', 'desc', { excludeFutureScheduled: true });
    assert.equal(boardBeforeDate.items.some(order => Number(order.id) === Number(boardScheduled.id)), false,
        'future scheduled orders must be excluded before board pagination');
    await pool.query(
        "UPDATE orders SET scheduled_delivery_date = (NOW() AT TIME ZONE 'Europe/Moscow')::date WHERE id = $1",
        [boardScheduled.id]
    );
    const boardOnDate = await db.getOrdersPage(1, 100, 'created_at', 'desc', { excludeFutureScheduled: true });
    assert.equal(boardOnDate.items.some(order => Number(order.id) === Number(boardScheduled.id)), true,
        'scheduled orders become visible on their selected Moscow date');

    // сборка маршрута
    const out = await svc.buildRoute({ orderIds: [oA.id, oB.id, oC.id, oD.id], courier, notifyAdmin: async (x, options = {}) => {
        await new Promise(resolve => setImmediate(resolve));
        sent.push({ bot: 'admin', text: x });
        return actualQueue.notify('admin', '1', x, { db: options.db, dedupKey: options.dedupKey, throwOnError: true });
    } });
    assert.deepEqual(out.sequence, ['AP-rs3', 'AP-rs1', 'AP-rs2', 'AP-rs4'], 'при равной стоимости допустим любой кратчайший открытый путь; выбран C, A, B, D');
    assert.equal(new Date(out.route.route_date).toISOString().slice(0, 10), await db.getMoscowToday(), 'новый маршрут хранится по московской календарной дате');
    const stops = (await db.getRouteById(out.route.id)).stops;
    const etaBeforeScopeProbe = (await pool.query('SELECT eta_at FROM route_stops WHERE id = $1', [stops[1].id])).rows[0].eta_at;
    assert.equal(await db.setStopEta(out.route.id + 100000, stops[1].id, new Date('2026-11-15T01:00:00Z'), false, courier.id), false,
        'ETA update must fail when the stop does not belong to the supplied route ID');
    const etaAfterScopeProbe = (await pool.query('SELECT eta_at FROM route_stops WHERE id = $1', [stops[1].id])).rows[0].eta_at;
    assert.equal(String(etaAfterScopeProbe), String(etaBeforeScopeProbe), 'foreign route ID cannot change stop ETA');
    assert.equal(await db.setStopEta(out.route.id, stops[1].id, new Date('2026-11-15T01:00:00Z'), false, courier.id + 100000), false,
        'чужой курьер не может изменить ETA остановки даже при известном route ID');
    assert.equal(await svc.refreshEtas({ routeId: out.route.id, expectedCourierId: courier.id + 100000 }), null,
        'пересчёт ETA не загружает маршрут для чужого курьера');
    const routeOutbox = await pool.query(
        `SELECT bot, dedup_key FROM notification_outbox WHERE dedup_key = $1 OR dedup_key = $2 OR dedup_key = $3 OR dedup_key = $4 OR dedup_key = $5 OR dedup_key = $6`,
        [`route-sheet:${out.route.id}`, `assign:${stops[0].id}`, `assign:${stops[1].id}`, `assign:${stops[2].id}`, `assign:${stops[3].id}`, `admin-route-assigned:${out.route.id}`]);
    assert.equal(routeOutbox.rowCount, 6, 'маршрут, маршрутный лист, точки и уведомление администратору записаны вместе');
    assert.deepEqual(stops.map(s => [s.stop_number, s.order_number]), [[1, 'AP-rs3'], [2, 'AP-rs1'], [3, 'AP-rs2'], [4, 'AP-rs4']]);
    assert.equal(stops[0].eta_at, null, 'первая точка не получает ETA от несуществующего склада');
    // Первая ETA неизвестна без GPS; следующие рассчитываются между клиентскими адресами.
    assert.deepEqual(stops.slice(1).map(s => new Date(s.eta_at).toISOString().slice(11, 16)), ['00:15', '00:30', '00:45']);
    for (const o of [oA, oB, oC, oD]) assert.equal((await pool.query('SELECT status FROM orders WHERE id = $1', [o.id])).rows[0].status, 'READY_FOR_SHIPMENT');
    // повторно те же заказы нельзя
    await assert.rejects(svc.buildRoute({ orderIds: [oA.id], courier }), (e) => e.code === 'CONFLICT' && /уже назначен/.test(e.message));

    // курьеру: один маршрутный лист + 4 карточки с кнопкой «Принять»
    const toCourier = sent.filter(m => m.bot === 'courier');
    assert.equal(toCourier.length, 5);
    assert.match(toCourier[0].text, /Маршрут RL-[A-Z0-9-]+<\/b>: 4 точек/); assert.match(toCourier[0].text, /1\. AP-rs3 — адрес C/); assert.doesNotMatch(toCourier[0].text, /AP-rs3 — адрес C — к/);
    assert.match(toCourier[0].text, /живые пробки не учитываются/);
    assert.match(toCourier[1].text, /Точка 1 из 4/);
    assert.equal(toCourier[1].opts.buttons.at(-1)[0].callback_data, `deliver_${out.route.id}_${stops[0].id}_accept`);
    assert.ok(sent.some(m => m.bot === 'admin' && /назначен/.test(m.text)));
    assert.equal(sent.filter(m => m.bot === 'client').length, 0, 'при назначении маршрута клиент не получает сообщение о выезде');
    sent.length = 0;

    // Старт всего маршрута блокируется, пока не приняты все заказы.
    assert.deepEqual(await db.startRouteIfAllAccepted(out.route.id, { expectedCourierId: courier.id }), { status: 'not_ready', waiting: 4 });
    const { enqueue } = require('../bot/outbox');
    const acceptRollbackKey = 'route-accept-rollback:' + stops[0].id;
    await assert.rejects(db.acceptRouteStop(out.route.id, stops[0].id, {
        expectedCourierId: courier.id,
        afterAccept: async ({ client }) => {
            await enqueue(client, { bot: 'admin', dedupKey: acceptRollbackKey, payload: { chat_id: '1', text: 'Принят' } });
            throw new Error('simulate accept admin enqueue failure');
        }
    }), /simulate accept admin enqueue failure/);
    assert.equal((await pool.query('SELECT status FROM route_stops WHERE id = $1', [stops[0].id])).rows[0].status, 'pending');
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM notification_outbox WHERE dedup_key = $1', [acceptRollbackKey])).rows[0].n, 0);
    const acceptKey = 'route-accept-ok:' + stops[0].id;
    assert.equal((await db.acceptRouteStop(out.route.id, stops[0].id, {
        expectedCourierId: courier.id,
        afterAccept: async ({ client }) => enqueue(client, { bot: 'admin', dedupKey: acceptKey, payload: { chat_id: '1', text: 'Принят' } })
    })).status, 'accepted');
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM notification_outbox WHERE dedup_key = $1', [acceptKey])).rows[0].n, 1);
    assert.equal((await db.acceptRouteStop(out.route.id, stops[0].id, { expectedCourierId: courier.id })).status, 'already', 'повторное принятие идемпотентно');
    assert.deepEqual(await db.startRouteIfAllAccepted(out.route.id, { expectedCourierId: courier.id }), { status: 'not_ready', waiting: 3 });
    for (const stop of stops.slice(1)) assert.equal((await db.acceptRouteStop(out.route.id, stop.id, { expectedCourierId: courier.id })).status, 'accepted');
    const startRollbackKey = 'route-start-rollback:' + out.route.id;
    await assert.rejects(db.startRouteIfAllAccepted(out.route.id, {
        expectedCourierId: courier.id,
        afterStart: async ({ client }) => {
            await enqueue(client, { bot: 'admin', dedupKey: startRollbackKey, payload: { chat_id: '1', text: 'Старт' } });
            throw new Error('simulate start admin enqueue failure');
        }
    }), /simulate start admin enqueue failure/);
    assert.equal((await db.getRouteById(out.route.id)).status, 'assigned');
    for (const o of [oA, oB, oC, oD]) assert.equal((await pool.query('SELECT status FROM orders WHERE id = $1', [o.id])).rows[0].status, 'READY_FOR_SHIPMENT');
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM notification_outbox WHERE dedup_key = $1', [startRollbackKey])).rows[0].n, 0);
    const startKey = 'route-start-ok:' + out.route.id;
    const enqueueStartNotice = async ({ client }) => enqueue(client, {
        bot: 'admin', dedupKey: startKey, payload: { chat_id: '1', text: 'Старт' }
    });
    const starts = await Promise.all([
        db.startRouteIfAllAccepted(out.route.id, {
            expectedCourierId: courier.id,
            afterStart: enqueueStartNotice
        }),
        db.startRouteIfAllAccepted(out.route.id, {
            expectedCourierId: courier.id,
            afterStart: enqueueStartNotice
        })
    ]);
    assert.deepEqual(starts.map(x => x.status).sort(), ['already', 'started'], 'конкурентный старт фиксируется один раз');
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM notification_outbox WHERE dedup_key = $1', [startKey])).rows[0].n, 1);
    assert.equal((await db.getRouteById(out.route.id)).status, 'in_progress');
    for (const o of [oA, oB, oC, oD]) assert.equal((await pool.query('SELECT status FROM orders WHERE id = $1', [o.id])).rows[0].status, 'SHIPPING');
    assert.ok((await db.getRouteById(out.route.id)).stops.every(s => s.status === 'in_progress'));

    // Пересчёт ETA остаётся внутренним для маршрутного листа и никогда не уведомляет клиентов.
    clock.t = new Date('2026-11-15T00:02:00Z');
    await svc.refreshEtas({ routeId: out.route.id, expectedCourierId: courier.id, firstStopId: stops[0].id, notifyNew: true });
    assert.equal(sent.filter(m => m.bot === 'client').length, 0, 'расчётное время не отправляется клиентам');
    sent.length = 0;
    await svc.refreshEtas({ routeId: out.route.id, expectedCourierId: courier.id, firstStopId: stops[0].id, notifyNew: true });
    assert.equal(sent.filter(m => m.bot === 'client').length, 0, 'повторный расчёт также не отправляет ETA');
    sent.length = 0;

    // Маршрутный лист ставится в очередь только после записи новых ETA.
    const etasBeforeSheetRefresh = (await db.getRouteById(out.route.id)).stops.map(s => s.eta_at && new Date(s.eta_at).toISOString());
    const sheetWrites = [];
    const { createRouteService: createRouteServiceWithSheetHook } = require('../bot/route-service');
    const sheetSvc = createRouteServiceWithSheetHook({
        db, geocoder, queue, planner, env: { SERVICE_MINUTES: '5' }, now: () => clock.t,
        refreshRouteSheet: async (_db, routeId) => {
            const current = await db.getRouteById(routeId);
            sheetWrites.push(current.stops.map(s => s.eta_at && new Date(s.eta_at).toISOString()));
            return true;
        }
    });
    clock.t = new Date('2026-11-15T00:55:00Z');
    await sheetSvc.refreshEtas({ routeId: out.route.id, expectedCourierId: courier.id, firstStopId: stops[2].id });
    assert.equal(sheetWrites.length, 1);
    assert.ok(sheetWrites[0].some((eta, i) => eta !== etasBeforeSheetRefresh[i]),
        'в момент постановки карточки уже сохранены ETA, пересчитанные на новое время');

    // После фактического завершения остановок пересчёт внутренних ETA также не уведомляет клиентов.
    await pool.query("UPDATE route_stops SET status = 'delivered', delivered_at = NOW() WHERE id = $1", [stops[0].id]);
    clock.t = new Date('2026-11-15T00:16:00Z');
    await svc.refreshEtas({ routeId: out.route.id, expectedCourierId: courier.id, notifyNew: false });
    assert.equal(sent.filter(m => m.bot === 'client').length, 0, 'после первой доставки ETA остаётся внутренним');
    await pool.query("UPDATE route_stops SET status = 'delivered', delivered_at = NOW() WHERE id = $1", [stops[1].id]);
    clock.t = new Date('2026-11-15T00:50:00Z');
    await svc.refreshEtas({ routeId: out.route.id, expectedCourierId: courier.id, notifyNew: false });
    assert.equal(sent.filter(m => m.bot === 'client').length, 0, 'сдвиг расчётного времени не отправляется клиентам');
    assert.ok(fetchCalls > 0);
    assert.equal((await db.completeDeliveryStop(stops[2].id, { expectedCourierId: courier.id, expectedRouteId: out.route.id })).status, 'completed', 'курьер может завершить доставку после старта маршрута');

    // Параллельное назначение одного заказа не создаёт два активных маршрута.
    const concurrentOrder = await mk('7', 'адрес A');
    for (const status of ['CONFIRMED', 'ASSEMBLING', 'READY_FOR_SHIPMENT']) await db.updateOrderStatus(concurrentOrder.id, status);
    const attempts = await Promise.allSettled([
        svc.buildRoute({ orderIds: [concurrentOrder.id], courier }),
        svc.buildRoute({ orderIds: [concurrentOrder.id], courier })
    ]);
    assert.equal(attempts.filter(x => x.status === 'fulfilled').length, 1);
    assert.equal(attempts.filter(x => x.status === 'rejected').length, 1);
    assert.equal(attempts.find(x => x.status === 'rejected').reason.code, 'CONFLICT');
    const activeCount = await pool.query(
        `SELECT COUNT(*)::int AS n FROM route_stops WHERE order_id = $1 AND status IN ('pending','accepted','in_progress')`,
        [String(concurrentOrder.id)]);
    assert.equal(activeCount.rows[0].n, 1);

    // Отменённая остановка исключается из ожидания общего старта.
    const cancelA = await mk('8', 'адрес A'), cancelB = await mk('9', 'адрес B');
    for (const o of [cancelA, cancelB]) {
        await db.updateOrderStatus(o.id, 'CONFIRMED');
        await db.updateOrderStatus(o.id, 'ASSEMBLING');
        await db.updateOrderStatus(o.id, 'READY_FOR_SHIPMENT');
    }
    const cancelRoute = await svc.buildRoute({ orderIds: [cancelA.id, cancelB.id], courier });
    const cancelStops = (await db.getRouteById(cancelRoute.route.id)).stops;
    await db.updateOrderStatus(cancelB.id, 'CANCELLED');
    assert.equal((await db.getRouteById(cancelRoute.route.id)).stops.find(s => s.order_number === cancelB.order_number).status, 'cancelled');
    const remaining = cancelStops.find(s => s.order_number === cancelA.order_number);
    assert.deepEqual(await db.startRouteIfAllAccepted(cancelRoute.route.id, { expectedCourierId: courier.id }), { status: 'not_ready', waiting: 1 });
    assert.equal((await db.acceptRouteStop(cancelRoute.route.id, remaining.id, { expectedCourierId: courier.id })).status, 'accepted');
    assert.equal((await db.startRouteIfAllAccepted(cancelRoute.route.id, { expectedCourierId: courier.id })).status, 'started');
    assert.equal((await db.getRouteById(cancelRoute.route.id)).stops.find(s => s.order_number === cancelB.order_number).status, 'cancelled');

    // Ошибка записи уведомления должна откатить создание маршрута и всех его остановок.
    const rollbackOrder = await mk('10', 'адрес B');
    for (const status of ['CONFIRMED', 'ASSEMBLING', 'READY_FOR_SHIPMENT']) await db.updateOrderStatus(rollbackOrder.id, status);
    const routesBefore = Number((await pool.query('SELECT COUNT(*)::int AS n FROM delivery_routes')).rows[0].n);
    const failingQueue = { notify: async (_bot, _chat, _text, options = {}) => {
        if (options.throwOnError) throw new Error('test outbox enqueue failure');
        return null;
    } };
    const failingSvc = createRouteService({ db, geocoder, queue: failingQueue, planner, env: { SERVICE_MINUTES: '5' }, now: () => clock.t });
    await assert.rejects(failingSvc.buildRoute({ orderIds: [rollbackOrder.id], courier }), /test outbox enqueue failure/);
    assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS n FROM delivery_routes')).rows[0].n), routesBefore,
        'маршрут откатился вместе с ошибкой outbox');
    assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS n FROM route_stops WHERE order_id = $1', [String(rollbackOrder.id)])).rows[0].n), 0,
        'остановки не остались без уведомлений');
});
