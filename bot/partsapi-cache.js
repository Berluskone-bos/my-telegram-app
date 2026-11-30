// Кэш для PartsAPI: каждый уникальный запрос платный, поэтому сначала смотрим в свою базу.
// Подключение:  const pa = require('./partsapi-cache');  (pool - ваш pg.Pool из server.js)
//
// Главные функции:
//   pa.cachedApi(pool, method, params, ttlDays)  - любой метод API с кэшем в таблице api_cache
//   pa.saveVehicleFromCarsRow(pool, row)          - сохранить модификацию из getCars
//   pa.decodeVin(pool, vin)                       - VIN -> car_id (VINdecode), с кэшем
//   pa.loadCarData(pool, carId)                   - объёмы и допуски (GetFillVolumes + toDopusk), с кэшем
//   pa.getOilSelection(pool, carId)               - готовый подбор для приложения из своей базы
//   pa.requestsToday(pool)                        - сколько реальных запросов сделано сегодня
//
// Переменные .env (ключи PartsAPI; в код и в репозиторий их класть нельзя):
//   PARTSAPI_KEY_VINDECODE, PARTSAPI_KEY_GETFILLVOLUMES, PARTSAPI_KEY_TODOPUSK,
//   PARTSAPI_KEY_GETMAKES, PARTSAPI_KEY_GETMODELS, PARTSAPI_KEY_GETCARS
//   PARTSAPI_KEY_TOMAKES, PARTSAPI_KEY_TOMODELS, PARTSAPI_KEY_TOTYPES  (каталог ТО — основной путь подбора)
//   PARTSAPI_DAILY_LIMIT  - защитный лимит реальных запросов в сутки на метод (по умолчанию 45)

// Ошибки, текст которых можно показать клиенту. Остальные ошибки наружу не отдаём.
const userError = (msg, status = 400) => Object.assign(new Error(msg), { user: true, status });

const { buildSystems } = require('./oil-systems');
const crypto = require('crypto');
const { reserveDailyRequest } = require('./partsapi-protection');
let cacheLeaseCleanupTick = 0;

const keyFor = m => process.env['PARTSAPI_KEY_' + m.toUpperCase()];

// VIN — персональные данные: не сохраняем его открытым текстом в ключе api_cache.
// HMAC использует отдельный секрет, а при его отсутствии — уже обязательный BOT_TOKEN
// или ключ PartsAPI. Ротация секрета приведёт только к холодному кэшу.
function buildCacheKey(method, entries) {
  const pairs = entries.map(([k, v]) => [k, String(v)]).sort(([a], [b]) => a.localeCompare(b));
  const parts = pairs.map(([k, v]) => {
    if (method === 'VINdecode' && k === 'vin') {
      const secret = process.env.VIN_CACHE_HMAC_KEY || process.env.BOT_TOKEN || keyFor('VINDECODE');
      if (!secret) throw new Error('VIN cache HMAC key is not configured');
      const digest = crypto.createHmac('sha256', secret).update(v).digest('hex');
      return `${k}=hmac:${digest}`;
    }
    return `${k}=${v}`;
  });
  return method + '|' + parts.join('&');
}
// Ключей в коде НЕТ: только переменные окружения. Нет ключа - понятная ошибка вместо запроса с "undefined".
function requireKey(m) {
  const k = keyFor(m);
  if (!k) throw new Error('Не задана переменная PARTSAPI_KEY_' + m.toUpperCase());
  return k;
}
const configuredDailyLimit = Number(process.env.PARTSAPI_DAILY_LIMIT || 45);
const DAILY_LIMIT = Number.isSafeInteger(configuredDailyLimit) && configuredDailyLimit > 0 ? configuredDailyLimit : 45;
if (process.env.PARTSAPI_DAILY_LIMIT && DAILY_LIMIT !== configuredDailyLimit) {
  console.warn('[PartsAPI] Некорректный PARTSAPI_DAILY_LIMIT; используется безопасное значение 45');
}

