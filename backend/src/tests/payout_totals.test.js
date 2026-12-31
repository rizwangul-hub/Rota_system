const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Employee = require('../models/Employee');
const WeeklySalary = require('../models/WeeklySalary');
const SalaryPayment = require('../models/SalaryPayment');
const Bonus = require('../models/Bonus');
const Loan = require('../models/Loan');
const { getDistributorDataInternal } = require('../controllers/dashboardController');
const { recordSalaryPayment, updateSalaryPayment } = require('../controllers/salaryController');
const { selectMonthPayments } = require('../utils/payoutSummary');

// Runs entirely on stubbed models: no database is contacted.
const query = value => {
  const chain = { then: (ok, fail) => Promise.resolve(value).then(ok, fail) };
  ['sort', 'select', 'populate', 'lean', 'session'].forEach(name => { chain[name] = () => chain; });
  return chain;
};
const oid = n => new mongoose.Types.ObjectId(String(n).padStart(24, '0'));
const response = () => ({ code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });

const ann = { _id: oid(1), openingBalance: 340, dailyWage: 50 };
const bob = { _id: oid(2), openingBalance: 0, dailyWage: 50 };
const week = (n, employee, start, finalSalary, totalPaid, status) => ({
  _id: oid(n), employee, employeeName: 'x', status, weekLabel: start, finalSalary, totalPaid, bonus: 0,
  netAttendancePay: finalSalary, weekStartDate: new Date(`${start}T00:00:00Z`),
  weekEndDate: new Date(new Date(`${start}T00:00:00Z`).getTime() + 6 * 864e5)
});
const all = [
  week(11, ann, '2026-10-11', 300, 300, 'PARTIALLY_PAID'),
  week(12, ann, '2026-10-18', 300, 300, 'PARTIALLY_PAID'),
  week(13, ann, '2026-10-25', 300, 300, 'PARTIALLY_PAID'),
  week(21, bob, '2026-10-11', 200, 50, 'PARTIALLY_PAID'),
  week(22, bob, '2026-10-18', 200, 350, 'PAID')
];

async function run() {
  let selected = all;
  WeeklySalary.find = q => query(q.employee ? all.map(s => ({ ...s, employee: s.employee._id })) : selected);
  WeeklySalary.aggregate = async () => [];
  Bonus.find = () => query([]);
  Loan.find = () => query([]);

  let { metrics, salaries } = await getDistributorDataInternal({});
  assert.equal(metrics.totalOpeningBalance, 340);
  assert.equal(metrics.totalPayable, 1640);
  assert.equal(metrics.totalPaid, 1300);
  assert.equal(metrics.totalOutstanding, 340);
  assert.equal(metrics.pendingCount, 1);
  assert.equal(metrics.totalPayable - metrics.totalPaid, metrics.totalOutstanding);
  assert.deepEqual(salaries.map(s => s.carriedForward), [true, true, false, true, false]);
  console.log('PASS repeated balances are counted once');

  selected = [all[2]];
  ({ metrics } = await getDistributorDataInternal({ weekLabel: '2026-10-25' }));
  assert.equal(metrics.totalOpeningBalance, 340);
  assert.equal(metrics.totalPayable, 640);
  assert.equal(metrics.totalOutstanding, 340);
  console.log('PASS latest week still shows its full balance');

  // Payment guard
  const session = { withTransaction: fn => fn(), endSession: async () => {} };
  mongoose.startSession = async () => session;
  const user = { _id: oid(9), name: 'Test', role: 'ADMIN' };
  let created = 0;
  WeeklySalary.findById = id => query(all.find(s => String(s._id) === String(id)));
  WeeklySalary.findOne = q => {
    assert.ok(q.status.$in.includes('PAID') && !q.status.$in.includes('Generated'));
    return query(all.filter(s => String(s.employee._id) === q.employee && s.weekStartDate > q.weekStartDate.$gt).pop() || null);
  };
  Employee.findById = id => query([ann, bob].find(e => String(e._id) === String(id)));
  SalaryPayment.find = () => query([{ amount: 300 }]);
  SalaryPayment.findOne = () => query(null);
  SalaryPayment.create = async () => { created++; throw new Error('reached create'); };

  // Bob's old balance was already cleared in the later week: paying it again must fail
  let res = response();
  await recordSalaryPayment({ params: { id: String(oid(21)) }, body: { amount: 150 }, user }, res);
  assert.equal(res.code, 409);
  assert.match(res.body.message, /2026-10-18/);
  assert.equal(created, 0);
  console.log('PASS payment on a carried-forward week is blocked');

  res = response();
  const log = console.error; console.error = () => {};
  await recordSalaryPayment({ params: { id: String(oid(13)) }, body: { amount: 340 }, user }, res);
  console.error = log;
  assert.equal(created, 1);
  console.log('PASS payment on the latest week is still allowed');

  SalaryPayment.find = () => query([]);
  SalaryPayment.findById = () => query({ _id: oid(31), weeklySalary: oid(21), amount: 50 });
  res = response();
  await updateSalaryPayment({ params: { paymentId: String(oid(31)) }, body: { amount: 200, paymentMethod: 'Cash' }, user }, res);
  assert.equal(res.code, 409);
  console.log('PASS raising a payment on a carried-forward week is blocked');

  // October week paid in November must appear in October only
  const payments = [
    { weeklySalary: 'oct', amount: 100, paymentDate: '2026-11-03' },
    { weeklySalary: 'nov', amount: 70, paymentDate: '2026-11-20' },
    { weeklySalary: 'gone', amount: 5, paymentDate: '2026-11-21' }
  ];
  const known = new Set(['oct', 'nov']);
  const pick = (ids, m, last) => selectMonthPayments(payments, new Set(ids), known,
    new Date(Date.UTC(2026, m, 1)), new Date(Date.UTC(2026, m, last, 23, 59, 59))).map(p => p.amount);
  assert.deepEqual(pick(['oct'], 9, 31), [100]);
  assert.deepEqual(pick(['nov'], 10, 30), [70, 5]);
  console.log('PASS each payment is counted in one month only');
}

run().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
