'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    validateCourierRegistration,
    validateCourierVehicleUpdate
} = require('../bot/courier-input-validation');

test('регистрация курьера принимает корректные русские данные и международный телефон', () => {
    assert.equal(validateCourierRegistration({
        name: 'Иванов Иван',
        phone: '+7 (999) 123-45-67',
        vehicleType: 'легковая'
    }), null);
    assert.equal(validateCourierRegistration({
        name: "O'Connor-Jones",
        phone: '+49 151 23456789',
        vehicleType: 'грузовой автомобиль'
    }), null);
});

test('регистрация отклоняет пустые, чрезмерно длинные и HTML-подобные значения', () => {
    assert.match(validateCourierRegistration({ name: 'A', phone: '+79991234567', vehicleType: 'авто' }), /Имя/);
    assert.match(validateCourierRegistration({ name: 'И'.repeat(129), phone: '+79991234567', vehicleType: 'авто' }), /Имя/);
    assert.match(validateCourierRegistration({ name: '<b>Админ</b>', phone: '+79991234567', vehicleType: 'авто' }), /Имя/);
    assert.match(validateCourierRegistration({ name: 'Иван Иванов', phone: '12345', vehicleType: 'авто' }), /Телефон/);
    assert.match(validateCourierRegistration({ name: 'Иван Иванов', phone: '+7999123456789012', vehicleType: 'авто' }), /Телефон/);
    assert.match(validateCourierRegistration({ name: 'Иван Иванов', phone: '+79991234567<script>', vehicleType: 'авто' }), /Телефон/);
    assert.match(validateCourierRegistration({ name: 'Иван Иванов', phone: '+79991234567', vehicleType: 'авто'.repeat(9) }), /транспорта/);
});

test('изменение транспорта и номера ограничено длиной и безопасным набором символов', () => {
    assert.equal(validateCourierVehicleUpdate({ vehicleType: 'пешком' }), null);
    assert.equal(validateCourierVehicleUpdate({ vehicleType: 'легковая', licensePlate: 'А 777 ББ 97' }), null);
    assert.match(validateCourierVehicleUpdate({ vehicleType: 'x'.repeat(33) }), /транспорта/);
    assert.match(validateCourierVehicleUpdate({ vehicleType: 'авто', licensePlate: 'А'.repeat(21) }), /номер/);
    assert.match(validateCourierVehicleUpdate({ vehicleType: 'авто', licensePlate: '<b>123</b>' }), /номер/);
    assert.match(validateCourierVehicleUpdate({ vehicleType: 'авто\n<script>' }), /транспорта/);
});