// Сколько дней хранить ответ. Справочники и VIN почти не меняются.
const TTL_DAYS = { getMakes: 90, getModels: 90, getCars: 90, toMakes: 90, toModels: 90, toTypes: 90, VINdecode: 365, GetFillVolumes: 180, toDopusk: 180 };
const EMPTY_TTL_DAYS = 1 / 24; // пустой ответ храним час: вдруг данные появятся позже (лимит запросов в сутки защищает ключ)

const isEmptyResponse = (method, d) => {
  if (method === 'toDopusk') return !(d && (d.oils?.length || d.specifications?.length));
  if (method === 'VINdecode') return !(d && d.result && d.result['0']);
  if (method === 'toTypes') return !(d && d.modifications && d.modifications.length);
  return Array.isArray(d) ? d.length === 0 : !d;
};

const inflight = new Map(); // локальная дедупликация; между экземплярами работает PostgreSQL lease

const SINGLEFLIGHT_LEASE_MS = 120_000;
const SINGLEFLIGHT_WAIT_MS = 30_000;
const SINGLEFLIGHT_POLL_MS = 250;

async function readFreshCache(queryable, cacheKey) {
  const hit = await queryable.query(
    'SELECT response FROM api_cache WHERE cache_key = $1 AND expires_at > NOW()',
    [cacheKey]
  );
  return hit.rows.length ? { data: hit.rows[0].response, fromCache: true } : null;
}

async function acquireCacheLease(pool, cacheKey, ownerId) {
  const result = await pool.query(
    `INSERT INTO partsapi_cache_locks (cache_key, owner_id, locked_until, updated_at)
     VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 millisecond'), NOW())
     ON CONFLICT (cache_key) DO UPDATE SET
       owner_id = EXCLUDED.owner_id,
       locked_until = EXCLUDED.locked_until,
       updated_at = NOW()
     WHERE partsapi_cache_locks.locked_until <= NOW()
     RETURNING owner_id`,
    [cacheKey, ownerId, SINGLEFLIGHT_LEASE_MS]
  );
  if (++cacheLeaseCleanupTick % 500 === 0) {
    pool.query("DELETE FROM partsapi_cache_locks WHERE locked_until < NOW() - INTERVAL '1 day'").catch(() => {});
  }
  return result.rowCount === 1;
}

