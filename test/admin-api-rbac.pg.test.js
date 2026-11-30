'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const DB = require('./test-db').testDatabaseUrl();

test('admin API: HTTP permission matrix for admin, manager, operator and warehouse', {
    skip: DB ? false : 'нет TEST_DATABASE_URL'
}, async t => {
    const tag = Date.now().toString();
    const prefix = 'rbac.matrix.' + tag.slice(-7) + '.';
    const password = 'RBAC-Matrix-Password-2026!';
    const roles = ['manager', 'operator', 'warehouse'];
    const logins = Object.fromEntries(roles.map(role => [role, prefix + role]));

    Object.assign(process.env, {
        DATABASE_URL: DB,
        WEBHOOK_SECRET: 's'.repeat(32),
        BOT_TOKEN: '1:x',
        WEB_APP_URL: 'https://x.y',
        WEBHOOK_URL: 'https://x.y',
        ADMIN_CHAT_ID: '1',
        ADMIN_BOT_TOKEN: '1:y',
        ADMIN_API_KEY: 'rbac-matrix-test-key-0123456789',
        ADMIN_POLLING: 'off',
        OUTBOX_DISABLED: '1',
        COURIER_BOT_TOKEN: '1:c',
        PRODUCT_IMAGES_S3_ENDPOINT: 'https://t3.storageapi.dev',
        PRODUCT_IMAGES_S3_BUCKET: 'autopromoil-product-images-a7bws5',
        PRODUCT_IMAGES_S3_ACCESS_KEY_ID: 'test-access-key',
        PRODUCT_IMAGES_S3_SECRET_ACCESS_KEY: 'test-secret-key',
        PRODUCT_IMAGES_S3_REGION: 'auto'
    });
    require('./fake-telegram-preload');
    const express = require('express');
    const { pool, initDB } = require('../bot/db');
    const { createAdminAuth } = require('../bot/admin-auth');
    const { registerCourierRoutes } = require('../bot/courier-bot');
    await initDB();

    await pool.query('DELETE FROM admin_sessions WHERE staff_user_id IN (SELECT id FROM admin_users WHERE login LIKE $1)', [prefix + '%']);
    await pool.query('DELETE FROM admin_users WHERE login LIKE $1', [prefix + '%']);

    const auth = createAdminAuth({ pool, getKey: () => process.env.ADMIN_API_KEY, failDelayMs: 0 });
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    auth.registerRoutes(app);
    registerCourierRoutes(app);
    require('../bot/oil-routes').registerOilRoutes(app, {
        pool, verifyAdmin: auth.verifyAdmin, rateLimit: () => (_req, _res, next) => next()
    });
    const server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    const H = { 'content-type': 'application/json', 'x-forwarded-proto': 'https' };
    const Hsame = { ...H, origin: base.replace(/^http:/, 'https:') };
    const cookieOf = response => {
        const value = response.headers.getSetCookie().find(item => item.startsWith('__Host-admin_session='));
        assert.ok(value, 'session cookie must be issued');
        return value.split(';')[0];
    };
    const request = (path, cookie, { method = 'GET', body } = {}) => fetch(base + path, {
        method,
        headers: { ...(method === 'GET' ? H : Hsame), cookie },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const roleCookies = {};
    let testCourierId = null, testRouteId = null, testOrderId = null, testProductId = null, testOutboxKey = null;
    let testArchivedCourierId = null, testArchivedCourierOrderId = null;

    t.after(async () => {
        server.close();
        if (testRouteId) {
            await pool.query('DELETE FROM route_stops WHERE route_id = $1', [testRouteId]);
            await pool.query('DELETE FROM delivery_routes WHERE id = $1', [testRouteId]);
        }
        if (testArchivedCourierOrderId) {
            await pool.query('DELETE FROM route_stops WHERE order_id = $1', [String(testArchivedCourierOrderId)]);
            await pool.query('DELETE FROM delivery_routes WHERE courier_id = $1', [testArchivedCourierId]);
            await pool.query('DELETE FROM orders WHERE id = $1', [testArchivedCourierOrderId]);
        }
        if (testOrderId) await pool.query('DELETE FROM orders WHERE id = $1', [testOrderId]);
        if (testProductId) { await pool.query('DELETE FROM product_approvals WHERE product_id = $1', [testProductId]); await pool.query('DELETE FROM products WHERE id = $1', [testProductId]); }
        if (testOutboxKey) await pool.query('DELETE FROM notification_outbox WHERE dedup_key = $1', [testOutboxKey]);
        if (testCourierId) await pool.query('DELETE FROM couriers WHERE id = $1', [testCourierId]);
        await pool.query('DELETE FROM admin_sessions WHERE staff_user_id IN (SELECT id FROM admin_users WHERE login LIKE $1)', [prefix + '%']);
        await pool.query('DELETE FROM admin_users WHERE login LIKE $1', [prefix + '%']);
        await pool.end();
    });

    const legacy = await fetch(base + '/api/admin/login', {
        method: 'POST',
        headers: { ...H, 'x-forwarded-for': '10.61.0.1' },
        body: JSON.stringify({ key: process.env.ADMIN_API_KEY })
    });
    assert.equal(legacy.status, 200);
    roleCookies.admin = cookieOf(legacy);

    for (let i = 0; i < roles.length; i++) {
        const role = roles[i];
        const created = await request('/api/admin/staff', roleCookies.admin, {
            method: 'POST',
            body: { login: logins[role], displayName: 'RBAC ' + role, password, role }
        });
        assert.equal(created.status, 201, 'admin creates ' + role);
        const loggedIn = await fetch(base + '/api/admin/login', {
            method: 'POST',
            headers: { ...H, 'x-forwarded-for': '10.61.0.' + (i + 2) },
            body: JSON.stringify({ login: logins[role], password })
        });
        assert.equal(loggedIn.status, 200, role + ' authenticates');
        roleCookies[role] = cookieOf(loggedIn);
    }
    const staffIds = {};
    for (const role of roles) {
        const row = await pool.query('SELECT id FROM admin_users WHERE login = $1', [logins[role]]);
        assert.equal(row.rowCount, 1);
        staffIds[role] = Number(row.rows[0].id);
    }

    // Product-image HTTP boundary: authorization, byte validation, S3 failure handling and public redirect policy.
    const originalFetch = global.fetch;
    const originalStorageSecret = process.env.PRODUCT_IMAGES_S3_SECRET_ACCESS_KEY;
    const storageCalls = [];
    global.fetch = async (url, options = {}) => {
        if (String(url).startsWith('https://autopromoil-product-images-a7bws5.t3.storageapi.dev/')) {
            storageCalls.push({ url: String(url), options });
            return process.env.TEST_PRODUCT_IMAGE_UPLOAD_FAIL === '1'
                ? new Response('storage unavailable', { status: 500 })
                : new Response(null, { status: 200 });
        }
        return originalFetch(url, options);
    };
    t.after(() => {
        global.fetch = originalFetch;
        if (originalStorageSecret === undefined) delete process.env.PRODUCT_IMAGES_S3_SECRET_ACCESS_KEY;
        else process.env.PRODUCT_IMAGES_S3_SECRET_ACCESS_KEY = originalStorageSecret;
        delete process.env.TEST_PRODUCT_IMAGE_UPLOAD_FAIL;
    });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
    const uploadImage = (cookie, body = jpeg, contentType = 'image/jpeg') => fetch(base + '/api/products/images', {
        method: 'POST',
        headers: { ...Hsame, ...(cookie ? { cookie } : {}), 'content-type': contentType },
        body
    });
    assert.equal((await uploadImage(null)).status, 401, 'image upload requires an authenticated admin session');
    for (const role of roles) {
        assert.equal((await uploadImage(roleCookies[role])).status, 403,
            role + ' cannot upload product images without settings.manage');
    }
    const beforeInvalid = storageCalls.length;
    assert.equal((await uploadImage(roleCookies.admin, Buffer.from('not a JPEG'))).status, 400,
        'MIME spoofing is rejected by content signature');
    assert.equal((await uploadImage(roleCookies.admin, Buffer.from('plain text'), 'text/plain')).status, 400,
        'unsupported content types are rejected');
    assert.equal(storageCalls.length, beforeInvalid, 'invalid image bytes never reach object storage');
    const tooLarge = await uploadImage(roleCookies.admin, Buffer.alloc(5 * 1024 * 1024 + 1));
    assert.equal(tooLarge.status, 413, 'HTTP body parser enforces the 5 MiB upload limit');

    const uploadedImage = await uploadImage(roleCookies.admin);
    assert.equal(uploadedImage.status, 201);
    const uploadedBody = await uploadedImage.json();
    assert.match(uploadedBody.image, /^https:\/\/127\.0\.0\.1:\d+\/api\/product-images\/products\/[a-f0-9-]+\.jpg$/);
    assert.equal(storageCalls.length, 1, 'one valid upload creates one S3 PUT');
    assert.equal(storageCalls[0].options.method, 'PUT');
    assert.equal(storageCalls[0].options.headers['Content-Type'], 'image/jpeg');
    assert.ok(Buffer.isBuffer(storageCalls[0].options.body));

    const imagePath = new URL(uploadedBody.image).pathname;
    const publicImage = await fetch(base + imagePath, { redirect: 'manual' });
    assert.equal(publicImage.status, 302, 'catalog image endpoint redirects to a short-lived signed object URL');
    assert.match(publicImage.headers.get('location') || '', /^https:\/\/autopromoil-product-images-a7bws5\.t3\.storageapi\.dev\/products\//);
    assert.equal(publicImage.headers.get('cache-control'), 'private, max-age=300');
    assert.equal((await fetch(base + '/api/product-images/products/not-a-uuid.jpg')).status, 404,
        'unknown object-key shapes are not signed');

    process.env.TEST_PRODUCT_IMAGE_UPLOAD_FAIL = '1';
    assert.equal((await uploadImage(roleCookies.admin)).status, 502,
        'storage provider failure is not reported as a successful upload');
    delete process.env.TEST_PRODUCT_IMAGE_UPLOAD_FAIL;

    const secretKey = process.env.PRODUCT_IMAGES_S3_SECRET_ACCESS_KEY;
    delete process.env.PRODUCT_IMAGES_S3_SECRET_ACCESS_KEY;
    assert.equal((await uploadImage(roleCookies.admin)).status, 503,
        'missing storage configuration fails closed');
    process.env.PRODUCT_IMAGES_S3_SECRET_ACCESS_KEY = secretKey;

    const productInsert = await pool.query(
        "INSERT INTO products (name, price, active, stock) VALUES ($1, 100, true, 10) RETURNING id",
        ['RBAC approvals ' + tag]);
    testProductId = Number(productInsert.rows[0].id);
    for (const role of ['manager', 'operator']) {
        const stockDenied = await request('/api/products/' + testProductId + '/stock', roleCookies[role], {
            method: 'PATCH', body: { stock: 77, expected_stock: 10 }
        });
        assert.equal(stockDenied.status, 403, role + ' cannot change stock on an existing product ID');
    }
    for (const role of roles) {
        const productDenied = await request('/api/products/' + testProductId, roleCookies[role], {
            method: 'PUT', body: { name: 'forbidden product edit' }
        });
        assert.equal(productDenied.status, 403, role + ' cannot edit an existing product ID');
        const productDeleteDenied = await request('/api/products/' + testProductId, roleCookies[role], { method: 'DELETE', body: {} });
        assert.equal(productDeleteDenied.status, 403, role + ' cannot delete an existing product ID');
    }
    const untouchedProduct = await pool.query('SELECT name, stock FROM products WHERE id = $1', [testProductId]);
    assert.equal(untouchedProduct.rows[0].name, 'RBAC approvals ' + tag);
    assert.equal(Number(untouchedProduct.rows[0].stock), 10, 'forbidden product mutations do not change the row');

    // Courier access is managed from the admin panel, and archive never deletes history.
    const courierInsert = await pool.query(
        `INSERT INTO couriers (name, phone, telegram_id, telegram_user, vehicle_type, is_active)
         VALUES ($1, $2, $3, $4, 'легковая', false) RETURNING id`,
        ['RBAC courier ' + tag, '70000000000', 900000000 + Number(tag.slice(-6)), 'rbac_' + tag.slice(-6)]);
    testCourierId = courierInsert.rows[0].id;
    const courierList = await request('/api/admin/couriers', roleCookies.admin);
    assert.equal(courierList.status, 200);
    assert.ok((await courierList.json()).some(c => Number(c.id) === Number(testCourierId)));
    const activated = await request('/api/admin/couriers/' + testCourierId, roleCookies.admin, {
        method: 'PATCH', body: { is_active: true }
    });
    assert.equal(activated.status, 200, 'admin can activate a courier');
    for (const role of roles) {
        const deniedDeactivate = await request('/api/admin/couriers/' + testCourierId, roleCookies[role], {
            method: 'PATCH', body: { is_active: false }
        });
        assert.equal(deniedDeactivate.status, 403, role + ' cannot deactivate an existing courier ID');
        const deniedArchive = await request('/api/admin/couriers/' + testCourierId, roleCookies[role], { method: 'DELETE' });
        assert.equal(deniedArchive.status, 403, role + ' cannot archive an existing courier ID');
        const deniedReactivate = await request('/api/admin/couriers/' + testCourierId + '/reactivate', roleCookies[role], {
            method: 'POST', body: { reason: 'forbidden' }
        });
        assert.equal(deniedReactivate.status, 403, role + ' cannot reactivate an existing courier ID');
    }
    const courierAfterDeniedWrites = await pool.query('SELECT is_active, archived_at FROM couriers WHERE id = $1', [testCourierId]);
    assert.equal(courierAfterDeniedWrites.rows[0].is_active, true);
    assert.equal(courierAfterDeniedWrites.rows[0].archived_at, null);

    const routeInsert = await pool.query(
        `INSERT INTO delivery_routes (route_number, route_date, courier_id, status, total_orders)
         VALUES ($1, CURRENT_DATE, $2, 'assigned', 1) RETURNING id`,
        ['RB' + tag.slice(-10), testCourierId]);
    testRouteId = routeInsert.rows[0].id;
    for (const role of ['manager', 'warehouse']) {
        const deniedTransfer = await request('/api/routes/' + testRouteId + '/transfer', roleCookies[role], {
            method: 'POST', body: { courier_id: testCourierId, reason: 'breakdown' }
        });
        assert.equal(deniedTransfer.status, 403, role + ' cannot transfer a route without routes.manage');
    }
    const operatorTransferConflict = await request('/api/routes/' + testRouteId + '/transfer', roleCookies.operator, {
        method: 'POST', body: { courier_id: testCourierId, reason: 'breakdown', handoff_location: 'Тестовое место передачи' }
    });
    assert.equal(operatorTransferConflict.status, 409, 'operator with routes.manage reaches the handler but cannot assign the route back to its current courier');
    assert.equal((await pool.query('SELECT status FROM delivery_routes WHERE id = $1', [testRouteId])).rows[0].status, 'assigned',
        'rejected transfer requests do not mutate the route');
    const orderInsert = await pool.query(
        `INSERT INTO orders (order_number, user_name, status, delivery_type, total, payment, items)
         VALUES ($1, 'RBAC test', 'SHIPPING', 'delivery', 2500, 'cash', $2::jsonb) RETURNING id`,
        ['RBAC-TEST-' + tag.slice(-8), JSON.stringify([
            { productId: 123, name: 'Тестовое масло', volume: '4 л', price: 1250, qty: 2 }
        ])]);
    testOrderId = orderInsert.rows[0].id;

    // Inconsistent legacy row: is_active=true but archived_at is set. The DB guard must fail closed,
    // and the single-order assignment API must translate that domain result into HTTP 409, not 500.
    const archivedCourierInsert = await pool.query(
        `INSERT INTO couriers (name, phone, telegram_id, telegram_user, vehicle_type, is_active, archived_at)
         VALUES ($1, $2, $3, $4, 'легковая', true, NOW()) RETURNING id`,
        ['RBAC archived courier ' + tag, '7' + tag.slice(-10), 910000000 + Number(tag.slice(-6)), 'rbac_archived_' + tag.slice(-6)]);
    testArchivedCourierId = archivedCourierInsert.rows[0].id;
    const archivedOrderInsert = await pool.query(
        `INSERT INTO orders (order_number, user_name, status, delivery_type, total, payment, items, address)
         VALUES ($1, 'RBAC archived courier test', 'READY_FOR_SHIPMENT', 'delivery', 1000, 'cash', $2::jsonb, 'Тестовый адрес') RETURNING id`,
        ['RBAC-ARCHIVE-' + tag.slice(-8), JSON.stringify([{ name: 'Тестовый товар', qty: 1, price: 1000 }])]);
    testArchivedCourierOrderId = archivedOrderInsert.rows[0].id;
    const archivedAssign = await request('/api/orders/' + testArchivedCourierOrderId + '/assign', roleCookies.admin, {
        method: 'POST', body: { courier_id: testArchivedCourierId }
    });
    assert.equal(archivedAssign.status, 409,
        'single-order assignment returns conflict for archived courier even when is_active is inconsistent');
    assert.equal((await pool.query('SELECT status FROM orders WHERE id = $1', [testArchivedCourierOrderId])).rows[0].status,
        'READY_FOR_SHIPMENT', 'rejected archived-courier assignment leaves the order unchanged');
    assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS count FROM delivery_routes WHERE courier_id = $1', [testArchivedCourierId])).rows[0].count),
        0, 'no route is created for an archived courier');

    await pool.query(
        `INSERT INTO route_stops (route_id, order_id, order_number, stop_number, address, status)
         VALUES ($1, $2, $3, 1, 'Тестовый адрес', 'pending')`, [testRouteId, String(testOrderId), 'RBAC-TEST-' + tag.slice(-8)]);
    for (const role of ['manager', 'operator']) {
        const statusDenied = await request('/api/orders/' + testOrderId + '/status', roleCookies[role], {
            method: 'PUT', body: { status: 'READY_FOR_SHIPMENT' }
        });
        assert.equal(statusDenied.status, 403, role + ' cannot write warehouse status on an existing order ID');
    }
    const warehouseStatus = await request('/api/orders/' + testOrderId + '/status', roleCookies.warehouse, {
        method: 'PUT', body: { status: 'READY_FOR_SHIPMENT' }
    });
    assert.equal(warehouseStatus.status, 409, 'warehouse has permission but cannot move SHIPPING backwards to READY_FOR_SHIPMENT');
    assert.equal((await pool.query('SELECT status FROM orders WHERE id = $1', [testOrderId])).rows[0].status, 'SHIPPING',
        'forbidden status changes do not mutate an existing order');

    // Existing order IDs are exercised on the route-build path as well: only route managers
    // reach the handler; the current SHIPPING state must reject assignment with 409.
    for (const role of ['admin', ...roles]) {
        const assignExisting = await request('/api/orders/' + testOrderId + '/assign', roleCookies[role], {
            method: 'POST', body: { courier_id: testCourierId }
        });
        assert.equal(assignExisting.status, ['admin', 'operator'].includes(role) ? 409 : 403,
            role + ' assignment permission on an existing order ID');
    }

    const blockedDeactivate = await request('/api/admin/couriers/' + testCourierId, roleCookies.admin, {
        method: 'PATCH', body: { is_active: false }
    });
    assert.equal(blockedDeactivate.status, 409, 'cannot deactivate a courier with an unfinished delivery');
    const blockedArchive = await request('/api/admin/couriers/' + testCourierId, roleCookies.admin, { method: 'DELETE' });
    assert.equal(blockedArchive.status, 409, 'cannot archive a courier with an unfinished delivery');
    await pool.query("UPDATE orders SET status = 'COMPLETED' WHERE id = $1", [testOrderId]);
    // A stale pending route stop must not block archiving when its order is already completed.
    const deactivated = await request('/api/admin/couriers/' + testCourierId, roleCookies.admin, {
        method: 'PATCH', body: { is_active: false }
    });
    assert.equal(deactivated.status, 200, 'admin can deactivate a courier after active deliveries finish');
    const archived = await request('/api/admin/couriers/' + testCourierId, roleCookies.admin, { method: 'DELETE' });
    assert.equal(archived.status, 200, 'admin can archive a courier after route completion');
    const archivedRow = await pool.query('SELECT is_active, archived_at FROM couriers WHERE id = $1', [testCourierId]);
    assert.equal(archivedRow.rows[0].is_active, false);
    assert.ok(archivedRow.rows[0].archived_at, 'archive timestamp is saved without deleting courier history');
    const cannotReactivate = await request('/api/admin/couriers/' + testCourierId, roleCookies.admin, {
        method: 'PATCH', body: { is_active: true }
    });
    assert.equal(cannotReactivate.status, 404, 'archived courier cannot be reactivated');

    // Outbox retry is admin-only even when the caller knows a real failed row ID.
    testOutboxKey = 'rbac-outbox-' + tag;
    const failedOutbox = await pool.query(
        `INSERT INTO notification_outbox (bot, method, payload, dedup_key, status, last_error)
         VALUES ('admin', 'sendMessage', $1::jsonb, $2, 'failed', 'RBAC fixture') RETURNING id`,
        [JSON.stringify({ chat_id: '1', text: 'RBAC fixture' }), testOutboxKey]);
    const failedOutboxId = Number(failedOutbox.rows[0].id);
    for (const role of roles) {
        const deniedRetry = await request('/api/admin/outbox/' + failedOutboxId + '/retry', roleCookies[role], { method: 'POST', body: {} });
        assert.equal(deniedRetry.status, 403, role + ' cannot retry an existing outbox row ID');
    }
    assert.equal((await pool.query('SELECT status FROM notification_outbox WHERE id = $1', [failedOutboxId])).rows[0].status, 'failed',
        'forbidden outbox retry leaves the failed row unchanged');
    const adminRetry = await request('/api/admin/outbox/' + failedOutboxId + '/retry', roleCookies.admin, { method: 'POST', body: {} });
    assert.equal(adminRetry.status, 202, 'admin can retry a real failed outbox row');
    assert.equal((await pool.query('SELECT status FROM notification_outbox WHERE id = $1', [failedOutboxId])).rows[0].status, 'pending');

    // CSRF: unsafe admin requests require the exact same origin, including a present Origin header.
    const foreignOrigin = await fetch(base + '/api/admin/staff', {
        method: 'POST',
        headers: { ...Hsame, origin: 'https://attacker.example', cookie: roleCookies.admin },
        body: JSON.stringify({ login: prefix + 'csrf.foreign', displayName: 'CSRF', password, role: 'manager' })
    });
    assert.equal(foreignOrigin.status, 403, 'admin session cannot be used from a foreign origin');
    const missingOrigin = await fetch(base + '/api/admin/staff', {
        method: 'POST',
        headers: { ...H, cookie: roleCookies.admin },
        body: JSON.stringify({ login: prefix + 'csrf.missing', displayName: 'CSRF', password, role: 'manager' })
    });
    assert.equal(missingOrigin.status, 403, 'unsafe admin request without Origin is rejected');

    const getCases = [
        ['/api/orders', ['admin', 'manager', 'operator', 'warehouse']],
        ['/api/orders/customers', ['admin', 'manager']],
        ['/api/routes', ['admin', 'operator']],
        ['/api/couriers', ['admin', 'operator']],
        ['/api/dispatch/stats', ['admin', 'operator']],
        ['/api/dispatch/unassigned-orders', ['admin']],
        // Sales analytics contain revenue/payment metrics: only roles with sales.view may access them.
        ['/api/orders/stats?from=2026-11-01&to=2026-11-22', ['admin', 'manager']],
        ['/api/orders/kpi', ['admin', 'manager']],
        ['/api/analytics/shop?from=2026-11-01&to=2026-11-22', ['admin', 'manager']],
        ['/api/analytics', ['admin']],
        ['/api/admin/system-status', ['admin']],
        ['/api/admin/audit', ['admin']],
        ['/api/admin/staff', ['admin']],
        ['/api/admin/couriers', ['admin']],
        ['/api/zones', ['admin']],
        ['/api/map-links?address=Тестовый%20адрес&lat=59.9&lon=30.3', ['admin']],
        ['/api/oil/usage', ['admin']],
        ['/api/products', ['admin', 'warehouse']],
        ['/api/products/' + testProductId + '/approvals', ['admin']],
        ['/api/products/' + testProductId + '/stock-movements', ['admin', 'warehouse']],
        ['/api/orders/' + testOrderId, ['admin', 'manager', 'operator', 'warehouse']]
    ];
    for (const [path, allowed] of getCases) {
        for (const role of ['admin', ...roles]) {
            const response = await request(path, roleCookies[role]);
            assert.equal(response.status, allowed.includes(role) ? 200 : 403,
                role + ' access to ' + path);
        }
    }
    // Геокодер валидирует обязательный параметр только после settings.manage gate.
    assert.equal((await request('/api/geocode', roleCookies.admin)).status, 400,
        'admin reaches geocoder validation');
    for (const role of roles) {
        assert.equal((await request('/api/geocode', roleCookies[role])).status, 403,
            role + ' cannot reach settings-only geocoder');
    }
    const warehouseOrderResponse = await request('/api/orders/' + testOrderId, roleCookies.warehouse);
    const warehouseOrderBody = await warehouseOrderResponse.json();
    assert.deepEqual(warehouseOrderBody.items, [{ name: 'Тестовое масло', volume: '4 л', qty: 2 }],
        'warehouse HTTP detail response must strip nested line price and internal product ID');
    const operatorOrderResponse = await request('/api/orders/' + testOrderId, roleCookies.operator);
    const operatorOrderBody = await operatorOrderResponse.json();
    assert.equal(operatorOrderBody.items[0].price, 1250,
        'operator HTTP detail response retains line price under approved policy');
    assert.equal(Number(operatorOrderBody.total), 2500,
        'operator HTTP detail response retains the order total without sales.view');
    assert.equal(operatorOrderBody.payment, 'cash',
        'operator HTTP detail response retains payment method without sales.view');
    assert.equal(Object.hasOwn(operatorOrderBody, 'payment_status'), false,
        'operator still does not receive payment processing status');

    const mutationCases = [
        {
            name: 'legacy direct route creation is disabled', path: '/api/routes', method: 'POST', body: {},
            allowed: ['admin', 'operator'], allowedStatuses: [410]
        },
        {
            name: 'legacy route reassignment is disabled', path: '/api/routes/' + testRouteId + '/assign', method: 'POST', body: { courier_id: testCourierId },
            allowed: ['admin', 'operator'], allowedStatuses: [410]
        },
        {
            name: 'route build', path: '/api/routes/build', method: 'POST', body: {},
            allowed: ['admin', 'operator'], allowedStatuses: [400]
        },
        {
            name: 'map route', path: '/api/map-links/route', method: 'POST', body: { stops: {} },
            allowed: ['admin', 'operator'], allowedStatuses: [400]
        },
        {
            name: 'single order assignment', path: '/api/orders/999999999/assign', method: 'POST', body: { courier_id: '999999999' },
            allowed: ['admin', 'operator'], allowedStatuses: [404, 400]
        },
        {
            name: 'order process status', path: '/api/orders/999999999/status', method: 'PUT', body: { status: 'ASSEMBLING' },
            allowed: ['admin', 'manager', 'operator'], allowedStatuses: [404]
        },
        {
            name: 'warehouse fulfillment status', path: '/api/orders/999999999/status', method: 'PUT', body: { status: 'READY_FOR_SHIPMENT' },
            allowed: ['admin', 'warehouse'], allowedStatuses: [404]
        },
        {
            name: 'stock update', path: '/api/products/999999999/stock', method: 'PATCH', body: { stock: 1, expected_stock: 0 },
            allowed: ['admin', 'warehouse'], allowedStatuses: [404]
        },
        {
            name: 'product update', path: '/api/products/999999999', method: 'PUT', body: { name: 'RBAC test' },
            allowed: ['admin'], allowedStatuses: [404]
        },
        {
            name: 'product approvals replacement', path: '/api/products/' + testProductId + '/approvals', method: 'PUT',
            body: { approvals: ['API SP', 'ACEA C3'] }, allowed: ['admin'], allowedStatuses: [200]
        },
        {
            name: 'product creation', path: '/api/products', method: 'POST', body: {},
            allowed: ['admin'], allowedStatuses: [400]
        },
        {
            name: 'outbox retry', path: '/api/admin/outbox/999999999/retry', method: 'POST', body: {},
            allowed: ['admin'], allowedStatuses: [404]
        },
        {
            name: 'courier activation', path: '/api/admin/couriers/999999999', method: 'PATCH', body: { is_active: true },
            allowed: ['admin'], allowedStatuses: [404]
        },
        {
            name: 'courier archive', path: '/api/admin/couriers/999999999', method: 'DELETE', body: {},
            allowed: ['admin'], allowedStatuses: [404]
        },
        {
            name: 'route optimization', path: '/api/routes/999999999/optimize', method: 'POST', body: {},
            allowed: ['admin'], allowedStatuses: [404]
        },
        {
            name: 'route optimization on an existing route ID', path: '/api/routes/' + testRouteId + '/optimize', method: 'POST', body: {},
            allowed: ['admin'], allowedStatuses: [200]
        }
    ];
    for (const item of mutationCases) {
        for (const role of ['admin', ...roles]) {
            const response = await request(item.path, roleCookies[role], { method: item.method, body: item.body });
            if (!item.allowed.includes(role)) {
                assert.equal(response.status, 403, role + ' forbidden: ' + item.name);
            } else {
                assert.ok(item.allowedStatuses.includes(response.status),
                    role + ' authorized request reaches handler: ' + item.name + ' returned ' + response.status);
            }
        }
    }

    const savedApprovals = await pool.query('SELECT approval FROM product_approvals WHERE product_id = $1 ORDER BY approval', [testProductId]);
    assert.deepEqual(savedApprovals.rows.map(row => row.approval), ['ACEA C3', 'API SP'],
        'manager/operator/warehouse 403 responses must not mutate approvals on a real product');

    // Malformed replacement payloads must fail closed instead of silently clearing or truncating data.
    const invalidApprovalPayloads = [
        {},
        { approvals: 'API SP' },
        { approvals: [123] },
        { approvals: ['   '] },
        { approvals: ['A'.repeat(101)] },
        { approvals: Array.from({ length: 81 }, (_, i) => 'APPROVAL ' + i) }
    ];
    for (const body of invalidApprovalPayloads) {
        const response = await request('/api/products/' + testProductId + '/approvals', roleCookies.admin, {
            method: 'PUT', body
        });
        assert.equal(response.status, 400, 'invalid approval payload must be rejected');
    }
    const approvalsAfterInvalidPayloads = await pool.query(
        'SELECT approval FROM product_approvals WHERE product_id = $1 ORDER BY approval', [testProductId]);
    assert.deepEqual(approvalsAfterInvalidPayloads.rows.map(row => row.approval), ['ACEA C3', 'API SP'],
        'invalid approval payloads must not erase or partially replace existing values');

    // Concurrent full replacements must serialize on the parent product row: no mixed/interleaved set.
    const approvalSetA = ['API SP', 'ACEA C3', 'BMW LL-04'];
    const approvalSetB = ['API SN', 'ACEA A3/B4', 'MB 229.5'];
    const concurrentApprovalWrites = await Promise.all([
        request('/api/products/' + testProductId + '/approvals', roleCookies.admin, {
            method: 'PUT', body: { approvals: approvalSetA }
        }),
        request('/api/products/' + testProductId + '/approvals', roleCookies.admin, {
            method: 'PUT', body: { approvals: approvalSetB }
        })
    ]);
    assert.deepEqual(concurrentApprovalWrites.map(response => response.status), [200, 200]);
    const concurrentApprovalResult = await pool.query(
        'SELECT approval FROM product_approvals WHERE product_id = $1 ORDER BY approval', [testProductId]);
    const finalApprovalSet = concurrentApprovalResult.rows.map(row => row.approval);
    const sortedSetA = [...approvalSetA].sort(), sortedSetB = [...approvalSetB].sort();
    assert.ok(JSON.stringify(finalApprovalSet) === JSON.stringify(sortedSetA) ||
        JSON.stringify(finalApprovalSet) === JSON.stringify(sortedSetB),
        'concurrent replacement must commit one complete set, never a mixed set');
    assert.equal((await request('/api/products/999999999/approvals', roleCookies.admin)).status, 404,
        'GET approvals for a nonexistent product returns 404');
    const missingApprovalsWrite = await request('/api/products/999999999/approvals', roleCookies.admin, {
        method: 'PUT', body: { approvals: [] }
    });
    assert.equal(missingApprovalsWrite.status, 404, 'empty replacement cannot report success for a nonexistent product');

    for (const malformedId of ['1e2', '0x10', '+10', ' 10']) {
        const response = await request('/api/products/' + encodeURIComponent(malformedId) + '/approvals', roleCookies.admin);
        assert.equal(response.status, 400, 'non-decimal product ID is rejected: ' + JSON.stringify(malformedId));
    }

    // Staff object IDs are protected by the staff.manage permission, not just by using a missing ID.
    const targetStaffId = staffIds.manager;
    const staffMutationAttempts = [
        { path: '/api/admin/staff/' + targetStaffId, method: 'PATCH', body: { displayName: 'forbidden edit' } },
        { path: '/api/admin/staff/' + targetStaffId + '/password', method: 'POST', body: { password: 'Unauthorized-Password-2026!' } },
        { path: '/api/admin/staff/' + targetStaffId + '/revoke-sessions', method: 'POST', body: {} }
    ];
    for (const role of roles) {
        for (const attempt of staffMutationAttempts) {
            const response = await request(attempt.path, roleCookies[role], { method: attempt.method, body: attempt.body });
            assert.equal(response.status, 403, role + ' cannot mutate staff object ' + targetStaffId + ' via ' + attempt.path);
        }
    }
    const untouchedStaff = await pool.query('SELECT display_name FROM admin_users WHERE id = $1', [targetStaffId]);
    assert.equal(untouchedStaff.rows[0].display_name, 'RBAC manager');

    // Admin password reset and session revocation must commit atomically.
    const reset = await request('/api/admin/staff/' + targetStaffId + '/password', roleCookies.admin, {
        method: 'POST', body: { password: 'Reset-Password-2026-Strong!' }
    });
    assert.equal(reset.status, 200);
    assert.equal((await reset.json()).sessionsRevoked, true);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM admin_sessions WHERE staff_user_id = $1', [targetStaffId])).rows[0].n, 0);
    assert.equal((await request('/api/orders', roleCookies.manager)).status, 401, 'password reset revokes existing manager session');

    const adminOnlyAfterReset = await request('/api/admin/staff', roleCookies.admin);
    assert.equal(adminOnlyAfterReset.status, 200, 'admin session remains valid after resetting another staff member');

    // Courier-only final delivery states must not be writable through the staff order-status API.
    for (const role of ['admin', 'manager', 'operator', 'warehouse']) {
        const response = await request('/api/orders/999999999/status', roleCookies[role], {
            method: 'PUT', body: { status: 'DELIVERED' }
        });
        assert.equal(response.status, role === 'manager' ? 401 : 403,
            role + ' cannot mark delivery complete from admin order API');
    }
});
