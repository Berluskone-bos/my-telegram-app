const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const styles = fs.readFileSync(path.join(root, 'css', 'styles.css'), 'utf8');
const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const admin = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const desktopAssetPath = path.join(root, 'img', 'avtopromoil-admin-background.webp');
const mobileAssetPath = path.join(root, 'img', 'avtopromoil-mobile-background.webp');
const botSource = fs.readFileSync(path.join(root, 'bot', 'bot.js'), 'utf8');

test('Mini App paints the automotive watermark as a body background layer', () => {
    assert.match(styles, /url\(["']?\.\.\/img\/avtopromoil-admin-background\.webp["']?\)/);
    assert.match(styles, /linear-gradient\(rgba\(255,255,255,0\.44\)/);
    assert.match(styles, /background-size:\s*auto,\s*cover/);
    assert.match(styles, /background-position:\s*0 0,\s*center center/);
    assert.doesNotMatch(styles, /body::before/);
    assert.match(index, /css\/styles\.css\?v=20261128-premium-responsive-backgrounds/);
});

test('Admin dashboard keeps the watermark in body background layers for both themes', () => {
    assert.match(admin, /url\(["']?\/img\/avtopromoil-admin-background\.webp["']?\)/);
    assert.match(admin, /linear-gradient\(rgba\(245,246,248,\.58\)/);
    assert.match(admin, /background-size:\s*auto,\s*auto,\s*auto,\s*cover/);
    assert.match(admin, /:root\[data-theme="dark"\]\s+body\s*\{[^}]*linear-gradient\(rgba\(10,15,34,\.78\)/s);
    assert.doesNotMatch(admin, /body::before/);
    assert.match(admin, /@media\s*\(max-width:\s*600px\)[\s\S]*?background-position:[^;]*center center/);
    assert.match(admin, /background-size:\s*auto,\s*auto,\s*auto,\s*cover/);
});

test('Automotive background uses no overlay element that can intercept interface interactions', () => {
    assert.doesNotMatch(styles, /body::before/);
    assert.doesNotMatch(admin, /body::before/);
});

test('Premium desktop and mobile backgrounds are valid WebP assets', () => {
    for (const assetPath of [desktopAssetPath, mobileAssetPath]) {
        assert.equal(fs.existsSync(assetPath), true, assetPath);
        const asset = fs.readFileSync(assetPath);
        assert.equal(asset.subarray(0, 4).toString('ascii'), 'RIFF');
        assert.equal(asset.subarray(8, 12).toString('ascii'), 'WEBP');
        assert.equal(asset.readUInt32LE(4), asset.length - 8);
    }
});


test('Admin watermark asset is served from the repository image directory', () => {
    assert.match(botSource, /avtopromoil-admin-background\.webp/);
    assert.match(botSource, /avtopromoil-mobile-background\.webp/);
    assert.match(botSource, /app\.get\('\/img\/' \+ backgroundAsset/);
});