async function cachedApi(pool, method, params = {}, ttlDays = TTL_DAYS[method] || 30) {
  const clean = Object.entries(params).map(([k, v]) => [k, String(v)]).sort(([a], [b]) => a.localeCompare(b));
  const cacheKey = buildCacheKey(method, clean); // VIN хранится только как HMAC, ключ API сюда не попадает

  const cached = await readFreshCache(pool, cacheKey);
  if (cached) return cached;

  if (inflight.has(cacheKey)) return inflight.get(cacheKey);
  const job = (async () => {
    const ownerId = crypto.randomUUID();
    const deadline = Date.now() + SINGLEFLIGHT_WAIT_MS;
    let waitedForLeader = false;
    let ownsLease = false;

    try {
      while (!ownsLease) {
        const secondLook = await readFreshCache(pool, cacheKey);
        if (secondLook) return secondLook;

        // A missing lease means no active leader. A waiter whose observed leader
        // failed should return a retryable error instead of starting a serial stampede.
        const currentLease = await pool.query(
          'SELECT locked_until FROM partsapi_cache_locks WHERE cache_key = $1',
          [cacheKey]
        );
        if (!currentLease.rowCount && waitedForLeader) {
          throw userError('Подбор не завершился. Повторите запрос немного позже.', 503);
        }

        ownsLease = await acquireCacheLease(pool, cacheKey, ownerId);
        if (ownsLease) {
          // A previous owner may have populated the cache just before its lease expired.
          const afterLock = await readFreshCache(pool, cacheKey);
          if (afterLock) return afterLock;
          break;
        }

        waitedForLeader = true;
        if (Date.now() >= deadline) {
          throw userError('Подбор уже выполняется. Повторите запрос немного позже.', 503);
        }
        await new Promise(resolve => setTimeout(resolve, SINGLEFLIGHT_POLL_MS));
      }

      let data;
      try {
        const url = 'https://api.partsapi.ru?' + new URLSearchParams({ method, key: requireKey(method), ...Object.fromEntries(clean) });
        // Only the lease owner may call PartsAPI. Each retry reserves its own
        // daily budget unit because the provider may have received the attempt.
        let res, lastErr;
        for (let attempt = 1; attempt <= 3; attempt++) {
          const reserved = await reserveDailyRequest(pool, method, DAILY_LIMIT);
          if (!reserved) {
            console.warn(`[PartsAPI] суточный лимит ${method} исчерпан`);
            throw userError('Подбор по этой машине сейчас недоступен. Напишите нам — подберём вручную.', 503);
          }
          try {
            res = await fetch(url, { signal: AbortSignal.timeout(25000) });
            if (res.status < 500) break;
            lastErr = new Error(`HTTP ${res.status}`);
          } catch (e) { lastErr = e; res = null; }
          if (attempt < 3) await new Promise(r => setTimeout(r, 700 * attempt));
        }
        if (!res) throw lastErr;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        data = await res.json();
        await pool.query('INSERT INTO api_request_log (method, ok) VALUES ($1, true)', [method]);
      } catch (e) {
        // A budget rejection happened before a provider call; it is not a provider request.
        if (!e.user) {
          await pool.query('INSERT INTO api_request_log (method, ok, error) VALUES ($1, false, $2)', [method, String(e.message).slice(0, 500)]);
        }
        if (e.user) throw e;
        throw new Error(`${method}: ${e.message}`); // ошибки в кэш НЕ пишем
      }

      const empty = isEmptyResponse(method, data);
      const days = empty ? EMPTY_TTL_DAYS : ttlDays;
      await pool.query(
        `INSERT INTO api_cache (cache_key, method, response, is_empty, fetched_at, expires_at)
         VALUES ($1, $2, $3, $4, NOW(), NOW() + ($5 || ' days')::interval)
         ON CONFLICT (cache_key) DO UPDATE SET response = EXCLUDED.response, is_empty = EXCLUDED.is_empty,
           fetched_at = NOW(), expires_at = EXCLUDED.expires_at`,
        [cacheKey, method, JSON.stringify(data), empty, String(days)]);
      return { data, fromCache: false };
    } finally {
      if (ownsLease) {
        // Delete only our own lease. A lease that survives a process crash expires automatically.
        await pool.query(
          'DELETE FROM partsapi_cache_locks WHERE cache_key = $1 AND owner_id = $2',
          [cacheKey, ownerId]
        ).catch(error => console.warn('[PartsAPI] single-flight lease cleanup failed:', String(error.code || error.name || 'unknown').slice(0, 40)));
      }
    }
  })().finally(() => inflight.delete(cacheKey));
  inflight.set(cacheKey, job);
  return job;
}

