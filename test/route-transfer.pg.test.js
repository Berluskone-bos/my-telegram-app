'use strict';
// PostgreSQL integration: аварийная передача активного маршрута без возврата заказов на склад.
const test = require('node:test');
const assert = require('node:assert/strict');
const DB = require('./test-db').testDatabaseUrl();
const skip = DB ? false : 'нет TEST_DATABASE_URL';

test('аварийная передача: история первого курьера сохраняется, незавершённые заказы переходят второму ровно один раз', { skip }, async (t) => {
    Object.assign(process.env, {
        DATABASE_URL: DB, WEBHOOK_SECRET: 's'.repeat(32), BOT_TOKEN: '1:x',
        WEB_APP_URL: 'https://x.y', WEBHOOK_URL: 'https://x.y',
        ADMIN_CHAT_ID: '1', OUTBOX_DISABLED: '1'
    });
    const { pool, initDB } = require('../bot/db');
    const db = require('../bot/db-adapter');
    const { createRouteService } = require('../bot/route-service');
    await initDB();

    const tag = String(Date.now());
    const prefix = 'AP-xfer' + tag.slice(-7);
    const courierA = await db.createCourier({ name: 'Курьер передачи А', phone: '1', telegram_id: 990001, telegram_user: 'xfera', vehicle_type: 'авто' });
    const courierB = await db.createCourier({ name: 'Курьер передачи Б', phone: '2', telegram_id: 990002, telegram_user: 'xferb', vehicle_type: 'авто' });
    const courierC = await db.createCourier({ name: 'Курьер передачи В', phone: '3', telegram_id: 990003, telegram_user: 'xferc', vehicle_type: 'авто' });
    const createdOrders = [];
    let routeIds = [];
    t.after(async () => {
        if (routeIds.length) {
            await pool.query('DELETE FROM route_transfer_events WHERE source_route_id = ANY($1::int[]) OR target_route_id = ANY($1::int[])', [routeIds]);
            await pool.query('UPDATE route_stops SET transferred_to_stop_id = NULL WHERE route_id = ANY($1::int[])', [routeIds]);
            await pool.query('UPDATE delivery_routes SET transferred_to_route_id = NULL, transferred_from_route_id = NULL WHERE id = ANY($1::int[])', [routeIds]);
            await pool.query('DELETE FROM route_stops WHERE route_id = ANY($1::int[])', [routeIds]);
            await pool.query('DELETE FROM delivery_routes WHERE id = ANY($1::int[])', [routeIds]);
        }
        if (createdOrders.length) await pool.query('DELETE FROM orders WHERE id = ANY($1::int[])', [createdOrders]);
        await pool.query('DELETE FROM couriers WHERE id = ANY($1::int[])', [[courierA.id, courierB.id, courierC.id]]);
        await pool.end();
    });

    const makeOrder = async (suffix) => {
        const order = await db.createOrder({
            order_number: prefix + suffix, user_id: 990100 + Number(suffix), user_name: 'Клиент ' + suffix,
            phone: '+70000000000', address: 'Тестовый адрес ' + suffix, zone: 'spb',
            city: 'Санкт-Петербург', street: 'Тестовая', house: String(suffix),
            items: [], subtotal: 100, total: 100, payment: 'cash',
            idempotency_key: 'xfer-' + tag + '-' + suffix
        });
        createdOrders.push(order.id);
        await db.updateOrderStatus(order.id, 'CONFIRMED');
        await db.updateOrderStatus(order.id, 'ASSEMBLING');
        await db.updateOrderStatus(order.id, 'READY_FOR_SHIPMENT');
        return order;
    };
    const orders = [await makeOrder('1'), await makeOrder('2'), await makeOrder('3')];
    const queueMessages = [];
    const queue = {
        notify: async (bot, chat, text, options = {}) => {
            queueMessages.push({ bot, chat: String(chat), text, options });
            return true;
        },
        supersede: async (key) => { queueMessages.push({ type: 'supersede', key }); return true; },
        deleteMessageByStop: async (stopId, options) => { queueMessages.push({ type: 'delete-stop', stopId, options }); return true; },
        deleteMessageByOutbox: async (originalKey, options) => { queueMessages.push({ type: 'delete-outbox', originalKey, options }); return true; },
        deactivateWidget: async (kind, ref) => { queueMessages.push({ type: 'deactivate-widget', kind, ref }); return true; }
    };
    const planner = { planRoute: async ({ stops }) => ({ ordered: [...stops].reverse(), unplaced: [], source: 'estimate', totalMin: 0 }) };
    const svc = createRouteService({ db, queue, planner, env: { SERVICE_MINUTES: '5' }, now: () => new Date('2026-11-23T10:00:00Z') });

    const initial = await svc.buildRoute({ orderIds: orders.map(o => o.id), courier: courierA });
    routeIds.push(initial.route.id);
    await pool.query('UPDATE route_stops SET lat = 59.93 + stop_number * 0.01, lon = 30.33 + stop_number * 0.01 WHERE route_id = $1', [initial.route.id]);
    const originalStops = (await db.getRouteById(initial.route.id)).stops;
    for (const stop of originalStops) {
        assert.equal((await db.acceptRouteStop(initial.route.id, stop.id, { expectedCourierId: courierA.id })).status, 'accepted');
    }
    assert.equal((await db.startRouteIfAllAccepted(initial.route.id, { expectedCourierId: courierA.id })).status, 'started');
    const delivered = originalStops[0];
    assert.equal((await db.completeDeliveryStop(delivered.id, { expectedCourierId: courierA.id, expectedRouteId: initial.route.id })).status, 'completed');

    const firstReport = await db.recordRouteTransferRequest(initial.route.id, courierA.id, 'breakdown', 'Площадка у Тестовой улицы, 1');
    assert.equal(firstReport.status, 'requested');
    assert.equal((await db.recordRouteTransferRequest(initial.route.id, courierA.id, 'breakdown', 'Площадка у Тестовой улицы, 1')).status, 'already_requested',
        'повтор того же location update не создаёт вторую заявку');
    assert.equal((await db.recordRouteTransferRequest(initial.route.id, courierA.id, 'breakdown', 'Другое место')).status, 'request_exists',
        'параллельный другой ответ не перезаписывает уже сохранённое место передачи');
    const transferArgs = {
        sourceRouteId: initial.route.id, sourceCourierId: courierA.id, targetCourier: courierB,
        reason: 'breakdown', handoffLocation: (await db.getRouteById(initial.route.id)).transfer_handoff_location,
        notifyAdmin: async () => true
    };
    // Негативные проверки границ доверия: подмена владельца, получателя и состава остановок
    // не должна создавать новый маршрут или менять исходные остановки.
    // Снимок делаем после легитимных переходов accept/start/deliver, чтобы
    // сравнивать состояние до и после именно отклонённых запросов.
    const expectedStatusesBeforeRejectedAttempts =
        (await db.getRouteById(initial.route.id)).stops.map(s => s.status);
    await assert.rejects(
        svc.transferRemainingRoute({ ...transferArgs, sourceCourierId: courierB.id }),
        error => error && error.code === 'NOT_FOUND',
        'чужой исходный courier ID не позволяет инициировать передачу'
    );
    const rejectedTransferBase = {
        sourceRouteId: initial.route.id,
        expectedSourceCourierId: courierA.id,
        routeNumber: 'TR-NEGATIVE1',
        routeDate: '2026-11-23',
        reason: 'breakdown',
        handoffLocation: 'Тестовое место передачи'
    };
    assert.equal((await db.transferRemainingRoute({
        ...rejectedTransferBase,
        targetCourierId: courierA.id
    })).status, 'invalid', 'исходный курьер не может быть одновременно получателем');
    assert.equal((await db.transferRemainingRoute({
        ...rejectedTransferBase,
        targetCourierId: 999999999
    })).status, 'target_courier_inactive', 'несуществующий получатель отклоняется');
    assert.equal((await db.transferRemainingRoute({
        ...rejectedTransferBase,
        targetCourierId: courierB.id,
        orderedStopIds: [originalStops[0].id, originalStops[0].id]
    })).status, 'invalid_stop_order', 'дублированный/подменённый список остановок отклоняется');
    assert.equal((await db.transferRemainingRoute({
        ...rejectedTransferBase,
        targetCourierId: courierB.id,
        orderedStopIds: [originalStops[0].id]
    })).status, 'invalid_stop_order', 'неполный список остановок отклоняется');
    const unchangedBeforeTransfer = await db.getRouteById(initial.route.id);
    assert.equal(unchangedBeforeTransfer.status, 'in_progress', 'отклонённые попытки не закрывают исходный маршрут');
    assert.deepEqual(
        unchangedBeforeTransfer.stops.map(s => s.status),
        expectedStatusesBeforeRejectedAttempts,
        'отклонённые попытки не меняют статусы остановок'
    );
    assert.equal((await pool.query(
        'SELECT COUNT(*)::int AS n FROM delivery_routes WHERE transferred_from_route_id = $1',
        [initial.route.id]
    )).rows[0].n, 0, 'отклонённые попытки не создают маршрут-получатель');

    const results = await Promise.allSettled([
        svc.transferRemainingRoute(transferArgs),
        svc.transferRemainingRoute(transferArgs)
    ]);
    const successes = results.filter(x => x.status === 'fulfilled');
    const failures = results.filter(x => x.status === 'rejected');
    assert.equal(successes.length, 1, 'параллельная повторная передача должна пройти ровно один раз');
    assert.equal(failures.length, 1, 'повторная передача должна быть отклонена');

    const transferred = successes[0].value;
    routeIds.push(transferred.route.id);
    const oldRoute = await db.getRouteById(initial.route.id);
    const newRoute = await db.getRouteById(transferred.route.id);
    assert.equal(oldRoute.status, 'transferred');
    assert.equal(Number(oldRoute.transferred_to_route_id), Number(newRoute.id));
    assert.equal(oldRoute.stops.find(s => Number(s.id) === Number(delivered.id)).status, 'delivered',
        'уже доставленная остановка остаётся в истории первого курьера');
    const oldRemaining = oldRoute.stops.filter(s => s.status === 'transferred');
    assert.equal(oldRemaining.length, 2);
    assert.equal((await db.completeDeliveryStop(oldRemaining[0].id, {
        expectedCourierId: courierA.id, expectedRouteId: initial.route.id
    })).status, 'forbidden',
        'бывший курьер не может завершить уже переданную остановку через старый callback');
    assert.equal(await db.updateStopPhoto(initial.route.id, oldRemaining[0].id, 'stale-courier-photo', courierA.id), false,
        'бывший курьер не может прикрепить фото к переданной остановке');
    assert.equal((await pool.query('SELECT photo_file_id FROM route_stops WHERE id = $1', [oldRemaining[0].id])).rows[0].photo_file_id, null,
        'отклонённое фото не меняет переданную остановку');
    assert.ok(oldRemaining.every(s => s.transferred_to_stop_id), 'сохраняется связь старых и новых остановок');

    // Бывший курьер больше не получает персональные данные остановок, переданных новому курьеру.
    const formerCourierView = await db.getRouteByIdForCourier(initial.route.id, courierA.id);
    assert.ok(formerCourierView, 'история маршрута остаётся доступной бывшему курьеру');
    assert.deepEqual(formerCourierView.stops.map(s => Number(s.id)), [Number(delivered.id)],
        'из courier-scoped route view исключены все transferred stops');
    const formerCourierDateRoutes = await db.getRoutesByDateAndCourier(oldRoute.route_date, courierA.id);
    const formerCourierDateRoute = formerCourierDateRoutes.find(r => Number(r.id) === Number(initial.route.id));
    assert.deepEqual((formerCourierDateRoute?.stops || []).map(s => Number(s.id)), [Number(delivered.id)],
        'дневной список курьера тоже не содержит transferred stops');
    const { loadSheet } = require('../bot/route-sheet');
    const formerCourierSheet = await loadSheet(pool, initial.route.id, { expectedCourierId: courierA.id });
    assert.deepEqual(formerCourierSheet.stops.map(s => s.order_number), [delivered.order_number],
        'маршрутный лист бывшего курьера не содержит переданные заказы');
    assert.ok(queueMessages.some(m => m.type === 'delete-stop' && oldRemaining.some(s => Number(s.id) === Number(m.stopId))),
        'для каждого переданного заказа ставится удаление старого сообщения');
    assert.ok(queueMessages.some(m => m.type === 'delete-outbox' && m.originalKey === `route-sheet:${initial.route.id}`),
        'старый маршрутный лист ставится на удаление');
    assert.ok(queueMessages.some(m => m.type === 'deactivate-widget' && m.kind === 'route' && Number(m.ref) === Number(initial.route.id)),
        'старый виджет маршрута деактивируется');
    assert.equal(newRoute.status, 'assigned');
    assert.equal(newRoute.handoff_required, true, 'новый переданный маршрут требует сверки');
    assert.equal(Number(newRoute.courier_id), Number(courierB.id));
    assert.equal(newRoute.stops.length, 2);
    assert.deepEqual(newRoute.stops.map(s => s.order_number), transferred.sequence,
        'порядок в новом маршрутном листе совпадает с результатом оптимизации');
    assert.ok(newRoute.stops.every(s => s.status === 'pending'));
    assert.equal(queueMessages.filter(m => m.bot === 'courier' && m.chat === String(courierB.telegram_id)).length, 4,
        'второму курьеру отправлены место получения, маршрутный лист и две карточки заказов');
    assert.ok(queueMessages.some(m => m.chat === String(courierB.telegram_id) && m.text.includes('Площадка у Тестовой улицы, 1')),
        'маршрутный лист содержит точное место получения отправлений');
    const routeSheetMessage = queueMessages.find(m => m.chat === String(courierB.telegram_id) && m.text.includes('Переданный маршрут'));
    assert.ok(routeSheetMessage, 'второй курьер получил маршрутный лист');
    const routeSheetButtons = (routeSheetMessage.options.buttons || []).flat();
    assert.ok(routeSheetButtons.some(b => b.text === 'Google Maps' && decodeURIComponent(b.url).includes('origin=Площадка у Тестовой улицы, 1')),
        'Google Maps строит маршрут от места получения');
    assert.ok(routeSheetButtons.some(b => b.callback_data === `handoffconfirm_${newRoute.id}`),
        'в маршрутном листе есть кнопка подтверждения комплекта');
    assert.ok(queueMessages.some(m => m.chat === String(courierB.telegram_id) &&
        (m.options.buttons || []).flat().some(b => b.callback_data === `handoffitem_${newRoute.id}_${newRoute.stops[0].id}`)),
        'на карточке отправления есть отдельная отметка получения');
    assert.equal((await db.acceptRouteStop(newRoute.id, newRoute.stops[0].id, { expectedCourierId: courierB.id })).status, 'handoff_required',
        'нельзя принять заказ до сверки всех отправлений');
    assert.equal((await db.startRouteIfAllAccepted(newRoute.id, { expectedCourierId: courierB.id })).status, 'handoff_required',
        'нельзя начать маршрут до сверки всех отправлений');
    assert.equal((await db.markRouteHandoffStopReceived(newRoute.id, newRoute.stops[0].id, { expectedCourierId: courierA.id })).status, 'not_assigned',
        'первый курьер не может отметить получение в маршруте второго');
    const firstReceived = await db.markRouteHandoffStopReceived(newRoute.id, newRoute.stops[0].id, { expectedCourierId: courierB.id });
    assert.equal(firstReceived.status, 'received');
    assert.equal(firstReceived.received, 1);
    const duplicateReceived = await db.markRouteHandoffStopReceived(newRoute.id, newRoute.stops[0].id, { expectedCourierId: courierB.id });
    assert.equal(duplicateReceived.status, 'already', 'повторное нажатие не увеличивает число полученных отправлений');
    assert.equal(duplicateReceived.received, 1);
    assert.equal((await db.confirmRouteHandoff(newRoute.id, { expectedCourierId: courierB.id })).status, 'incomplete',
        'подтверждение всей передачи блокируется, пока не сверены все отправления');
    for (const stop of newRoute.stops.slice(1)) {
        assert.equal((await db.markRouteHandoffStopReceived(newRoute.id, stop.id, { expectedCourierId: courierB.id })).status, 'received');
    }
    assert.equal((await db.confirmRouteHandoff(newRoute.id, { expectedCourierId: courierB.id })).status, 'confirmed');
    assert.equal((await db.confirmRouteHandoff(newRoute.id, { expectedCourierId: courierB.id })).status, 'already',
        'повторное подтверждение идемпотентно');
    const statuses = await pool.query('SELECT status FROM orders WHERE id = ANY($1::int[]) ORDER BY id', [orders.map(o => o.id)]);
    assert.equal(statuses.rows.filter(x => x.status === 'COMPLETED').length, 1);
    assert.equal(statuses.rows.filter(x => x.status === 'SHIPPING').length, 2,
        'переданные заказы не возвращаются в READY_FOR_SHIPMENT');

    // Если второй курьер тоже не может продолжить, те же заказы можно передать третьему.
    const secondReport = await db.recordRouteTransferRequest(newRoute.id, courierB.id, 'fuel', 'АЗС на перекрёстке');
    assert.equal(secondReport.status, 'requested');
    const secondTransfer = await svc.transferRemainingRoute({
        sourceRouteId: newRoute.id, sourceCourierId: courierB.id, targetCourier: courierC, reason: 'fuel',
        handoffLocation: (await db.getRouteById(newRoute.id)).transfer_handoff_location
    });
    routeIds.push(secondTransfer.route.id);
    const middleRoute = await db.getRouteById(newRoute.id);
    const finalRoute = await db.getRouteById(secondTransfer.route.id);
    assert.equal(middleRoute.status, 'transferred');
    const formerSecondCourierView = await db.getRouteByIdForCourier(newRoute.id, courierB.id);
    assert.deepEqual(formerSecondCourierView.stops, [], 'после повторной передачи второй курьер теряет доступ к остановкам');
    const formerSecondCourierSheet = await loadSheet(pool, newRoute.id, { expectedCourierId: courierB.id });
    assert.deepEqual(formerSecondCourierSheet.stops, [], 'повторно переданный маршрутный лист больше не раскрывает адреса');
    assert.equal(Number(finalRoute.transferred_from_route_id), Number(middleRoute.id));
    assert.equal(Number(finalRoute.courier_id), Number(courierC.id));
    assert.equal(finalRoute.stops.length, 2);
    assert.ok(finalRoute.stops.every(s => s.status === 'pending'));
    assert.equal(queueMessages.filter(m => m.bot === 'courier' && m.chat === String(courierC.telegram_id)).length, 4,
        'третьему курьеру также отправлены место получения, маршрутный лист и карточки заказов');
    assert.ok(queueMessages.some(m => m.chat === String(courierC.telegram_id) && m.text.includes('АЗС на перекрёстке')),
        'место повторной передачи также попадает в новый маршрутный лист');
    assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM route_transfer_events WHERE source_route_id = ANY($1::int[]) AND length(btrim(handoff_location)) > 0", [routeIds])).rows[0].n >= 2, true,
        'каждая передача записана в журнал');

    for (const stop of finalRoute.stops) {
        assert.equal((await db.markRouteHandoffStopReceived(finalRoute.id, stop.id, { expectedCourierId: courierC.id })).status, 'received');
    }
    assert.equal((await db.confirmRouteHandoff(finalRoute.id, { expectedCourierId: courierC.id })).status, 'confirmed',
        'повторно назначенный третий курьер тоже подтверждает получение');
    for (const stop of finalRoute.stops) {
        assert.equal((await db.acceptRouteStop(finalRoute.id, stop.id, { expectedCourierId: courierC.id })).status, 'accepted');
    }
    assert.equal((await db.startRouteIfAllAccepted(finalRoute.id, { expectedCourierId: courierC.id })).status, 'started',
        'новый курьер может принять и начать повторно переданный маршрут');
    assert.equal(await db.setStopStage(oldRemaining[0].id, 'enroute', {
        expectedCourierId: courierA.id, expectedRouteId: initial.route.id
    }), null, 'первый курьер не может продолжить работу с переданной остановкой');
    const middleTransferred = middleRoute.stops.find(s => s.status === 'transferred');
    assert.ok(middleTransferred);
    assert.equal(await db.setStopStage(middleTransferred.id, 'enroute', {
        expectedCourierId: courierB.id, expectedRouteId: middleRoute.id
    }), null, 'второй курьер также теряет доступ после повторной передачи');
});
