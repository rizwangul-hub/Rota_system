const ATTENDANCE_TYPES = new Set(['present', 'absent']);

function parseMonthlyAttendanceTypes(value) {
  if (value === undefined) return { present: true, absent: true };

  const values = Array.isArray(value) ? value : String(value).split(',');
  const selectedTypes = new Set(values.map(type => String(type).trim().toLowerCase()).filter(Boolean));
  if ([...selectedTypes].some(type => !ATTENDANCE_TYPES.has(type))) return null;

  return {
    present: selectedTypes.has('present'),
    absent: selectedTypes.has('absent')
  };
}

function filterMonthlyAttendanceRecords(records, types) {
  return records.filter(record =>
    record.status === 'Absent' ? types.absent : types.present
  );
}

function summarizeMonthlyAttendanceRecords(records) {
  return {
    workingDays: records.filter(record => record.status !== 'Absent').length,
    present: records.filter(record => record.status === 'Present').length,
    late: records.filter(record => record.status === 'Late').length,
    half: records.filter(record => record.status === 'Half').length,
    absent: records.filter(record => record.status === 'Absent').length,
    totalLateMinutes: records.reduce((sum, record) => sum + (Number(record.lateMinutes) || 0), 0),
    actualHours: records.reduce((sum, record) => sum + (record.actualHours || 0), 0),
    lateDeduction: records.reduce((sum, record) => sum + (record.lateDeduction || 0), 0),
    attendancePay: records.reduce((sum, record) => sum + (record.attendancePay || 0), 0)
  };
}

module.exports = {
  parseMonthlyAttendanceTypes,
  filterMonthlyAttendanceRecords,
  summarizeMonthlyAttendanceRecords
};