// В TecDoc "по настоящее время" приходит как 1970-01-01 - это заглушка
const toDate = s => { if (!s) return null; const d = new Date(s); return (isNaN(d) || d.getUTCFullYear() <= 1970) ? null : d.toISOString().slice(0, 10); };
// "199701" (VINdecode) -> 1997-01-01
const ymToDate = s => (/^\d{6}$/.test(String(s || '')) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-01` : null);

async function saveVehicleFromCarsRow(pool, c, extra = {}) {
  await pool.query(
    `INSERT INTO vehicles (car_id, make_id, make_name, model_id, model_name, modification, engine_type, capacity, power_ps, year_from, year_to)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (car_id) DO UPDATE SET make_name = EXCLUDED.make_name, model_name = EXCLUDED.model_name,
       modification = EXCLUDED.modification, engine_type = EXCLUDED.engine_type, capacity = EXCLUDED.capacity,
       power_ps = EXCLUDED.power_ps, year_from = EXCLUDED.year_from, year_to = EXCLUDED.year_to`,
    [c.CAR_ID, c.MAKE_ID, c.MAKE_NAME || extra.make_name || '', c.MODEL_ID, extra.model_name || c.MODEL_NAME || c.FULL_MODEL_NAME || '', c.CAR_NAME, c.ENGINE_TYPE,
     c.CAPACITY, Number(c.POWER_PS) || null, toDate(c.YEAR_START), toDate(c.YEAR_END)]);
  return c.CAR_ID;
}

async function decodeVin(pool, vin) {
  vin = String(vin || '').trim().toUpperCase();
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) throw userError('VIN должен состоять из 17 символов: латиница и цифры, без букв I, O, Q');
  const known = await pool.query('SELECT car_id FROM vin_lookup WHERE vin = $1', [vin]);
  if (known.rows.length) return { carId: known.rows[0].car_id, fromCache: true };

  const { data, fromCache } = await cachedApi(pool, 'VINdecode', { vin, lang: 'ru' });
  const car = data && data.result && data.result['0'];
  if (!car) console.warn(`[PartsAPI] VINdecode: пустой ответ, WMI=${vin.slice(0, 3)}`);
  if (!car) throw userError('По этому VIN автомобиль не найден. Выберите машину по марке и модели.', 404);
  const carId = car.carId || car.typeNumber;
  await pool.query(
    `INSERT INTO vehicles (car_id, make_id, make_name, model_id, model_name, modification, engine_type, capacity, power_ps, year_from, year_to)
     VALUES ($1,$2,$3,$4,$5,$6,NULL,$7,$8,$9,$10) ON CONFLICT (car_id) DO NOTHING`,
    [carId, car.manuId, car.manuName, car.modId, car.modelName, car.typeName,
     car.cylinderCapacityLiter ? `${car.cylinderCapacityCcm}/${car.cylinderCapacityLiter} l` : null,
     Number(car.powerHpFrom) || null, ymToDate(car.yearOfConstrFrom), ymToDate(car.yearOfConstrTo)]);
  await pool.query('INSERT INTO vin_lookup (vin, car_id, raw) VALUES ($1,$2,$3) ON CONFLICT (vin) DO NOTHING',
    [vin, carId, JSON.stringify(car)]);
  return { carId, fromCache };
}

// GetFillVolumes дублирует записи в разных единицах (liter и "л.") - сводим к одной
function normalizeFill(list) {
  const unitMap = { liter: 'л', 'л.': 'л', gramme: 'г', 'гр.': 'г', 'cm³': 'см³' };
  const seen = new Set(), out = [];
  for (const r of Array.isArray(list) ? list : []) {
    const unit = r.fillUnit ? (unitMap[r.fillUnit] || r.fillUnit) : null;
    const item = { title: r.fillTitle, info: r.fillInfo || null, unit, value: String(r.fillVolume).trim() };
    const k = [item.title, item.info, item.unit, item.value].join('|');
    if (!seen.has(k)) { seen.add(k); out.push(item); }
  }
  return out;
}

async function loadCarData(pool, carId) {
  const id = String(carId);
  const exists = await pool.query('SELECT 1 FROM vehicles WHERE car_id = $1', [id]);
  if (!exists.rows.length) throw userError('Автомобиль не найден. Выберите его заново.', 404);

  const fill = await cachedApi(pool, 'GetFillVolumes', { carId: id });
  const dop = await cachedApi(pool, 'toDopusk', { typeId: id });

  // Разворачиваем в нормальные таблицы только если данные пришли свежие (из кэша они там уже есть)
  if (!fill.fromCache || !dop.fromCache) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (!fill.fromCache) {
        await client.query('DELETE FROM vehicle_fill_volumes WHERE car_id = $1', [id]);
        for (const f of normalizeFill(fill.data)) {
          await client.query(
            'INSERT INTO vehicle_fill_volumes (car_id, title, info, unit, value_text) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
            [id, f.title, f.info, f.unit, f.value]);
        }
      }
      if (!dop.fromCache) {
        await client.query('DELETE FROM vehicle_approvals WHERE car_id = $1', [id]);
        await client.query('DELETE FROM vehicle_oil_items WHERE car_id = $1', [id]);
        const d = dop.data || {};
        for (const s of d.specifications || []) {
          for (const p of s.properties || []) {
            for (const v of p.values || []) {
              await client.query(
                'INSERT INTO vehicle_approvals (car_id, fluid, approval_type, approval) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
                [id, s.name, p.catalogItemType, v]);
            }
          }
        }
        for (const g of d.oils || []) {
          for (const it of g.items || []) {
            await client.query(
              `INSERT INTO vehicle_oil_items (car_id, fluid, spec_group, article, brand, pack_liters, priority)
               VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
              [id, it.originalName, g.group, it.artNumber, it.manufactureName, it.volume, it.orderPosition]);
          }
        }
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  }
  return { fillFromCache: fill.fromCache, approvalsFromCache: dop.fromCache };
}

