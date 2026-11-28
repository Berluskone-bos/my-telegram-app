'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const productsJs = fs.readFileSync(path.join(__dirname, '..', 'js', 'products.js'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'styles.css'), 'utf8');
const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

test('загрузка каталога различает готовое состояние, пустой каталог и ошибку', () => {
    assert.ok(productsJs.includes("loadState: 'loading'"));
    assert.ok(productsJs.includes("this.loadState = 'ready'"));
    assert.ok(productsJs.includes("this.loadState = this.data.length > 0 ? 'ready' : 'empty'"));
    assert.ok(productsJs.includes("this.loadState = 'error'"));
});

test('при открытии приложения сразу показывается состояние загрузки', () => {
    assert.ok(appJs.includes('this.renderProducts();\n        // Загружаем данные\n        await Products.load();'));
    assert.ok(appJs.includes('Загружаем каталог'));
    assert.ok(appJs.includes('aria-live="polite"'));
});

test('ошибка каталога показывает доступный повтор загрузки', () => {
    assert.ok(appJs.includes('Не удалось загрузить каталог'));
    assert.ok(appJs.includes('App.retryCatalogLoad()'));
    assert.ok(appJs.includes('async retryCatalogLoad()'));
    assert.ok(appJs.includes('Повторить загрузку'));
});

test('пустой каталог и пустая выдача фильтров имеют разные сообщения', () => {
    assert.ok(appJs.includes('Каталог пока пуст'));
    assert.ok(appJs.includes('catalog-state-filtered'));
    assert.ok(appJs.includes('Товары не найдены'));
});

test('состояния каталога адаптивны, имеют клавиатурный фокус и учитывают reduced motion', () => {
    assert.ok(css.includes('.catalog-state {'));
    assert.ok(css.includes('min-height: 44px;'));
    assert.ok(css.includes('.catalog-state-action:focus-visible'));
    assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'));
});

test('ресурсы каталога обновляют версии кеша Telegram WebView', () => {
    assert.ok(indexHtml.includes('css/styles.css?v=20261129-icon-only-rubber-dock'));
    assert.ok(indexHtml.includes('js/products.js?v=20261125-sticky-purchase'));
    assert.ok(indexHtml.includes('js/app.js?v=20261129-icon-only-rubber-dock'));
});


test('пустые состояния корзины и избранного читаемы поверх автомобильного фона', () => {
    assert.ok(css.includes('background: rgba(255,255,255,.82);'));
    assert.ok(css.includes('backdrop-filter: blur(14px) saturate(1.12);'));
    assert.ok(css.includes('.empty-state p {'));
    assert.ok(css.includes('color: var(--navy);'));
    assert.ok(css.includes('.cart-empty-state {'));
    assert.ok(css.includes('.favorites-empty-description {'));
});


test('эластичная нижняя навигация повторяет механику Rubber Dock без раскрытия карточки', () => {
    assert.ok(indexHtml.includes('id="navIndicator"'));
    assert.ok(indexHtml.includes('aria-label="Главная"'));
    assert.ok(indexHtml.includes('aria-label="Избранное"'));
    assert.ok(indexHtml.includes('aria-label="Корзина"'));
    assert.ok(indexHtml.includes('aria-label="Профиль"'));
    assert.ok(!indexHtml.includes('class="nav-label"'));
    assert.ok(css.includes('.bottom-nav .nav-inverse-icons'));
    assert.ok(css.includes('linear-gradient(120deg, rgba(0,175,199,.28), rgba(102,214,230,.46))'));
    assert.ok(appJs.includes('initRubberNavigation()'));
    assert.ok(appJs.includes('nav-inverse-icons'));
    assert.ok(appJs.includes('const diameter = 42'));
    assert.ok(appJs.includes("indicator.style.borderRadius = '50%'"));
    assert.ok(css.includes('height: 42px;'));
    assert.ok(appJs.includes('inverseLayer.style.clipPath'));
    assert.ok(appJs.includes("indicator.style.borderRadius = '50%'"));
    assert.ok(appJs.includes('const rubber = (x, min, max, distance = 46)'));
    assert.ok(appJs.includes('const lead = dragging ? [1100, 56] : [640, 38]'));
    assert.ok(appJs.includes('pops[index].v -= 3.2'));
    assert.ok(appJs.includes('this.switchScreen(items[index].dataset.screen)'));
    assert.ok(appJs.includes('this.syncRubberNavigation?.()'));
    assert.ok(appJs.includes('prefers-reduced-motion'));
    assert.ok(!appJs.includes('setExpanded'));
    assert.ok(!css.includes('z-index: -1'));
});
