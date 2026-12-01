const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');

test('orders KPI uses one interactive period card', () => {
    assert.match(html, /id="kpiGrid"[^>]*aria-label="Показатели магазина"/);
    assert.match(html, /class="kpi-panel"/);
    assert.match(html, /class="kpi-periods" role="group" aria-label="Период статистики"/);
    assert.match(html, /kpi-cancelled/);
    assert.match(html, /const rub = n =>/);
    assert.match(html, /const dmy = value =>/);
    assert.match(html, /Отменённые:/);
    assert.doesNotMatch(html, /id="ochart"|loadOrderChart|initOrderChart|ochartBody/);
    assert.ok(html.indexOf('class="kpi-chart-wrap"') < html.indexOf('class="kpi-periods"'), 'period buttons are below the chart');
    for (const key of ['today', 'week', 'month', 'year']) assert.ok(html.includes("key: '" + key + "'"));
    assert.match(html, /data-kpi=/);
    assert.match(html, /\/api\/orders\/kpi\?period=/);
    assert.match(html, /scheduleKpiLoad\(\)/);
    assert.match(html, /requestIdleCallback/);
    assert.doesNotMatch(html, /jobs\.push\(loadKpi\(\)\)/);
    assert.match(html, /function kpiChart\(/);
    assert.match(html, /prefers-reduced-motion: reduce/);
    const inlineScripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1]);
    const kpiScript = inlineScripts.find(script => script.includes('function kpiChart('));
    assert.ok(kpiScript, 'inline admin script containing the KPI chart exists');
    assert.doesNotThrow(() => new vm.Script(kpiScript), 'KPI browser script parses without syntax errors');
    assert.doesNotMatch(html, /\.kpi-grid \{ display: grid; grid-template-columns: repeat\(4, 1fr\)/);
});
