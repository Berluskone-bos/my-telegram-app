'use strict';

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/u;
const NAME_PATTERN = /^[\p{L}\p{M}][\p{L}\p{M} .'-]{1,127}$/u;
const PHONE_PATTERN = /^\+?[0-9\s()-]+$/u;
const VEHICLE_PATTERN = /^[\p{L}\p{M}0-9][\p{L}\p{M}0-9 .,'()/-]{0,31}$/u;
const PLATE_PATTERN = /^[\p{L}\p{M}0-9 -]{1,20}$/u;

function validateCourierRegistration({ name, phone, vehicleType }) {
    if (typeof name !== 'string' || name.length < 2 || name.length > 128 ||
        name !== name.trim() || !NAME_PATTERN.test(name) || CONTROL_CHARS.test(name)) {
        return 'Имя должно содержать 2–128 букв; допускаются пробелы, дефис, точка и апостроф.';
    }

    if (typeof phone !== 'string' || phone.length > 20 || !PHONE_PATTERN.test(phone) ||
        (phone.match(/[0-9]/g) || []).length < 10 || (phone.match(/[0-9]/g) || []).length > 15 ||
        CONTROL_CHARS.test(phone)) {
        return 'Телефон должен содержать от 10 до 15 цифр; допускаются +, пробелы, скобки и дефисы.';
    }

    if (typeof vehicleType !== 'string' || vehicleType.length < 2 || vehicleType.length > 32 ||
        vehicleType !== vehicleType.trim() || !VEHICLE_PATTERN.test(vehicleType) || CONTROL_CHARS.test(vehicleType)) {
        return 'Тип транспорта должен содержать 2–32 символа без управляющих символов и HTML-разметки.';
    }

    return null;
}

function validateCourierVehicleUpdate({ vehicleType, licensePlate }) {
    if (typeof vehicleType !== 'string' || vehicleType.length < 2 || vehicleType.length > 32 ||
        vehicleType !== vehicleType.trim() || !VEHICLE_PATTERN.test(vehicleType) || CONTROL_CHARS.test(vehicleType)) {
        return 'Тип транспорта должен содержать 2–32 символа.';
    }

    if (licensePlate !== undefined && licensePlate !== null &&
        (typeof licensePlate !== 'string' || licensePlate.length > 20 ||
         (licensePlate !== '' && !PLATE_PATTERN.test(licensePlate)) || CONTROL_CHARS.test(licensePlate))) {
        return 'Регистрационный номер должен содержать не более 20 букв, цифр, пробелов или дефисов.';
    }

    return null;
}

module.exports = { validateCourierRegistration, validateCourierVehicleUpdate };