// Подбор для приложения: берёт ТОЛЬКО из своей базы, к PartsAPI не обращается.
async function getOilSelection(pool, carId) {
  const id = String(carId);
  const v = await pool.query(
    `SELECT car_id, make_id, make_name, model_id, model_name, modification, engine_type, capacity, power_ps,
            to_char(year_from, 'YYYY-MM') AS year_from, to_char(year_to, 'YYYY-MM') AS year_to
       FROM vehicles WHERE car_id = $1`, [id]);
  if (!v.rows.length) return null;
  const fill = await pool.query('SELECT title, info, unit, value_text FROM vehicle_fill_volumes WHERE car_id = $1 ORDER BY id', [id]);
  const appr = await pool.query('SELECT fluid, approval_type, approval FROM vehicle_approvals WHERE car_id = $1 ORDER BY fluid, approval', [id]);
  const oems = await pool.query(
    'SELECT fluid, spec_group, article, brand, pack_liters, priority FROM vehicle_oil_items WHERE car_id = $1 ORDER BY fluid, priority', [id]);
  // Все активные товары магазина с их допусками: распределение по системам делает oil-systems.js
  const prods = await pool.query(
    `SELECT p.id, p.name, p.category, p.volume, p.viscosity, p.price,
            COALESCE(array_agg(pa.approval) FILTER (WHERE pa.approval IS NOT NULL), '{}') AS approvals
       FROM products p LEFT JOIN product_approvals pa ON pa.product_id = p.id
      WHERE p.active = true AND p.coming_soon = false
      GROUP BY p.id ORDER BY p.name`);
  const systems = buildSystems({ fill: fill.rows, approvals: appr.rows, items: oems.rows, products: prods.rows });
  const noData = !fill.rows.length && !appr.rows.length && !oems.rows.length;
  return { vehicle: v.rows[0], systems, no_data: noData, diagnostics: await diagnose(pool, id, fill.rows.length, appr.rows.length, oems.rows.length),
           fill_volumes: fill.rows, approvals: appr.rows, manufacturer_items: oems.rows };
}

// Краткая справка «что вернул PartsAPI» — без ключей и личных данных; помогает понять, почему данных нет
async function diagnose(pool, id, fillRows, apprRows, itemRows) {
  const shape = d => Array.isArray(d) ? `список из ${d.length}` : (d && typeof d === 'object' ? 'объект: ' + (Object.keys(d).slice(0, 6).join(', ') || 'пустой') : String(d).slice(0, 60));
  const one = async (method, key) => {
    const r = await pool.query('SELECT response, is_empty, fetched_at FROM api_cache WHERE cache_key = $1', [`${method}|${key}`]);
    if (!r.rows.length) return { method, state: 'нет в кэше' };
    return { method, state: r.rows[0].is_empty ? 'PartsAPI вернул пусто' : 'данные получены', at: r.rows[0].fetched_at, shape: shape(r.rows[0].response) };
  };
  return { car_id: id, fill: await one('GetFillVolumes', `carId=${id}`), dopusk: await one('toDopusk', `typeId=${id}`),
           saved: { fill: fillRows, approvals: apprRows, items: itemRows } };
}

async function requestsToday(pool) {
  const r = await pool.query(
    'SELECT method, request_count::int AS n FROM partsapi_daily_usage WHERE usage_date = CURRENT_DATE ORDER BY method');
  return r.rows;
}

module.exports = { cachedApi, saveVehicleFromCarsRow, decodeVin, loadCarData, getOilSelection, requestsToday, normalizeFill, buildCacheKey };
