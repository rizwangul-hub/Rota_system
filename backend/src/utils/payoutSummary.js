const FINALIZED_SALARY_STATUSES = ['FINALIZED', 'PARTIALLY_PAID', 'PAID', 'Finalized', 'Partially Paid', 'Paid'];

const money = value => Number((Number(value) || 0).toFixed(2));
const idOf = value => String(value?._id || value || '');
const timeOf = salary => new Date(salary.weekStartDate).getTime();

/**
 * Map each employee to their most recent finalized week. An unpaid balance on any
 * earlier week is already part of that later week's opening balance.
 */
function getLatestFinalizedWeeks(salaries) {
  const latest = new Map();
  salaries.forEach(salary => {
    if (!FINALIZED_SALARY_STATUSES.includes(salary.status)) return;
    const employeeId = idOf(salary.employee);
    const current = latest.get(employeeId);
    if (!current || timeOf(salary) > timeOf(current)) latest.set(employeeId, salary);
  });
  return latest;
}

/**
 * Payout totals that count each worker's balance once:
 * - opening balance comes from the worker's earliest listed week only
 * - balances carried into a later week are not counted as still to pay
 */
function summarizePayout(salaries) {
  const sum = field => money(salaries.reduce((total, salary) => total + (Number(salary[field]) || 0), 0));
  const earliest = new Map();
  salaries.forEach(salary => {
    const employeeId = idOf(salary.employee);
    const current = earliest.get(employeeId);
    if (!current || timeOf(salary) < timeOf(current)) earliest.set(employeeId, salary);
  });
  const totalOpeningBalance = money([...earliest.values()]
    .reduce((total, salary) => total + (Number(salary.openingBalance) || 0), 0));
  const unpaid = salaries.filter(salary => salary.balanceRemaining > 0 && !salary.carriedForward);

  return {
    totalOpeningBalance,
    totalPayable: money(totalOpeningBalance + sum('finalSalary') + sum('bonus')),
    totalPaid: sum('totalPaid'),
    totalOutstanding: money(unpaid.reduce((total, salary) => total + salary.balanceRemaining, 0)),
    pendingCount: new Set(unpaid.map(salary => idOf(salary.employee))).size
  };
}

/** Find a later finalized week that already includes this week's unpaid balance. */
async function findLaterFinalizedSalary(salary, session = null) {
  const WeeklySalary = require('../models/WeeklySalary');
  return WeeklySalary.findOne({
    employee: idOf(salary.employee),
    weekStartDate: { $gt: salary.weekStartDate },
    status: { $in: FINALIZED_SALARY_STATUSES }
  }).sort({ weekStartDate: -1 }).select('weekLabel').session(session);
}

/**
 * Choose the payments for one month so each payment is counted in exactly one month:
 * the month of the salary week it pays, or its payment date when that week is not listed.
 */
function selectMonthPayments(payments, monthSalaryIds, allSalaryIds, monthStart, monthEnd) {
  return payments.filter(payment => {
    const salaryId = idOf(payment.weeklySalary);
    if (salaryId && allSalaryIds.has(salaryId)) return monthSalaryIds.has(salaryId);
    if (!payment.paymentDate) return false;
    const paidAt = new Date(payment.paymentDate);
    return paidAt >= monthStart && paidAt <= monthEnd;
  });
}

module.exports = { getLatestFinalizedWeeks, summarizePayout, findLaterFinalizedSalary, selectMonthPayments };
