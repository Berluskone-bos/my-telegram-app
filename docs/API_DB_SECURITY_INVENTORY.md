# Реестр API и операций с БД — security inventory

> Снимок исходников: ветка `main`, commit `9e4502658fcdda492b817d67e15db4d17b04727d` (2026-12-06; merge PR #374).
> Назначение: инвентаризация поверхности атаки перед завершением IDOR/BOLA-аудита.
> Статус документа: **инвентаризация начата; security verdict по каждому маршруту и DB-операции ещё не вынесен**.
>
> Важно: наличие middleware, SQL-фильтра или теста отмечено как наблюдение по коду, а не как доказательство отсутствия уязвимости. Для закрытия пункта нужны тесты отрицательных сценариев и проверка фактического поведения.

## 1. Область и исключения текущего этапа

В текущем проектном этапе:
- перенос backend/БД в РФ отложен до подготовки магазина к запуску;
- токены Telegram-ботов уже перевыпущены пользователем — повторная ротация не входит в текущий объём;
- production backup/S3 и проверка восстановления также отложены до переноса в РФ.

Эти пункты не считаются забытыми или выполненными: они исключены из текущего этапа и должны быть возвращены в план перед запуском магазина. См. также `docs/PERSONAL_DATA.md` и `docs/BACKUP.md`.

## 2. Правила статусов

| Статус | Значение |
|---|---|
| `INVENTORIED` | Маршрут/операция обнаружены и внесены в реестр |
| `STATIC_REVIEWED` | Проверен код конкретного обработчика/SQL, но не все отрицательные сценарии |
| `TESTED` | Есть целевой тест, который действительно проверяет указанный security-контракт |
| `GAP` | Нужен отдельный security-тест или уточнение политики доступа |
| `NOT_APPLICABLE` | Нет доступа к пользовательским объектам; причина указана |

На момент создания все записи имеют статус `INVENTORIED`, если в примечании явно не указано иное. Существующие тесты перечислены отдельно: их наличие не означает автоматическое покрытие каждого пункта.

## 3. Реестр HTTP API

### 3.1 Магазин и клиентские данные — `bot/bot.js`

| ID | Метод и маршрут | Доступ/идентичность | Объекты и операции БД | Security-проверка |
|---|---|---|---|---|
| API-001 | `GET /api/profile` | Telegram `initData`, `authenticatedTelegramUser` | `customer_profiles`; `getCustomerProfile(user.id)` | Проверить подмену Telegram ID, отсутствие/просрочку initData, no-store |
| API-002 | `PUT /api/profile` | Telegram `initData`; user ID берётся из подписи, не из body | `customer_profiles`; `upsertCustomerProfile(user.id)` | Проверить mass assignment, смену чужого профиля, поля из body |
| API-003 | `GET /api/catalog` | Публичный | `products`; `getPublicCatalog()` | Проверить отсутствие закупочной цены, внутренних полей, неактивных/скрытых позиций |
| API-004 | `POST /api/order` | Подписанный Telegram `initData`; user ID назначается сервером | `orders`, `products`, `stock_movements`, `promo_codes`, `bonus_ledger`, `notification_outbox`; создание заказа/списание склада/бонусов | Проверить подмену userId, productId/price/total/discount, чужой idempotency key, повтор/гонки, отрицательные qty |
| API-005 | `POST {WEBHOOK_PATH}` | Telegram webhook secret header | Обработка Telegram update; через handlers — заказы, профили, курьеры, виджеты и уведомления | Проверить секрет, повтор update_id, поддельный widget_query, callback authorization |
| API-006 | `GET /api/health` | Публичный | Нет пользовательских объектов | Проверить минимальность ответа и отсутствие env/DB/internal details |
| API-007 | `GET /admin.html` | Публичный redirect на `/admin` | Нет | Проверить отсутствие обхода защищённой выдачи admin HTML |
| API-008 | `GET /js/admin-dashboard.js` | Публичный статический JS | Нет | Проверить, что в JS нет секретов/конфигурации/приватных данных |
| API-009 | `GET /img/{allowlisted asset}` | Публичный allowlist трёх файлов | Файловая система, только явно перечисленные изображения | Проверить path traversal и отсутствие доступа к произвольным файлам |

### 3.2 История заказов, бонусы, рефералы, лояльность

| ID | Метод и маршрут | Доступ/идентичность | Объекты и операции БД | Security-проверка |
|---|---|---|---|---|
| API-010 | `GET /api/orders/my` | Telegram `initData`; owner = authenticated user | `orders`; `getOrdersByUser(user.id)` | Проверить, что ответ не содержит чужих заказов/лишних полей |
| API-011 | `POST /api/orders/my/hide` | Telegram `initData`; owner = authenticated user | `orders.customer_hidden`; `hideOrdersForUser(user.id, orderNumbers)` | Проверить подмену номеров чужих заказов, статусы и массовый список |
| API-012 | `GET /api/bonuses` | Telegram `initData`; owner = authenticated user | `bonus_ledger`, `app_settings`; `getBonusSummary(user.id)`, `getSettings()` | Проверить чужой баланс/историю и утечку реферальных данных |
| API-013 | `GET /api/referral/check` | Telegram `initData`; проверяемый код из query | `customer_profiles`/реферальные данные; `resolveReferrer(refId, user.id, null)` | Проверить enumeration, утечку телефона/Telegram ID и self-referral |
| API-014 | `GET /api/loyalty` | Telegram `initData`; owner = authenticated user | `orders`, `loyalty_tiers`; `getLoyalty(user.id)` | Проверить подмену владельца и корректность расчёта оборота |

### 3.3 Авторизация и управление сотрудниками — `bot/admin-auth.js`

| ID | Метод и маршрут | Доступ/идентичность | Объекты и операции БД | Security-проверка |
|---|---|---|---|---|
| API-015 | `POST /api/admin/login` | Публичный вход; origin check, PostgreSQL IP throttling, password/scrypt; legacy key branch остаётся в коде и зависит от наличия ADMIN_API_KEY | `admin_users`, `admin_sessions`, `admin_login_attempts`, `admin_audit` | Проверить legacy branch выключен в prod, brute force, enumeration, timing |
| API-016 | `POST /api/admin/logout` | Cookie + same-origin check | `admin_sessions`, `admin_audit` | Проверить отзыв только своей сессии, logout неизвестной/чужой cookie |
| API-017 | `GET /api/admin/me` | `verifyAdmin` | `admin_sessions`, `admin_users` | Проверить отзыв/истечение сессии, no-store |
| API-018 | `GET /api/admin/audit` | `verifyAdmin` + `staff.manage` | `admin_audit` | Роль/limit; API выдаёт только 12-символьный HMAC fingerprint или `legacy`, просмотр журнала сам журналируется |
| API-019 | `GET /api/admin/staff` | `verifyAdmin` + `staff.manage` | `admin_users` | Проверить доступ ролей и минимизацию полей |
| API-020 | `POST /api/admin/staff` | `verifyAdmin` + `staff.manage` | `admin_users`, audit | Проверить назначение роли, privilege escalation, валидацию login/password |
| API-021 | `PATCH /api/admin/staff/:id` | `verifyAdmin` + `staff.manage` | `admin_users`, sessions, audit | Проверить IDOR, изменение собственной роли/последнего admin, поля allowlist |
| API-022 | `POST /api/admin/staff/:id/password` | `verifyAdmin` + `staff.manage` | `admin_users`, `admin_sessions`, audit | Проверить смену чужого пароля, отзыв сессий, гонки |
| API-023 | `POST /api/admin/staff/:id/revoke-sessions` | `verifyAdmin` + `staff.manage` | `admin_sessions`, audit | Проверить, что разрешённый оператор отзывает только целевые сессии и действие аудируется |
| API-024 | `GET /admin`, `GET /admin/` | Выдача admin HTML; сама страница не заменяет API auth | Нет | Проверить no-store, CSP, frame denial, отсутствие секретов в HTML |

### 3.4 Рабочий календарь — `bot/workspace-calendar.js`

| ID | Метод и маршрут | Доступ/идентичность | Объекты и операции БД | Security-проверка |
|---|---|---|---|---|
| API-025 | `GET /api/admin/workspace/staff` | `verifyAdmin` + `workspace.manage` | `admin_users` | Проверить минимизацию списка сотрудников |
| API-026 | `GET /api/admin/workspace/calendar` | `verifyAdmin` + `workspace.view`; выборка зависит от роли/видимости | `workspace_items`, `admin_users` | Проверить companyVisible, assignedTo, role matrix, IDOR в фильтрах |
| API-027 | `POST /api/admin/workspace/items` | `verifyAdmin` + `workspace.manage` | `workspace_items` | Проверить assignedTo подмену, массовые поля, companyVisible, creator |
| API-028 | `PATCH /api/admin/workspace/items/:id` | `verifyAdmin`; manager с `workspace.manage`, иначе self-update только статуса своей назначенной задачи с `workspace.update_self` | `workspace_items`; UPDATE по id + assigned_to для self-update | Проверить смену id, assigned_to, kind, companyVisible, переходы статусов; подтвердить, что self-update не меняет чужую задачу |
| API-029 | `DELETE /api/admin/workspace/items/:id` | `verifyAdmin` + `workspace.manage` | `workspace_items`; soft-cancel | Проверить объектную область и аудит отмены |

### 3.5 Курьеры, маршруты, заказы, склад и товары — `bot/courier-bot.js`

| ID | Метод и маршрут | Доступ/идентичность | Объекты и операции БД | Security-проверка |
|---|---|---|---|---|
| API-030 | `POST /webhook/courier` | `verifyWebhookSecret` | Telegram updates; courier handlers | Проверить отдельный секрет/ротацию, replay, callback ownership |
| API-031 | `GET /api/health` | Публичный | Нет | Проверить отсутствие внутренних сведений; маршрут также регистрируется в bot.js — проверить фактический порядок регистрации |
| API-032 | `GET /api/admin/system-status` | `verifyAdmin` + `settings.manage` | DB status, outbox/system state | Проверить отсутствие секретов, токенов, PII и подробностей инфраструктуры |
| API-033 | `POST /api/admin/outbox/:id/retry` | `verifyAdmin` + `settings.manage` | `notification_outbox` | Проверить IDOR/повтор чужого сообщения, допустимые статусы, SSRF через payload |
| API-034 | `GET /api/couriers` | `verifyAdmin` + `routes.manage` | `couriers` | Проверить минимизацию PII и разрешение роли |
| API-035 | `GET /api/admin/couriers` | `verifyAdmin` + `staff.manage` | `couriers` | Проверить раскрытие телефонов/Telegram ID |
| API-036 | `PATCH /api/admin/couriers/:id` | `verifyAdmin` + `staff.manage` | `couriers` | Проверить IDOR, allowlist полей, смену Telegram ID/активности |
| API-037 | `POST /api/admin/couriers/:id/reactivate` | `verifyAdmin` + `staff.manage` | `couriers`, activation state | Проверить повторную активацию и гонки |
| API-038 | `DELETE /api/admin/couriers/:id` | `verifyAdmin` + `staff.manage` | `couriers`; архивирование/soft delete | Проверить IDOR и сохранение истории |
| API-039 | `POST /api/routes/:id/transfer` | `verifyAdmin` + `routes.manage` | `delivery_routes`, `route_stops`, `route_transfer_events`, `couriers`, `orders` | Проверить source/target owner, гонки, порядок stop IDs, повторную передачу |
| API-040 | `POST /api/routes` | `verifyAdmin` + `routes.manage` | `delivery_routes`, `route_stops`, `orders`, `couriers` | Проверить присвоение чужих/не готовых заказов, активность курьера, дубли |
| API-041 | `POST /api/routes/:id/assign` | `verifyAdmin` + `routes.manage` | `delivery_routes`, `couriers` | Проверить объектный scope, занятость/активность курьера, гонки |
| API-042 | `POST /api/routes/build` | `verifyAdmin` + `routes.manage` | `orders`, `delivery_routes`, `route_stops`, `couriers` | Проверить фильтры, повторное назначение, исключение pickup/не готовых заказов |
| API-043 | `GET /api/routes` | `verifyAdmin` + `routes.manage` | `delivery_routes`, `route_stops`, `orders`, `couriers` | Проверить PII, параметры фильтрации, роль и границы выборки |
| API-044 | `GET /api/orders` | `verifyAdmin` + `orders.view` | `orders` | Проверить поля PII, пагинацию, сортировку и границы |
| API-045 | `GET /api/orders/customers` | `verifyAdmin` + `customers.view` | `orders`, профили | Проверить PII и роль |
| API-046 | `GET /api/orders/:id` | `verifyAdmin` + `orders.view` | `orders`, route joins | Проверить IDOR, различие внутреннего id/order_number, PII |
| API-047 | `GET /api/zones` | `verifyAdmin` + `settings.manage` | `delivery_zones` | Проверить роль и поля настроек |
| API-048 | `GET /api/geocode` | `verifyAdmin` + `settings.manage` | Внешний geocoder; возможны сетевые обращения | Проверить SSRF/allowlist/лимиты и раскрытие адресов |
| API-049 | `GET /api/map-links` | `verifyAdmin` + `settings.manage` | Нет или конфигурация ссылок | Проверить URL scheme/host и инъекции |
| API-050 | `POST /api/map-links/route` | `verifyAdmin` + `routes.manage` | Данные маршрута/ссылки | Проверить подмену координат/маршрутов и безопасное формирование URL |
| API-051 | `POST /api/routes/:id/optimize` | `verifyAdmin` + `settings.manage` | `delivery_routes`, `route_stops`; внешний route optimizer | Проверить IDOR, SSRF, ограничение входного массива и побочные изменения |
| API-052 | `GET /api/dispatch/stats` | `verifyAdmin` + `routes.manage` | `orders`, `routes`, `stops` | Проверить агрегации/утечку PII и role scope |
| API-053 | `GET /api/dispatch/unassigned-orders` | `verifyAdmin` + `settings.manage` | `orders`, `route_stops` | Проверить PII и правильное исключение уже назначенных заказов |
| API-054 | `GET /api/analytics` | `verifyAdmin` + `settings.manage` | Аналитические агрегаты заказов/товаров | Проверить минимизацию данных и доступ к финансовым показателям |
| API-055 | `PUT /api/orders/:id/status` | `verifyAdmin` + `requireOrderStatusPermission` | `orders`, `route_stops`, `stock_movements`, `products`, outbox | Проверить матрицу статусов, IDOR, отмену/списание/возврат склада и гонки |
| API-056 | `POST /api/orders/:id/assign` | `verifyAdmin` + `routes.manage` | `orders`, `route_stops`, `delivery_routes`, `couriers` | Проверить чужой/не готовый заказ, повторное назначение, гонки |
| API-057 | `POST /api/products/images` | `verifyAdmin` + `settings.manage` | S3-compatible object storage; объектный ключ | Проверить размер/MIME/реальный формат, path/key ownership, upload abuse |
| API-058 | `GET /api/product-images/*` | Публичный маршрут; выдаёт presigned GET URL на 600 секунд | S3 object storage | Уточнить, являются ли изображения публичными; проверить угадывание ключа, cache, срок URL и отсутствие приватных файлов |
| API-059 | `GET /api/products` | `verifyAdmin` + `products.view` | `products` | Проверить закупочные поля по ролям |
| API-060 | `GET /api/products/:id/stock-movements` | `verifyAdmin` + `inventory.view` | `stock_movements`, `products` | Проверить IDOR, лимит, соответствие product ID |
| API-061 | `PATCH /api/products/:id/stock` | `verifyAdmin` + `inventory.manage` | `products`, `stock_movements` | Проверить IDOR, отрицательные значения, concurrency, аудит |
| API-062 | `POST /api/products` | `verifyAdmin` + `settings.manage` | `products`, `product_approvals` | Проверить privilege escalation, валидацию, массовое назначение |
| API-063 | `DELETE /api/products/:id` | `verifyAdmin` + `settings.manage` | `products`, связанные approvals/stock | Проверить IDOR, историю движения и связанные записи |
| API-064 | `PUT /api/products/:id` | `verifyAdmin` + `settings.manage` | `products` | Проверить allowlist полей, закупочные данные, mass assignment |

### 3.6 Подбор масла и допуски — `bot/oil-routes.js`

| ID | Метод и маршрут | Доступ/идентичность | Объекты и операции БД | Security-проверка |
|---|---|---|---|---|
| API-065 | `GET /api/oil/by-vin` | Публичный + rate limit | `vin_lookup`, `api_cache`, внешний PartsAPI | Проверить VIN enumeration, PII, лимиты и cache key isolation |
| API-066 | `GET /api/oil/makes` | Публичный + rate limit | `to_vehicles`/справочник | Проверить размер ответа и cache |
| API-067 | `GET /api/oil/models` | Публичный + rate limit | Справочник моделей по make_id | Проверить ID enumeration и parent-child consistency |
| API-068 | `GET /api/oil/cars` | Публичный + rate limit | Справочник модификаций по model_id | Проверить ID enumeration и parent-child consistency |
| API-069 | `GET /api/oil/by-car` | Публичный + rate limit | `vehicle_fill_volumes`, `vehicle_oil_items` | Проверить подмену car_id и корректность связей |
| API-070 | `GET /api/oil/usage` | `verifyAdmin` + `settings.manage` | `api_request_log`/PartsAPI counters | Проверить чувствительность usage и роль |
| API-071 | `GET /api/products/:id/approvals` | `verifyAdmin` + `settings.manage` | `products`, `product_approvals` | Проверить IDOR и отсутствие товара |
| API-072 | `PUT /api/products/:id/approvals` | `verifyAdmin` + `settings.manage` | `products`, `product_approvals`; транзакционная замена | Проверить IDOR, product lock, лимиты/дубликаты и rollback |

### 3.7 Аналитика и системные маршруты

| ID | Метод и маршрут | Доступ/идентичность | Объекты и операции БД | Security-проверка |
|---|---|---|---|---|
| API-073 | `GET /api/analytics/shop` | `verifyAdmin` + `sales.view` | `orders`, `order items`, `products` | Проверить диапазон дат, агрегации, финансовую роль |
| API-074 | `GET /api/orders/kpi` | `verifyAdmin` + `sales.view` | `orders` | Проверить доступ ролей и отсутствие PII |
| API-075 | `GET /api/orders/stats` | `verifyAdmin` + `sales.view` | `orders` | Проверить границы дат, предыдущий период, максимальный период |
| API-076 | `GET /api/webhook-info` | Rate limit + `verifyAdmin` + `settings.manage` | Telegram getWebhookInfo | Проверить, что ответ не раскрывает секреты/лишние URL/служебные данные |

Итого в реестре: **76 HTTP-маршрутов/вариантов маршрутов** (включая admin page/static assets, webhook и health; параметризованные варианты считаются одной записью).

## 4. Telegram handlers и callback-поверхность (не REST)

Отдельно от HTTP API нужно инвентаризировать обработчики Telegram updates. Они вызываются через два webhook и могут выполнять те же операции с объектами.

| Область | Источник | Объекты | Что проверять |
|---|---|---|---|
| Клиентские команды и callbacks | `bot/bot.js`, setup modules | Заказы, рейтинг курьера, профиль, виджеты | Telegram user ID из update, принадлежность заказа/рейтинга, подпись и replay |
| Курьерские команды и callbacks | `bot/courier-bot.js`, `bot/setup-courier-bot.js` | Курьер, маршрут, остановка, фото, ETA, handoff | Привязка Telegram ID к активному курьеру; ownership маршрута/stop; старые inline buttons; callback replay |
| Админ-бот | `bot/setup-bot.js` и admin handlers | Отмена заказа, уведомления, административные действия | Роль/actor, allowlist chat/user ID, stale callback, повторный вызов |
| Widget callbacks | `bot/widgets.js`, `bot/widget-store.js`, webhook handler | Оценка курьера, Telegram message/chat | Подпись/сопоставление message_id + chat_id + order/stop; одноразовость и ownership |

**Статус:** handlers обнаружены, полная таблица callback_data и команд ещё не построена. Это отдельный обязательный блок BOLA-аудита, не считать его покрытым инвентаризацией HTTP.

## 5. DB adapter — полный список методов

Источник: `bot/db-adapter.js`. Методы ниже перечислены по текущим определениям класса. Доступ определяется вызывающим слоем: публичный API, admin API, Telegram handler, фоновый процесс или внутренний вызов. Сам DB adapter не является границей авторизации — вызывающий код обязан передавать подтверждённый user/courier/actor scope.

### 5.1 Клиенты и профили

- `getCustomerProfile(userId)`
- `upsertCustomerProfile(userId, profile)`
- `getBonusBalance(userId, client)`
- `getBonusSummary(userId)`
- `resolveReferrer(referrerId, buyerId, phone)`
- `getCustomerTurnover(userId)`
- `getLoyalty(userId)`
- `getOrdersByUser(userId, limit)`
- `hideOrdersForUser(userId, orderNumbers)`

Проверить: caller-supplied ID против authenticated Telegram ID; массив orderNumbers; исключение чужих данных; отсутствие методов, которые доверяют клиентскому owner ID.

### 5.2 Курьеры и активация

- `getCouriers()`
- `updateCourier(courierId, updates, expectedTelegramId)`
- `setCourierActive(courierId, isActive)`
- `archiveCourier(courierId)`
- `getCourierByTelegramId(telegramId)`
- `requestCourierReactivation(telegramId, token)`
- `approveCourierReactivation(courierId)`
- `activateCourier(courierId, token)`
- `createCourier(courier, options)`

Проверить: неизменяемость Telegram ID без отдельного разрешения; неактивный/архивный курьер; старые токены активации; гонки deactivate/reactivate; PII в ответах.

### 5.3 Рейтинги и маршруты

- `rateCourierForStop(stopId, courierId, telegramUserId, rating)`
- `rateCourierForOrder(orderNumber, telegramUserId, rating)`
- `getRoutes()`
- `getRoutesByDateAndCourier(date, courierId)`
- `getRouteById(routeId)`
- `getRouteByIdForCourier(routeId, courierId)`
- `recordRouteTransferRequest(routeId, expectedCourierId, reason, handoffLocation)`
- `transferRemainingRoute(options)`
- `createRoute(route)`
- `markRouteHandoffStopReceived(routeId, stopId, options)`
- `confirmRouteHandoff(routeId, options)`
- `acceptRouteStop(routeId, stopId, options)`
- `startRouteIfAllAccepted(routeId, options)`
- `getRouteStopAtClient(routeId, exceptStopId, expectedCourierId)`
- `setStopStage(stopId, stage, options)`
- `failDeliveryStop(stopId, reason, options)`
- `completeDeliveryStop(stopId, options)`
- `_refreshRouteCompletion(client, routeId)`
- `setStopEta(routeId, stopId, etaAt, told, expectedCourierId)`
- `activeRouteNumberForOrder(orderNumber)`
- `courierIdForOrder(orderNumber)`
- `updateStopPhoto(routeId, stopId, photoFileId, expectedCourierId)`

Проверить: route_id + courier_id + stop_id должны проверяться в одном согласованном SQL/transaction boundary; stop принадлежит route; route принадлежит активному courier; все переходы статусов допустимы; повторные callbacks идемпотентны; фото/ETA не принимаются по одному stop_id без owner scope.

### 5.4 Заказы и расчёты

- `getDaySummary()`
- `getFirstOrderDate()`
- `getOrderSeries(from, to)`
- `getKpi(nowOverride)`
- `getMoscowToday()`
- `getShopAnalytics(from, to)`
- `getOrderTotals(from, to)`
- `getOrdersPage(page, limit, sort, direction)`
- `getOrderCustomers()`
- `getOrders()`
- `createOrder(order)`
- `_createOrderOnce(order, state)`
- `_restoreStock(client, order)`
- `updateOrderStatus(orderId, status, options)`
- `cancelOrderByNumber(orderNumber)`
- `getOrderByOrderNumber(orderNumber)`
- `getOrderById(id)`
- `getOrderByNumber(orderId)`
- `deleteAllOrders()`
- `getOrderByIdempotencyKey(userId, key)`
- `getDayStats(date)`
- `getAnalytics(dateFrom, dateTo)`

Проверить: различать внутренний id и order_number; публичный caller не может задавать чужой owner; admin permission на чтение/изменение; destructive helper `deleteAllOrders()` не доступен через production API; idempotency key scoped к user; транзакции order+stock+bonus+outbox.

### 5.5 Промокоды, зоны, настройки

- `getSettings()`
- `getDiscountByCode(code)`
- `getZoneByCode(code)`
- `getZones()`

Проверить: какие методы меняют настройки напрямую; кто может менять промокоды/скидки/зоны; ограничения на поля/проценты/лимиты.

### 5.6 Товары и склад

- `getProducts()`
- `getProductById(id)`
- `getPublicCatalog()`
- `getAllProducts()`
- `getStockMovements(productId, limit)`
- `createProduct(product, options)`
- `updateProduct(id, product, options)`
- `seedProductsFromCatalog()`

Проверить: разделение публичных и внутренних полей; закупочные цены; product ID; отрицательные остатки; транзакции stock movement; удаления и ссылки из заказов; approval updates.

### 5.7 Внутренние методы и lifecycle

- `constructor()`
- `init()`
- `_detectPromoTable()`

Внутренние методы:
- `_grantReferralBonus(client, order)`
- `_undoBonuses(client, order)`

Проверить, что внутренние методы не вызываются с непроверенными объектами и не экспортируются в публичный API без нужды.

## 6. Прямые SQL-запросы вне DB adapter

Помимо `db-adapter.js`, маршруты и сервисы работают с PostgreSQL через `pool.query` / `client.query`. Эти операции должны учитываться в том же реестре, иначе аудит будет неполным.

| Файл | Таблицы/объекты | Основные операции | Статус |
|---|---|---|---|
| `bot/admin-auth.js` | `admin_users`, `admin_sessions`, `admin_login_attempts`, `admin_audit` | Login, session lookup/touch/revoke, password reset, staff CRUD, audit | INVENTORIED |
| `bot/workspace-calendar.js` | `workspace_items`, `admin_users` | Calendar SELECT, create, self-status update, manager update, soft cancel | INVENTORIED |
| `bot/oil-routes.js` | `products`, `product_approvals` | Read approvals, transactional replace | INVENTORIED |
| `bot/courier-bot.js` | Routes/orders/stops/couriers/products/stock/outbox | Admin API, direct SQL and DB adapter calls | INVENTORIED |
| `bot/bot.js` | Profiles/catalog/order/webhook | Profile read/write, order validation and orchestration | INVENTORIED |
| `bot/partsapi-cache.js` | `api_cache`, `api_request_log` | External API cache and request accounting | INVENTORIED |
| `bot/outbox.js`, `bot/notify-queue.js` | `notification_outbox` | Claim/retry/send/mark completion | INVENTORIED |
| `bot/widget-store.js`, `bot/widgets.js` | `widget_messages`, orders/stops | Persist widget/message references, resolve callbacks | INVENTORIED |
| `bot/product-image-storage.js` | S3-compatible object storage | Signed upload/download URLs | INVENTORIED |

**Следующий технический проход:** извлечь каждое выражение `pool.query`/`client.query` из перечисленных файлов, связать с вызывающим API/handler и добавить SQL owner predicate (например `user_id = authenticated_user`, `courier_id = authenticated_courier`, `assigned_to = req.admin.userId`) либо объяснение, почему операция административная/глобальная.

## 7. Таблицы PostgreSQL и объекты хранения

Таблицы, создаваемые/мигрируемые в `bot/db.js` (список по DDL и ALTER в текущем файле):

- `couriers`
- `delivery_routes`
- `route_stops`
- `delivery_zones`
- `orders`
- `products`
- `customer_profiles`
- `app_flags`
- `app_settings`
- `bonus_ledger`
- `notification_outbox`
- `route_transfer_events`
- `widget_messages`
- `promo_codes`
- `api_cache`
- `api_request_log`
- `admin_sessions`
- `admin_audit`
- `admin_login_attempts`
- `to_vehicles`
- `vehicles`
- `vin_lookup`
- `vehicle_fill_volumes`
- `vehicle_approvals`
- `vehicle_oil_items`
- `product_approvals`
- `user_garage`
- `stock_movements`
- `loyalty_tiers`
- `admin_users`
- `workspace_items`

Отдельно проверить миграции, ограничения FK/UNIQUE/CHECK, индексы по owner columns, каскады удаления и соответствие фактической production schema этой декларации. В списке могут быть таблицы, созданные иными сервисами/миграциями — это нужно сверить с реальной БД, а не считать DDL-файл единственным источником истины.

Объекты вне PostgreSQL:
- S3-compatible bucket для изображений товаров;
- Telegram messages/callbacks/webhook updates;
- внешние PartsAPI/geocoder/OSRM endpoints.

## 8. Существующие тесты, связанные с безопасностью и границами доступа

Файлы, найденные в `test/`:
- `admin-api-rbac.pg.test.js`
- `admin-dashboard-rbac.pg.test.js`
- `admin-order-visibility.test.js`
- `admin-product-visibility.test.js`
- `admin-dispatch-visibility.test.js`
- `admin-auth.pg.test.js`
- `admin-staff-auth.pg.test.js`
- `courier-access.test.js`
- `courier-guard.pg.test.js`
- `courier-reactivation.pg.test.js`
- `route-service.pg.test.js`
- `route-transfer.pg.test.js`
- `route-lock-order.pg.test.js`
- `complete-delivery-concurrency.pg.test.js`
- `order-api.pg.test.js`
- `order-history.pg.test.js`
- `loyalty.pg.test.js`
- `referral-api.pg.test.js`
- `workspace-calendar.pg.test.js`
- `widgets.pg.test.js`
- `product-image-storage.test.js`
- `telegram-auth.test.js`

Для каждого теста ещё нужно установить точные assertions. Само имя файла не подтверждает, что он проверяет конкретный negative case. В следующей редакции добавим ссылку на тест/describe/test case и отметим реальные покрытые сценарии.

## 9. Приоритетный список дальнейшей работы

### P0 — закрыть до объявления IDOR/BOLA-аудита завершённым
1. Дособрать полную карту Telegram callback_data/команд для client, courier и admin bots.
2. Пройти каждый DB adapter method до всех callers и отметить доверенную identity/permission.
3. [x] Выполнить grep-level scan всех `.query(` callsites в runtime `bot/` модулях и статически проверить обнаруженные direct SQL surfaces (30.11.2026); полноценный AST scan и поиск динамически алиасированных query wrappers остаются дополнительным GAP.
4. [x] Проверить API-028 self-update workspace и API-029 soft-cancel на горизонтальное/вертикальное повышение прав (30.11.2026); ownership predicate, manager permission gate и PostgreSQL negative tests подтверждены.
5. [x] Статически проверить API-033 outbox retry, API-046 order detail и API-058 product image signed URL (30.11.2026); HTTP integration tests для image endpoints остаются GAP.
6. [x] Статически проверить API-055/056 статус и назначение заказа, включая существующие транзакционные и конкурентные regression tests (30.11.2026); расширение тестовой матрицы остаётся отдельной задачей.
7. Построить матрицу ролей для всех admin endpoints и всех mutating operations.
8. Добавить отрицательные PostgreSQL-тесты: чужой user, чужой courier, чужой route, stop из другого route, чужой product/order, отключённый сотрудник, недостаточная роль, stale callback.

### P1 — после полного реестра
1. Проверить поля, возвращаемые каждому endpoint (PII/data minimization).
2. Проверить rate limit и abuse сценарии для публичных VIN/PartsAPI и image endpoints.
3. Проверить webhook replay/idempotency и callback ownership.
4. Проверить object storage keys и presigned URL policy.
5. Сверить production schema и миграции с DDL в репозитории.

### Отложено до подготовки запуска
- Локализация/перенос первичного хранения ПДн в РФ.
- Production backup, S3 backup destination, расписание и restore drill.
- Финальная проверка юридических оснований обработки/трансграничной передачи.

## 10. Definition of Done для API/DB security inventory

Реестр можно считать завершённым, когда:
- все HTTP routes, webhooks и Telegram callbacks перечислены;
- каждый endpoint связан с вызываемыми DB methods и прямыми SQL statements;
- для каждой операции указаны субъект, роль/permission, объект и owner predicate;
- все операции изменения имеют negative tests на чужой объект и недостаточную роль;
- для каждой DB method перечислены все callers;
- destructive/admin/global operations отделены от пользовательских;
- таблицы и S3 objects сопоставлены с API и callback handlers;
- все неразрешённые места помечены `GAP`, без предположения о безопасности.

## 11. Технические источники

- `bot/bot.js`
- `bot/courier-bot.js`
- `bot/admin-auth.js`
- `bot/admin-permissions.js`
- `bot/workspace-calendar.js`
- `bot/order-history-routes.js`
- `bot/referral-routes.js`
- `bot/loyalty-routes.js`
- `bot/oil-routes.js`
- `bot/order-stats.js`
- `bot/webhook-info-route.js`
- `bot/db-adapter.js`
- `bot/db.js`
- `bot/partsapi-cache.js`
- `bot/outbox.js`
- `bot/notify-queue.js`
- `bot/widgets.js`
- `bot/widget-store.js`
- `bot/product-image-storage.js`
- `test/**/*.test.js`


## 12. Трассировка DB adapter → callers (этап 1)

Снимок трассировки: `main` после merge PR #294, commit `5159dc77e81c8868928bc496643226c6e05b5e96`.
Проверены определения методов в `bot/db-adapter.js` и прямые callsites в `bot/bot.js`, `bot/courier-bot.js`, `bot/route-service.js`, `bot/order-history-routes.js`, `bot/referral-routes.js`, `bot/loyalty-routes.js`, `bot/order-stats.js`, `bot/summary.js`, `bot/route-date.js`, `bot/tracker.js`. Это первый проход по прямым вызовам, не доказательство отсутствия динамических/косвенных вызовов.

### 12.1 Пользовательские данные — owner берётся из Telegram identity

| DB method | Caller | Идентичность / scope в caller | SQL scope / предварительный статус |
|---|---|---|---|
| `getCustomerProfile` | `bot/bot.js:909–912` | `authenticatedTelegramUser(req).id` после проверки Telegram initData | `WHERE user_id = $1`; STATIC_REVIEWED |
| `upsertCustomerProfile` | `bot/bot.js:922–927` | тот же authenticated user; ID не берётся из body | INSERT/UPSERT по user_id; STATIC_REVIEWED |
| `getOrdersByUser` | `bot/order-history-routes.js:9` | `user.id` из authenticatedTelegramUser | `WHERE user_id = $1`; STATIC_REVIEWED |
| `hideOrdersForUser` | `bot/order-history-routes.js:45` | `user.id` из authenticatedTelegramUser; номера заказов — только selector, не owner | UPDATE содержит одновременно `user_id = $1` и order_number; только терминальные статусы; STATIC_REVIEWED |
| `getBonusSummary` | `bot/referral-routes.js:12` | authenticated Telegram user | все три выборки ledger ограничены user_id; STATIC_REVIEWED |
| `getBonusBalance` | `bot/bot.js:335` | userId получен из подтверждённого Telegram-пользователя при расчёте заказа | `bonus_ledger.user_id = $1`; STATIC_REVIEWED |
| `getLoyalty` / `getCustomerTurnover` | `bot/bot.js:295`, `bot/loyalty-routes.js:8` | authenticated Telegram user | turnover query ограничен `orders.user_id`; STATIC_REVIEWED |
| `resolveReferrer` | `bot/bot.js:310`, `bot/referral-routes.js:41` | buyer ID — authenticated Telegram user; referrer code — входной параметр | проверяет существование buyer и сопоставляет referral data; STATIC_REVIEWED |
| `getOrderByIdempotencyKey` | `bot/bot.js:1003` | userId берётся из уже проверенных данных заказа | SQL scope одновременно по user_id и idempotency_key; STATIC_REVIEWED |
| `createOrder` | `bot/bot.js:610` | `v.data.userId = msg.from.id` до вызова DB adapter; валидатор получает Telegram sender | запись заказа использует переданный server-side user_id; тест `test/order-api.pg.test.js` подменяет body.userId и проверяет, что владельцем остаётся ID из подписанного initData; TESTED для данного сценария |

Тестовые подтверждения:
- `test/order-history.pg.test.js`: два разных Telegram пользователя; чужие заказы не попадают в историю; попытка скрыть чужой заказ пропускается; проверяются 401 для отсутствующей/поддельной подписи и минимизация полей ответа.
- `test/order-api.pg.test.js`: отсутствующий/неверный initData отклоняется; body.userId не меняет владельца заказа; массовый DELETE заказов через публичный API возвращает 404.

### 12.2 Курьеры и маршруты — Telegram sender → courier row → route ownership

| DB method / группа | Caller | Проверка субъекта / объекта | Предварительный статус |
|---|---|---|---|
| `getCourierByTelegramId` | `bot/courier-bot.js` — множество callback/message handlers | Telegram ID берётся из `msg.from.id` / `query.from.id`; сам метод делает `SELECT * FROM couriers WHERE telegram_id = $1` и **не фильтрует** active/archive | GAP: проверить каждый callsite, что до чтения адресов/изменения состояния проверяются active/archive и ownership |
| `getRouteByIdForCourier` | `bot/courier-bot.js` — карточки, callbacks, ETA, фото; `bot/route-service.js` | SQL одновременно требует `dr.id = routeId`, `dr.courier_id = courierId`, активного и неархивного courier | STATIC_REVIEWED |
| `getRouteById` | `bot/courier-bot.js` и admin handlers | Сам метод не имеет owner predicate и возвращает stops вместе с персональными полями; должен вызываться только после courier ownership gate или admin permission | GAP: отдельно проверить каждый callsite, особенно callback handoff/transfer и route admin endpoints |
| `updateCourier` | `bot/courier-bot.js:1323` | самообслуживание передаёт courierId из сохранённого conversation state и Telegram ID текущего отправителя | SQL требует совпадения одновременно id и telegram_id, active=true, archived_at IS NULL; разрешены только vehicle_type и license_plate; STATIC_REVIEWED |
| `setCourierActive`, `archiveCourier`, `approveCourierReactivation` | admin routes `bot/courier-bot.js:1529, 1545, 1561` | `verifyAdmin` + `staff.manage` | DB methods не принимают actor/role и полагаются на HTTP middleware; STATIC_REVIEWED на маршруте, нужны негативные тесты на IDOR/role |
| `requestCourierReactivation` | `bot/courier-bot.js:287` | Telegram ID текущего пользователя; token генерируется сервером | SQL ищет запись по Telegram ID и блокирует строку; STATIC_REVIEWED |
| `activateCourier` | `bot/courier-bot.js:122` | ID и token из activation flow | UPDATE требует совпадения courier ID + activation_token + inactive; STATIC_REVIEWED |
| `createCourier` | `bot/courier-bot.js:1293` | административный/регистрационный flow; нужно проверить полный state transition и actor | GAP: caller/роль и ограничения на telegram_id/activation_token проверить отдельно |
| `recordRouteTransferRequest` | `bot/courier-bot.js:1272` | courier и route получены из проверенного текущего маршрута | DB проверяет route owner и активного courier; STATIC_REVIEWED |
| `transferRemainingRoute` | `bot/route-service.js:145` → `db.transferRemainingRoute` | sourceRouteId/sourceCourierId и targetCourier поступают из route transfer flow; admin endpoint также имеет `verifyAdmin + routes.manage` | транзакционно проверяются source owner, active source/target, target availability и stop membership; STATIC_REVIEWED, нужны negative tests для подмены source/target IDs |
| `createRoute` | `bot/route-service.js:74` | вызывается сервисом сборки маршрута; admin endpoint требует `routes.manage` | DB проверяет существование/доступность курьера и блокирует заказы/остановки в транзакции; STATIC_REVIEWED |
| `markRouteHandoffStopReceived`, `confirmRouteHandoff` | `bot/courier-bot.js:617, 636` | Telegram sender → courier ID → expectedCourierId | DB проверяет route.courier_id, active courier, stop belongs to route; STATIC_REVIEWED |
| `acceptRouteStop`, `startRouteIfAllAccepted`, `getRouteStopAtClient`, `setStopStage`, `failDeliveryStop`, `completeDeliveryStop`, `setStopEta`, `updateStopPhoto` | `bot/courier-bot.js` delivery callbacks/conversation handlers; ETA также `bot/route-service.js` | callback flow сначала проверяет текущего курьера и `getRouteByIdForCourier`; mutators получают expectedCourierId, а status-stage/completion/failure также expectedRouteId | DB mutators с переданным scope проверяют владельца маршрута и активность курьера; STATIC_REVIEWED для проверенных вызовов, требуется negative test matrix по каждому действию |
| `rateCourierForStop` | `bot/bot.js:476` | Telegram callback sender ID передаётся как telegramUserId | DB join связывает stop → route → order owner и проверяет courierId; STATIC_REVIEWED |
| `rateCourierForOrder` | `bot/tracker.js:79` | widget query: from.id должен совпасть с chat.id; widget message должен соответствовать chat/message; затем order.user_id должен совпасть с from.id и заказ быть доставлен | предварительная проверка есть в tracker; требуется подтвердить внутренний SQL owner predicate и добавить отдельный negative test; GAP |

### 12.3 Административные и глобальные DB methods

| DB methods | Caller / gate | Замечание |
|---|---|---|
| `getCouriers`, `getRoutes` | admin endpoints: `verifyAdmin` + `routes.manage` или `staff.manage`; затем response filtering | DB возвращает широкие строки; безопасность ответа зависит от `filterCouriersForRole`/`filterRoutesForRole`; проверить PII и activation_token |
| `getOrdersPage`, `getOrderCustomers`, `getOrders`, `getOrderById` | admin endpoints `orders.view`, `customers.view`, `settings.manage`/dispatch | методы не имеют owner predicate; допустимо только при подтверждённой роли и field filtering |
| `updateOrderStatus` | `bot/courier-bot.js:1761` admin API через `verifyAdmin + requireOrderStatusPermission`; `bot/bot.js:522` — callback ограничен `ADMIN_CHAT_ID` | DB защищает переходы статусов и транзакционные побочные эффекты, но не проверяет actor/permission самостоятельно |
| `getDayStats`, `getAnalytics` | `bot/courier-bot.js` admin dispatch/analytics; `getKpi`, `getShopAnalytics`, `getOrderSeries`, `getOrderTotals` — `bot/order-stats.js` | административные агрегаты; проверить role matrix и допустимые диапазоны дат |
| `getProducts`, `getAllProducts`, `getStockMovements`, `createProduct`, `updateProduct` | `bot/courier-bot.js` product/stock routes с `verifyAdmin` + permission; валидация через `product-validation.js`, response filtering по роли | DB adapter не проверяет роль; закупочные поля и складские поля должны оставаться за соответствующими permissions |
| `getProductById`, `getPublicCatalog` | `bot/bot.js` public order/catalog flow | публичный каталог использует явный SELECT allowlist; `getProductById` возвращает активный товар целиком и требует проверить, что вызывающий public flow использует только разрешённые поля |
| `getSettings`, `getDiscountByCode`, `getZoneByCode`, `getZones`, `getLoyaltyTiers` | серверные order/referral/loyalty flows или admin settings endpoints | глобальные справочные данные; проверить отсутствие приватных ключей/секретов в settings |
| `getDaySummary` | `bot/summary.js` background/admin summary service | внутренний агрегат, не пользовательский endpoint |
| `deleteAllOrders` | прямой HTTP route не найден; тест `test/order-api.pg.test.js` подтверждает 404 для `DELETE /api/orders` | destructive helper остаётся методом singleton DB adapter; GAP: ограничить экспорт/доступ и добавить тест, что production handlers не могут его вызвать |
| `seedProductsFromCatalog` | `bot/bot.js:1103` startup/init flow | служебная операция первичного наполнения, должна оставаться вне пользовательских endpoints |

### 12.4 Подтверждённые механизмы и оставшиеся пробелы

Подтверждено чтением кода:
- Telegram user-scoped API получает user ID через `authenticatedTelegramUser`, а не из произвольного query/body.
- SQL истории заказов и сокрытия заказов включает `user_id` в WHERE.
- `getRouteByIdForCourier` включает route ID, courier ID и active/archive predicate в одном SQL.
- `updateCourier` ограничивает самообслуживание одновременно courier ID + Telegram ID и allowlist двух полей.
- Курьерские mutators для этапов/доставки принимают expectedCourierId/expectedRouteId; проверенные callsites передают эти параметры.
- `updateOrderStatus` ограничивает допустимые переходы и выполняет складские/маршрутные изменения в транзакции; actor authorization находится на вызывающем слое.

Открытые GAP:
1. Для всех callsites `getCourierByTelegramId` доказать проверку active/archive до любого действия; сам метод возвращает и архивные/неактивные записи.
2. Сам `getRouteById` остаётся unscoped helper; проверенные текущие callsites защищены admin permission либо успешным `confirmRouteHandoff`. Добавить negative test, чтобы случайный новый caller не использовал helper без owner/admin gate.
3. `getProductById` в проверенном callsite используется серверным валидатором заказа только для получения цены/имени/объёма и не возвращается клиенту целиком; оставить отдельную проверку, что все будущие callers не сериализуют raw row.
4. Проверить `getCouriers`/широкие admin выборки: activation_token, Telegram IDs, телефоны и role-based response filters.
5. Проверить `createCourier`, `deleteAllOrders` и все методы без actor аргумента на невозможность вызова из неавторизованного контекста.
6. Owner SQL внутри `rateCourierForOrder` подтверждён: WHERE содержит одновременно order_number и orders.user_id = telegramUserId; tracker также связывает widget message/chat/from и owner. Добавить отдельный negative test для чужого user/widget и stale widget.
7. Проверить production-конфигурацию TRUST_CLIENT_PRICES: код завершает процесс при NODE_ENV=production и TRUST_CLIENT_PRICES=true; дополнительно подтвердить это конфигурационным тестом.
8. Сопоставить каждый метод с конкретными assertions теста; не считать тест покрытием только по имени файла.

## 13. Следующий пакет тестов — DB adapter caller scope

- [ ] Два Telegram пользователя: подмена userId в body/query не даёт прочитать профиль, бонусы, loyalty, историю и idempotency result другого пользователя.
- [ ] Чужой/архивный/неактивный courier не может читать маршрут, адреса, телефоны, фото, ETA или менять stop state.
- [ ] Чужой routeId + stopId из другого route не проходит для accept/enroute/arrived/fail/complete/handoff/photo/ETA.
- [ ] Подмена courierId/sourceRouteId/targetCourierId при передаче маршрута отклоняется без побочных записей.
- [ ] `getOrderById` и `updateOrderStatus` недоступны ролям без соответствующих permissions; тестировать существующий и чужой order ID.
- [ ] Публичные product endpoints не раскрывают cost_price, supplier, internal notes и иные внутренние поля.
- [ ] Widget rating: чужой chat/from, чужой order, stale widget и повторная оценка отклоняются.
- [ ] `deleteAllOrders` не вызывается ни одним production route/handler; destructive helper изолирован от runtime API.


Дополнительная проверка конфигурации цен:
- `bot/bot.js` задаёт `TRUST_CLIENT_PRICES` только при точном значении `true`.
- Если одновременно `NODE_ENV=production` и `TRUST_CLIENT_PRICES=true`, процесс завершает запуск с SECURITY error.
- В обычном режиме цена/имя/объём товара берутся через `getProductById(productId)` из PostgreSQL; входная цена клиента не используется.
- Статус: STATIC_REVIEWED; отдельный тест на production fail-fast ещё не найден и остаётся GAP.


Уточнение по callsites широких методов:
- `getRouteById`: проверенные callsites — admin transfer/optimize endpoints под `verifyAdmin` + permission; courier handoff callback вызывает метод только после успешного `confirmRouteHandoff`, который проверяет expectedCourierId и route ownership. В проверенных callsites не найдено прямого неограниченного чтения маршрута курьером, но сам метод остаётся unscoped helper.
- `getProductById`: проверенный public order flow использует запись только внутри server-side validateOrder для чтения price/name/volume и формирует cleanItems; raw DB row не отправляется клиенту. Не использовать этот метод напрямую в public JSON response.
- `getCouriers`: `/api/admin/couriers` явно исключает activation_token и Telegram ID; `/api/couriers` и route responses проходят role filters. Остаётся проверить assertions для всех ролей и внутренних consumers.
- `getCourierByTelegramId`: DB method возвращает неактивные/архивные записи; оба runtime callsite проверяют активность: `getActiveCourier` использует общий `isActiveCourier` (is_active=true и archived_at IS NULL), а `requireActiveCourier` — `getCourierAccessMessage`. Добавлен regression test для противоречивой записи `is_active=true + archived_at IS NOT NULL`. Статус: TESTED для этого edge case; сам DB helper по-прежнему намеренно возвращает архивную запись для /start/reactivation flow.


## 14. Прямые SQL-операции вне DB adapter — первый проход

Снимок исходников: main commit `ee000eae73fec828ab462466e66403b2f4fab49c` (после merge PR #295).
Проверены прямые `pool.query` / `client.query` в активных runtime-модулях: `outbox.js`, `partsapi-cache.js`, `admin-dashboard.js`, `workspace-calendar.js`, `admin-auth.js`, `oil-routes.js`, `cancel-flow.js`, `tracker.js`, `courier-bot.js`. Тестовые фикстуры и архивные файлы не рассматриваются как runtime API. Это первый проход, не исчерпывающий AST-реестр всех SQL-вызовов.

### 14.1 Публичные/справочные SQL операции

| Файл / операция | Доступ | Данные и scope | Предварительная оценка |
|---|---|---|---|
| `oil-routes.js:25-29` — VIN / makes / models / cars / by-car | Публичные GET + rate limit | Каталог автомобилей и рекомендации масел; не содержит персональных записей пользователей | NOT_APPLICABLE к IDOR; проверить rate-limit abuse, VIN privacy/logging и ограничение ответа |
| `partsapi-cache.js` — `api_cache`, `api_request_log`, `vehicles`, `vin_lookup`, `vehicle_*` | Внутренний сервис, вызывается oil catalog routes | Cache key параметризован; VIN lookup по VIN; данные каталога внешнего PartsAPI | STATIC_REVIEWED для SQL injection (параметры); проверить enumeration/retention VIN и объём ответа |
| `oil-routes.js:33-67` — product approvals | `verifyAdmin` + `settings.manage` | SELECT/UPDATE product_approvals по product_id; PUT блокирует родительский product FOR UPDATE и заменяет approvals транзакционно | TESTED: `test/admin-api-rbac.pg.test.js` проверяет GET/PUT role gates, 403 без изменения реального товара, некорректные payload и конкурентную замену |


**Approved access policy (owner decision, 29.11.2026):** оператор имеет право просматривать агрегированные складские показатели рабочего календаря (`stockMovements`, `qtyIn/qtyOut`) через `workspace.view`, даже если у него нет `inventory.view`. Это намеренное исключение для оператора, который по рабочей видимости практически приравнен к администратору. Право просмотра показателей не даёт права изменять остатки, проводить складские движения или управлять товарами. Интеграционный тест `test/workspace-calendar.pg.test.js` уже подтверждает наличие показателей у оператора и отсутствие финансовых сумм.

### 14.2 Административные SQL операции

| Файл / операция | Gate | Scope / минимизация | Предварительная оценка |
|---|---|---|---|
| `admin-dashboard.js:18-109` | `verifyAdmin` + `dashboard.view` | Сводка и последние заказы; customerName удаляется без `customers.view`, total — без `sales.view`; складские поля — только при inventory/products permission | TESTED: `test/admin-dashboard.test.js` + `test/admin-dashboard-rbac.pg.test.js` проверяют финансовые поля, имена клиентов, складские поля и `Cache-Control: no-store` по ролям |
| `workspace-calendar.js:95-103` staff | `verifyAdmin` + `workspace.manage` | Только активные сотрудники: id/display_name/role | STATIC_REVIEWED |
| `workspace-calendar.js:108-205` calendar | `verifyAdmin` + `workspace.view` | workspace_items фильтруются: manager видит всё, остальные — назначенные им задачи и company_visible события; amount становится NULL без `sales.view` | STATIC_REVIEWED для workspace item scope. GAP: агрегаты stock_movements и складские метрики выдаются всем с workspace.view без явной проверки inventory.view; решить, должны ли они быть скрыты/обнулены по permission |
| `workspace-calendar.js:209-254` create | `verifyAdmin` + `workspace.manage` | created_by берётся из req.admin.userId; assignedTo проверяется на существующего активного сотрудника; транзакция | TESTED: `test/workspace-calendar.pg.test.js` проверяет, что `created_by` берётся из сессии, а сотрудник не может создать запись |
| `workspace-calendar.js:255-309` patch | `verifyAdmin`; manager требует workspace.manage, иначе только workspace.update_self + единственное поле status + WHERE id AND kind='task' AND assigned_to=req.admin.userId | SELF UPDATE имеет owner predicate; manager update — глобальный scope по ID, разрешён только менеджеру | TESTED: `test/workspace-calendar.pg.test.js` проверяет чужую задачу (404), non-task (404), запрет дополнительных полей и отсутствие частичной записи |
| `workspace-calendar.js:311+` delete | `verifyAdmin` + `workspace.manage` | soft cancel по item ID | TESTED: `test/workspace-calendar.pg.test.js` проверяет 403 для отмены записи сотрудником и неизменность задачи |
| `admin-auth.js` login/session/staff | Login публичный с throttling/password verification; остальные admin routes — verifyAdmin + соответствующие staff.manage | Sessions привязаны к staff_user_id; обновление роли/активности блокирует таблицу и отзывает сессии; self-demotion и отключение последнего admin запрещены | TESTED: `test/admin-staff-auth.pg.test.js` и `test/admin-api-rbac.pg.test.js` покрывают отзыв сессии, смену роли/активности, гонки, last-admin guard и запрет staff ID mutations |
| `courier-bot.js` system-status/outbox retry | `settings.manage` | Outbox retry выбирает только failed row по ID; системная статистика агрегирована | STATIC_REVIEWED; проверить retry чужого/неподходящего сообщения и недоступность для низших ролей |

### 14.3 Внутренние транзакции / фоновые операции

| Файл / операция | Источник доверия | Scope / оценка |
|---|---|---|
| `outbox.js` resolve/edit stop message | Только внутренний notification worker; stop ID приходит из сохранённой outbox row, не из HTTP запроса | SQL SELECT/UPDATE по stop ID без owner predicate допустим только при доказанном запрете внешнего создания/изменения outbox payload. GAP: проверить все enqueue callsites, retry API и payload integrity; запретить произвольный edit_stop_id/payload для обычных ролей |
| `cancel-flow.js` queueCancelNotices | Внутренний вызов внутри транзакции смены статуса заказа | Выборка остановок по order_number из server-side order; изменения маршрута и уведомления производны от отмены заказа. `checkStopActive(pool, stopId)` сам по себе не проверяет owner, но в courier callback вызывается после route ownership gate. STATIC_REVIEWED при сохранении этого порядка |
| `tracker.js` widget rating | Telegram widget_query | Сверяет from.id с chat.id, widget по chat/message, owner заказа по user_id и доставленный статус; затем DB повторно проверяет owner в rateCourierForOrder | STATIC_REVIEWED; GAP: отдельные негативные tests чужой chat/from, чужой order, stale widget и повторная оценка |
| `courier-bot.js:142` order lookup | Внутренний обработчик курьерского чата | SELECT order id по order_number; использовать только после проверки, что номер относится к маршруту текущего курьера | GAP: проверить локальный контекст вызова и наличие ownership gate до выдачи/действия |
| `courier-bot.js:1444-1478` system status | `verifyAdmin` + `settings.manage` | Только диагностические агрегаты/последние ошибки outbox; может содержать текст last_error | GAP: проверить редактирование/маскирование чувствительных данных в last_error и ограничение доступа |
| `admin-auth.js` cleanup и `partsapi-cache.js` cache writes | Фоновые задачи/внутренние сервисы | Удаление старых логов/сессий и обновление cache tables | NOT_APPLICABLE к IDOR; проверить ограничение доступа к запуску этих функций и retention policy |

### 14.4 Подтверждённые находки и задачи

Подтверждено чтением кода:
- В runtime найдено несколько прямых SQL-поверхностей вне DB adapter; их нельзя исключать из общего реестра.
- Публичные oil endpoints работают со справочником автомобилей/масел, а не с заказами/профилями.
- Calendar self-update ограничивает UPDATE одновременно по item ID, kind='task' и assigned_to текущего сотрудника; остальные поля не принимаются.
- Calendar list ограничивает персональные workspace items по назначению/видимости; сумма скрывается без sales.view.
- Tracker rating проверяет Telegram sender/chat, message binding, owner заказа и delivered status; rateCourierForOrder повторяет owner check в DB.
- Outbox worker выполняет SQL по stop ID из внутренней очереди; безопасность зависит от доверенности producer'ов очереди.

Открытые GAP:
1. Проверить роль workspace.view без inventory.view: не должны ли stock movements / qtyOut / qtyIn быть скрыты.
2. Добавить RBAC negative tests для product approvals, dashboard projections, workspace endpoints и admin staff/session endpoints.
3. Проследить все producer'ы notification_outbox: кто может задать edit_stop_id, edit_ref, payload и target chat; retry endpoint не должен позволять менять адресата/содержимое.
4. Проверить контекст `courier-bot.js:142`: order_number lookup должен происходить только после проверки, что заказ входит в маршрут текущего курьера.
5. Проверить маскирование `notification_outbox.last_error` в system-status и логах.
6. Добавить отрицательные widget tests: чужой from/chat, чужой order, stale widget, повторная оценка.
7. Подтвердить полный перечень прямых SQL вызовов автоматическим AST/grep scan по runtime каталогу; текущий перечень — первый проход.


## 15. Проверка конкретных SQL callsites и producers — второй проход

Снимок: main после merge PR #296; branch `security/direct-sql-callsite-review`. Проверка дополнила раздел 14 по фактическим callers. Это статический анализ исходников, не runtime penetration test.

### 15.1 Уточнения и исправления предыдущего прохода

- `bot/oil-catalog.js` также содержит прямые SQL: `listTypes()` upsert'ит справочные модификации в `to_vehicles`; `activeProducts()` читает только активные товары и их публичные approvals; `selectionByType()` читает `to_vehicles` и cache diagnostics по переданному typeId. Все параметры передаются bind-параметрами. Это справочные/публичные данные, не пользовательские объекты; остаются лимиты, enumeration и объём ответа.
- Вызов `courier-bot.js` с поиском заказа по `order_number` в контексте фрагмента находится в callback-обработчике **adminBot**, перед ним проверяется `isTrustedAdmin(query.from?.id)`. Это не courier handler и не доказательство отсутствия route ownership у курьера. Предыдущая формулировка раздела 14.3 о «курьерском обработчике» для этого конкретного SQL была неточной; оценивать его следует как admin-only callback. Дополнительно проверить, что старые cancel callback_data не обходят эту проверку.
- В `workspace-calendar.pg.test.js` уже есть assertion, что operator получает числовые stock indicators. В `admin-permissions.js` operator имеет `workspace.view`, но не `inventory.view`; warehouse имеет оба разрешения. Поэтому выдача `stock_movements` (включая qtyOut/qtyIn) оператору подтверждена тестом как текущее поведение, а не случайная недокументированная выдача. Это **policy decision**, а не подтверждённая уязвимость: владелец должен решить, допустимо ли показывать оператору объёмы складских движений без inventory.view. Не ломать существующий тест без решения.

### 15.2 Outbox producers — прослеженные цепочки

| Producer | Данные, записываемые в очередь | Контекст доверия / проверка |
|---|---|---|
| `route-service.js` | `onSent.stopId`, target courier chat, текст/кнопки назначения | Создание маршрута вызывается admin route API после `verifyAdmin + routes.manage`; order IDs и courier проверяются сервисом/DB transaction. `onSent.stopId` — ID созданной остановки этого маршрута |
| `cancel-flow.js` | `editStopMessage: stop.id`, edit markup | Внутренний flow отмены заказа; stop выбирается по order number из server-side order, а сообщение редактируется после отмены. `supersede(assign:stopId)` не даёт отправить уже неактуальное назначение |
| `route-sheet.js` | `editRef: route:<id>` | Перед формированием карточки `loadSheet` связывает route_id с `courier_id = expectedCourierId` и активным/неархивным courier; проверять каждый caller, что expectedCourierId взят из аутентифицированного Telegram courier, а не из body |
| `tracker.js` | `editRef: tracker:<orderNumber>` | Изменение карточки инициируется server-side order lifecycle или widget rating; widget rating проверяет sender/chat/message и owner заказа |
| `summary.js` | `editRef: summary:<chatId>` | Сводка админского бота; producer вызывается после trusted-admin check в команде /summary |

Найденные runtime producers задают outbox fields из внутренних сервисов. В просмотренных маршрутах не обнаружен публичный HTTP endpoint, позволяющий произвольно передать `edit_stop_id`, `edit_ref`, `on_sent` или произвольный target chat напрямую. Это снижает риск, но не заменяет тест на retry API: retry должен только переотправлять уже сохранённую строку и не принимать новый payload/recipient.

### 15.3 Текущие выводы

- SQL из `oil-catalog.js` и `oil-routes.js` использует параметризованные значения; публичная поверхность относится к справочным данным и внешнему PartsAPI, а не к owner-scoped заказам.
- Административный callback отмены заказа проходит trusted-admin gate до SQL lookup и смены статуса.
- Основной остаточный вопрос по календарю — согласовать бизнес-политику видимости stock movement aggregates для роли operator без `inventory.view`.
- Outbox producers прослежены до основных внутренних сервисов; остаётся проверить полный call graph `queue.notify/notifyWidget/editWidget`, а также негативные сценарии retry API и route-sheet expectedCourierId.
- Статический поиск GitHub не является гарантированным AST-полным сканированием. Нужен локальный скрипт/AST scan по runtime source с исключением tests, docs и archive.

### 15.4 Следующие тесты

1. Отдельный admin callback test: не-trusted Telegram sender с поддельным `cancel_<id>` не вызывает SQL update и не меняет заказ.
2. Retry API: низшая роль получает 403; неизвестный ID и строка не в failed status не отправляются; запрос не может подменить payload, bot или chat_id.
3. Route sheet: отсутствующий/чужой/архивный courier и подмена expectedCourierId не дают получить карточку/адреса.
4. Workspace policy: получить решение владельца по stock indicators для operator; затем закрепить выбранную политику тестом.
5. Widget rating: чужой from/chat, чужой order, stale widget и повторная оценка.
6. Полный AST/grep scan всех runtime SQL вызовов и проверка новых модулей, отсутствующих в текущем списке.


## 16. Telegram callbacks, команды и webhook — security review

Снимок исходников: main после merge PR #302, commit `b1b97cae2866dca9c257cdd11e5cd2ebe46cff50`. Проверены `bot/bot.js`, `bot/courier-bot.js`, `bot/courier-chat-guard.js`, `bot/courier-access.js`, `bot/courier-conversations.js`, `bot/delivery-rating.js`, `bot/tracker.js`, а также связанные PostgreSQL tests. Это static review с анализом существующих тестов, не полноценный runtime pentest.

### 16.1 Карта субъектов и защитных условий

| Поверхность | Идентичность / gate | Доступ к объекту и изменение | Наблюдение / статус |
|---|---|---|---|
| Основной bot: `rate_<courierId>_<stopId>_<rating>` | Telegram `query.from.id`; строгий парсер формата | `rateCourierForStop(stopId,courierId,telegramUserId,rating)` проверяет владельца заказа, связь stop/courier, delivered status и повтор; PostgreSQL блокирует stop | STATIC_REVIEWED; DB negative/concurrency tests существуют. Не найден отдельный тест самого Telegram callback handler с подменённым sender |
| Основной bot: `cancel_<orderId>` | Сверка `query.from.id` с `ADMIN_CHAT_ID` | Отмена через DB adapter; допустимые статусы проверяются в DB | STATIC_REVIEWED; есть admin identity gate. Нужен handler-level negative test для не-админа, в том числе старой кнопки |
| Admin bot: `activate_courier_<id>_<token>` | `isTrustedAdmin(query.from.id)` до обработки callback | Parser проверяет activation payload; DB требует token формата и одноразовую актуальную заявку | STATIC_REVIEWED; есть DB тесты повторной/устаревшей активации. Нужен callback-level test для не-trusted sender и отсутствующего query.message |
| Admin bot: `cancel_<id>` | `isTrustedAdmin(query.from.id)` до SQL lookup и UPDATE | Числовой формат ограничен; старый номер преобразуется в AP-номер bind-параметром; далее DB status transition | STATIC_REVIEWED; handler-level negative test не найден |
| Courier bot: все callback actions | `isPrivateCourierCallback`: private chat и chat.id = from.id; для route actions lookup courier по Telegram ID, active/archive guard и `getRouteByIdForCourier(routeId,courier.id)`; stop обязан входить в этот route | DB mutators дополнительно получают `expectedCourierId` и/или `expectedRouteId`; handoff methods повторно ограничивают owner | STATIC_REVIEWED; обширный PostgreSQL handler test проверяет чужой route, group callback, inactive courier, malformed/cross-route IDs, статусы и повторы |
| Courier bot: `routeissue_`, `showroute_`, `startroute_`, `deliver_`, `failed_`, `failreason_`, `pickstop_`, `handoff*` | Общий pre-gate для route actions + локальные повторные scoped reads/mutations | Вызовы handleDeliveryFlow/handleDeliveryResult имеют дополнительную object-level проверку; delayed text reason повторно проверяет sender и route ownership | STATIC_REVIEWED; проверено по handler и courier-guard.pg.test.js |
| Courier bot: `refresh_main` | `requireActiveCourier(query.from,chatId)` | Не выдаёт маршрутную сводку отключённому/неактивному курьеру | TESTED в courier-guard.pg.test.js |
| Tracker `widget_query rate:N` | Webhook secret на входе; `from.id = chat.id`; widget message lookup по chat/message; owner заказа и delivered status | DB `rateCourierForOrder` повторно проверяет owner; rating и изменение widget state/outbox транзакционны | STATIC_REVIEWED; полный негативный matrix чужой from/chat/order и stale widget ещё нужен |
| Web App `web_app_data` | Telegram webhook secret; payload валидируется; userId присваивается из `msg.from.id`, а не из payload | validateOrder пересчитывает товарные данные/цены по БД; затем create order | STATIC_REVIEWED; добавить тест отсутствующего sender, несоответствия sender/chat и spoofed userId в payload на уровне Telegram message handler |
| Главный webhook `{WEBHOOK_PATH}` | Сверка `X-Telegram-Bot-Api-Secret-Token` через safeEq | Update передаётся bot.processUpdate или handleWidgetQuery | STATIC_REVIEWED; replay защита update_id хранится только в памяти процесса с TTL 10 минут — не является общей/персистентной дедупликацией между репликами и после рестарта |

### 16.2 Подтверждённое тестовое покрытие

- `test/courier-chat-guard.test.js`: личный чат и совпадение Telegram sender/chat для сообщений и callbacks.
- `test/courier-guard.pg.test.js`: прямой вызов callback handler; чужой маршрут, чужой stop в другом route, group callback, inactive courier, malformed callback IDs, повторные действия, переходы доставки, rating owner/duplicate/concurrency, delayed reason после переназначения/деактивации.
- `test/delivery-rating.test.js`: строгий parser нового callback формата, отклонение старых и malformed значений.
- `test/courier-reactivation.pg.test.js`: повторная активация/устаревший token отклоняются на уровне DB.
- `test/widgets.pg.test.js`: PR #302 добавил stale/unknown `message_id` и cross-owner widget binding; тест подтверждает, что в обоих сценариях `rating_count` не меняется.

### 16.3 Выводы и оставшиеся GAP

1. Для курьерских callback подтверждена многослойная защита: private chat sender binding → courier active/archive → route owner → stop membership → DB expectedCourierId/expectedRouteId. Существующий handler-level PostgreSQL test уже проверяет существенную часть BOLA сценариев.
2. Для admin bot callback проверка trusted admin выполняется до обработки `activate_courier_` и `cancel_`; DB дополнительно проверяет одноразовый activation token и допустимые статусы заказа. Не найден отдельный handler-level negative test, доказывающий, что поддельный sender не достигает DB.
3. Клиентский cancel callback использует `ADMIN_CHAT_ID`, в отличие от adminBot `isTrustedAdmin`. Следует проверить конфигурационный контракт: ADMIN_CHAT_ID — именно Telegram user/chat ID владельца в личном чате; если админ-уведомления переведут в группу, callback основного бота закономерно не пройдёт эту проверку, а отмену должен обслуживать adminBot.
4. Главная webhook replay map `processedUpdates` — in-memory TTL 10 минут. При нескольких инстансах или рестарте одно обновление может быть обработано повторно. DB idempotency/state transitions уменьшают последствия, но не заменяют durable update inbox; отдельно оценить до масштабирования/production readiness.
5. Для `web_app_data` identity назначается из Telegram `msg.from.id`, payload не является источником owner ID. Нужен handler-level тест, что подмена userId в JSON не влияет на владельца, а отсутствующий sender/неверная связка chat-user отклоняются до createOrder.
6. Для widget_query webhook secret подтверждает источник Telegram update, но не владельца объекта; owner scope обеспечивается в tracker и DB. Отрицательные тесты должны быть точечно проверены в `widgets.pg.test.js` и дополнены при отсутствии.

### 16.4 Следующие тесты / решения

- [x] PR #299: handler-level adminBot tests — spoofed sender не может activate courier или cancel order; DB и Telegram side effects не меняются.
- [x] PR #301: основной bot cancel и Web App identity проверены через реальный webhook + PostgreSQL; spoofed payload.userId/userName, missing sender, chat/from mismatch и group chat отклоняются.
- [x] PR #302: `widgets.pg.test.js` проверяет stale/unknown message ID и cross-owner widget binding; рейтинг не меняется.
- [ ] Оценить durable Telegram update inbox / уникальный update_id в БД, если планируется несколько backend replicas или нужна replay protection после рестарта.
- [x] Выполнить статическую инвентаризацию команд и message handlers; см. раздел 16.7.
- [ ] Закрыть command-regex hardening: все courier `onText` должны матчить только полную команду с необязательным `@botname`; добавить unit/handler tests.


### 16.5. Отрицательные handler-level тесты (29.11.2026)

- PR #299 объединён: `test/admin-callback-security.pg.test.js` вызывает настоящий adminBot callback handler через fake Telegram transport и PostgreSQL. Поддельный sender не достигает `activateCourier` и `updateOrderStatus`; заказ остаётся в исходном статусе, Telegram side effects не запускаются.
- PR #301 объединён: `test/main-telegram-handler-security.pg.test.js` отправляет updates через настоящий `/webhook/main` в реальные handlers `bot.js`. Проверяются отказ чужому `cancel_<id>`, игнорирование поддельных `payload.userId/userName`, отказ при отсутствующем sender, несовпадении private chat/from и group chat.
- Для Web App identity helper перезаписывает как `userId`, так и `userName` данными Telegram sender после проверки private chat binding. Клиентский JSON не может подменить владельца или отображаемое имя.
- Fake Telegram preload расширен только для тестов: маршрутизирует webhook update в зарегистрированный handler и не выполняет сетевые вызовы.
- PR #302 объединён: `test/widgets.pg.test.js` проверяет stale/unknown `message_id` и подменённую привязку widget message к заказу другого пользователя; оба сценария отклоняются, `rating_count` не меняется.

### 16.6. Точный статус widget_query tests

В `test/widgets.pg.test.js` подтверждены: оценка до доставки отклоняется; чужой sender (from/chat mismatch) отклоняется; некорректная оценка и произвольная строка игнорируются; повторная оценка не увеличивает рейтинг повторно; legacy rating не даёт оценить повторно. PR #302 добавил stale/unknown message ID и специально подменённую привязку widget message к заказу другого пользователя. Для обоих новых негативных сценариев тест проверяет, что `rating_count` не меняется.

Текущая дедупликация webhook `update_id` остаётся process-local Map с TTL 10 минут. Рекомендация для будущего durable inbox — сохранять ключ `bot_id + update_id` в PostgreSQL, с состояниями обработки и атомарной фиксацией результата; TTL хранения записей и восстановление незавершённых операций должны проектироваться раздельно. До отдельной реализации этот механизм не считается внедрённым.


### 16.7. Команды и message handlers — статическая инвентаризация (29.11.2026)

Снимок: main commit `b1b97cae2866dca9c257cdd11e5cd2ebe46cff50`. Проверены регистрации `onText`, `on('message')`, `on('photo')`, callback handlers и их связанные state stores.

| Бот / handler | Назначение | Identity / object scope | Вывод |
|---|---|---|---|
| Main bot `/start`, `/shop`, `/help`, `/orders` | Приветствие, магазин, справка, переход к истории | Отвечают в chat из Telegram update; ответы статические и не содержат заказов/PII | STATIC_REVIEWED; разрешение команд в группах не раскрывает данные, но можно ограничить private chat для UX |
| Main bot `web_app_data` | Создание заказа из Mini App | `bindWebAppOrderIdentity` требует sender и private chat binding; owner/name берутся из Telegram sender; товары/цены повторно читаются из DB | TESTED PR #301 |
| Main bot `rate_*` / `cancel_*` | Оценка доставки / отмена | Рейтинг owner-scoped в DB; cancel требует trusted ADMIN_CHAT_ID | TESTED/STATIC_REVIEWED; handler-level negative cases зафиксированы PR #301 |
| Admin bot `/summary` | Запрос дневной сводки | `isTrustedAdmin(msg.from.id)`; сводка отправляется в настроенный ADMIN_CHAT_ID, не в произвольный chat | STATIC_REVIEWED |
| Admin bot `activate_courier_*` / `cancel_*` | Активация курьера / отмена заказа | `isTrustedAdmin(query.from.id)` до DB lookup/mutation; activation token одноразовый | TESTED PR #299 |
| Courier bot `/start` | Регистрация или главный экран; повторный запрос реактивации | Private chat + совпадение chat/from; Telegram ID берётся из msg.from.id; новая запись создаётся неактивной и требует админского подтверждения | STATIC_REVIEWED; регистрация и admin outbox атомарны, уникальность Telegram ID — DB constraint |
| Courier bot `/car` | Изменение транспорта/госномера | Private chat; требуется active courier; `updateCourier` требует совпадения courier ID + expected Telegram ID и allowlist только vehicle_type/license_plate | TESTED на уровне DB в courier-guard.pg.test.js |
| Courier bot `/today`, `/route`, `/done`, `/status` | Чтение своих доставок/маршрутов и смены | Private chat; `requireActiveCourier`; запросы выполняются с courier.id; маршруты загружаются через scoped DB methods | STATIC_REVIEWED; отдельные негативные handler tests для каждой команды не выделены |
| Courier bot `/help` | Справка | Private chat; статический текст | STATIC_REVIEWED |
| Courier bot `message` | Ввод регистрации, транспорта, места передачи, номера заказа для фото и причины недоставки | Private chat + chat/from equality; conversation key = chat_id:user_id; TTL 15 минут; route issue/photo paths повторно читают маршрут владельца; delayed failure reason повторно проверяет sender, active courier и route owner | STATIC_REVIEWED; основные owner checks существуют |
| Courier bot `photo` | Привязка фото к остановке | Private chat + active courier; выбираются только pending stops активного маршрута; вводимый order number сверяется со списком и DB повторно проверяет route/courier | STATIC_REVIEWED; handler-level photo spoof test можно добавить отдельно |
| Courier bot callback actions | Принятие, этапы доставки, передача маршрута, фото/причины и маршрутные действия | Private sender binding → active courier → route owner → stop membership; DB mutators получают expectedCourierId/expectedRouteId | TESTED в courier-guard.pg.test.js и связанных tests |

#### Выводы

1. В просмотренных текстовых flows не обнаружен путь, где клиент может самостоятельно указать Telegram ID другого курьера или получить его маршрут. Регистрация создаёт неактивную запись; действия с заказами доступны только после активации.
2. Conversation state привязан к паре `chat_id:user_id`, а не только к chat; в курьерском боте личный chat дополнительно должен совпадать с sender ID. Состояние имеет TTL 15 минут.
3. Для отложенной причины недоставки сохраняется Telegram ID инициатора; перед записью результата повторно проверяются active/archive, текущий owner маршрута и принадлежность stop. Это закрывает известный сценарий смены курьера между callback и текстовым ответом.
4. Command matching hardening закрыт PR #303: все courier commands используют строгие шаблоны с границами команды и optional `@botname`; unit tests покрывают частичные совпадения.
5. Валидация регистрации и изменения транспорта закрыта PR #304: поля проверяются до SQL, пользовательские значения экранируются в HTML-уведомлении; добавлены граничные unit tests.
6. State stores `courierConversations` и `pendingReasons` находятся в памяти процесса. Это нормально для текущей single-instance схемы, но состояние теряется при рестарте и не разделяется между репликами; это resilience gap, не IDOR.

#### Открытые задачи

- [x] PR #303: anchored courier command patterns с optional `@botname` и negative unit tests.
- [x] PR #304: прикладная валидация регистрации/профиля и HTML escaping.
- [x] PR #305: handler-level tests на чужого sender для регистрации, изменения профиля и photo handler chat/from mismatch.
- [ ] Усилить photo-order flow тестом полной привязки файла к stop через реальный message handler (текущий тест проверяет sender gate; DB ownership покрыт отдельно).
- [ ] Решить, нужно ли переносить conversation state в PostgreSQL/Redis до запуска нескольких backend replicas.


### 16.8. Валидация входных данных курьера

Снимок после merge PR #303 (54198374f5de1b1ad56a4d6426ed22662357a327). Проверены регистрация, изменение транспорта/госномера, SQL schema и формат admin outbox notification.

1. До исправления registration handler проверял только наличие двух строк. Поля попадали в couriers с ограничениями name VARCHAR(128), phone VARCHAR(20), vehicle_type VARCHAR(32); некорректные и чрезмерно длинные значения доходили до БД.
2. Уведомление о регистрации отправляется с parse_mode HTML; ранее name, telegram_user, phone и vehicle_type вставлялись без escapeHtml. Это позволяло нарушить HTML-разметку уведомления, но не давало права активировать учётную запись.
3. Новый bot/courier-input-validation.js валидирует длину и набор символов до SQL: имя 2–128, телефон 10–15 цифр и длина не более 20, транспорт 2–32, госномер до 20. При ошибке состояние диалога сохраняется для повторного ввода; регистрация допускает 2 или 3 непустые строки.
4. Регистрационное уведомление экранирует пользовательские поля. Учётная запись по-прежнему создаётся неактивной, а admin approval остаётся отдельным обязательным шагом.
5. Unit tests test/courier-input-validation.test.js покрывают корректные русские/международные значения, короткие и чрезмерно длинные значения, недопустимые символы и HTML-подобный ввод.

Это hardening и предотвращение отказов на границе приложения; подтверждённого IDOR/BOLA в регистрации не обнаружено.


### 16.9. Handler-level проверки сообщений курьерского бота

PR #305 добавляет интеграционный тест с PostgreSQL и fake Telegram transport, который вызывает зарегистрированные handlers курьерского бота.

- Регистрация: владелец начинает /start; посторонний пользователь в собственном чате не потребляет его состояние и не создаёт курьера.
- Sender/chat mismatch: сообщение с чужим from.id в чате владельца отклоняется до чтения/изменения conversation state.
- Успешная регистрация владельца создаёт только его запись и сохраняет is_active=false до отдельного admin approval.
- Профиль: /car создаёт состояние владельца; посторонний sender не меняет транспорт ни из собственного чата, ни при подставленном chat.id; владелец может изменить только собственную запись.
- Фото: чужой sender с несовпадающим chat.id не может начать photo-order flow в чужом чате. Привязка файла к stop и проверка владельца маршрута отдельно покрыты DB-тестом courier-guard.pg.test.js.

Эти тесты подтверждают sender binding на уровне handlers; они не заменяют отдельную проверку durable webhook inbox и восстановления состояния после рестарта.

## 17. Persistent Telegram courier state (PR #306)
- Courier conversation state (registration, car, route_issue_location, photo_order) and pending delivery reasons are now stored in PostgreSQL table `telegram_bot_states`, not process-local Maps.
- Primary key scopes state by `bot_name + chat_id + user_id + state_key`; payload is JSONB, and expiration is enforced by database `expires_at` using a 15-minute TTL.
- Conversation operations use parameterized SQL. `take` is a single `DELETE ... RETURNING`, so concurrent instances cannot consume the same state twice. Pending delivery reasons use the same atomic take to prevent parallel duplicate consumption.
- Different bot names and Telegram user IDs are isolated. A state set by one instance can be read by another; restart and multi-replica continuity no longer depend on process memory.
- Migration is additive and idempotent in `db.initDB()`; it creates the table and expiry index. No existing order, courier, route, or customer records are modified.
- Added PostgreSQL tests for cross-instance reads, bot/user isolation, atomic take, pending-reason persistence, and expiration. Existing courier message handler tests now clean up persisted test state.
- Scope boundary at the time PR #306 was merged: only courier conversation/pending-reason persistence had been completed. The webhook replay gap is addressed separately in section 18 (PR #307); delivery still remains at-least-once, not exactly-once.

## 18. Durable Telegram webhook update inbox (PR #307 — merged and deployed; merge commit b25f68c2093291c54c60d5e68d5e6e542bb1b182)

- Main and courier webhook updates are persisted in PostgreSQL table `telegram_update_inbox`, keyed by `bot_name + update_id`; the two bots cannot collide.
- A claim uses a database lease token and expiry; active handlers renew the lease every 60 seconds. A concurrent delivery of an update already being processed receives HTTP 503 so Telegram can retry; a completed duplicate receives HTTP 200 without re-running handlers.
- Failed handlers release the lease and return HTTP 500. Expired processing leases can be reclaimed on a subsequent Telegram retry. The webhook responds HTTP 200 only after the actual async handlers complete and the inbox row is marked done.
- `createTrackedUpdateProcessor` wraps `bot.on` and `bot.onText` handlers using AsyncLocalStorage and drains the promises started by the current update. This addresses node-telegram-bot-api's EventEmitter behavior, which does not await async event listeners.
- Main-bot `widget_query` is processed through the same inbox, and its handler promise is awaited explicitly.
- Raw update JSONB is cleared on success or failure; only status, attempt count, error code, and update identity remain for 24 hours. The inbox stores no raw error messages or Telegram payload contents; webhook logs use the existing sanitization/error-code helpers.
- PostgreSQL migration is additive and idempotent. Tests cover async handler completion/failure, concurrent update contexts, duplicate deliveries, bot isolation, retry after failure, lease recovery, stale lease-token rejection, and payload clearing.
- Delivery semantics are at-least-once across Telegram retries. The inbox prevents concurrent/duplicate completed processing within retention, but cannot make external Telegram sends exactly-once. Side effects that happen before a handler failure may be repeated; use transactional outbox/idempotent DB transitions for those boundaries.
- Lease recovery is activated by a subsequent Telegram retry; this implementation does not add an independent background replay worker. If Telegram stops retrying, an expired inbox row remains available for operational inspection but is not autonomously replayed.


## 19. Retry-safe courier conversation state (PR #309 — merged and deployed; merge commit bae85a4f211dd542181625e89f2bd75321b380df)

PR #308 closed the pending delivery-reason loss window and was merged with commit `a3f639a9742a933e71cfb3bac475a839e9459bc8`; the user confirmed production deployment.

The follow-up review found that the shared courier conversation dispatcher still used destructive `telegramState.take()` before processing registration, vehicle changes, route-issue handoff location, and photo-order binding. A transient PostgreSQL failure could therefore consume the state before the business operation committed.

Changes prepared on branch `reliability/courier-conversation-retry-safety`:
- Read conversation state non-destructively and clear it only after a terminal/successful handler result.
- Registration uses the unique Telegram ID as an idempotency key: before creating, it checks for an existing courier; after a create error it checks again to handle a replay/race after commit. If no committed record exists, the error is propagated to the durable inbox for retry.
- Vehicle update is repeatable under the same courier ID + Telegram ID scope; transient DB errors propagate while the state remains.
- Photo binding retains state across transient DB errors; the DB mutator requires route ownership, active courier, and stop membership. Repeating the same file ID now succeeds idempotently; a different file cannot overwrite an existing attachment.
- Route-issue request is idempotent for the same reason/location pair; a concurrent different location cannot overwrite the first committed request. Admin notification uses a stable outbox deduplication key.
- Handler-level PostgreSQL tests simulate one-time ECONNRESET during registration and vehicle update and assert state retention/replay. DB tests cover same/different route issue replay and same/different photo file ID.

User confirmed production deployment after merge. Full handler-level failure/replay tests for route-issue and photo remain a possible follow-up.


## 20. Production pricing configuration guard (PR #310 — merged)

- Extracted the production pricing guard into `bot/security-config.js` as `assertSafePricingConfig(env)`.
- The main bot still exits with status 1 before database startup if `NODE_ENV=production` and `TRUST_CLIENT_PRICES=true`.
- Added unit cases for production reject, production DB-authoritative allow, and non-production explicit opt-in.
- Added a subprocess regression test that starts the actual main bot with the unsafe production configuration and asserts exit status 1 plus the security error.
- CI run `46302152186` SUCCESS; PR #310 merged (`a03640d950556aaf305c324035dfea0acab0fe29`). Owner confirmed successful deployment on 30.11.2026.


## 21. Workspace calendar RBAC negative tests (PR #311 — merged)

- Added PostgreSQL-backed negative cases for spoofed `created_by`, employee assignment escalation during self-update, self-update of non-task events, and employee cancellation of own tasks.
- Existing checks for foreign task updates and employee calendar creation remain.
- CI run `46302738807` SUCCESS. PR #311 merged; no application code changed, so no deployment was required.

## 22A. Approved operator order financial visibility policy (owner decision, 30.11.2026)

- Operator keeps read access to order financial details in `GET /api/orders` and `GET /api/orders/:id`: order total, individual item prices, and payment method.
- This is intentional even though the operator role does not include `sales.view`. The scope is order processing, not access to sales analytics.
- Operator still does not receive `user_id`, `user_name`, or `payment_status`. Warehouse remains excluded from monetary fields and item prices.
- Sales analytics endpoints (`/api/orders/stats`, `/api/orders/kpi`, `/api/analytics/shop`) and financial aggregates guarded by `sales.view` remain restricted to authorized roles. This decision does not widen those permissions or grant dashboard financial aggregates.
- Existing unit tests in `test/admin-order-visibility.test.js` already assert operator total, payment method, and line price. `test/admin-api-rbac.pg.test.js` now additionally verifies total, payment method, and line price over the authenticated HTTP detail endpoint, while confirming `payment_status` remains hidden.

## 22. Approved operator stock visibility policy (PR #313 — merged)

- Owner decision (29.11.2026): operator may read aggregated `stockMovements` / `qtyIn` / `qtyOut` through `workspace.view`, even without `inventory.view`.
- This is a read-only visibility exception. It does not grant stock mutation, stock movement creation, or product-management permissions.
- Existing PostgreSQL test confirms the operator sees stock indicators and does not receive sales totals.
- PR #313 documentation-only; CI run for head `5be7b01f5022da2e44f1ed6e660d39cf02d59be4` SUCCESS; merged as `304edfc3ad9a6268d41783e520a1a0224d042a45`.

## 23. Public oil lookup and VIN privacy — current review

### Confirmed behavior

- Public routes: `GET /api/oil/by-vin`, `/makes`, `/models`, `/cars`, and `/by-car`; these use a PostgreSQL fixed-window limiter (30/60s/IP, shared across replicas). The broader API limiter and route-level policy migration are documented in section 24.
- PartsAPI calls are cached in PostgreSQL. `VINdecode` responses have a configured cache TTL of 365 days; cache hits avoid another paid external request.
- The VIN is necessarily sent to PartsAPI in the HTTPS query string. The provider's own retention/logging policy and its jurisdiction are not established by this code review.
- Before this change, the raw VIN was also embedded in the local `api_cache.cache_key`, unnecessarily exposing it to database readers, backups, and diagnostics.

### Change under review

- Branch `security/vin-cache-key-privacy`: `VINdecode` cache keys now use HMAC-SHA-256 over the VIN, with `VIN_CACHE_HMAC_KEY` preferred and existing server secrets (`BOT_TOKEN`, then the PartsAPI VIN key) as fallback. The outbound request still uses the original VIN.
- Added unit tests for plaintext absence, deterministic key generation, separation of different VINs, and unchanged non-VIN key format.
- This is defense-in-depth for local cache identifiers. It does not prevent PartsAPI from receiving the VIN, encrypt cached response JSON, or remove VINs already present in historical cache rows.
- Code search confirms `decodeVin` has no runtime caller in the current repository (only its definition/export); `vin_lookup` appears in the schema and that legacy helper, plus archived project material. The current public route uses `oil-catalog.vinSearch` and `cachedApi`. Historical rows, if any, are not inspected or deleted.
- Remaining review items: verify the exact deployed limiter/proxy behavior; consider a distributed rate limit and atomic daily PartsAPI budget; agree and document a retention period for VIN-derived cache data.


### 2026-11-30 — распределённый лимит публичного PartsAPI и атомарный бюджет

- Пять публичных маршрутов подбора масла используют общий PostgreSQL fixed-window limiter: 30 запросов за 60 секунд на IP и scope `oil-public`. Счётчик обновляется одним `INSERT ... ON CONFLICT DO UPDATE`; два экземпляра приложения не получают независимые лимиты.
- В `api_rate_limits` сохраняется только HMAC-SHA-256 IP (ключ — существующий `BOT_TOKEN`), а не исходный адрес. При ошибке PostgreSQL middleware работает fail-closed и возвращает 503, не пропуская запрос без лимита.
- Суточный бюджет учитывается в `partsapi_daily_usage` по паре `(method, usage_date)`. Атомарный upsert резервирует одну единицу только пока счётчик ниже `PARTSAPI_DAILY_LIMIT`; текущая дата определяется PostgreSQL `CURRENT_DATE`. При миграции сегодняшнее число старых записей `api_request_log` переносится как нижняя граница, чтобы не обнулить уже потраченную квоту в день обновления.
- Бюджет резервируется перед каждой фактической попыткой PartsAPI, включая повторы при сетевых ошибках/5xx. Неуспешная попытка тоже может расходовать квоту провайдера и потому учитывается консервативно.
- Cache hit возвращается до резервирования; он не увеличивает суточный счётчик. `GET /api/oil/usage` теперь показывает фактические резервирования текущего дня из `partsapi_daily_usage`, а не число логических строк журнала.
- Добавлены PostgreSQL-тесты на общий лимит двух независимых middleware-экземпляров, 429/Retry-After, отсутствие открытого IP, конкурентное превышение дневного бюджета, новый день и cache hit.
- Область действия ограничена публичными маршрутами `/api/oil/*`; это не завершает задачу общего лимитера для всех API и не меняет process-local middleware остальных маршрутов.
- На момент PR #315 два разных процесса ещё могли одновременно пройти cache miss для одного cache key. Исправление распределённого single-flight описано в разделе 25.


## 24. Общие лимиты API между экземплярами (PR #317 — merged and deployed)

### Изменения

- Process-local `rateBuckets: Map` удалён из `bot/bot.js`. Существующие вызовы `rateLimit(max, windowMs)` теперь используют `createApiRateLimit` и PostgreSQL-таблицу `api_rate_limits`.
- Для каждого HTTP-метода и шаблона Express route создаётся стабильный scope с SHA-256-идентификатором. В scope не включается конкретный URL с параметрами (например, реальный ID заказа); разные route patterns сохраняют независимые пороги.
- Существующие route-level thresholds сохранены: профиль GET 60/мин, профиль PUT 20/мин, каталог 120/мин, создание заказа 20/мин, история заказов GET 30/мин, скрытие истории POST 20/мин, бонусы/лояльность 60/мин, проверка реферального кода 30/мин, публичный oil API 30/мин.
- Добавлен общий потолок `600 запросов за 60 секунд на IP` для всех `/api/*`, включая admin и courier endpoints, у которых ранее не было отдельного rate-limit middleware. Он применяется до JSON parsing и до обработчиков; CORS preflight OPTIONS завершает обработку до лимитера и не расходует квоту.
- Все счётчики общие между Railway replicas. IP в `api_rate_limits` хранится как HMAC-SHA-256 с существующим `BOT_TOKEN`, исходный IP в таблицу лимитера не записывается.
- Оба уровня работают fail-closed: при недоступности PostgreSQL запрос завершается 503 с `retry: true`, а не проходит без ограничения. Это сохраняет клиентский контракт повторной отправки заказа при временном отказе базы.
- Отдельная защита неудачных попыток входа в админку (`admin_login_attempts`) не заменялась и продолжает выполнять свою задачу.

### Тесты и ограничения

- PostgreSQL tests проверяют общий лимит двух независимых фабрик/экземпляров, независимость route scopes, общий ceiling, 429/Retry-After, отсутствие открытого IP и retry-контракт при отказе базы. CI run `46360797504` SUCCESS; PR #317 merged (`eb129435f4e29076d01cb21d62d98a49480cfa51`); Railway deployment `d8494069-336d-4598-b9c6-0da18c7bde78` SUCCESS.
- Глобальный ceiling — дополнительная защита от всплеска запросов, а не замена аутентификации и RBAC. Более строгие per-route лимиты остаются обязательными для чувствительных публичных операций.
- Rate limit использует IP, определяемый Express `trust proxy = 1`; корректность доверенной цепочки прокси Railway остаётся инфраструктурным условием. Нельзя расширять trust proxy до произвольных клиентских заголовков.
- Дедупликация повторных заказов `recentOrders` в памяти процесса не входит в эту задачу и остаётся отдельным reliability follow-up.


## 25. Distributed single-flight для PartsAPI cache misses (PR #319 — merged and deployed)

### Реализация

- В `partsapi-cache.js` сохранена локальная `inflight Map`, но она больше не является единственной защитой. Между экземплярами приложения используется PostgreSQL lease в таблице `partsapi_cache_locks`.
- Lease имеет owner UUID и срок действия 120 секунд. Получение/перехват просроченного lease — атомарный `INSERT ... ON CONFLICT DO UPDATE ... WHERE locked_until <= NOW() RETURNING`.
- Только владелец lease может обращаться к PartsAPI, резервировать суточный бюджет, писать лог и обновлять `api_cache`. После успешной записи кэша lease удаляется только при совпадении owner UUID.
- Ожидающие экземпляры каждые 250 мс проверяют кэш и lease. При успехе лидера возвращают кэшированный ответ; при ошибке лидера не запускают последовательную волну повторных платных вызовов, а возвращают 503. Время ожидания ограничено 30 секундами.
- Если процесс падает, lease автоматически становится доступным после 120 секунд; новый запрос может перехватить просроченную запись. Старые просроченные lease удаляются фоново/периодически при новых операциях.
- Cache hit проверяется до lease acquisition; одинаковые запросы из разных процессов используют одну внешнюю попытку. Разные cache keys не блокируют друг друга.

### Проверки

- PostgreSQL-тест создаёт два независимых Pool и два независимых экземпляра модуля cache, моделируя разные процессы.
- Проверяется: два одновременных miss дают один вызов PartsAPI; waiter получает результат из кэша; при ошибке лидера waiter не создаёт ещё одну серию платных retries; истёкший lease после падения владельца можно перехватить.
- Суточный бюджет продолжает резервироваться атомарно на каждую фактическую попытку; single-flight не ослабляет `PARTSAPI_DAILY_LIMIT`.
- CI run `46361913634` SUCCESS; PR #319 merged (`faf7f61ccef828cb8d7ee7258c339ae87ee116d9`); Railway deployment `77a8bdb1-60cf-4f70-b544-dcff146b394a` SUCCESS. Runtime logs подтвердили инициализацию БД и статус «БОТ ГОТОВ».


## 26. 30.11.2026 — nested order item price visibility

- При повторном аудите GET /api/orders/:id найдено, что top-level allowlist для роли warehouse скрывал total и платёжные поля, но пропускал массив items без фильтрации.
- validateOrder сохраняет в каждой позиции productId, name, volume, price, qty. Поэтому кладовщик без sales.view мог получить цену каждой позиции через API, несмотря на отсутствие общей суммы.
- Исправление на ветке security/warehouse-order-item-price-filter: warehouse получает из вложенных позиций только name, volume, qty; operator/admin/manager сохраняют прежний контракт. Админ-интерфейс также не показывает суммы ролям без sales.view.
- Добавлен регрессионный тест с реальной ценой в items[0].price: проверяет, что кладовщик её не получает, а оператор продолжает получать. PR #321 merged (`29ec0d33fd76126ab284325a59a8aa07ec7fcbd1`); PR CI run `46366414757` SUCCESS, main CI run `46366612315` SUCCESS; Railway deployment `f71a46e2-941a-427a-bbf9-ea5b2b87ad5e` SUCCESS. Требуется отдельный production smoke test под ролью warehouse.


## 27. 30.11.2026 — административный аудит чтений и IP privacy

- `verifyAdmin` журналирует успешные и запрещённые после аутентификации GET-чтения по allowlist чувствительных route templates: orders, customers, order detail, routes, unassigned orders, staff, couriers и audit log. Обычные polling endpoints намеренно не входят в allowlist.
- `admin_audit.ip` и `admin_sessions.ip` для новых записей содержат purpose-scoped HMAC-SHA-256, не исходный IP. `admin_sessions.user_agent` для новых сессий не заполняется.
- `GET /api/admin/audit` возвращает только 12 первых символов HMAC; исторические значения не в формате 64-hex маскируются как `legacy`.
- Исторические открытые IP в БД не переписываются этой задачей; остаются в пределах действующего retention (sessions cleanup; admin_audit 365 days).
- Regression tests проверяют sensitive GET audit event, HMAC IP, отсутствие raw IP/User-Agent и маскирование API output. PR #323 merged (`77def6cc4aa832f012f5118446ab6c93ed53e8a1`); PR CI run `46367872852` SUCCESS; main CI run `46368081173` SUCCESS; Railway deployment `ecd72b3d-84b8-4dad-948c-609d5000c2cd` SUCCESS; runtime logs подтвердили `БОТ ГОТОВ`; GitHub Pages run `46368242852` SUCCESS. Требуется ручной production smoke test журнала под администратором.


## 22B. Курьерский photo handler: согласование active/archive predicate (30.11.2026)

- `getActiveCourier` используется photo handler и ранее проверял только `is_active`; общая access policy также запрещает архивные записи.
- Введён общий `isActiveCourier`: доступ разрешён только при `is_active=true` и `archived_at IS NULL`; photo handler использует тот же helper.
- Добавлен regression test для противоречивого состояния `is_active=true` при заполненном `archived_at`. Это defensive hardening; штатный `archiveCourier` уже атомарно устанавливает оба поля.


## 30.11.2026 — проектные требования безопасности для CRM (реализация не начата)

CRM утверждена как единая система B2C/B2B внутри текущей админ-панели. Полное ТЗ: [CRM_SPEC.md](CRM_SPEC.md).

**Gate:** CRM-разработка запрещена до закрытия P0 текущего IDOR/BOLA-аудита и подтверждения владельцем. Существующий P0 checklist остаётся действующим; запись о CRM не закрывает ни один пункт аудита.

Для каждой будущей сущности (company, contact, lead, deal, activity, task, quote, equipment) определить authenticated actor, permission, object-level owner/scope, допустимые связи и переходы, allowlist полей, audit requirements. Добавить negative PostgreSQL/API tests для чужих object IDs, cross-company relationships, недостаточной роли, revoked/disabled staff, nested resources и stale/replay requests.

Кандидаты permissions описаны в CRM_SPEC.md и не являются действующими grants. Не выводить доступ к клиентам из sales.view, роли operator или доступа к отдельным полям заказа. Утверждённая operator/warehouse policy остаётся без изменений.

CRM использует текущие server-side auth/session и DB adapter conventions. Скрытие UI не считается защитой. Экспорт, массовые операции, вложения и связи между CRM объектами входят в object-level security review.


## 31. 30.11.2026 — P0 review: outbox, order detail, assignment и product images

Проверка выполнена по текущему `main` (статический анализ кода + сопоставление существующих тестов). Это не production penetration test и не означает завершение IDOR/BOLA-аудита.

### API-033 — ручной retry notification outbox

- Endpoint `POST /api/admin/outbox/:id/retry` защищён `verifyAdmin + settings.manage`; роли manager/operator/warehouse без этого permission получают 403.
- ID принимается только как положительное десятичное целое; `retryFailed` выполняет атомарный UPDATE только для строки с `id = $1 AND status = 'failed'`, меняет статус/счётчик/lease/error и не принимает от клиента новый payload, bot или chat_id.
- `GET /api/admin/system-status` выдаёт технические метаданные failed rows, но не payload уведомления с персональными данными.
- Подтверждение тестами: `test/system-status.pg.test.js` проверяет 401 без входа, успешный retry администратором, повторный retry (409), неизвестный и некорректный ID; `test/admin-api-rbac.pg.test.js` проверяет отказ трём неадминистративным ролям на реальной failed outbox row и неизменность её статуса.
- Статус: **STATIC_REVIEWED + TESTED для проверенных сценариев**. Не найдено подтверждённого IDOR/BOLA.

### API-046 — административная карточка заказа

- Endpoint `GET /api/orders/:id` требует `orders.view`, принимает только положительный десятичный ID, ставит `Cache-Control: no-store` и применяет `filterOrderDetails` по роли.
- Admin/manager имеют полный доступ в пределах действующей RBAC policy; operator получает утверждённые поля заказа, включая total, payment method и цены позиций, но без `user_id`, `user_name`, `payment_status`; warehouse получает только операционные поля и вложенные `items[].name/volume/qty`, без line price и product ID.
- Подтверждение тестами: `test/admin-api-rbac.pg.test.js` проверяет доступность endpoint по role matrix и реальные ответы operator/warehouse; `test/admin-order-visibility.test.js` проверяет allowlist serializer.
- Это глобальный административный доступ по permission, а не пользовательский owner-scoped endpoint. Не трактовать отсутствие `user_id` в WHERE как IDOR: объектная граница здесь — серверная роль/permission и полевая allowlist.
- Статус: **STATIC_REVIEWED + TESTED для матрицы и полей ответа**. Не найдено подтверждённого IDOR/BOLA.

### API-055 / API-056 — смена статуса и назначение заказа

- `requireOrderStatusPermission` выбирает `orders.fulfill` для `READY_FOR_SHIPMENT/READY_FOR_PICKUP`, `orders.process` для остальных допустимых административных статусов; `SHIPPING/DELIVERED/COMPLETED/DELIVERY_FAILED` запрещены административному endpoint и остаются courier-only.
- `updateOrderStatus` блокирует строку заказа `FOR UPDATE`, проверяет матрицу переходов и тип доставки, а отмену, складские корректировки, маршрутные остановки и уведомления выполняет в одной транзакции.
- Назначение валидирует order/courier IDs, допускает только готовые к отправке delivery-заказы и использует `createRoute`, который повторно блокирует заказы, проверяет статус, delivery type и отсутствие активных остановок, а затем блокирует курьера с `is_active = true AND archived_at IS NULL`. Это закрывает TOCTOU между предварительной проверкой и записью маршрута.
- Подтверждение тестами: `test/admin-api-rbac.pg.test.js` проверяет role boundaries для статусов и назначения; `test/route-service.pg.test.js` проверяет, что из двух конкурентных попыток назначить один заказ проходит только одна; `test/route-lock-order.pg.test.js` проверяет параллельные delivery callbacks без deadlock.
- Robustness fix: одиночный `POST /api/orders/:id/assign` теперь отображает DB domain error `COURIER_INACTIVE` в HTTP 409, как и `/api/routes/build`. Это покрывает inconsistent legacy row (`is_active=true`, `archived_at IS NOT NULL`): DB transaction остаётся fail-closed, order status не меняется и route не создаётся. PR #336 merged as `dec80b9e3f763b3945114b2bb7a6046893283fa0`; PostgreSQL-backed HTTP regression test passed. Это не было обходом authorization guard, а исправлением корректной обработки отказа.
- Статус: **STATIC_REVIEWED + TESTED для основных role/transition/concurrency сценариев**. Не найдено подтверждённого IDOR/BOLA.

### API-057 / API-058 — изображения товаров

- Upload `POST /api/products/images` требует `verifyAdmin + settings.manage`, ограничивает размер 5 MiB, принимает только JPEG/PNG/WebP и проверяет сигнатуру содержимого, а не только MIME. Ключ создаётся сервером как случайный UUID в namespace `products/`.
- Public read endpoint разрешает только ключи формата `products/<random-id>.(jpg|png|webp)`, выдаёт HTTPS presigned GET URL максимум на 600 секунд и ставит `Cache-Control: private, max-age=300`. В коде нет произвольного path/key input за пределами allowlist.
- Публичность чтения соответствует назначению: это изображения каталога, не документы клиентов/сотрудников. Вывод действует при условии, что в bucket namespace `products/` хранятся только публичные изображения товаров.
- PR #334 merged as `fef355a5f059d9566386dc526db2bcfd8495a5d1`; required CI test job SUCCESS.
- Статус: **STATIC_REVIEWED + HTTP_INTEGRATION_TESTED** для auth/validation/redirect/error paths. Проверка фактического содержимого production bucket namespace `products/` остаётся GAP; подтвердить, что там только публичные изображения товаров. Подтверждённого IDOR/BOLA в проверенных image routes не найдено.

### Прямые SQL callsites, проверенные в этом проходе

- `bot/oil-routes.js`: approvals читаются через JOIN с родительским product; замена approvals требует `settings.manage`, блокирует product `FOR UPDATE` и выполняет DELETE/INSERT в одной транзакции. Все значения параметризованы.
- `bot/oil-catalog.js` и текущий путь `bot/partsapi-cache.js`: публичные vehicle/oil reference datasets и cache; значения передаются bind-параметрами. VIN cache key в текущем VIN route использует HMAC. Legacy helper `decodeVin` пишет VIN в `vin_lookup`, но текущий `oil-catalog.vinSearch` его не вызывает; не считать legacy helper активным runtime path без нового callsite.
- `bot/route-sheet.js`: запрос `loadSheet` связывает `route_id`, ожидаемый `courier_id` и активного/неархивного курьера в одном SELECT. `queueRouteSheetEdit` не строит карточку при отсутствии этой scoped выборки.
- `bot/cancel-flow.js`: SQL получает остановки по order_number из server-side order и выполняется внутри транзакции отмены; courier callback вызывает `checkStopActive` только после route ownership gate. Сам `checkStopActive(stopId)` остаётся unscoped helper и не должен вызываться из нового внешнего caller без предварительной проверки владельца.
- `bot/workspace-calendar.js` и `bot/admin-auth.js`: прямые SQL callsites сопоставлены с ранее проверенными permission/owner predicates; self-update календаря содержит одновременно `id`, `kind='task'` и `assigned_to=req.admin.userId`; staff/session mutations доступны только `staff.manage` и имеют transaction/last-admin/session-revocation guards.

### Что остаётся открытым

- Полный автоматизированный AST/grep scan всех runtime SQL callsites ещё не выполнен; текущая выборка по основным runtime модулям не заменяет AST-инвентаризацию.
- Полная трассировка всех методов DB adapter до каждого caller и точных test assertions остаётся P0.
- Нужны HTTP-level tests для product-image routes и дополнительные negative tests на cross-route stop IDs, stale callbacks, inconsistent archived courier edge и outbox producer/retry integrity.
- CRM остаётся **BLOCKED** до закрытия оставшихся P0 и отдельного подтверждения владельцем.


### Legacy admin key compatibility path — production configuration check

- В `bot/admin-auth.js` остаётся compatibility branch: если `getKey()` возвращает непустой `ADMIN_API_KEY`, запрос `POST /api/admin/login` с корректным `body.key` создаёт legacy admin session с ролью `admin`. Поэтому наличие переменной в production было бы критичным фактором риска.
- Проверены только имена переменных сервиса `gulf-bot` в Railway environment `production`; значения переменных не запрашивались и не выводились. В полном списке rendered service variables `ADMIN_API_KEY` отсутствует. Это включает применимые shared/reference variables для сервиса.
- При отсутствии ключа legacy login path отвечает 503; `test/admin-auth.pg.test.js` уже проверяет этот fail-closed сценарий.
- Статус: **PRODUCTION_CONFIG_REVIEWED — legacy key login сейчас отключён конфигурацией**. Это не удаляет кодовую compatibility branch: добавление `ADMIN_API_KEY` в будущем снова активирует вход с полной ролью admin. Не добавлять эту переменную в production; предпочтительно удалить legacy branch после отдельного согласования миграции тестов/bootstrap.


## 32. 30.11.2026 — courier DB adapter caller scope и оставшиеся прямые SQL-модули

### Courier identity → route/stop scope

- Все runtime callsites `getCourierByTelegramId` в `bot/courier-bot.js` просмотрены. Сам DB method возвращает запись по Telegram ID без active/archive filter; поэтому он не считается авторизационной границей.
- Route reads в курьерских callbacks/handlers далее вызывают `getRouteByIdForCourier(routeId, courier.id)`, который в одном SQL требует route ID + courier ID + `is_active=true` + `archived_at IS NULL`. Команды `/today` и главный экран получают courier ID после `requireActiveCourier`; `getRoutesByDateAndCourier` дополнительно фильтрует active/non-archived courier в SQL.
- Callback flow выполняет общий private-chat/sender gate, затем проверяет маршрут и принадлежность stop. Handoff item дополнительно проверяет stop membership; handoff confirmation повторно передаёт `expectedCourierId` в DB mutator.
- Проверены production callers mutators: `acceptRouteStop`, `startRouteIfAllAccepted`, `setStopStage`, `failDeliveryStop`, `completeDeliveryStop`, `setStopEta`, `updateStopPhoto`, `markRouteHandoffStopReceived`, `confirmRouteHandoff`. Все реальные runtime callsites передают authenticated courier ID; для stage/failure/completion передаётся также route ID. DB слой повторно проверяет route/stop membership и active/non-archived courier в SQL или транзакции.
- `getRouteStopAtClient` связывает route ID + stop ID + courier ID и active/non-archived courier в одном SQL. `setStopEta` связывает stop ID + route ID + courier ID и active/non-archived courier в одном UPDATE.
- `getRouteById` остаётся unscoped helper. Текущие runtime callers: административные route endpoints под `routes.manage/settings.manage`, trusted-admin callback отмены заказа и чтение после успешного `confirmRouteHandoff`. Не использовать его для нового courier-facing caller без предварительного scoped gate.
- `activeRouteNumberForOrder` используется route-service только в административном route build flow; возвращает только route number. `courierIdForOrder` не имеет production caller в текущем code search.
- Статус: **STATIC_REVIEWED по runtime callsites**. Это не заменяет negative PostgreSQL tests на каждый mutator; соответствующие P0 test gaps сохраняются.

### Дополнительные прямые SQL-модули

- `bot/admin-dashboard.js`: endpoint требует `dashboard.view`; customer names, order totals/revenue и inventory projections независимо фильтруются по `customers.view`, `sales.view`, `inventory.view/products.view`. Глобальные агрегаты заказов/статусов — сознательная dashboard projection. Существующий `test/admin-dashboard-rbac.pg.test.js` покрывает role-specific projection.
- `bot/partsapi-protection.js`: PostgreSQL rate limit атомарен по `scope + HMAC(ip)`; raw IP не сохраняется. Route scope строится из HTTP method/baseUrl/route template, а не конкретного customer/order ID. Общий дневной budget PartsAPI обновляется атомарным UPSERT с верхним лимитом.
- `bot/telegram-state-store.js`: каждый read/update/delete scoped одновременно по `bot_name + chat_id + user_id + state_key`; Telegram IDs валидируются как числовые строки. Текущие courier callers используют private chat guard, где chat ID совпадает с sender ID; state payload не принимается из HTTP API.
- `bot/telegram-update-inbox.js`: inbox scoped по `bot_name + update_id`; claim требует positive Telegram update ID, payload ограничен 1 MiB, а renew/complete/fail требуют непредсказуемый lease UUID. Runtime callers находятся за отдельными Telegram webhook secret checks.
- `bot/db.js`: прямые SQL вызовы относятся к schema init/migrations и lifecycle, а не к пользовательским объектным API; включены в общий SQL inventory, но не являются самостоятельным HTTP object-access boundary.
- Статус: **STATIC_REVIEWED** для перечисленных модулей; отдельные concurrency/negative tests существуют для rate limit, inbox и dashboard, но не каждый внутренний helper покрыт тестом.

## 33. 30.11.2026 — API-013 referral enumeration и финальная проверка direct SQL scan

### API-013 — referral code check

- `GET /api/referral/check` требует валидный Telegram `initData`; `userId` из query/body не используется. Route ограничен distributed PostgreSQL rate limiter: 30 запросов в минуту на IP + route scope.
- `phone` из query не читается и в `resolveReferrer` передаётся `null`. Сравнение телефона выполняется только в order creation flow, где телефон берётся из серверно валидируемых данных заказа.
- Self-referral по Telegram ID отклоняется в `resolveReferrer`; order creation дополнительно отклоняет совпадение телефона с телефонами приглашающего.
- Подтверждение тестами: `test/referral-api.pg.test.js` проверяет, что query `phone` не меняет результат проверки кода, подмена `userId` не меняет владельца bonus profile, self code отклоняется, same-phone referral не применяется; `test/referral.pg.test.js` проверяет own-code/own-phone/unknown-code cases.
- **Остаточный privacy risk P2, не IDOR и не прямое раскрытие профиля:** referral code имеет детерминированный формат `REF-<Telegram ID>`, а `valid` раскрывает, существует ли customer profile/order для указанного ID. `GET /api/referral/check` требует подписанный `initData` и ограничен распределённым PostgreSQL rate limiter (30/min на HMAC-хэш IP + route scope); это замедляет enumeration, но не устраняет его, особенно при распределённых IP/аккаунтах. Ответ раскрывает только факт существования customer profile/order, не имя/телефон/заказы. Текущая схема соответствует продуктовой идее «личный код = Telegram ID», поэтому runtime не менялся. Рекомендуемое устранение — случайные opaque referral tokens с уникальным индексом и миграцией/отзывом старых `REF-<ID>` кодов; legacy-коды нельзя оставлять активными, если требуется устранить enumeration. Решение и совместимость уже опубликованных кодов требуют отдельного подтверждения владельца.
- Статус: **STATIC_REVIEWED + TESTED** по проверке телефона/self-referral/подмены владельца; existence enumeration остаётся известным privacy trade-off.

### Poll guard и direct SQL callsite scan

- Повторный GitHub code search по `.query(` / `query(` в JavaScript runtime подтвердил полный список текущих `bot/` модулей с прямыми query callsites: `outbox`, `tracker`, `oil-routes`, `cancel-flow`, `widget-store`, `partsapi-cache`, `admin-dashboard`, `partsapi-protection`, `workspace-calendar`, `oil-catalog`, `telegram-state-store`, `poll-guard`, `telegram-update-inbox`, `route-sheet`, `db`, `admin-auth`, `db-adapter`, `courier-bot`; `bot.js` проверен отдельно — прямых SQL query callsites нет.
- `bot/poll-guard.js` использует только PostgreSQL advisory lock/heartbeat/unlock на выделенном соединении, чтобы один экземпляр бота владел polling lock. Внешние object IDs или пользовательские строки в запрос не попадают.
- Это grep/code-search inventory и ручной review runtime callsites, не полноценный AST-анализ. Динамически построенные wrappers/aliases и SQL, переданный через helper без `.query(`, остаются дополнительной проверкой.
- Статус: **GREP_INVENTORY_COMPLETE + STATIC_REVIEWED** для найденных literal `.query(` runtime callsites.

### Workspace calendar (API-028/API-029)

- Self-update разрешён только с `workspace.update_self`, только для ровно одного поля `status`, только для `kind='task'` и `assigned_to=req.admin.userId`; чужая задача возвращает 404 без изменения.
- Manager update/delete требуют `workspace.manage`; delete — soft cancel через `status='cancelled'`, не физическое удаление. Оба endpoint используют строгий positive ID parser.
- `test/workspace-calendar.pg.test.js` содержит negative cases на чужие задачи, недопустимые поля и недостаточные permissions; существующий тестовый набор также проверяет manager visibility и field constraints.
- Статус: **STATIC_REVIEWED + TESTED** для указанных self-update/soft-cancel сценариев.
## 34. 30.11.2026 — confirmed BOLA: transferred stops remained readable by former courier

### Finding: former route owner retained read access to reassigned stop PII

- До исправления `getRouteByIdForCourier(routeId, courierId)` проверял владельца родительского маршрута и активность курьера, но включал в `json_agg(rs.*)` также остановки со статусом `transferred`. При аварийной передаче source route сохраняет прежний `courier_id`, а остановки копируются в новый маршрут и помечаются `transferred`.
- Общий callback ownership gate поэтому продолжал пропускать старого курьера к source route; `showroute_` вызывал `sendRouteDetails`, который выводил адрес, телефон, комментарий и данные заказа переданной остановки. `route-sheet.loadSheet` также выбирал все остановки source route, а старый route widget оставался активным.
- DB mutators уже блокировали дальнейшее изменение переданных остановок: например, `setStopStage` с expected courier/route возвращал null. Подтверждённая проблема — **read-only BOLA / stale access к персональным данным после reassignment**, а не обход транзакционной проверки доставки.

### Исправление в branch `security/revoke-transferred-route-data`

- `getRouteByIdForCourier` больше не включает `transferred` stops в courier-scoped result; внутренний/admin `getRouteById` сохраняет полную историю передачи.
- `getRoutesByDateAndCourier` также исключает `transferred` stops, чтобы дневной список курьера не загружал reassigned customer data; полная история остаётся только в административном `getRoutes/getRouteById`.
- `route-sheet.loadSheet` теперь строит результат от route с LEFT JOIN только на non-transferred stops; бывший курьер получает пустой список переданных точек.
- В транзакции передачи деактивируется старый route widget, исходные assignment/outbox sends supersede-ятся, а delete jobs ставятся с dependency на исходные dedup keys. Это удаляет уже отправленные старому курьеру индивидуальные сообщения и маршрутный лист, а также закрывает race, когда исходная отправка ещё находится в `sending`.
- Outbox получил internal `editOutboxMessage` reference: chat/message ID для `deleteMessage` читаются из ранее отправленной строки того же bot/dedup key; client-supplied chat/message IDs не принимаются.
- Regression tests в `test/route-transfer.pg.test.js` проверяют, что бывший курьер не получает transferred stops через DB route read и route sheet, в том числе после повторной передачи второму курьеру. `test/outbox.pg.test.js` проверяет безопасное разрешение delete target по исходному dedup key.

### Ограничение остаточной очистки

- Старые ad-hoc сообщения `sendRouteDetails`, которые уже были отправлены до передачи и не имеют сохранённого message ID, нельзя гарантированно удалить задним числом. Новые запросы после transfer больше не раскрывают переданные stops; tracked assignment messages и outbox route sheet удаляются при передаче. Снимки экрана/копии, сохранённые до передачи, технически отозвать невозможно.
- Outbox удаляет sent/skipped rows старше 14 дней. Для route-sheet widget остаётся `widget_messages` запись, но если исходная outbox row уже purged, delete job по dedup key не сможет восстановить message ID; в таком редком сценарии widget деактивируется, но его старое содержимое может остаться в Telegram. Для fallback plain-text route sheet после purge message ID не хранится отдельно. Courier-scoped DB read всё равно сразу перестаёт возвращать transferred stops.
- Статус: **CONFIRMED_BOLA — FIXED, MERGED AND DEPLOYED TO PRODUCTION**. PR #332 merged as `fcc32b119c3fd6c481e4939b4de0feb00fca8a62`; GitHub test/build/deploy checks succeeded; Railway deployment `ced4bad5-d50d-4e9a-827e-9406082583e6` is `SUCCESS`, `gulf-bot` is online (1/1), PostgreSQL is online, `pendingWork` is empty, and runtime logs contain `БОТ ГОТОВ`.
- **Manual production smoke test confirmed by owner 06.12.2026:** владелец выполнил передачу тестового маршрута A→B и подтвердил, что сценарий работает. Не использовать реальные клиентские маршруты для повторных проверок.
## 35. 30.11.2026 — outbox recipient binding and producer review

### Recipient sources

- `bot/bot.js` creates new-order notifications inside the `db.createOrder` transaction through `buildOrderNotifications`. Before validation is persisted, `bindWebAppOrderIdentity` binds `userId` and `userName` to the authenticated private Telegram `msg.from`; `validateOrder` returns an allowlisted object and drops arbitrary client fields. The client outbox recipient is therefore the authenticated sender, while the admin notification recipient is `ADMIN_CHAT_ID` from server configuration.
- `bot/db-adapter.js` `completeDeliveryStop` queues the delivered message to `route_stops.client_chat_id` read from the locked stop/order data, not from callback payload.
- `bot/cancel-flow.js` obtains client recipient from `orders.user_id` and courier recipient from the server-side route/courier join. It records cancel/edit notifications in the same transaction as the cancellation.
- `bot/route-service.js` sends route sheets and stop assignments to `courier.telegram_id` resolved from the database. Emergency transfer uses the target courier loaded and validated by the route service/DB transaction.
- `bot/courier-bot.js` uses Telegram private-chat context only after courier sender, active courier and route/stop ownership checks; client notifications use `stop.client_chat_id` from DB. `tracker.handleWidgetQuery` additionally binds the widget message to the chat and checks `orders.user_id` plus delivered status before accepting a rating.
- `bot/tracker.js` builds client tracker widgets from the order creation identity; `bot/summary.js` sends summaries to the configured admin chat. `bot/notify-queue.js` is an internal server-side wrapper; no HTTP endpoint exposes arbitrary enqueue payload/recipient.
- `bot/outbox.js` is the only runtime `INSERT INTO notification_outbox` callsite found in the repository scan. It validates `bot` against the internal bot allowlist and uses parameterized SQL. Admin retry endpoint is `verifyAdmin + settings.manage`, retries only a failed row and does not accept a replacement payload or recipient.

### Regression coverage

- PR #338 merged as `6affa70c563230f383dffcdf8f68f9e938e72efa`. `test/main-telegram-handler-security.pg.test.js` now supplies spoofed `userId` and `chat_id` in Web App JSON and asserts the durable `order-client:<id>` row targets the actual private Telegram sender, while `order-admin:<id>` targets server-side `ADMIN_CHAT_ID`. CI test job SUCCESS.
- Existing coverage remains in `test/outbox.pg.test.js` (dedupe/dependencies/retry/delete references), `test/widgets.pg.test.js` (tracker ownership/rating), `test/route-service.pg.test.js`, `test/cancel-flow.pg.test.js`, and courier handler security tests.
- Status: **STATIC_REVIEWED + TESTED for new-order recipient binding and existing tracker/courier/cancel paths**. No confirmed outbox recipient BOLA found in the reviewed producers. This does not close the full DB adapter caller map or all producer-specific negative-test work.
## 36. 30.11.2026 — protected admin HTTP route-role matrix

- PR #340 merged as `17ae694d7ac98e12f7aa17f694e29a5ffbee4c83`; it added settings-only read checks for `/api/zones`, `/api/map-links`, `/api/oil/usage`, `/api/geocode`, plus real-object-ID denial tests for product DELETE and courier reactivation.
- PR #348 merged as `37d2735487bbf7f64d9e962a3ed3cdc08c3e0055`; the HTTP RBAC matrix now also covers the registered legacy `POST /api/routes` and `POST /api/routes/:id/assign` endpoints: manager/warehouse receive 403 before handler execution, admin/operator reach the intentional 410 response.
- `test/admin-api-rbac.pg.test.js` covers the role/status matrix for orders, customers, sales analytics, routes, dispatch, courier lifecycle, stock, approvals, staff, audit, system status, product images, outbox retry, and all registered protected admin mutation endpoints. `test/admin-auth.pg.test.js` and `test/admin-staff-auth.pg.test.js` cover login/logout/me, sessions, staff CRUD/password/revocation, CSRF and last-admin protection.
- PR #348 CI run `46489970213` SUCCESS: 285 passed / 0 failed. PR #347 was closed without merge after main advanced; its replacement PR #348 was rebased onto current main and merged.
- Status: **PROTECTED_ADMIN_HTTP_ROLE_MATRIX_COMPLETE** for the current registered admin/courier HTTP routes. This does not claim completion of public Telegram-user API input review, every Telegram command/callback, full DB adapter caller map, outbox producer-specific negative tests or the global IDOR/BOLA audit.
## 37. 30.11.2026 — Telegram admin callback private-chat binding

- `bot/telegram-update-guards.js:isTrustedAdminSender` now requires all three facts: `query.from.id` equals the configured `ADMIN_CHAT_ID`; `query.message.chat.type === 'private'`; and `query.message.chat.id` equals the sender ID. Missing message/chat context fails closed.
- The main bot `cancel_<orderId>` callback uses this guard before reading or mutating the order. The change prevents a trusted sender's cancellation button from being accepted in a group or a different private chat; it is defense-in-depth for message-context binding, not a confirmed untrusted-sender IDOR.
- Unit coverage: `test/telegram-update-guards.test.js` checks trusted private sender, untrusted sender, trusted sender in a supergroup, trusted sender in another private chat, missing message context and missing configured ID.
- Real webhook PostgreSQL coverage: `test/main-telegram-handler-security.pg.test.js` submits a cancellation callback from the configured sender in a supergroup and asserts the order remains `CONFIRMED`; the existing untrusted-sender callback case remains covered.
- PR #343 merged as `162128bbfa515d5c80c000742d594396cc90bccf`; final required CI run `46483514445` SUCCESS, 285 passed / 0 failed. An earlier run exposed a duplicate fixture `update_id`; the test fixture was corrected to a unique update ID before merge.
- Railway production deployment `3bdbecec-85e6-4b1a-b1c8-e2cc85bbb4d8` SUCCESS for `gulf-bot`; service online 1/1, PostgreSQL online 1/1, no warnings/criticals/recent failures, `pendingWork` empty, runtime logs contain `БОТ ГОТОВ`.
- Status: **MERGED + CI_GREEN + DEPLOYED + RUNTIME_READY**. The separate admin-bot `ADMIN_USER_IDS` policy is unchanged; this patch only tightens the main bot's `ADMIN_CHAT_ID` private-chat contract.
## 38. 30.11.2026 — DB adapter owner-boundary review

### Courier route mutation contract

- PR #345 merged (`ec17cd78f7639f7e7c484e7335bc3ed455a84e5a`): `acceptRouteStop` and `startRouteIfAllAccepted` now require a positive `expectedCourierId`; `setStopStage`, `failDeliveryStop` and `completeDeliveryStop` require both positive `expectedCourierId` and `expectedRouteId`.
- These methods now always verify route ownership and that the courier is active and not archived inside the database transaction. Omitting owner context fails closed. Production `bot/courier-bot.js` callsites were checked: accept (line 896), start (802), stage changes (944/996), completion (1041), failure (1198) all pass authenticated courier ID; stop mutations also pass the callback's route ID.
- The prior optional parameters were a defense-in-depth gap, not a confirmed exploitable BOLA: all inspected production Telegram handlers already supplied the expected identity. PR #345 removes the unsafe default for future callers.
- Integration coverage updated across `test/complete-delivery-concurrency.pg.test.js`, `test/cancel-flow.pg.test.js`, `test/courier-guard.pg.test.js`, `test/delivery-failed.pg.test.js`, `test/helpers/deliver-order.js`, `test/orders-stock.pg.test.js`, `test/route-lock-order.pg.test.js`, `test/route-service.pg.test.js`, `test/route-transfer.pg.test.js` (existing owner-bound cases), and `test/widgets.pg.test.js`. New negative assertions confirm all five mutators reject missing owner context without changing route-stop state.
- PR CI run `46488091878` SUCCESS: 285 passed / 0 failed. Railway `gulf-bot` deployment `f3620b69-6a45-4cee-9112-f438e05eed30` SUCCESS on main commit `ec17cd78f7639f7e7c484e7335bc3ed455a84e5a`; service online 1/1, PostgreSQL online 1/1, no warnings/criticals/recent failures, pendingWork empty, runtime logs show DB initialized, both webhooks set and `БОТ ГОТОВ`.

### DB adapter / caller map — reviewed subset

- Customer-scoped reads and mutations (`getOrdersByUser`, customer profile, loyalty/bonus and referral flows) are called from authenticated Mini App / Telegram paths. Caller identity is derived from validated Telegram `initData` or webhook sender; client-supplied user IDs are not treated as authority. Relevant regression suites include order API/history, loyalty and referral tests.
- Courier self-service paths are in `bot/courier-bot.js`; current courier resolution uses active/non-archived checks. Route reads for a courier use `getRouteByIdForCourier` / `getRoutesByDateAndCourier`, which scope by assigned courier and active status and omit transferred stops. `route-sheet.loadSheet` independently requires `expectedCourierId`, joins the active courier and excludes transferred stops.
- Admin-wide reads such as `getOrders`, `getOrderById`, `getRoutes` and `getRouteById` are intentionally broad adapter methods, not authorization boundaries. Their exposed API routes are guarded by `verifyAdmin` plus permission middleware; order list/detail fields are then allowlisted by `admin-order-visibility.js` for operator/warehouse. Sales/customer analytics use separate `sales.view` / `customers.view` gates. Preserve the approved operator/warehouse financial field policy.
- Product/stock adapter operations are reached through admin API routes with `products.view`, `inventory.view`, `inventory.manage` or `settings.manage` as appropriate. The protected admin HTTP route-role matrix is now complete for current declarations through PR #340 + PR #348; public/user-facing Telegram API surfaces and all Telegram command/callback paths remain separate audit scopes.

### Direct SQL outside DB adapter — reviewed high-risk callsites

- `bot/tracker.js`: widget rating requires Telegram `from.id` to match private `chat.id`, resolves the widget by its Telegram message binding, verifies `orders.user_id` matches the sender and order is delivered/completed, then persists through `rateCourierForOrder`; duplicate rating is guarded by `route_stops.client_rating`.
- `bot/route-sheet.js`: direct SQL is route/courier scoped, requires active/non-archived courier and excludes `transferred` stops.
- `bot/widget-store.js`: generic persistence helpers are not authorization boundaries; security is supplied by the tracker / route-sheet callers before using them.
- `bot/telegram-state-store.js`: conversation state reads/writes/deletes are scoped by `(bot_name, chat_id, user_id, state_key)`; caller identity comes from Telegram update context.
- `bot/telegram-update-inbox.js`: durable update dedupe and lease operations are scoped by `(bot_name, update_id, lease_token)`; lease token is required for renew/complete/fail.
- `bot/outbox.js`: internal producers persist notifications; retry is exposed only through admin `verifyAdmin` + `settings.manage` and retries the stored failed row without caller-supplied recipient/payload. Producer recipient binding review is in section 35.
- `bot/admin-auth.js`: direct SQL implements session verification, staff RBAC, session revocation and audit; staff mutations require `staff.manage` and protect the final active admin.
- `bot/courier-bot.js`: the direct order lookup used by the main admin cancellation callback is reached only after the trusted-admin guard; Telegram identity binding for the main bot was tightened in PR #343.

- Status: **COURIER_MUTATOR_OWNER_BOUNDARY_CLOSED + PROTECTED_ADMIN_ROUTE_MATRIX_COMPLETE + REVIEWED_SUBSET_ONLY**. This is not completion of the full DB adapter method→caller map, all direct SQL/AST inventory, public/user API audit, all Telegram command/callback paths or the global IDOR/BOLA audit. Dynamic wrappers and every exported adapter method still require a complete caller map.

## 39. 06.12.2026 — IDOR/BOLA audit progress update

- Владелец вручную выполнил production smoke test передачи тестового маршрута от курьера A курьеру B и подтвердил: сценарий работает. Ранее открытый пункт из раздела 34 о ручной проверке A→B закрыт по подтверждению владельца. Это подтверждает пользовательский сценарий передачи, но не закрывает остальные P0.
- Для курьерского photo-order flow добавлена handler-level PostgreSQL regression-проверка в `test/courier-message-handler-security.pg.test.js`: активный владелец отправляет фото, state сохраняет максимальный `file_id`, чужой sender не может завершить привязку и потребить состояние, временная ошибка DB не теряет состояние, повтор успешно связывает тот же файл с pending stop его маршрута.
- PR #371 merged 06.12.2026 (merge commit `4d7e8107aa8957ad543a392a7cc0b90ecdebe540`). CI test workflow `47647882707` SUCCESS: **289 passed / 0 failed**. Separate main build/deploy workflow `47648004554` SUCCESS.
- Courier photo-order handler regression test passed in CI: active owner starts the flow, largest Telegram photo `file_id` is retained, foreign sender cannot complete or consume the owner's state, temporary DB error preserves state, and replay binds the photo to the owner's pending route stop. This is a PostgreSQL-backed handler test; a separate manual production photo-upload smoke test has not been reported.
- `POST /api/order` cross-user `Idempotency-Key` regression passed in CI: two signed Telegram users using the same key receive distinct orders; a replay by user A returns only A's original order. Authenticated Telegram identity is the owner boundary, not the body-supplied `userId`.
- Railway production service `gulf-bot` deployment `6faa9e50-8ab6-4d3d-9c62-94a12b89adec` SUCCESS on main commit `4d7e8107aa8957ad543a392a7cc0b90ecdebe540`; service state `live`, latest deployment SUCCESS, no staged changes.
- Owner confirmed production smoke test for route transfer A→B; this item is closed by owner confirmation.
- Next P0: complete Telegram command/callback identity + resource ownership matrix for main/client/courier/admin bots; finish DB adapter exported-method→caller map; finish outbox producer recipient binding and direct-SQL inventory gaps. Do not equate already-reviewed subsets with complete coverage.
- Global IDOR/BOLA status remains **IN_PROGRESS**. CRM remains BLOCKED until all P0 items are completed, tested, documented and explicitly signed off by owner.


## 40. 06.12.2026 — Telegram callback surface review (first pass)

### Registered callback surfaces reviewed

- `bot/bot.js` — main bot:
  - `rate_<courierId>_<stopId>_<rating>`: strict parser; `rateCourierForStop` checks the stop's order owner against Telegram `query.from.id`, verifies the supplied courier is the route's courier, requires both stop and order to be delivered, and allows one rating only.
  - `cancel_<orderId>`: requires `isTrustedAdminSender` — configured `ADMIN_CHAT_ID`, matching Telegram sender, and that sender's own private chat. Foreign sender and group-context negative webhook tests exist.
- `bot/courier-bot.js` — separate admin bot:
  - `activate_courier_<id>_<token>` and `cancel_<orderId>`: both require sender ID in `ADMIN_USER_IDS` (or the documented fallback when that list is absent). This policy is user-allowlist based, not bound to `ADMIN_CHAT_ID` or private-chat context. The distinction is intentional in the current code comments; keep it explicit and do not treat `ADMIN_CHAT_ID` as the authorization list for this bot.
- `bot/courier-bot.js` — courier bot:
  - `showroute`, `startroute`, `optimizeroute`, `reportroute`, `routeissue`, `deliver`, legacy `delivered/quickdelivered/failed/failreason/pickstop`, `handoffitem`, `handoffconfirm`: private-chat sender binding, active/non-archived courier lookup, route ownership, stop membership in that route, strict numeric parsing, and stop active/status checks precede route actions. Mutating DB adapter methods additionally require expected courier/route IDs.
  - `refresh_main`: separately requires an active courier; `noop` and `noop_cancelled` are non-mutating acknowledgements.
- `widget_query` tracker rating is handled in `bot/tracker.js`: requires `from.id === chat.id`, a tracker widget bound to that chat/message, the order owner to match the sender, and a delivered/completed order before calling the same owner-bound rating method.

### Existing negative test coverage

- `test/courier-guard.pg.test.js`: exercises every listed route callback family against another courier's route, rejects group callbacks, inactive-courier refresh, malformed IDs/reasons, and a stop ID belonging to a different route; asserts route/order/stop state is unchanged.
- `test/admin-callback-security.pg.test.js`: spoofed sender cannot activate a courier or cancel an order through the admin bot.
- `test/main-telegram-handler-security.pg.test.js`: foreign and group-context cancellation callbacks do not mutate an order. Added a handler-level PostgreSQL test for `rate_`: a foreign Telegram user cannot rate another user's delivered stop; the owner can rate it once. This new assertion is pending CI in the current PR.
- `test/widgets.pg.test.js`: tracker widget rating rejects foreign sender, wrong chat, stale widget, non-delivered order and cross-owner widget binding; successful owner rating is one-time.

### Initial DB adapter caller inventory

- First-pass static scan covered all 57 JavaScript modules under `bot/`, matching direct calls through `db`, `dbAdapter`, `adapter` and `this` against methods declared in `bot/db-adapter.js`.
- This gives an initial module→method index, not yet a complete authorization review. It does not prove coverage of dynamic property access, destructured aliases, wrappers or every test-only caller. Method-by-method ownership review and explicit accounting for unreferenced/legacy methods remain open.

### Review result and open policy note

- No confirmed unauthorized cross-user or cross-courier mutation was found in the callback paths reviewed in this first pass.
- The admin bot intentionally authorizes by `ADMIN_USER_IDS`; unlike the main bot cancellation callback, it does not require the callback message to be in the sender's private chat. If product policy requires private-chat-only admin actions, that is a separate policy change and must be confirmed before changing it.
- Callback review status: **FIRST_PASS_REVIEWED + NEGATIVE_TESTS_EXIST + ONE_NEW_RATE_HANDLER_TEST_PENDING_CI**. This does not close Telegram command/message handlers, the complete DB adapter caller map, outbox recipient audit or global IDOR/BOLA P0.


## 41. 06.12.2026 — Client and courier command/message/API identity review (first pass)

### Customer Mini App and Telegram bot

- Public bot commands `/start`, `/shop`, `/help`, `/orders` return only generic shop/help/history instructions; they do not query or disclose a user's order/profile data.
- Web App order messages are accepted only through `bindWebAppOrderIdentity`: private chat, valid positive Telegram sender ID, and `chat.id === from.id`. JSON-supplied `userId`, `userName` and `chat_id` are overridden/ignored. Existing webhook PostgreSQL test checks sender spoofing, group context and outbox recipient binding.
- Mini App HTTP identity is derived from Telegram-signed `X-Telegram-Init-Data` via `verifyInitData`; request-body IDs are not authority.
- `/api/profile` GET/PUT scopes profile lookup/update by authenticated Telegram ID; display name is taken from signed Telegram data, while only phone is accepted from the body.
- `/api/orders/my` and `/api/orders/my/hide` pass authenticated user ID to DB methods. SQL predicates scope both reads and hides by `orders.user_id`; hide affects only that user's delivered/completed/cancelled orders.
- `/api/loyalty`, `/api/bonuses`, and `/api/referral/check` use the same signed identity. Bonus ledger and turnover queries are scoped by that user ID. Referral check does not accept a phone number from query parameters.
- `POST /api/order` uses signed initData for owner/name, validates catalog pricing on the server, and looks up `Idempotency-Key` with both authenticated user ID and key.

### Courier commands and free-text/photo handlers

- Courier commands `/start`, `/car`, `/today`, `/route`, `/done`, `/status`, `/help` all require `isPrivateCourierMessage`; route/data commands additionally require an active, non-archived courier and use that courier's Telegram ID for route queries.
- The shared message handler rejects group or mismatched sender/chat messages before reading or consuming PostgreSQL conversation state. State keys include bot name, chat ID and user ID.
- Registration and vehicle self-service use the authenticated Telegram sender and owner-bound DB adapter methods. The photo handler requires a private message and active courier, stores only that courier's active route/pending order context, and the message handler revalidates current route ownership before attaching a photo.
- `/summary` on the admin bot requires the configured `ADMIN_USER_IDS` sender allowlist and invokes the summary service configured with `ADMIN_CHAT_ID`; it does not choose the summary recipient from arbitrary request-body data.

### Existing test evidence

- `test/order-history.pg.test.js`: signed initData required; user A cannot read or hide user B's order; active orders cannot be hidden; no-store and response field minimization checked.
- `test/loyalty.pg.test.js`: invalid/missing initData rejected; user-specific turnover/discount separation checked.
- `test/referral-api.pg.test.js`: missing auth rejected; body/query-supplied user identity cannot replace signed Telegram identity for bonus profile; referral self/unknown/phone matching rules covered.
- `test/main-telegram-handler-security.pg.test.js`: Web App spoofed IDs/names and outbox recipient spoofing rejected; courier message handler tests cover foreign sender and retry-safe state handling.
- These reviewed routes show no confirmed cross-user access in this first pass. The complete Telegram command/message inventory, all exported DB adapter methods, all admin API paths, outbox recipient producers and direct SQL callsites remain in scope before global sign-off.


## 42. 06.12.2026 — DB adapter method inventory and admin HTTP route gate scan

### Static method/caller inventory

- Parsed `bot/db-adapter.js`: **80 method declarations** including constructor and internal helpers; **73 public methods**.
- First-pass direct-call scan across all 57 `bot/*.js` runtime modules found direct runtime callsites for 67 public methods. This is a syntactic inventory only; it is not a substitute for tracing every call path and trust boundary.

- Direct callers grouped by module (first-pass static matches):
  - `bot/bot.js`: `getCustomerProfile`, `upsertCustomerProfile`, `rateCourierForStop`, `createOrder`, `updateOrderStatus`, `getSettings`, `getBonusBalance`, `resolveReferrer`, `cancelOrderByNumber`, `getLoyalty`, `getDiscountByCode`, `getZoneByCode`, `getOrderByIdempotencyKey`, `getProductById`, `getPublicCatalog`, `seedProductsFromCatalog`.
  - `bot/courier-bot.js`: courier profile/activation methods; courier and admin route reads; route transfer request/handoff/accept/start/stage/fail/complete/photo mutations; admin order/customer/zone/analytics reads; product and stock management. Exact method set includes `getCouriers`, `updateCourier`, `setCourierActive`, `archiveCourier`, `getCourierByTelegramId`, `requestCourierReactivation`, `approveCourierReactivation`, `activateCourier`, `createCourier`, `getRoutes`, `getRouteById`, `getRouteByIdForCourier`, `recordRouteTransferRequest`, `markRouteHandoffStopReceived`, `confirmRouteHandoff`, `acceptRouteStop`, `startRouteIfAllAccepted`, `getRouteStopAtClient`, `setStopStage`, `failDeliveryStop`, `completeDeliveryStop`, `updateStopPhoto`, `getOrdersPage`, `getOrderCustomers`, `getOrders`, `updateOrderStatus`, `getOrderById`, `getZones`, `getDayStats`, `getAnalytics`, `getAllProducts`, `getStockMovements`, `createProduct`, `updateProduct`.
  - `bot/courier-date.js`: `getRoutesByDateAndCourier`, `getMoscowToday`.
  - `bot/order-stats.js`: `getFirstOrderDate`, `getOrderSeries`, `getKpi`, `getMoscowToday`, `getShopAnalytics`, `getOrderTotals`.
  - `bot/order-history-routes.js`: `getOrdersByUser`, `hideOrdersForUser`.
  - `bot/loyalty-routes.js`: `getLoyalty`.
  - `bot/referral-routes.js`: `getSettings`, `getBonusSummary`, `resolveReferrer`.
  - `bot/route-service.js`: `getRouteByIdForCourier`, `transferRemainingRoute`, `createRoute`, `setStopEta`, `activeRouteNumberForOrder`, `getOrderByNumber`.
  - `bot/tracker.js`: `rateCourierForOrder`.
  - `bot/summary.js`: `getDaySummary`.
- Two additional public methods are internal helper dependencies only: `getLoyaltyTiers` and `getCustomerTurnover`.
- No direct runtime caller was found for:
  - `deleteAllOrders` — destructive helper, referenced by tests/docs but not by a runtime bot module or registered HTTP route in the scanned code. Treat as dormant/high-risk; do not expose or call it from production paths.
  - `getOrderByOrderNumber`, `courierIdForOrder`, `getProducts` — no direct runtime caller found in the scan; likely legacy/unused methods pending confirmation.
- `getOrderById`, `getOrderByOrderNumber`, `getOrders`, `getRoutes`, `getRouteById`, `getCouriers`, `getAllProducts` and `getStockMovements` are broad methods, not self-authorizing boundaries. Their use must remain behind the corresponding admin session/permission middleware or a separate owner-scoped method.
- Naming caveat: `getOrderByNumber` is a legacy alias to `getOrderById` (primary key lookup), not an `order_number` lookup; its only direct runtime caller is `route-service.js`. `getOrderByOrderNumber` is the actual order-number lookup and has no direct runtime caller in the scan. Keep these distinct to avoid passing a public order number into a PK lookup.
- Known owner-scoped customer methods include `getCustomerProfile`, `upsertCustomerProfile`, `getOrdersByUser`, `hideOrdersForUser`, `getBonusBalance`, `getBonusSummary`, `getCustomerTurnover`, `getLoyalty` and `getOrderByIdempotencyKey`. Owner identity must come from validated Telegram initData, never a body/query ID.
- Known courier-scoped methods include `getRouteByIdForCourier`, `getRoutesByDateAndCourier`, `getRouteStopAtClient`, `updateStopPhoto`, `acceptRouteStop`, `startRouteIfAllAccepted`, `setStopStage`, `failDeliveryStop`, `completeDeliveryStop`, `markRouteHandoffStopReceived` and `confirmRouteHandoff`; mutation calls require explicit expected courier/route context.

### Admin HTTP route gates

- First-pass route declaration scan of `bot/courier-bot.js` found admin HTTP routes protected by `verifyAdmin` plus specific permission gates: `settings.manage`, `staff.manage`, `routes.manage`, `orders.view`, `customers.view`, `products.view`, `inventory.view`, `inventory.manage`, or `requireOrderStatusPermission`.
- The separately registered order analytics routes in `bot/order-stats.js` use `verifyAdmin` plus `sales.view`.
- Public exceptions found in this scan are `/api/health` (health metadata) and `/api/product-images/*` (public product-image content only, strict object-key format and short-lived signed URL); they do not return order/customer/courier records.
- Legacy route creation/assignment endpoints return HTTP 410 rather than mutating assignments. Active route construction and transfer use the route service and owner/role checks.
- Broad order/customer/product/route results are passed through the existing role-specific visibility filters where applicable; preserve the approved operator/warehouse financial field policy.

### Open review items

- Manually trace all 67 direct-call method families to their exact API/Telegram entrypoints and role/owner predicates; static method matching alone does not close the method→caller map.
- Review dynamic aliases/wrappers, tests that call adapter methods directly, and direct SQL outside the adapter. Confirm that the dormant `deleteAllOrders` helper remains test-only and decide whether to make it inaccessible to production code.
- Reconcile this inventory with the existing admin RBAC matrix and the complete direct-SQL inventory before marking P0 complete.
- DB adapter review status: **STATIC_INVENTORY_COMPLETE + OWNER_SCOPED_SUBSET_REVIEWED + METHOD_BY_METHOD_AUTHORIZATION_REVIEW_IN_PROGRESS**.


## 43. 06.12.2026 — Additional direct-SQL modules reviewed

A second code-search pass for `pool.query` / `client.query` identified additional runtime modules beyond the previously catalogued stores and adapter. The following request/data boundaries were inspected:

- `bot/admin-dashboard.js`: route requires `verifyAdmin` + `dashboard.view`; customer names, order totals/revenue and inventory data are independently filtered by `customers.view`, `sales.view`, and `inventory.view/products.view`. `test/admin-dashboard-rbac.pg.test.js` verifies role-based visibility for admin, manager, operator and warehouse.
- `bot/workspace-calendar.js`: staff list/create/delete require `workspace.manage`; calendar read requires `workspace.view`; delivery scheduling requires `orders.schedule`; manager edit requires `workspace.manage`; self-update requires `workspace.update_self` and SQL predicate `assigned_to = req.admin.userId`, with status-only body. Calendar visibility is scoped to manager, assigned employee, or company-visible non-task items; schedule order list is permission-gated and sales totals are separately masked. `test/workspace-calendar.pg.test.js` covers cross-employee task read/update denial, forbidden field injection/reassignment, non-task self-update denial, delete/create denial, schedule role denial and sales-field masking.
- Policy boundary to confirm: `orders.schedule` intentionally returns a limited unassigned-order queue containing customer name, address, payment type/status and delivery status/date to scheduling roles (manager/operator); phone and financial total are not included unless separately authorized by `sales.view`. This is purpose-limited scheduling access, not general `customers.view`. Keep it only if operator scheduling is expected to require these fields.
- `bot/cancel-flow.js`: `queueCancelNotices` is invoked inside the order cancellation transaction with the trusted order row; notification recipients are taken from the linked route courier and `orders.user_id`. `checkStopActive(pool, stopId)` is a read-only status check by stop ID, not an authorization check by itself; its courier callback caller must continue to run route+stop ownership preflight first. Existing `test/courier-guard.pg.test.js` and `test/cancel-flow.pg.test.js` cover cross-route denial, cancellation and race behaviour.
- `bot/partsapi-protection.js` and `bot/partsapi-cache.js`: shared PostgreSQL rate-limit counters use an HMAC of the client IP, route-pattern scope (not concrete order/customer IDs), fail closed if the limiter is unavailable, and enforce daily PartsAPI budgets. VIN cache keys use HMAC rather than raw VIN; `test/partsapi-protection.pg.test.js` and `test/partsapi-cache-vin-privacy.test.js` cover the relevant protections.
- `bot/oil-catalog.js` / `bot/oil-routes.js`: public VIN/make/model/car lookups expose catalogue data only and use parameterized IDs/queries. Product-approval admin routes require `verifyAdmin` + `settings.manage`; writes lock and verify the parent product before replacing approvals. No customer/order identity is used by these catalogue queries.
- `bot/db.js`: direct SQL is schema setup/migrations and one-time feature flags, not request-level resource lookup; treat migration review separately from IDOR endpoint authorization.

### Result

- No confirmed IDOR/BOLA issue found in these additional direct-SQL modules during this pass.
- The workspace calendar self-update and role visibility rules are backed by PostgreSQL integration tests; no new production-code change was needed.
- Direct-SQL audit remains a grep/code-search inventory, not a complete AST/data-flow proof. Remaining work: method-by-method review of every DB adapter caller, dynamic aliases/wrappers, and a final reconciliation of all direct SQL callsites with the API/role matrix.


## 44. 06.12.2026 — Admin role matrix revalidation

Re-read `bot/admin-permissions.js` and the permission integration tests while tracing the admin DB adapter callers:

- `admin`: wildcard permission set.
- `manager`: dashboard, orders view/process, customers, sales, workspace view/manage/self-update, delivery scheduling; no staff or inventory management.
- `operator`: dashboard, orders view/process, route management, workspace view/self-update, delivery scheduling; no customer database, sales, inventory, staff or settings access.
- `warehouse`: dashboard, orders view/fulfill, product/inventory view/manage, workspace view/self-update; no order processing, customer database, sales or staff management.
- Unknown roles/permissions fail closed. `requireOrderStatusPermission` rejects courier-only delivery statuses for every admin role; READY statuses require `orders.fulfill`, other allowed processing statuses require `orders.process`.
- `test/admin-permissions.test.js`, `test/admin-dashboard-rbac.pg.test.js`, and `test/workspace-calendar.pg.test.js` cover role gates, data masking and self-update ownership.

No privilege escalation was confirmed in the reviewed role matrix. Keep role-specific response filters on broad DB adapter methods; middleware authorization alone does not justify returning every field to every role.


## 45. 06.12.2026 — Continued DB adapter trace, outbox recipient binding (first pass), and approved scheduling policy

### Approved scheduling data scope

- Product owner explicitly confirmed that the operator's existing `orders.schedule` access remains unchanged.
- The unassigned-order scheduling queue may continue to expose the limited fields needed to arrange delivery: customer name, delivery address, payment type/status, and delivery status/date.
- Phone number remains excluded. Financial totals remain separately permission-gated by `sales.view`. This is a purpose-limited scheduling capability, not general `customers.view` access.
- No permission or response-filter code was changed for this decision.

### DB adapter ownership trace — additional method families

- Courier self-service profile mutation `updateCourier(courierId, updates, expectedTelegramId)` uses an allowlist of `vehicle_type` / `license_plate` and SQL predicates for both courier row ID and Telegram ID, plus active/non-archived state.
- Courier route reads distinguish broad admin methods (`getRoutes`, `getRouteById`) from courier-scoped methods (`getRouteByIdForCourier`, `getRoutesByDateAndCourier`). Courier-scoped SQL binds route and courier IDs and requires an active, non-archived courier.
- Route handoff, stop acceptance, route start, stage changes, failure, completion, ETA and photo updates bind the expected route/courier context in SQL or within the same transaction. Stop mutations lock route/stop rows and re-check current ownership and courier activity before committing.
- Customer history, hide, bonus, turnover, loyalty and idempotency lookups remain user-scoped in SQL. Broad order/customer/product/stock methods return administrative datasets and therefore depend on the verified admin middleware, permission gate and role-specific response filters at their callers.
- `getOrderByNumber` remains a legacy alias to primary-key lookup; `getOrderByOrderNumber` is the actual public order-number lookup. Do not interchange them.
- `deleteAllOrders` remains a destructive, dormant adapter method with no runtime caller found in the prior static scan. It is not exposed by a registered HTTP route in the reviewed route inventory. Treat it as high-risk dormant code; do not call it from production paths. A separate decision is still needed on removing it or restricting it to test-only use.
- This is a continued manual trace, not yet a complete method-by-method sign-off for all 67 runtime-called public methods. Dynamic aliases, wrappers and external callers remain in scope.

### Outbox recipient binding — first pass

Reviewed the recipient construction and message-edit paths in `bot/courier-bot.js`, `bot/route-service.js`, `bot/cancel-flow.js`, `bot/tracker.js`, `bot/route-sheet.js`, `bot/summary.js`, and `bot/outbox.js`.

- Admin notifications resolve to the configured `ADMIN_CHAT_ID`; admin action buttons separately validate the Telegram sender against `ADMIN_USER_IDS`.
- Client notifications in the reviewed delivery/status/cancellation paths use `orders.user_id` or `route_stops.client_chat_id` copied from the server-side order record, not a request-supplied recipient.
- Courier route notifications use the Telegram ID from the selected courier record. Route creation and transfer obtain order/route/courier records server-side; route transfer validates source ownership, target courier activity and active-route state before queuing notifications.
- Cancellation notices derive recipients from the linked route courier and trusted order row inside the order-status transaction.
- Tracker widget edits resolve the existing widget by its server-side kind/reference and bind the Telegram chat/message from the stored widget record. Tracker rating additionally checks sender/chat equality, widget-to-message binding, order ownership and delivered status before the owner-scoped rating method.
- Route-stop message deletion/editing resolves the stored courier chat/message IDs from `route_stops`. The transfer path supersedes pending assignment messages and queues dependent deletion jobs, so an in-flight send is allowed to finish before its old message is revoked.
- No confirmed cross-user recipient substitution was found in these reviewed producer paths. The review is a first pass: all remaining outbox producers, generic `enqueue` callers, and notification state transitions still require a complete caller inventory and negative tests before global sign-off.

### Status

- Approved `orders.schedule` data scope: **CONFIRMED — NO CODE CHANGE**.
- Reviewed DB adapter families above: **STATIC_REVIEWED**; the complete 67-method caller matrix is still **IN_PROGRESS**.
- Outbox recipient binding: **FIRST_PASS_STATIC_REVIEWED**; not globally closed.
- Global IDOR/BOLA audit: **IN_PROGRESS**. No overall security sign-off is granted by this entry.


## 46. 06.12.2026 — New-order notification recipient trace

- `POST /api/order` validates Telegram-signed `X-Telegram-Init-Data`; `userId` and `userName` are then overwritten from the verified Telegram user before the order is persisted.
- The Web App Telegram-message path uses `bindWebAppOrderIdentity` to bind identity to a private message sender; JSON-provided `userId`, `userName` and `chat_id` are not authoritative.
- `saveOrderToDb` is the only reviewed construction path for `buildNotifications`: its callback closes over the server-authenticated order object. `buildOrderNotifications` addresses the client using `order.userId`, while the admin notification uses configured `ADMIN_CHAT_ID`. The user-controlled Web App JSON does not select either recipient.
- `db-adapter._createOrderOnce` invokes the callback inside the order transaction. The adapter's callback parameter is an internal code trust boundary, not a request field; keep it supplied only by trusted server modules. The generic outbox `enqueue` itself does not authenticate recipients and must never be exposed as a client-facing API.
- `test/main-telegram-handler-security.pg.test.js` verifies that spoofed Web App `userId` / `chat_id` do not redirect the client notification and that the admin notification remains bound to `ADMIN_CHAT_ID`.
- `test/outbox.pg.test.js` covers outbox deduplication, dependency ordering, delivery retries, route-sheet deletion target resolution from the original sent row, and widget deactivation during route-message revocation.
- Result: no confirmed recipient substitution found in the reviewed new-order path. Remaining outbox producer inventory and broader DB caller reconciliation are still open; this is not global sign-off.


## 47. 06.12.2026 — Additional direct-SQL identity stores and admin-session boundary

A follow-up repository-wide code-search pass found direct-SQL modules not included in the earlier `bot/*.js` adapter caller inventory. The following modules were reviewed:

- `bot/admin-auth.js`: staff login selects by normalized login and verifies the stored scrypt hash; staff session creation re-locks the account row and rechecks active state plus the exact password hash before inserting the session. `verifyAdmin` resolves the current role from the linked `admin_users` row, rejects disabled/deleted staff accounts, checks expiry and idle timeout, performs a conditional session touch before continuing, sets `no-store`, and rejects unsafe cross-origin requests. Staff role/active/password updates revoke that user's sessions; staff routes require `staff.manage`. Legacy key sessions remain separately identified and disabled when the key is absent.
- `bot/telegram-state-store.js`: conversation state is keyed by the composite `(bot_name, chat_id, user_id, state_key)`; reads, takes and clears include all four predicates, and expired state is not returned. The message handlers separately enforce private-chat sender/chat equality before using this store.
- `bot/telegram-update-inbox.js`: update identity is `(bot_name, update_id)`; renew/complete/fail mutations additionally require the current random lease token and `processing` status. This prevents a stale worker from completing or failing an update after another worker has reclaimed its lease. The webhook secret and Telegram sender checks remain upstream trust boundaries.
- `bot/widget-store.js`: widget records are keyed by `(kind, ref)`; message lookup binds `kind + chat_id + message_id + active`. The store is a generic internal persistence layer, not an authorization layer by itself. Tracker callers must retain sender/order-owner checks; route-sheet callers must retain the route/courier owner check before queuing edits.
- `bot/route-sheet.js`: `loadSheet` queries only a route matching both route ID and expected courier ID and requires that courier to be active/non-archived. The route-sheet integration test verifies a foreign courier ID cannot queue an edit.
- Archived snippets under `project-files/archive-vps/` also contain SQL but are archived reference material, not imported by the active runtime. They are excluded from runtime IDOR conclusions unless reactivated.

### Test evidence reviewed

- `test/admin-auth.pg.test.js`: login/session cookie behaviour, brute-force limits, CSRF/origin rejection and audit logging.
- `test/widgets.pg.test.js`: tracker and route widget flows; route-sheet edits are rejected for a mismatched courier ID and for a missing widget.
- `test/courier-guard.pg.test.js`: courier message/callback boundaries and route/stop ownership negative cases.
- `test/main-telegram-handler-security.pg.test.js`: Telegram sender identity and outbox recipient spoofing checks.

### Result and remaining gaps

- No confirmed IDOR/BOLA was found in these additional identity/session stores during this pass.
- The generic widget/outbox stores deliberately do not independently authenticate a caller; their security depends on the trusted internal producer and the resource-owner checks immediately before use. They must not be exposed directly to HTTP or Telegram payloads.
- Repository-wide direct-SQL search now includes the above active modules. A full AST/data-flow review and complete reconciliation of every generic store/outbox callsite remain outstanding.
- Global IDOR/BOLA status remains **IN_PROGRESS**.


## 48. 06.12.2026 — Webhook trust boundary, role response filters, and product-image routes

### Telegram webhook authentication and replay handling

- Both active webhook entry points (`/webhook/main` and `/webhook/courier`) require the Telegram `X-Telegram-Bot-Api-Secret-Token` header and compare it with the configured secret using constant-time comparison.
- Both validate `update_id` as a positive safe integer before dispatch.
- The durable inbox uses `(bot_name, update_id)` for deduplication and a per-claim lease token for renew/complete/fail. Completion/failure is conditional on the active lease and processing state, preventing an old worker from acknowledging an update after lease reclamation.
- Main and courier bots use distinct inbox namespaces, so equal Telegram update IDs for different bots do not collide.
- Async Telegram handlers are tracked and awaited by the update processor before the inbox is marked complete; failures propagate to the webhook response and leave the update retryable.
- No webhook identity-spoofing or stale-lease bypass was identified in this static review. Telegram webhook secret configuration remains a deployment prerequisite.

### Role-specific response filtering and administrative object IDs

- Rechecked the response filters used by `/api/orders`, `/api/couriers`, `/api/routes`, and `/api/products`.
- Operator responses are allowlisted to the fields needed by the dispatch/order workflow; warehouse order/product responses remove customer PII and financial fields; unknown roles fail closed in the filter functions.
- The owner-approved operator scheduling queue remains unchanged: `orders.schedule` may expose the limited name/address/payment-status/date fields needed for delivery scheduling; phone remains excluded there, and financial totals require `sales.view`.
- Admin mutation routes using numeric order, courier, route, or product IDs are behind `verifyAdmin` and the corresponding permission gate. Courier route construction validates selected courier activity and routes through the shared transactional route service. Legacy route create/assign endpoints return 410.
- Tests reviewed: `test/admin-order-visibility.test.js`, `test/admin-product-visibility.test.js`, `test/admin-dispatch-visibility.test.js`, plus PostgreSQL-backed admin/RBAC tests previously catalogued.

### Product image upload and public retrieval

- `POST /api/products/images` requires `verifyAdmin` + `settings.manage`, validates the actual image signature and a 5 MB limit, generates a server-side random UUID object key, and uploads through a short-lived signed PUT URL. S3 credentials are not sent to the browser.
- `GET /api/product-images/*` is intentionally public for catalogue rendering; it only accepts the restricted `products/<uuid>.(jpg|png|webp)` key shape and returns a short-lived signed GET redirect. The endpoint exposes catalogue image content, not customer/order records.
- Stock movement reads require `inventory.view`; stock writes require `inventory.manage`, strict numeric IDs and allowlisted stock fields with an expected-stock concurrency check.
- No cross-user data exposure was identified in these image/stock paths. Public image access is intentional and should remain limited to product-catalogue objects.

### Test evidence and remaining limits

- Reviewed tests: `test/telegram-update-inbox.pg.test.js`, `test/telegram-update-guards.test.js`, `test/product-image-storage.test.js`, and the three role-visibility test files above.
- This remains a manual static review of the named routes/modules and their tests, not a complete automated AST/data-flow proof.
- Remaining audit work: reconcile every DB adapter method and every generic outbox/widget producer/caller; inspect any dynamic aliases/wrappers and test all relevant negative cases on the current code snapshot.
- Global IDOR/BOLA status remains **IN_PROGRESS**. No overall security sign-off is granted by this entry.


## 49. 06.12.2026 — Continued DB adapter trace: customer ledger, referral, catalogue, stock and analytics

### Customer-owned ledger and history methods

- `getBonusBalance(userId)`, `getBonusSummary(userId)`, `getCustomerTurnover(userId)`, and `getLoyalty(userId)` bind all customer ledger/order reads to the authenticated `userId`.
- `getOrdersByUser(userId)` filters by `orders.user_id` and `customer_hidden = false`; `hideOrdersForUser(userId, orderNumbers)` updates only rows matching both the signed owner ID and submitted order numbers, and only for terminal statuses.
- `getOrderByIdempotencyKey(userId, key)` scopes idempotency lookup to the owner ID plus key. The API obtains the owner ID from signed Telegram initData, not request body/query.
- Referral bonus grant/reversal helpers receive the trusted order row inside the order transaction and use its stored `referrer_id`, `user_id` and `order_id`; they do not accept a client-selected ledger owner.
- No cross-customer ledger/history access was identified in these methods.

### Referral-code enumeration — intentional behaviour / privacy note

- Referral codes are deliberately formatted as `REF-<Telegram ID>`, per the existing referral-program design.
- Authenticated `GET /api/referral/check` validates whether a supplied code maps to a known customer and returns a boolean result. The phone query parameter is deliberately ignored; the endpoint does not reveal whether an arbitrary phone matches the referrer's stored phone.
- The endpoint is rate-limited (30 requests per minute per current route policy) and requires signed Telegram initData.
- Because the code embeds the Telegram ID and the endpoint returns validity, it inherently permits an authenticated user to test whether a candidate ID has a customer/referral record. This is not a cross-user record read and is consistent with the current shareable-code design, but it is a privacy trade-off rather than a zero-disclosure design.
- No change made. If the owner later wants to prevent account-existence probing, replace sequential/predictable ID-based codes with random opaque referral tokens and return a uniform invalid response. This would require a product/data migration decision, not an unreviewed security patch.

### Discounts, delivery zones, catalogue and inventory

- `getDiscountByCode` reads only active, date-valid, in-limit promo records using a parameterized code lookup; order placement performs the server-side eligibility/usage transaction.
- `getZoneByCode` and `getZones` expose active delivery-zone configuration used by checkout; they do not return customer/order records.
- `getPublicCatalog` returns the public product catalogue and intentionally exposes only a coarse stock state plus a small stock-left band (1–5); it strips raw stock before returning. Admin catalogue methods are broad and remain behind `products.view` / `settings.manage` plus role filters.
- `getStockMovements(productId)` is a broad product-specific history method; its HTTP caller validates a positive numeric ID and requires `inventory.view`. Stock writes require `inventory.manage`, an allowlisted payload and expected-stock compare-and-set. The adapter records actor ID/role and reason in the same transaction.
- `getDayStats` / `getAnalytics` return dispatch and financial aggregates; their HTTP routes are permission-gated, and financial fields are masked when the caller lacks `sales.view`.

### High-risk dormant method reaffirmed

- `deleteAllOrders()` has no runtime caller found in the static caller scan. It deletes all routes, stops and orders inside a transaction after attempting to restore stock for active orders. The method is destructive and must remain unreachable from request handlers; consider removing it or moving it into a test-only utility in a separately reviewed change.
- Broad `getOrderById`, `getOrderByOrderNumber`, `getOrders`, `getAllProducts` and `getStockMovements` are data-access methods, not authorization boundaries. Their callers must retain the documented admin middleware/permission and response filters.

### Status

- Customer ledger/history/referral methods: **STATIC_REVIEWED**.
- Referral-code account-existence behaviour: **DOCUMENTED DESIGN TRADE-OFF; NO CODE CHANGE**.
- Catalogue/inventory/analytics methods: **STATIC_REVIEWED** at the named API callers.
- Complete DB adapter caller reconciliation and generic outbox/widget callsite audit remain **IN_PROGRESS**. Global IDOR/BOLA status remains **IN_PROGRESS**.


## 50. DB adapter caller reconciliation — второй проход (06.12.2026)

Снимок: `main` commit `9e4502658fcdda492b817d67e15db4d17b04727d` (после PR #374). Проверены определения DB adapter и найденные production call sites в `bot/bot.js`, `bot/courier-bot.js`, `bot/route-service.js`, `bot/order-history-routes.js`, `bot/referral-routes.js`, `bot/loyalty-routes.js`, `bot/order-stats.js`, `bot/summary.js`, `bot/route-date.js`, `bot/courier-date.js`. Это текстовый caller sweep, не полный AST/data-flow анализ.

### 50.1 Customer-scoped helpers

| Метод | Найденный production caller | Scope / вывод |
|---|---|---|
| `getCustomerProfile`, `upsertCustomerProfile` | `bot/bot.js` profile API | ID передаётся из `authenticatedTelegramUser`; profile write allowlist ограничен именем/телефоном, адресные поля в профиле очищены |
| `getOrdersByUser`, `hideOrdersForUser` | `bot/order-history-routes.js` | Обе операции получают ID из подписанного Telegram initData; SQL истории и сокрытия включает `user_id`; скрывать можно только завершённые заказы, список ограничен 100 номерами |
| `getBonusBalance`, `getBonusSummary` | `bot/bot.js`, `bot/referral-routes.js` | Баланс/история фильтруются по authenticated user ID; начисление/отмена бонусов привязаны к trusted order row и транзакциям |
| `getCustomerTurnover`, `getLoyalty` | `bot/bot.js`, `bot/loyalty-routes.js` | Telegram ID приходит из проверенного контекста; turnover SQL ограничен `orders.user_id` и доставленными/завершёнными статусами |
| `getOrderByIdempotencyKey` | `bot/bot.js` `POST /api/order` | SQL ищет одновременно `user_id` и idempotency key; user ID берётся из результата проверки initData, а не из клиентского body |
| `resolveReferrer` | `bot/referral-routes.js`, серверная валидация заказа в `bot/bot.js` | В публичной проверке кодируется/проверяется только candidate ID; произвольный phone query игнорируется. Предсказуемый REF-ID оставляет документированный account-existence trade-off (раздел 49), не является выдачей чужой записи |

### 50.2 Courier and route helpers

| Метод / группа | Найденные callers | Проверка |
|---|---|---|
| `getCourierByTelegramId` | Courier message/callback handlers, route cards, registration/re-activation flow | Метод намеренно возвращает также неактивные/архивные записи: это нужно для /start и reactivation. Для доступа к маршруту используются active/archive guard и `getRouteByIdForCourier`; mutators handoff/delivery повторно проверяют expectedCourierId и active courier в SQL. Старые/неактивные записи не должны считаться авторизованным субъектом только потому, что lookup вернул строку |
| `getRouteByIdForCourier` | `bot/courier-bot.js`, `bot/route-service.js` | Courier-facing reads привязаны в SQL к route ID, courier ID, active courier и `archived_at IS NULL`; transferred stops исключены из courier view |
| `getRouteById` | Три production callsites в `bot/courier-bot.js`: после успешного handoff confirmation; admin route transfer; admin route optimization | Handoff read выполняется после `confirmRouteHandoff` с expectedCourierId. Оба HTTP admin действия требуют `verifyAdmin + routes.manage`. Метод остаётся широким helper без собственного owner predicate; новые callers требуют отдельного review |
| `getCouriers` | `/api/couriers`, `/api/admin/couriers`, admin route build/transfer и внутренний notification fallback | `/api/couriers`: `routes.manage` + `filterCouriersForRole`; `/api/admin/couriers`: `staff.manage` + явная проекция без Telegram ID, activation token и внутренних полей. Route transfer предварительно проверяет active/non-archived. Route build предварительно проверяет active; главное — `createRoute` повторно блокирует строку курьера и требует одновременно `is_active=true` и `archived_at IS NULL` в той же транзакции |
| `createRoute`, `transferRemainingRoute` | `bot/route-service.js`, защищённые admin route endpoints | DB transaction повторно проверяет courier/route/order/stop ownership; клиентский payload не может самостоятельно назначить recipient или обойти active/archive check |
| `acceptRouteStop`, `startRouteIfAllAccepted`, `setStopStage`, `failDeliveryStop`, `completeDeliveryStop`, `updateStopPhoto`, `setStopEta`, handoff mutators | Courier callbacks, text/photo continuation, route service | Scope передаётся из Telegram sender → courier record → owned route; mutators повторно проверяют route/courier/stop в SQL и используют ожидаемые IDs. Существующие PostgreSQL tests покрывают cross-route stop, бывшего курьера после transfer, stale photo/ETA и основные delivery transitions |

### 50.3 Orders, products, inventory and analytics

| Метод / группа | Найденный caller / gate | Вывод |
|---|---|---|
| `getOrdersPage` | `GET /api/orders`: `verifyAdmin + orders.view` | Результат проходит через `filterOrderListItem(role)`; это role-based visibility, не customer-owner lookup |
| `getOrderCustomers` | `GET /api/orders/customers`: `verifyAdmin + customers.view` | Отдельный endpoint для клиентского списка |
| `getOrders` | `GET /api/dispatch/unassigned-orders`: `verifyAdmin + settings.manage` | Полный SELECT используется только в admin dispatch feed; прежнее ограничение только `routes.manage` уже исправлено |
| `getOrderById` | Admin cancel callback после trusted-admin gate; `GET /api/orders/:id` под `orders.view` | HTTP detail проходит через `filterOrderDetails(role)`; callback не является клиентским endpoint |
| `getOrderByNumber` | `bot/route-service.js` | Это legacy alias `getOrderById` по внутреннему PK, а не поиск по `order_number`; caller получает order IDs из защищённого route-build flow |
| `getOrderByOrderNumber` | Прямой production caller в текущем sweep не найден | Не путать с alias `getOrderByNumber`; публичный endpoint на методе не найден |
| `getProductById` | Только server-side `validateOrder` в `bot/bot.js` | Читает активный товар для расчёта цены/имени/объёма; клиентская цена игнорируется, raw DB row не возвращается в API |
| `getPublicCatalog` | Публичный `GET /api/catalog` | Явный SELECT allowlist; внутренние поля не входят в публичную проекцию, остаток огрублён до in-stock / band |
| `getAllProducts` | `GET /api/products`: `products.view` | Широкая DB выборка проходит через `filterProductsForRole(role)` |
| `getStockMovements` | `GET /api/products/:id/stock-movements`: `inventory.view` | Чтение ограничено permission; ID и limit валидируются |
| `createProduct`, `updateProduct` | Admin product/stock endpoints | Записи требуют соответствующие product/settings/inventory permissions, payload validation и allowlist; stock write использует expected-stock compare-and-set |
| `getDayStats` | `GET /api/dispatch/stats`: `routes.manage` | Операционные роли видят ход доставки; денежные поля обнуляются/маскируются без `sales.view` |
| `getAnalytics` | `GET /api/analytics`: `settings.manage` | Полный агрегат доступен только роли с этой административной permission |
| `getKpi`, `getOrderSeries`, `getOrderTotals`, `getShopAnalytics` | `bot/order-stats.js` | Маршруты аналитики используют `sales.view`; даты/периоды проходят отдельную валидацию |
| `getDaySummary` | `bot/summary.js` | Внутренний admin summary flow; адресат сообщения задаётся конфигурацией admin chat, а не пользовательским параметром |

### 50.4 Helpers without a direct production caller in this sweep

- `getProducts()` — прямой runtime caller не найден; публичный каталог использует `getPublicCatalog`, admin catalogue — `getAllProducts`.
- `getOrderByOrderNumber()` — прямой runtime caller не найден; фактический lookup по внутреннему ID выполняется через `getOrderById` / legacy alias `getOrderByNumber`.
- `deleteAllOrders()` — прямой runtime caller не найден; destructive helper остаётся в singleton DB adapter. Удаление всех заказов/маршрутов/остановок не должно становиться доступным через API или Telegram handler. В текущем sweep production route не найден; тест API подтверждает 404 для массового DELETE.
- Отсутствие прямого совпадения в текстовом поиске не доказывает отсутствие динамического вызова, alias, wrapper или косвенного импорта. Для этих трёх методов требуется reconciliation с AST/графом импортов; `deleteAllOrders` остаётся отдельным high-risk GAP.

### 50.5 Итог второго прохода

- Для перечисленных customer-facing методов подтверждён user ID из подписанного Telegram initData и SQL owner predicate.
- Для courier-facing маршрутов подтверждён многоуровневый sender → courier → route → stop scope; delivery/handoff writes повторяют проверки на уровне транзакции.
- Для широких admin helpers найденные HTTP callers имеют middleware/permission gates; поля списков/деталей фильтруются по роли там, где это предусмотрено матрицей.
- В этом проходе **нового подтверждённого IDOR/BOLA не выявлено**. Это вывод только по перечисленным callers и текущим снимкам кода, не общий security certification.
- Открыто: AST/data-flow reconciliation всех DB adapter methods, динамических aliases/wrappers и test-only callers; полный producer/caller inventory outbox/widgets; дополнительные negative tests на каждый permission boundary; решение об изоляции/удалении `deleteAllOrders`.
- Глобальный IDOR/BOLA статус остаётся **IN_PROGRESS**. Production code, API, DB schema, permissions и Railway configuration не менялись.


## 51. Notification outbox and widget producer/recipient audit — first pass (06.12.2026)

Снимок: `main` commit `9e4502658fcdda492b817d67e15db4d17b04727d`; изменения раздела основаны на статическом просмотре `outbox.js`, `notify-queue.js`, `widget-store.js`, `tracker.js`, `route-sheet.js`, `cancel-flow.js`, `route-service.js`, `summary.js` и producer callsites в `courier-bot.js`.

### 51.1 Trust boundary

- `outbox.enqueue(db, item)` — **не authorization layer**. Метод проверяет только allowlist bot (`client/admin/courier`), допустимую задержку и формат internal edit reference, после чего записывает payload. Он не подтверждает личность адресата, owner заказа или право вызывающего создавать уведомление.
- Прямой клиентский HTTP/Telegram путь к произвольному enqueue в проверенных runtime-модулях не найден. Producers вызываются из server-side order/route/courier lifecycle, trusted admin commands или внутренних синхронизаторов.
- Поэтому главный security-контракт — адресат должен браться из доверенной записи заказа/остановки/курьера или серверной конфигурации, а не из клиентского payload. Внешний user ID/chat ID нельзя передавать в generic enqueue без отдельной проверки.

### 51.2 Producer → recipient mapping

| Producer | Тип сообщения / адресат | Доверенный источник и проверка |
|---|---|---|
| `bot/route-service.js` — `buildRoute` | Courier route sheet и индивидуальные assignment messages | `courier.telegram_id` берётся из courier row, переданного защищённым admin route endpoint. Order IDs проверяются сервисом и DB transaction; `createRoute` повторно проверяет active/non-archived courier и активность заказов. `onSent.stopId` — stop, созданный в той же транзакции |
| `bot/route-service.js` — route transfer | Новый курьер, старый курьер, admin; удаление прежних карточек | Source/target courier и route получены из DB; service проверяет source owner, active target и stop membership в transaction. Старые assignment sends supersede-ятся; delete jobs зависят от исходных dedup keys и разрешают message ID из DB/outbox, а не из body |
| `bot/cancel-flow.js` | Courier cancel notice, edit клавиатуры, client cancel notice, tracker edit | Функция вызывается внутри транзакции смены статуса; client chat ID — `order.user_id`; courier chat ID — `couriers.telegram_id` через join остановки/маршрута; stop IDs берутся из связанных с trusted order rows |
| `bot/courier-bot.js` delivery lifecycle | Admin status notices; client enroute/arrived/failed notices; courier route progress | Admin recipient — configured `ADMIN_CHAT_ID`; client recipient — `route_stops.client_chat_id` из server-side route row; courier recipient — Telegram ID текущего active courier. Callback handlers сначала проверяют sender/chat, courier и route ownership; mutators выполняются с expected IDs |
| `bot/courier-bot.js` courier registration/reactivation | Admin registration/reactivation notice | Адресат — configured `ADMIN_CHAT_ID`; Telegram identity новой заявки — `msg.from.id`; courier row и activation token создаются сервером в одной транзакции с outbox enqueue |
| `bot/tracker.js` | Client tracker widget и его edit | Начальный widget получает `chatId` из server-side order flow. Последующие edits используют сохранённый widget mapping. Widget rating требует private chat, `from.id = chat.id`, active kind/ref/chat/message mapping, совпадение `orders.user_id` и delivered status; `rateCourierForOrder` повторяет owner check в SQL |
| `bot/route-sheet.js` | Edit route widget | `loadSheet` требует expectedCourierId и в SQL проверяет route owner + active/non-archived courier; переданные stops исключены. Caller в ETA flow передаёт courier ID из проверенного контекста; cancellation flow берёт courier ID из DB join в той же транзакции |
| `bot/summary.js` | Admin summary widget/edit | Recipient — configured admin chat; команда /summary проверяет trusted admin sender. Periodic refresh меняет уже существующий summary widget по серверному chat/ref |
| `bot/courier-bot.js` manual retry | Повтор ранее failed row | `POST /api/admin/outbox/:id/retry` требует `verifyAdmin + settings.manage`; разрешает только status=failed, сохраняет ту же строку/dedup key и не принимает новый recipient/payload. Ответ содержит только id/status, не payload |

### 51.3 Message/widget target resolution

- `editStopMessage` разрешает chat/message ID через `route_stops.courier_chat_id/courier_message_id` по stop ID. Это безопасно только как internal server-side reference; сам outbox helper не проверяет owner/role.
- `editOutboxMessage` разрешает исходный адресат и message ID по `dedup_key + bot + status='sent'`; caller не передаёт произвольные chat/message IDs. Это используется при отзыве прежнего route sheet после transfer.
- `editRef` разрешается через `widget_messages(kind, ref)` и требует active widget с сохранённым message ID. Для route sheet целевой route предварительно проходит owner-scoped SQL; для tracker rating отдельно проверяются chat/message binding и order owner.
- `widgetStore.findByMessage` ограничивает поиск по `kind + chat_id + message_id + active`; неизвестная/устаревшая или чужая карточка не должна пройти rating handler.
- `onSent.stopId` сохраняет фактический Telegram message ID в связанную stop row после отправки. В проверенных producers stop ID генерируется внутри server-side route transaction.
- `retryFailed(id)` не переписывает payload, bot или recipient: меняет только failed → pending, сбрасывает attempts/lease/error и сохраняет dedup key.

### 51.4 Retention and delivery semantics

- `notification_outbox` хранит payload, включая текстовые адреса/контакты, пока строка не будет очищена: sent/skipped — 14 дней; failed — 90 дней. HTTP retry endpoint не отдаёт payload; доступ к retry ограничен `settings.manage`.
- Уникальный `dedup_key` предотвращает дубли строк для одного логического события, но отправка Telegram остаётся at-least-once: если Telegram принял сообщение, а процесс завершился до записи `sent`, возможна повторная отправка после lease.
- Widget state хранится отдельно в `widget_messages`; deactivate/active state и message binding используются для блокировки устаревших callback. Очистка/retention widget rows проверяется отдельно от outbox retention.

### 51.5 Tests and remaining gaps

Существующие релевантные тесты:
- `test/outbox.pg.test.js` — lease/конкурентная обработка, retry failed, безопасное разрешение delete target по исходному dedup key, dedup и сохранение message metadata.
- `test/widgets.pg.test.js` — widget owner/message binding, stale/unknown message ID, rating ownership, enqueue failure rollback и widget fallback.
- `test/route-transfer.pg.test.js` — отзыв сообщений прежнего курьера, transferred stops исключены из route/widget view, delete dependencies и widget deactivation.
- `test/route-service.pg.test.js`, `test/order-status-outbox.pg.test.js`, `test/cancel-flow.pg.test.js`, `test/delivery-failed.pg.test.js`, `test/courier-message-handler-security.pg.test.js` — атомарность бизнес-переходов и enqueue в транзакции, recipient source и replay/error handling.

Оставшиеся ограничения:
1. Generic `enqueue` по-прежнему намеренно не авторизует producer. Нужен отдельный repo-wide AST/call graph sweep, чтобы подтвердить отсутствие динамических/косвенных external entry points и прямых Telegram API sends, которые должны быть в outbox.
2. `trackerEvent` и `queueRouteSheetEdit` сами по себе не являются публичными authorization boundaries: callers обязаны передавать order/route refs из доверенного lifecycle и expectedCourierId из Telegram-authenticated courier или DB transaction.
3. Для retry endpoint требуется сверить negative role test (operator/manager/warehouse без `settings.manage`) с конкретным assertion в текущем RBAC suite; наличие middleware само по себе не считается тестовым доказательством.
4. Retention `widget_messages` и PII retention в failed outbox rows (до 90 дней) следует оценить отдельным privacy/retention review перед запуском магазина.
5. Полная проверка прямых `bot.sendMessage/editMessage/deleteMessage` callsites ещё не завершена; интерактивные ответы допустимы, но все бизнес-уведомления должны оставаться durable.

- В первом проходе producer/recipient mapping нового подтверждённого cross-user recipient substitution не обнаружено.
- Глобальный IDOR/BOLA статус остаётся **IN_PROGRESS**. Production code, API, DB schema, permissions и Railway configuration не менялись.


### 51.6 Direct Telegram API calls — first-pass classification

Просмотрены прямые Bot API calls в основных runtime entrypoints `bot/bot.js` и `bot/courier-bot.js`; helpers `tracker.js`, `summary.js`, `route-service.js` и `notify-queue.js` не выполняют прямую отправку сами.

- Main bot: direct `sendMessage` используется для /start, /shop, /help, /orders; ответов на rating/cancel callbacks; отказов и ошибок в `web_app_data`; сообщения об ошибке сохранения заказа. Успешное подтверждение заказа не отправляется напрямую: клиентское/admin уведомления уже записаны в outbox вместе с заказом.
- Courier bot: direct `sendMessage` / `editMessageText` используется для ответов на команды /today, /route, /status, открытия маршрутной карточки по запросу, callback acknowledgements, подсказок/ошибок в registration, vehicle, photo и route-issue conversations. Это интерактивные ответы инициатору действия, а не фоновые бизнес-уведомления.
- Direct `answerCallbackQuery` и `editMessageReplyMarkup` используются для короткого подтверждения/закрытия кнопок после уже проверенного callback; сами по себе не доставляют данные другому пользователю.
- Основные бизнес-уведомления о создании заказа, назначении/передаче маршрута, движении курьера, смене статуса, отмене, недоставке и запросе оценки в проверенных flows используют durable outbox.
- В просмотренных основных runtime entrypoints прямой `sendPhoto` call не найден. Тестовые fake Telegram transports исключены из production-классификации.

Ограничение: это targeted review двух главных Telegram entrypoints и известных notification modules, а не доказательство отсутствия direct Bot API calls во всех динамически загружаемых/редких модулях. Repo-wide AST/import graph scan остаётся открытым.


## 52. RBAC negative-test evidence review (06.12.2026)

Снимок исходников: `main` commit `1b3368077a0d201c4a07ab7593fac6d9205308ec` (после PR #375). Проверены `bot/admin-permissions.js`, `bot/admin-auth.js`, `test/admin-permissions.test.js`, `test/admin-api-rbac.pg.test.js`, `test/admin-staff-auth.pg.test.js`, `test/admin-dashboard-rbac.pg.test.js`, `test/outbox.pg.test.js`.

### 52.1 Permission middleware and default-deny

- `hasPermission` отказывает при неизвестной роли, пустом/нестроковом permission и отсутствующей роли.
- `requirePermission` и `requireAnyPermission` возвращают 403, если ни одно требуемое право не выдано.
- `requireOrderStatusPermission` сначала запрещает courier-only статусы (`SHIPPING`, `DELIVERED`, `COMPLETED`, `DELIVERY_FAILED`); статусы готовности требуют `orders.fulfill`, остальные рабочие переходы — `orders.process`. Endpoint дополнительно валидирует allowlist статусов и ID заказа.
- `verifyAdmin` подтверждает сессию из БД, активность staff user, срок/idle expiry, известную роль, same-origin для unsafe requests и повторно проверяет действительность сессии условным UPDATE перед передачей управления handler. Неизвестная роль закрывается с 403.

### 52.2 Negative tests against existing object IDs

`test/admin-api-rbac.pg.test.js` проверяет не только отсутствие прав на абстрактном URL, но и попытки с известными существующими ID:

- Manager/operator не могут менять складской остаток, редактировать/удалять товар и деактивировать/архивировать/реактивировать курьера; тест дополнительно проверяет, что запрещённые операции не изменили строку товара.
- Manager/warehouse не могут передавать маршрут без `routes.manage`; operator с `routes.manage` доходит до бизнес-валидации, но не может назначить маршрут обратно тому же курьеру.
- Manager/operator не могут выполнить warehouse status write; warehouse не может переместить заказ из SHIPPING обратно в READY_FOR_SHIPMENT.
- Retry существующей failed outbox row проверяется для всех трёх не-admin ролей: каждый получает 403, строка остаётся `failed`; admin получает 202, строка переходит в `pending`.
- Foreign Origin и отсутствующий Origin для unsafe admin requests отклоняются с 403.
- Для role-based read endpoints проверяются ожидаемые роли на реальных маршрутах; отдельно проверяется маскирование nested item price/internal product ID для warehouse detail и фактическое раскрытие полей operator order detail; границы этого доступа требуют отдельного решения (см. §52.5).
- Тесты также проверяют approval endpoints, staff object mutation и отзыв сессии после смены пароля.

### 52.3 Coverage and interpretation

- `test/admin-permissions.test.js` проверяет матрицу четырёх ролей, fail-closed для неизвестной роли, middleware allow/deny и разделение order processing / warehouse fulfillment / courier-only transitions.
- `test/admin-staff-auth.pg.test.js` проверяет individual staff login, роли, отзыв сессий при смене роли/пароля и отключении учётной записи, а также защиту последнего администратора.
- `test/admin-dashboard-rbac.pg.test.js` проверяет независимое маскирование customer names и sales totals по роли.
- `test/outbox.pg.test.js` дополнительно проверяет unsafe outbox IDs, deduplication, lease recovery, retry state и recipient/message target resolution.

**Вывод:** по перечисленным role gates и negative tests не выявлено подтверждённого privilege escalation или IDOR через подстановку существующего object ID. Это доказательство только для покрытых endpoints/операций и тестовых сценариев; оно не заменяет полный маршрутный inventory, AST/data-flow анализ или проверку всех динамических путей.

### 52.4 Remaining gaps

1. Сверить каждый admin route registration в `courier-bot.js` с RBAC test matrix, чтобы исключить endpoint, не представленный в integration tests.
2. Добавить/подтвердить negative tests для read/write paths, где доступ регулируется комбинацией middleware и ручного `hasPermission` внутри handler.
3. Провести AST/import-graph анализ DB adapter callers, generic outbox producers и direct Telegram API calls; предыдущие lexical scans имеют ограничения.
4. Отдельно решить судьбу dormant destructive helper `deleteAllOrders` (изоляция в test-only utility или удаление после проверки импортов).
5. Продолжить review webhook/admin session race conditions и sensitive read response filters.

Глобальный IDOR/BOLA статус остаётся **IN_PROGRESS**. Изменён только этот документ; production code, API, DB schema, permissions и Railway configuration не менялись.


### 52.5 Operator order visibility — reconcile previously approved fields and remaining owner decision

Повторная сверка истории согласований выявила, что предыдущая формулировка этого подраздела была слишком широкой: финансовая видимость оператора уже была отдельно утверждена владельцем в §22A (30.11.2026), а адрес для планирования доставки — в §45 (06.12.2026). Эти решения нельзя повторно представлять как несогласованные.

**Уже согласовано владельцем:**
- В `GET /api/orders` и `GET /api/orders/:id` оператор видит сумму заказа, цены отдельных позиций и способ оплаты без `sales.view`. Это ограниченное исключение для обработки заказа, а не доступ к финансовой аналитике.
- Оператор не получает `user_id`, `user_name` и `payment_status`.
- Для планирования доставки по `orders.schedule` оператору разрешены имя клиента и адрес, тип/статус оплаты, дата/статус доставки. Телефон в этой очереди исключён; суммы там отдельно защищаются `sales.view`.

**Фактические поля текущих serializers:**
- `OPERATOR_LIST_FIELDS`: `id`, `order_number`, `phone`, `total`, `status`, `delivery_type`, `created_at`, даты/результаты доставки и `fail_reason`.
- `OPERATOR_DETAIL_FIELDS`: `id`, `order_number`, `phone`, `address`, `items`, `total`, `payment`, `comment`, статус и даты доставки.
- Вложенные `items` передаются без дополнительной фильтрации: в них есть `price` и внутренний `productId`.
- Таким образом, сумма, line prices и payment method уже покрыты §22A; address покрыт согласованной задачей scheduling в §45. Однако телефон в общем order list/detail, свободный комментарий и внутренний `productId` в полном detail payload явно не перечислены в этих решениях.

**Тестовые доказательства:**
- `test/admin-order-visibility.test.js` проверяет текущий полный набор полей оператора, включая phone/address/comment и вложенный объект позиции; также проверяет исключение `user_id`, `user_name`, `payment_status`.
- `test/admin-api-rbac.pg.test.js` проверяет на HTTP detail endpoint сохранение line price, total и payment method, а также отсутствие `payment_status`.
- Warehouse остаётся отдельно ограничен: nested items содержат только `name`, `volume`, `qty`; line price, productId, total и персональные поля скрыты.

Это не подтверждённый IDOR: endpoint защищён `verifyAdmin + orders.view`, а ответ фильтруется по роли. Это вопрос минимизации полей и точного объёма ранее одобренной операторской роли.

**Открытое решение владельца (только для дополнительных полей):** оставить оператору телефон в общем списке/карточке, комментарий и внутренний `productId` в деталях заказа или скрыть эти поля? Уже утверждённые total, цены позиций, payment method и scheduling address не ставятся под повторное согласование. До ответа код и текущие тесты не менять.

## 53. Admin HTTP route registration reconciliation — first pass (06.12.2026)

Снимок исходников: `main` commit `6f3c326beee1f35bacc1a606d8a1d7c0392e4065`. Выполнено сопоставление зарегистрированных HTTP handlers в `bot/courier-bot.js`, `bot/bot.js`, `bot/order-stats.js`, `bot/workspace-calendar.js`, `bot/admin-dashboard.js`, `bot/order-history-routes.js`, `bot/loyalty-routes.js`, `bot/referral-routes.js` и `bot/oil-routes.js` с RBAC/ownership tests.

### 53.1 Admin routes and permission gates

- `/api/orders` и `/api/orders/:id`: `verifyAdmin + orders.view`, затем role-based order serializers. Customer list `/api/orders/customers` отдельно требует `customers.view`.
- Courier/route endpoints: list routes and couriers require `routes.manage`; staff courier management requires `staff.manage`; route transfer/build require `routes.manage`; route optimization currently requires `settings.manage`. Legacy direct route create/assign endpoints return 410.
- Dispatch: `/api/dispatch/stats` requires `routes.manage` and masks financial fields without `sales.view`; `/api/dispatch/unassigned-orders` requires `settings.manage`.
- Analytics: `/api/orders/stats`, `/api/orders/kpi`, `/api/analytics/shop` require `sales.view`; broader `/api/analytics` requires `settings.manage`.
- Products and stock: product reads require `products.view`; stock movements require `inventory.view`; stock mutation requires `inventory.manage`; product create/update/delete and approvals use the relevant `settings.manage` gates; product image upload requires `settings.manage`, while public image retrieval only accepts the constrained product object-key pattern and a short-lived signed URL.
- Admin system status, audit, staff and courier administration are separately permission-gated; the public health endpoint returns service metadata only.

### 53.2 Workspace custom authorization branch

`PATCH /api/admin/workspace/items/:id` intentionally has no single static `requirePermission` middleware because it supports two distinct scopes:
- `workspace.manage` users may update normalized workspace fields.
- Other users must have `workspace.update_self`, send exactly one allowed `status` field, and have a valid `userId`; SQL enforces `id = $2 AND kind = 'task' AND assigned_to = $3`.
- A non-owner cannot update another employee's task; self-update cannot reassign, edit descriptive fields, or mutate non-task records.
- `POST /items` and `DELETE /items/:id` require `workspace.manage`; calendar reads require `workspace.view`; staff listing requires `workspace.manage`; delivery scheduling requires `orders.schedule`.

The special branch is not an unguarded endpoint: its internal permission checks and SQL ownership predicate are the authorization boundary.

### 53.3 Customer identity and public routes

- Customer profile, order creation, order history/hide, loyalty, bonuses and referral-check handlers derive the user from validated Telegram initData; request body/query user IDs are not authoritative. Customer DB helpers enforce user scope.
- Public catalogue and oil lookup endpoints expose catalogue/vehicle-fitment data, not customer/order/courier records; they have rate limits. PartsAPI usage and product-approval management remain admin-gated.
- Telegram webhooks have separate secret validation, positive update ID validation and durable inbox deduplication; they are not browser admin endpoints.

### 53.4 Tests and remaining coverage gaps

Relevant integration/unit suites include `test/admin-api-rbac.pg.test.js`, `test/admin-permissions.test.js`, `test/workspace-calendar.pg.test.js`, `test/admin-dashboard-rbac.pg.test.js`, `test/admin-order-visibility.test.js`, `test/order-stats.pg.test.js`, `test/order-kpi.pg.test.js`, `test/shop-analytics.pg.test.js`, `test/order-api.pg.test.js`, `test/order-history.pg.test.js`, `test/loyalty.pg.test.js`, `test/referral-api.pg.test.js` and webhook/update-inbox suites.

- The workspace self-update branch has negative tests for a foreign assigned task, a non-task object, extra mutation fields, create/delete attempts and unchanged DB state after denied requests.
- Dashboard tests verify independent masking of customer names, sales totals and inventory data by permission.
- Customer API tests exercise authenticated identity and owner-scoped order/history/loyalty/referral access.
- The RBAC suite exercises existing object IDs for several protected mutations and role-based reads, including order detail, product/stock, courier and route operations.

Remaining gap: this is a manual registration-to-test reconciliation, not yet an automated exhaustive route inventory. Some route groups are covered by shared middleware tests and service-specific tests rather than one test per HTTP method/route. The next pass should enumerate every registered handler and record its exact test assertion, especially read-only routes and handlers with manual in-handler permission checks.

**Result:** no new confirmed IDOR/BOLA was found in this route-registration pass. The workspace self-update endpoint has a deliberate and tested object-owner predicate. Global IDOR/BOLA remains **IN_PROGRESS**. No production code, API contract, DB schema, permissions or Railway configuration changed in this pass.



### 55. Owner decision — operator order list and detail scope (06.12.2026)

Владелец проекта явно подтвердил: **«Оставляем оператору всё»**.

Решение относится к текущему доступу оператора через список и полную карточку заказа и подтверждает сохранение всех перечисленных ниже полей без сужения:
- телефон клиента;
- адрес доставки;
- состав заказа и данные позиций;
- общая сумма заказа и цены отдельных позиций;
- способ оплаты;
- комментарии к заказу.

Следовательно, расхождение, описанное в §52.5, является осознанно принятым владельцем уровнем доступа, а не открытым вопросом для изменения реализации. Текущие allowlists, response filters, permissions и соответствующие тестовые ожидания не менять в рамках этого решения.

Это отдельное согласование полной карточки/списка заказа. Оно не отменяет и не расширяет иные permission boundaries: отдельные финансовые и аналитические endpoints по-прежнему регулируются своими permissions. Ранее согласованный доступ оператора к очереди планирования доставки также остаётся без изменений.

**Изменения production code/API/DB schema/permissions не требуются.** Это решение фиксируется только в документации. Глобальный IDOR/BOLA аудит остаётся **IN_PROGRESS** до завершения остальных проверок.


## 56. Admin HTTP route registration → RBAC/test evidence matrix (06.12.2026)

Снимок исходников: `main` commit `b38ff4e0e98b4e4ba440b9f3c4ee3c0ad96c30f8` (после PR #379 и #380). Выполнен повторный проход по фактическим регистрациям HTTP handlers в `bot/admin-auth.js`, `bot/courier-bot.js`, `bot/order-stats.js`, `bot/workspace-calendar.js`, `bot/admin-dashboard.js`, `bot/order-history-routes.js`, `bot/loyalty-routes.js`, `bot/referral-routes.js`, `bot/oil-routes.js`, `bot/webhook-info-route.js` и основному `bot/bot.js`. Для каждой группы сопоставлены route registration, middleware/inline authorization и имеющиеся HTTP/service tests.

### 56.1 Route groups and evidence

| Route group / handlers | Authorization boundary | Test evidence |
|---|---|---|
| Admin session: `POST /api/admin/login`, `POST /api/admin/logout`, `GET /api/admin/me` | Login rate-limit + session creation; protected reads/writes use DB-backed `verifyAdmin`; logout revokes session | `test/admin-auth.pg.test.js`, `test/admin-staff-auth.pg.test.js` |
| Admin staff/audit: `GET/POST /api/admin/staff`, `PATCH /api/admin/staff/:id`, `POST /:id/password`, `POST /:id/revoke-sessions`, `GET /api/admin/audit` | `verifyAdmin + staff.manage`; individual target IDs validated; session revocation and last-admin protections in DB layer | `test/admin-api-rbac.pg.test.js`, `test/admin-staff-auth.pg.test.js`; role matrix includes audit/staff reads |
| System/outbox: `GET /api/admin/system-status`, `POST /api/admin/outbox/:id/retry` | `verifyAdmin + settings.manage`; retry updates only an existing failed row and does not accept a replacement recipient/payload | `test/system-status.pg.test.js`, `test/admin-api-rbac.pg.test.js`, `test/outbox.pg.test.js` |
| Orders: `GET /api/orders`, `GET /api/orders/:id`, `GET /api/orders/customers`, `PUT /api/orders/:id/status`, `POST /api/orders/:id/assign` | `orders.view`, `customers.view`, `requireOrderStatusPermission`, or `routes.manage`; serializers apply role-specific field allowlists | `test/admin-api-rbac.pg.test.js`, `test/admin-order-visibility.test.js`, `test/order-status-outbox.pg.test.js`; customer-facing order flows in `test/order-api.pg.test.js` |
| Routes/map: `GET /api/routes`, `POST /api/routes/:id/transfer`, `POST /api/routes/build`, `POST /api/routes/:id/optimize`, `GET /api/map-links`, `POST /api/map-links/route`; legacy `POST /api/routes` and `POST /api/routes/:id/assign` | Route read/transfer/build use `routes.manage`; optimization uses `settings.manage`; map-link generation has role gates; two legacy mutation routes deliberately return 410 | `test/admin-api-rbac.pg.test.js`, `test/system-status.pg.test.js`, `test/route-transfer.pg.test.js`, `test/route-service.pg.test.js`, `test/map-links.test.js` |
| Couriers: `GET /api/couriers`, `GET /api/admin/couriers`, `PATCH /api/admin/couriers/:id`, `POST /api/admin/couriers/:id/reactivate`, `DELETE /api/admin/couriers/:id` | Route list requires `routes.manage`; staff list and mutations require `staff.manage`; mutation handlers check active delivery/archival state | `test/admin-api-rbac.pg.test.js`, `test/courier-reactivation.pg.test.js`, `test/courier-activation.pg.test.js` |
| Dispatch: `GET /api/dispatch/stats`, `GET /api/dispatch/unassigned-orders` | `routes.manage` or `settings.manage`; financial fields separately masked by `sales.view` | `test/admin-api-rbac.pg.test.js`, `test/admin-dispatch-visibility.test.js`, `test/admin-dispatch-ui.test.js`, `test/system-status.pg.test.js` |
| Products/stock/images: `GET /api/products`, `GET /api/products/:id/stock-movements`, `PATCH /api/products/:id/stock`, product create/update/delete, `POST /api/products/images`, public `GET /api/product-images/*` | `products.view`, `inventory.view/manage`, or `settings.manage`; image upload validates MIME/signature/size and uses generated object key; public image route accepts only strict product object keys and redirects to short-lived signed URL | `test/admin-api-rbac.pg.test.js`, `test/admin-product-visibility.test.js`, `test/product-image-storage.test.js`, `test/orders-stock.pg.test.js`, `test/orders-stock-concurrency.pg.test.js` |
| Product approvals: `GET/PUT /api/products/:id/approvals` | `verifyAdmin + settings.manage`; parent product is locked/validated before replacement | `test/admin-api-rbac.pg.test.js`, `test/product-approvals-display.test.js` |
| Workspace: staff list, order scheduling, calendar read, item create/update/delete | `workspace.manage`, `orders.schedule`, `workspace.view`; self-update branch checks `workspace.update_self` plus SQL owner predicate and status-only payload | `test/workspace-calendar.pg.test.js`, `test/workspace-calendar.test.js`; PR #379 adds explicit operator/warehouse denial and warehouse calendar visibility assertions |
| Dashboard/analytics: `GET /api/admin/dashboard`, `GET /api/orders/stats`, `GET /api/orders/kpi`, `GET /api/analytics/shop`, `GET /api/analytics` | Dashboard requires `dashboard.view` with independent customer/sales/inventory masking; sales reports require `sales.view`; broad analytics requires `settings.manage` | `test/admin-dashboard-rbac.pg.test.js`, `test/order-stats.pg.test.js`, `test/order-kpi.pg.test.js`, `test/shop-analytics.pg.test.js`, `test/admin-api-rbac.pg.test.js` |
| Customer APIs: profile, catalogue, order creation, own order history/hide, loyalty, bonuses and referral check | Signed Telegram initData is the identity source; body/query user IDs are not authoritative; customer DB operations are owner-scoped; public catalogue is rate-limited | `test/order-api.pg.test.js`, `test/order-history.pg.test.js`, `test/loyalty.pg.test.js`, `test/referral-api.pg.test.js`, `test/main-telegram-handler-security.pg.test.js`, `test/partsapi-protection.pg.test.js` |
| Oil/vehicle lookup: `GET /api/oil/by-vin`, `/makes`, `/models`, `/cars`, `/by-car`; usage read | Public vehicle/catalogue lookups are rate-limited and do not return order/customer/courier records; usage metrics require `verifyAdmin + settings.manage` | `test/partsapi-protection.pg.test.js`, `test/partsapi-cache-singleflight.pg.test.js`, `test/partsapi-cache-vin-privacy.test.js`; no dedicated full HTTP route test for each lookup handler found in this pass |
| Webhook/info/health: main and courier webhook handlers; `GET /api/webhook-info`; `GET /api/health` | Telegram webhooks validate secret and update identity/deduplication; webhook-info requires `verifyAdmin + settings.manage`; health returns service metadata only | `test/telegram-update-inbox.pg.test.js`, `test/telegram-update-guards.test.js`, `test/webhook-info-route.test.js`, `test/admin-api-rbac.pg.test.js` |

### 56.2 Explicit HTTP coverage gaps found in this pass

The following are test-coverage gaps, not confirmed vulnerabilities. The existing handlers have authorization middleware, but the reviewed suites did not provide a complete successful HTTP mutation assertion for every route:

1. Successful admin HTTP reactivation via `POST /api/admin/couriers/:id/reactivate` (role-denial coverage exists; courier lifecycle tests cover related service/flow behavior).
2. Successful admin HTTP transfer via `POST /api/routes/:id/transfer` (permission denial and operator business-conflict behavior are covered; route-transfer service transaction is tested separately).
3. Successful HTTP assignment via `POST /api/orders/:id/assign` and successful valid route creation via `POST /api/routes/build`; current RBAC suite covers role gates, invalid IDs/payloads, archived courier rejection and legacy 410 routes.
4. Successful HTTP stock adjustment via `PATCH /api/products/:id/stock` and successful product update via `PUT /api/products/:id`; helper/concurrency tests and denial/invalid-ID tests exist, but a full role-authenticated positive HTTP assertion was not located in this pass.
5. Valid end-to-end HTTP response assertions for `POST /api/map-links/route`; current HTTP suite verifies role gate and malformed payload, while `test/map-links.test.js` covers URL construction helpers.
6. Dedicated HTTP integration assertions for each public `/api/oil/*` lookup handler; current tests cover rate-limit/cache/PartsAPI protections and VIN privacy at helper level.

These are prioritized as targeted test additions. Do not change permissions or business logic merely to close a test-coverage gap. Before adding tests, verify each candidate endpoint's valid request fixture and current response contract.

### 56.3 Interpretation and limitations

- The main admin role matrix explicitly exercises allowed and denied roles for core read endpoints, including existing order/product IDs; mutation cases verify 403 for disallowed roles and handler-level outcomes for allowed roles.
- The workspace self-update exception is protected by both middleware permission and SQL owner predicate; PR #379 added direct negative/read-scope evidence.
- Operator order list/detail fields remain as explicitly approved in §55; this route inventory does not reopen that decision.
- Legacy direct route create/reassign endpoints are disabled with 410, not silently available.
- This is a manual source-registration-to-test reconciliation over the listed route modules. It is not a generated AST proof of every dynamically registered handler or every middleware composition order. The generic outbox producer and direct Telegram API callsite sweeps remain open under §51.5–51.6.

**Result:** no new confirmed IDOR/BOLA or privilege escalation was identified in this registration pass. Six groups of positive-path HTTP test gaps were recorded for follow-up. Global IDOR/BOLA remains **IN_PROGRESS**. Documentation only; no production code, API contract, DB schema, permissions or Railway configuration changed.
