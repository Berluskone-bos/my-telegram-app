# Реестр API и операций с БД — security inventory

> Снимок исходников: ветка `main`, commit `591b3b0a27f110bfb154042ebdf696bb1ecb02f9` (2026-11-29).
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
| API-018 | `GET /api/admin/audit` | `verifyAdmin` + `staff.manage` | `admin_audit` | Проверить роли, limit, чувствительные поля/IP |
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
3. Извлечь все прямые SQL statements вне adapter и проверить owner predicate/role gate.
4. Проверить API-028 self-update workspace и API-029 soft-cancel на горизонтальное/вертикальное повышение прав.
5. Проверить API-033 outbox retry, API-046 order detail, API-058 product image signed URL.
6. Проверить API-055/056 статус и назначение заказа, включая конкурирующие запросы.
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
