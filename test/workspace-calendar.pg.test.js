'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const DB = require('./test-db').testDatabaseUrl();

test('рабочий календарь: задачи видны назначенному сотруднику, личные данные и права изолированы', {
    skip: DB ? false : 'нет TEST_DATABASE_URL'
}, async t => {
    const tag = Date.now().toString();
    const prefix = 'workspace.calendar.' + tag.slice(-7);
    const password = 'Workspace-Calendar-2026!';
    Object.assign(process.env, {
        DATABASE_URL: DB,
        WEBHOOK_SECRET: 'w'.repeat(32),
        ADMIN_API_KEY: 'workspace-calendar-test-key-012345'
    });

    const express = require('express');
    const { pool, initDB } = require('../bot/db');
    const { createAdminAuth } = require('../bot/admin-auth');
    const { registerWorkspaceCalendarRoutes } = require('../bot/workspace-calendar');
    const db = require('../bot/db-adapter');
    await initDB();

    const auth = createAdminAuth({ pool, getKey: () => process.env.ADMIN_API_KEY, failDelayMs: 0 });
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    auth.registerRoutes(app);
    registerWorkspaceCalendarRoutes(app, { pool, verifyAdmin: auth.verifyAdmin });
    const server = await new Promise(resolve => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    const H = { 'content-type': 'application/json', 'x-forwarded-proto': 'https' };
    const Hsame = { ...H, origin: base.replace(/^http:/, 'https:') };
    const cookieOf = response => {
        const value = response.headers.getSetCookie().find(item => item.startsWith('__Host-admin_session='));
        assert.ok(value, 'session cookie must be issued');
        return value.split(';')[0];
    };
    const request = (path, cookie, options = {}) => fetch(base + path, {
        ...options, headers: { ...H, ...(options.method && options.method !== 'GET' ? Hsame : {}), cookie, ...(options.headers || {}) }
    });

    let users = [];
    let orderId = null;
    let itemIds = [];
    t.after(async () => {
        server.close();
        if (itemIds.length) await pool.query('DELETE FROM workspace_items WHERE id = ANY($1::bigint[])', [itemIds]);
        if (orderId) {
            await pool.query("DELETE FROM notification_outbox WHERE dedup_key LIKE $1", ['client-order-scheduled:' + orderId + ':%']);
            await pool.query('DELETE FROM orders WHERE id = $1', [orderId]);
        }
        if (users.length) {
            await pool.query('DELETE FROM admin_sessions WHERE staff_user_id = ANY($1::bigint[])', [users]);
            await pool.query('DELETE FROM admin_users WHERE id = ANY($1::bigint[])', [users]);
        }
        await pool.end();
    });

    const adminLogin = await fetch(base + '/api/admin/login', {
        method: 'POST', headers: { ...H, 'x-forwarded-for': '10.51.0.1' },
        body: JSON.stringify({ key: process.env.ADMIN_API_KEY })
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = cookieOf(adminLogin);

    async function createEmployee(role, index) {
        const login = prefix + '.' + role;
        const response = await request('/api/admin/staff', adminCookie, {
            method: 'POST', body: JSON.stringify({ login, displayName: 'Workspace ' + role, password, role })
        });
        assert.equal(response.status, 201);
        const created = await response.json();
        users.push(created.id);
        const signedIn = await fetch(base + '/api/admin/login', {
            method: 'POST', headers: { ...H, 'x-forwarded-for': '10.51.0.' + (index + 2) },
            body: JSON.stringify({ login, password })
        });
        assert.equal(signedIn.status, 200);
        return { id: created.id, cookie: cookieOf(signedIn) };
    }
    const manager = await createEmployee('manager', 0);
    const operator = await createEmployee('operator', 1);
    const warehouse = await createEmployee('warehouse', 2);

    const month = (await pool.query("SELECT TO_CHAR(NOW() AT TIME ZONE 'Europe/Moscow', 'YYYY-MM') AS month")).rows[0].month;
    // Keep fixtures inside the selected calendar month; now+2h can cross month-end in CI.
    const dueAt = new Date(`${month}-15T12:00:00+03:00`).toISOString();
    async function createItem(cookie, payload) {
        const response = await request('/api/admin/workspace/items', cookie, {
            method: 'POST', body: JSON.stringify(payload)
        });
        assert.equal(response.status, 201, JSON.stringify(await response.clone().json().catch(() => ({}))));
        const item = await response.json();
        itemIds.push(item.id);
        return item;
    }
    const operatorTask = await createItem(manager.cookie, {
        kind: 'task', title: 'Подготовить отгрузку', dueAt,
        assignedTo: operator.id, companyVisible: false, priority: 'high',
        // Клиентское поле created_by не должно подменять фактического автора.
        created_by: warehouse.id
    });
    const creatorRow = await pool.query('SELECT created_by FROM workspace_items WHERE id = $1', [operatorTask.id]);
    assert.equal(Number(creatorRow.rows[0].created_by), Number(manager.id),
        'workspace item creator must come from the authenticated manager session, not request payload');
    const warehouseTask = await createItem(adminCookie, {
        kind: 'task', title: 'Проверить остатки', dueAt,
        assignedTo: warehouse.id, companyVisible: false
    });
    const meeting = await createItem(manager.cookie, {
        kind: 'meeting', title: 'Общее совещание', startsAt: dueAt,
        companyVisible: true, amount: 9500
    });

    const createdOrder = await db.createOrder({
        order_number: 'WORKSPACE-' + tag,
        user_id: 991000000 + Number(tag.slice(-6)),
        user_name: 'Workspace test customer',
        phone: '+79990002233',
        address: 'Санкт-Петербург, тестовый адрес',
        zone: 'spb', city: 'Санкт-Петербург', street: 'Тестовая', house: '2',
        comment: '', items: [], subtotal: 1200, total: 1200,
        idempotency_key: 'workspace-' + tag, status: 'NEW'
    });
    orderId = createdOrder.id;

    const createdAtBeforeSchedule = (await pool.query('SELECT created_at FROM orders WHERE id = $1', [orderId])).rows[0].created_at;
    const futureDate = (await pool.query(
        "SELECT TO_CHAR((NOW() AT TIME ZONE 'Europe/Moscow')::date + 2, 'YYYY-MM-DD') AS day"
    )).rows[0].day;
    const scheduleResponse = await request('/api/admin/workspace/orders/' + orderId + '/schedule', operator.cookie, {
        method: 'PATCH', body: JSON.stringify({ deliveryDate: futureDate })
    });
    assert.equal(scheduleResponse.status, 200, JSON.stringify(await scheduleResponse.clone().json().catch(() => ({}))));
    const scheduleResult = await scheduleResponse.json();
    assert.equal(scheduleResult.scheduledDate, futureDate);
    assert.equal(scheduleResult.notificationQueued, true, 'first schedule must queue one customer confirmation');
    await pool.query("UPDATE orders SET payment = 'online', payment_status = 'PAID' WHERE id = $1", [orderId]);
    const rescheduleDate = (await pool.query(
        "SELECT TO_CHAR((NOW() AT TIME ZONE 'Europe/Moscow')::date + 3, 'YYYY-MM-DD') AS day"
    )).rows[0].day;
    const managerReschedule = await request('/api/admin/workspace/orders/' + orderId + '/schedule', manager.cookie, {
        method: 'PATCH', body: JSON.stringify({ deliveryDate: rescheduleDate })
    });
    assert.equal(managerReschedule.status, 200);
    assert.equal((await managerReschedule.json()).scheduledDate, rescheduleDate, 'manager can move the delivery date');
    const storedSchedule = await pool.query('SELECT scheduled_delivery_date::text AS day, created_at FROM orders WHERE id = $1', [orderId]);
    assert.equal(storedSchedule.rows[0].day, rescheduleDate, 'rescheduled date must be stored as a date');
    assert.equal(new Date(storedSchedule.rows[0].created_at).getTime(), new Date(createdAtBeforeSchedule).getTime(), 'scheduling must preserve the original creation timestamp');
    const movedNotice = await pool.query(
        'SELECT payload FROM notification_outbox WHERE dedup_key = $1',
        ['client-order-scheduled:' + orderId + ':' + futureDate + ':' + rescheduleDate]
    );
    assert.equal(movedNotice.rowCount, 1, 'changing the date must queue a new customer confirmation');
    assert.match(movedNotice.rows[0].payload.text, /Оплата: заказ оплачен/);
    assert.ok(movedNotice.rows[0].payload.text.includes(rescheduleDate.split('-').reverse().join('.')));
    const notice = await pool.query(
        "SELECT payload FROM notification_outbox WHERE dedup_key = $1",
        ['client-order-scheduled:' + orderId + ':none:' + futureDate]
    );
    assert.equal(notice.rowCount, 1, 'customer notice must be queued in the same transaction');
    assert.match(notice.rows[0].payload.text, /Дата доставки:/);
    assert.match(notice.rows[0].payload.text, /Оплата: при получении/);
    const duplicateSchedule = await request('/api/admin/workspace/orders/' + orderId + '/schedule', manager.cookie, {
        method: 'PATCH', body: JSON.stringify({ deliveryDate: rescheduleDate })
    });
    assert.equal(duplicateSchedule.status, 200);
    assert.equal((await duplicateSchedule.json()).unchanged, true, 'saving the same date must not send a duplicate notice');
    const forbiddenSchedule = await request('/api/admin/workspace/orders/' + orderId + '/schedule', warehouse.cookie, {
        method: 'PATCH', body: JSON.stringify({ deliveryDate: rescheduleDate })
    });
    assert.equal(forbiddenSchedule.status, 403, 'warehouse role cannot schedule customer deliveries');

    const path = '/api/admin/workspace/calendar?month=' + month;
    const operatorCalendar = await request(path, operator.cookie);
    assert.equal(operatorCalendar.status, 200);
    assert.equal(operatorCalendar.headers.get('cache-control'), 'no-store');
    const operatorData = await operatorCalendar.json();
    const scheduledCalendar = await request('/api/admin/workspace/calendar?month=' + rescheduleDate.slice(0, 7), operator.cookie);
    assert.equal(scheduledCalendar.status, 200);
    const scheduledData = await scheduledCalendar.json();
    assert.ok(scheduledData.scheduledOrders.some(order => Number(order.id) === Number(orderId)), 'scheduled order must appear on its calendar day');
    assert.ok(operatorData.items.some(item => item.id === operatorTask.id));
    const visibleMeeting = operatorData.items.find(item => item.id === meeting.id);
    assert.ok(visibleMeeting);
    assert.equal(visibleMeeting.amount, null, 'operator must not receive contract or logistics amounts');
    assert.equal(operatorData.items.some(item => item.id === warehouseTask.id), false,
        'employee must not see another employee private task');
    const orderDay = operatorData.days.find(day => day.orders > 0);
    assert.ok(orderDay);
    assert.equal(typeof orderDay.stockMovements, 'number', 'daily stock indicators must be present');
    assert.equal(orderDay.revenue, null, 'operator must not receive sales totals');

    const managerData = await (await request(path, manager.cookie)).json();
    assert.ok(managerData.items.some(item => item.id === operatorTask.id));
    assert.ok(managerData.items.some(item => item.id === warehouseTask.id));
    assert.equal(Number(managerData.items.find(item => item.id === meeting.id).amount), 9500,
        'manager with sales.view can see company event amount');

    const selfUpdate = await request('/api/admin/workspace/items/' + operatorTask.id, operator.cookie, {
        method: 'PATCH', body: JSON.stringify({ status: 'in_progress' })
    });
    assert.equal(selfUpdate.status, 200);
    const otherTaskUpdate = await request('/api/admin/workspace/items/' + warehouseTask.id, operator.cookie, {
        method: 'PATCH', body: JSON.stringify({ status: 'done' })
    });
    assert.equal(otherTaskUpdate.status, 404, 'employee cannot update another employee task');

    // Self-service is strictly status-only: extra fields must not be partially applied.
    const forbiddenExtraFieldUpdate = await request('/api/admin/workspace/items/' + operatorTask.id, operator.cookie, {
        method: 'PATCH', body: JSON.stringify({ status: 'done', assignedTo: warehouse.id })
    });
    assert.equal(forbiddenExtraFieldUpdate.status, 403, 'employee cannot reassign a task while changing its status');
    const protectedTask = await pool.query(
        'SELECT status, assigned_to FROM workspace_items WHERE id = $1', [operatorTask.id]);
    assert.equal(protectedTask.rows[0].status, 'in_progress');
    assert.equal(Number(protectedTask.rows[0].assigned_to), Number(operator.id),
        'rejected self-update must not change task assignment');

    // A user cannot use the self-update route to mutate a company-wide meeting.
    const nonTaskUpdate = await request('/api/admin/workspace/items/' + meeting.id, operator.cookie, {
        method: 'PATCH', body: JSON.stringify({ status: 'done' })
    });
    assert.equal(nonTaskUpdate.status, 404, 'self-update only targets the authenticated employee task');

    // Deletion/cancellation is a manager capability, even for the employee's own task.
    const forbiddenDelete = await request('/api/admin/workspace/items/' + operatorTask.id, operator.cookie, {
        method: 'DELETE'
    });
    assert.equal(forbiddenDelete.status, 403, 'employee cannot cancel a workspace item');
    const afterForbiddenDelete = await pool.query('SELECT status FROM workspace_items WHERE id = $1', [operatorTask.id]);
    assert.equal(afterForbiddenDelete.rows[0].status, 'in_progress',
        'forbidden cancellation must leave the task unchanged');

    const forbiddenCreate = await request('/api/admin/workspace/items', operator.cookie, {
        method: 'POST', body: JSON.stringify({
            kind: 'task', title: 'Чужое поручение', dueAt,
            assignedTo: warehouse.id
        })
    });
    assert.equal(forbiddenCreate.status, 403, 'employee cannot assign tasks');
    const staffList = await request('/api/admin/workspace/staff', manager.cookie);
    assert.equal(staffList.status, 200, 'manager can select employees for task assignment');
    for (const [role, employee] of [['operator', operator], ['warehouse', warehouse]]) {
        const deniedStaffList = await request('/api/admin/workspace/staff', employee.cookie);
        assert.equal(deniedStaffList.status, 403, role + ' cannot enumerate staff through workspace staff endpoint');
    }

    const warehouseCalendar = await request(path, warehouse.cookie);
    assert.equal(warehouseCalendar.status, 200, 'warehouse has workspace.view and can open the calendar');
    const warehouseData = await warehouseCalendar.json();
    assert.ok(warehouseData.items.some(item => item.id === warehouseTask.id),
        'warehouse can see its own assigned task');
    assert.equal(warehouseData.items.some(item => item.id === operatorTask.id), false,
        'warehouse cannot see another employee private task');
    const warehouseMeeting = warehouseData.items.find(item => item.id === meeting.id);
    assert.ok(warehouseMeeting, 'warehouse can see company-visible calendar events');
    assert.equal(warehouseMeeting.amount, null, 'warehouse does not receive financial amounts');
    const warehouseOrderDay = warehouseData.days.find(day => day.orders > 0);
    if (warehouseOrderDay) assert.equal(warehouseOrderDay.revenue, null, 'warehouse does not receive sales totals');
});
