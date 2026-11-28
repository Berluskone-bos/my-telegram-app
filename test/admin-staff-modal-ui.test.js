'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const adminHtml = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');

test('staff management dialog uses an opaque theme-aware surface', () => {
    const dialogRule = adminHtml.match(/#staffModal \.staff-modal-dialog \{([\s\S]*?)\n        \}/);
    assert.ok(dialogRule, 'staff modal dialog styles should exist');
    assert.match(dialogRule[1], /background:\s*var\(--glass-solid,\s*#fff\)/);
    assert.match(dialogRule[1], /border:\s*1px solid var\(--border,\s*#e0e4e8\)/);
    assert.doesNotMatch(dialogRule[1], /background:\s*var\(--panel/);
    assert.match(adminHtml, /--glass-solid:\s*#fff/);
    assert.match(adminHtml, /--glass-solid:\s*#1b2447/);
});
