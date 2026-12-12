const assert = require('assert');
const {
  parseMonthlyAttendanceTypes,
  filterMonthlyAttendanceRecords,
  summarizeMonthlyAttendanceRecords
} = require('../utils/monthlyAttendanceFilter');

const records = [
  { status: 'Present', actualHours: 8, attendancePay: 50, lateMinutes: 0 },
  { status: 'Late', actualHours: 7, lateDeduction: 5, attendancePay: 45, lateMinutes: 12 },
  { status: 'Half', actualHours: 4, attendancePay: 25, lateMinutes: 5 },
  { status: 'Absent' }
];

const allTypes = parseMonthlyAttendanceTypes();
assert.deepStrictEqual(allTypes, { present: true, absent: true });
assert.strictEqual(filterMonthlyAttendanceRecords(records, allTypes).length, 4);

const presentOnly = parseMonthlyAttendanceTypes('present');
const presentRecords = filterMonthlyAttendanceRecords(records, presentOnly);
assert.deepStrictEqual(presentRecords.map(record => record.status), ['Present', 'Late', 'Half']);
assert.deepStrictEqual(summarizeMonthlyAttendanceRecords(presentRecords), {
  workingDays: 3,
  present: 1,
  late: 1,
  half: 1,
  absent: 0,
  totalLateMinutes: 17,
  actualHours: 19,
  lateDeduction: 5,
  attendancePay: 120
});

const absentOnly = parseMonthlyAttendanceTypes('absent');
assert.deepStrictEqual(
  filterMonthlyAttendanceRecords(records, absentOnly).map(record => record.status),
  ['Absent']
);
assert.deepStrictEqual(parseMonthlyAttendanceTypes(''), { present: false, absent: false });
assert.strictEqual(parseMonthlyAttendanceTypes('unknown'), null);

console.log('Monthly attendance filter tests passed.');
