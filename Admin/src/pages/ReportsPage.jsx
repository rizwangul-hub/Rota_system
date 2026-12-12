import React, { useState, useEffect } from 'react';
import axios from 'axios';
import { API_BASE_URL, useAuth } from '../context/AuthContext';
import { useAnnouncement } from '../context/AnnouncementContext';
import { downloadReportFile } from '../utils/downloadReportFile';
import { formatTime12Hour } from '../utils/formatTime';
import {
  FileText, Download, MessageSquare, Clock, Users, Award,
  RefreshCw, Calendar, Banknote, CreditCard, Building, CheckCircle,
  AlertCircle, ChevronRight, TrendingUp, Layers, Database, Archive, HardDrive
} from 'lucide-react';
import { getCachedShops, getCachedShopsSync } from '../utils/shopCache';

const SHOP_COLORS = {
  Camden: { bg: '#f0fdfa', color: '#0f766e', border: '#5eead4' },
  Chelsea: { bg: '#eef2ff', color: '#3730a3', border: '#a5b4fc' },
  Edgware: { bg: '#faf5ff', color: '#6b21a8', border: '#d8b4fe' },
  Southwark: { bg: '#fffbeb', color: '#92400e', border: '#fcd34d' },
  Station: { bg: '#f0f9ff', color: '#0369a1', border: '#7dd3fc' },
  Leebridge: { bg: '#fff1f2', color: '#9f1239', border: '#fda4af' },
};

function getShopBadgeStyle(shopName) {
  if (!shopName) return { bg: '#f8fafc', color: '#64748b', border: '#e2e8f0' };
  const match = Object.keys(SHOP_COLORS).find(k => k.toLowerCase() === String(shopName).trim().toLowerCase());
  return match ? SHOP_COLORS[match] : { bg: '#f1f5f9', color: '#334155', border: '#cbd5e1' };
}

function getWeeklySalaryDays(weekStartDateString, selectedDate) {
  const isValidDateKey = value => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  };
  const today = new Date().toISOString().slice(0, 10);
  const baseDateKey = isValidDateKey(weekStartDateString)
    ? weekStartDateString
    : isValidDateKey(selectedDate)
      ? selectedDate
      : today;
  const baseDate = new Date(`${baseDateKey}T00:00:00.000Z`);
  if (!isValidDateKey(weekStartDateString)) {
    baseDate.setUTCDate(baseDate.getUTCDate() - baseDate.getUTCDay());
  }

  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(baseDate);
    date.setUTCDate(baseDate.getUTCDate() + index);
    return {
      dateString: date.toISOString().slice(0, 10),
      label: new Intl.DateTimeFormat('en-GB', {
        weekday: 'short',
        day: '2-digit',
        month: 'short',
        timeZone: 'UTC'
      }).format(date)
    };
  });
}

function filterMonthlyAttendanceRecords(records = [], selectedTypes) {
  return records.filter(record =>
    record.status === 'Absent'
      ? selectedTypes.includes('absent')
      : selectedTypes.includes('present')
  );
}

function summarizeMonthlyAttendanceRecords(records = []) {
  return {
    workingDays: records.filter(record => record.status !== 'Absent').length,
    present: records.filter(record => record.status === 'Present').length,
    late: records.filter(record => record.status === 'Late').length,
    absent: records.filter(record => record.status === 'Absent').length,
    totalLateMinutes: records.reduce((sum, record) => sum + (Number(record.lateMinutes) || 0), 0),
    actualHours: records.reduce((sum, record) => sum + (record.actualHours || 0), 0),
    lateDeduction: records.reduce((sum, record) => sum + (record.lateDeduction || 0), 0),
    attendancePay: records.reduce((sum, record) => sum + (record.attendancePay || 0), 0)
  };
}

export default function ReportsPage() {
  const { user } = useAuth();
  const { runAnnouncedOperation } = useAnnouncement();
  const isAdmin = user?.role === 'ADMIN';

  const [activeTab, setActiveTab] = useState('daily_attendance');

  // Shared Filter States
  const [selectedDate, setSelectedDate] = useState(new Date().toISOString().split('T')[0]);
  const [selectedWeek, setSelectedWeek] = useState('');
  const [selectedMonth, setSelectedMonth] = useState(new Date().toLocaleString('en-US', { month: 'short' }));
  const [selectedYear, setSelectedYear] = useState(new Date().getFullYear());
  const [selectedShop, setSelectedShop] = useState('');
  const [selectedEmployee, setSelectedEmployee] = useState('');
  const [selectedStatus, setSelectedStatus] = useState('');
  const [monthlyAttendanceTypes, setMonthlyAttendanceTypes] = useState(['present', 'absent']);
  const [paymentMethod, setPaymentMethod] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');

  // Dropdown options
  const [shops, setShops] = useState(() => getCachedShopsSync());
  const [employees, setEmployees] = useState([]);
  const [loading, setLoading] = useState(false);
  const [downloadingMonthlyReport, setDownloadingMonthlyReport] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Report Specific Data States
  const [dailyData, setDailyData] = useState(null);
  const [weeklyAttendanceData, setWeeklyAttendanceData] = useState(null);
  const [timingSheetData, setTimingSheetData] = useState(null);
  const [weeklySalaryData, setWeeklySalaryData] = useState(null);
  const [monthlyData, setMonthlyData] = useState(null);
  const [yearlyData, setYearlyData] = useState(null);
  const [bonusData, setBonusData] = useState(null);
  const [labourData, setLabourData] = useState(null);
  const [paymentsData, setPaymentsData] = useState(null);
  const [ledgerData, setLedgerData] = useState(null);
  const [cashBankSummary, setCashBankSummary] = useState(null);
  const [backupData, setBackupData] = useState(null);
  const [downloadingBackup, setDownloadingBackup] = useState('');

  useEffect(() => {
    fetchShopsAndEmployees();
  }, []);

  useEffect(() => {
    fetchActiveReport();
  }, [
    activeTab, selectedDate, selectedWeek, selectedMonth, selectedYear,
    selectedShop, selectedEmployee, selectedStatus, paymentMethod, startDate, endDate
  ]);

  const fetchShopsAndEmployees = async () => {
    try {
      const [shopList, empRes] = await Promise.all([
        getCachedShops(),
        axios.get(`${API_BASE_URL}/employees`)
      ]);
      setShops(shopList);
      if (empRes.data.success) setEmployees(empRes.data.employees || []);
    } catch (err) {
      console.error('Error fetching metadata:', err);
      setErrorMsg(!err.response
        ? `Cannot reach the API at ${API_BASE_URL}. Make sure the backend is running.`
        : err.response.data?.message || 'Unable to load report filters.');
    }
  };

  const fetchActiveReport = async () => {
    setLoading(true);
    setErrorMsg('');
    const cleanShop = (selectedShop && selectedShop !== 'all' && selectedShop !== 'undefined' && selectedShop !== 'null') ? selectedShop : undefined;
    const cleanEmp = (selectedEmployee && selectedEmployee !== 'all' && selectedEmployee !== 'undefined' && selectedEmployee !== 'null') ? selectedEmployee : undefined;
    try {
      if (activeTab === 'daily_attendance') {
        const res = await axios.get(`${API_BASE_URL}/reports/daily-attendance`, {
          params: { date: selectedDate, shopId: cleanShop, employeeId: cleanEmp, status: selectedStatus || undefined }
        });
        if (res.data.success) setDailyData(res.data);
      } else if (activeTab === 'weekly_attendance') {
        const res = await axios.get(`${API_BASE_URL}/reports/weekly-attendance`, {
          params: { weekLabel: selectedWeek || undefined, date: selectedDate || undefined, shopId: cleanShop, employeeId: cleanEmp }
        });
        if (res.data.success) setWeeklyAttendanceData(res.data);
      } else if (activeTab === 'timing_sheet') {
        const res = await axios.get(`${API_BASE_URL}/reports/timing-sheet`, {
          params: { weekLabel: selectedWeek || undefined, date: selectedDate || undefined }
        });
        if (res.data.success) setTimingSheetData(res.data);
      } else if (activeTab === 'weekly_salary' && isAdmin) {
        const res = await axios.get(`${API_BASE_URL}/reports/weekly-salary`, {
          params: { weekLabel: selectedWeek || undefined, date: selectedDate || undefined, shopId: cleanShop, employeeId: cleanEmp, status: selectedStatus || undefined }
        });
        if (res.data.success) setWeeklySalaryData(res.data);
      } else if (activeTab === 'employee_monthly' && isAdmin) {
        const empId = cleanEmp || (employees.length > 0 ? employees[0]._id : null);
        if (!empId) return;
        if (!selectedEmployee) setSelectedEmployee(empId);
        const monthNum = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(selectedMonth) + 1;
        const res = await axios.get(`${API_BASE_URL}/reports/employee-monthly`, {
          params: { employeeId: empId, month: monthNum, year: selectedYear }
        });
        if (res.data.success) setMonthlyData(res.data);
      } else if (activeTab === 'employee_yearly' && isAdmin) {
        const empId = cleanEmp || (employees.length > 0 ? employees[0]._id : null);
        if (!empId) return;
        if (!selectedEmployee) setSelectedEmployee(empId);
        const res = await axios.get(`${API_BASE_URL}/reports/employee-yearly`, {
          params: { employeeId: empId, year: selectedYear }
        });
        if (res.data.success) setYearlyData(res.data);
      } else if (activeTab === 'bonus' && isAdmin) {
        const res = await axios.get(`${API_BASE_URL}/reports/bonus`, {
          params: { month: selectedMonth || undefined, year: selectedYear || undefined, employeeId: cleanEmp, shopId: cleanShop }
        });
        if (res.data.success) setBonusData(res.data);
      } else if (activeTab === 'shop_labour') {
        const res = await axios.get(`${API_BASE_URL}/reports/shop-labour`, {
          params: { startDate: startDate || undefined, endDate: endDate || undefined, shopId: cleanShop, employeeId: cleanEmp }
        });
        if (res.data.success) setLabourData(res.data);
      } else if (activeTab === 'payments' && isAdmin) {
        const [payRes, sumRes] = await Promise.all([
          axios.get(`${API_BASE_URL}/reports/payments`, {
            params: { startDate: startDate || undefined, endDate: endDate || undefined, shopId: cleanShop, employeeId: cleanEmp, paymentMethod: paymentMethod || undefined }
          }),
          axios.get(`${API_BASE_URL}/reports/payments/summary`, {
            params: { startDate: startDate || undefined, endDate: endDate || undefined }
          })
        ]);
        if (payRes.data.success) setPaymentsData(payRes.data);
        if (sumRes.data.success) setCashBankSummary(sumRes.data.summary);
      } else if (activeTab === 'ledger' && isAdmin) {
        const empId = selectedEmployee || (employees.length > 0 ? employees[0]._id : null);
        if (!empId) return;
        if (!selectedEmployee) setSelectedEmployee(empId);
        const res = await axios.get(`${API_BASE_URL}/reports/ledger/${empId}`, {
          params: { startDate: startDate || undefined, endDate: endDate || undefined }
        });
        if (res.data.success) setLedgerData(res.data);
      } else if (activeTab === 'database_backup' && isAdmin) {
        const monthNum = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(selectedMonth) + 1;
        const res = await axios.get(`${API_BASE_URL}/reports/system-backup/summary`, {
          params: { month: monthNum, year: selectedYear }
        });
        if (res.data.success) setBackupData(res.data);
      }
    } catch (err) {
      console.error('Failed to load report:', err);
      setErrorMsg(!err.response
        ? `Cannot reach the API at ${API_BASE_URL}. Make sure the backend is running.`
        : err.response.data?.message || 'Failed to load report data.');
    } finally {
      setLoading(false);
    }
  };

  const copyWhatsApp = () => {
    if (dailyData?.whatsAppText) {
      navigator.clipboard.writeText(dailyData.whatsAppText);
      alert('WhatsApp daily attendance summary copied to clipboard!');
    }
  };

  const [downloading, setDownloading] = useState('');

  const handleDownload = async (path, params, filename) => {
    const key = path + filename;
    setDownloading(key);
    setErrorMsg('');
    const actor = user?.name || 'Fahad Rasheed';
    try {
      await runAnnouncedOperation({
        id: 'rep-' + Date.now(),
        label: 'Exporting ' + (filename || 'Report'),
        actor,
        startMessage: actor + ' is generating the report. Please wait a moment.',
        successMessage: actor + ' has successfully downloaded the report.',
        errorMessage: 'The report export could not be completed.',
        action: async () => {
          await downloadReportFile(path, params, filename);
        }
      });
    } catch (error) {
      setErrorMsg(error.message || 'Unable to download the report.');
    } finally {
      setDownloading('');
    }
  };

  const downloadMonthlyReport = async (format) => {
    if (!selectedEmployee) {
      setErrorMsg('Select an employee before downloading a monthly report.');
      return;
    }
    const month = monthOptions.indexOf(selectedMonth) + 1;
    setDownloadingMonthlyReport(format);
    setErrorMsg('');
    try {
      await downloadReportFile(
        `/reports/employee-monthly/${format}`,
        {
          employeeId: selectedEmployee,
          month,
          year: selectedYear,
          attendanceTypes: monthlyAttendanceTypes.join(',')
        },
        `Employee_Monthly_${selectedYear}-${String(month).padStart(2, '0')}.${format === 'excel' ? 'xlsx' : 'pdf'}`
      );
    } catch (error) {
      setErrorMsg(error.message || `Unable to download the monthly ${format.toUpperCase()} report.`);
    } finally {
      setDownloadingMonthlyReport('');
    }
  };

  const handleDownloadBackup = async (format = 'pdf', customMonth = null, customScope = null) => {
    const key = `backup_${format}_${customMonth || 'selected'}_${customScope || 'scope'}`;
    setDownloadingBackup(key);
    setErrorMsg('');
    try {
      let monthParam;
      if (customMonth === 'last') {
        monthParam = 'last';
      } else if (customMonth) {
        monthParam = customMonth;
      } else {
        monthParam = monthOptions.indexOf(selectedMonth) + 1;
      }
      const scope = customScope || (customMonth === 'all' ? 'all' : 'month');
      const filename = `Pixx_System_Database_Backup_${scope === 'all' ? 'Full' : (customMonth === 'last' ? 'Last_Month' : `${selectedMonth}_${selectedYear}`)}.${format === 'excel' ? 'xlsx' : 'pdf'}`;
      await downloadReportFile(`/reports/system-backup/${format}`, {
        month: monthParam,
        year: selectedYear,
        scope
      }, filename);
    } catch (error) {
      setErrorMsg(error.message || `Unable to download system database backup ${format.toUpperCase()}.`);
    } finally {
      setDownloadingBackup('');
    }
  };

  const monthOptions = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const yearOptions = [2025, 2026, 2027];
  const filteredMonthlyRecords = filterMonthlyAttendanceRecords(monthlyData?.dailyRecords, monthlyAttendanceTypes);
  const filteredMonthlySummary = summarizeMonthlyAttendanceRecords(filteredMonthlyRecords);
  const weeklySalaryDays = getWeeklySalaryDays(weeklySalaryData?.weekStartDateString, selectedDate);

  const handleTabChange = (newTab) => {
    setActiveTab(newTab);
    if (!['employee_monthly', 'employee_yearly', 'ledger'].includes(newTab)) {
      setSelectedEmployee('');
    } else if (!selectedEmployee && employees.length > 0) {
      setSelectedEmployee(employees[0]._id);
    }
  };

  return (
    <div className="page-container">
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '20px', flexWrap: 'wrap', gap: '12px' }}>
        <div>
          <h1 style={{ fontSize: '24px', fontWeight: 700, margin: 0, color: '#0f172a' }}>
            Reporting & Analytics Centre
          </h1>
          <p style={{ color: '#64748b', fontSize: '13px', margin: '4px 0 0 0' }}>
            Comprehensive Payroll, Attendance, Labour Hours, Commission & Ledger Reports
          </p>
        </div>
        <button className="btn btn-outline btn-sm" onClick={fetchActiveReport} disabled={loading}>
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh Data
        </button>
      </div>

      {/* Main Category Tabs */}
      <div style={{ display: 'flex', gap: '8px', borderBottom: '2px solid #e2e8f0', marginBottom: '20px', overflowX: 'auto', paddingBottom: '6px' }}>
        <button
          className={`btn ${activeTab === 'daily_attendance' ? 'btn-primary' : 'btn-outline'} btn-sm`}
          onClick={() => handleTabChange('daily_attendance')}
        >
          <Clock size={14} /> Daily Attendance
        </button>
        <button
          className={`btn ${activeTab === 'weekly_attendance' ? 'btn-primary' : 'btn-outline'} btn-sm`}
          onClick={() => handleTabChange('weekly_attendance')}
        >
          <Calendar size={14} /> Weekly Attendance
        </button>
        <button
          className={`btn ${activeTab === 'timing_sheet' ? 'btn-primary' : 'btn-outline'} btn-sm`}
          onClick={() => handleTabChange('timing_sheet')}
          style={activeTab === 'timing_sheet' ? { background: '#ca8a04', borderColor: '#ca8a04', color: '#ffffff' } : { borderColor: '#ca8a04', color: '#854d0e', fontWeight: 600 }}
          title="Timing UK Sales Staff (Weekly Worker Arrival Times & Deductions)"
        >
          <Clock size={14} color={activeTab === 'timing_sheet' ? '#ffffff' : '#ca8a04'} /> Timing UK Sales Staff
        </button>
        {isAdmin && (
          <button
            className={`btn ${activeTab === 'weekly_salary' ? 'btn-primary' : 'btn-outline'} btn-sm`}
            onClick={() => handleTabChange('weekly_salary')}
          >
            <Banknote size={14} /> Weekly Salary
          </button>
        )}
        {isAdmin && (
          <button
            className={`btn ${activeTab === 'employee_monthly' ? 'btn-primary' : 'btn-outline'} btn-sm`}
            onClick={() => handleTabChange('employee_monthly')}
          >
            <Users size={14} /> Employee Monthly
          </button>
        )}
        {isAdmin && (
          <button
            className={`btn ${activeTab === 'employee_yearly' ? 'btn-primary' : 'btn-outline'} btn-sm`}
            onClick={() => handleTabChange('employee_yearly')}
          >
            <Layers size={14} /> Employee Yearly
          </button>
        )}
        {isAdmin && (
          <button
            className={`btn ${activeTab === 'bonus' ? 'btn-primary' : 'btn-outline'} btn-sm`}
            onClick={() => handleTabChange('bonus')}
          >
            <Award size={14} /> Monthly Bonus
          </button>
        )}
        <button
          className={`btn ${activeTab === 'shop_labour' ? 'btn-primary' : 'btn-outline'} btn-sm`}
          onClick={() => handleTabChange('shop_labour')}
        >
          <Building size={14} /> Shop Labour Hours
        </button>
        {isAdmin && (
          <button
            className={`btn ${activeTab === 'payments' ? 'btn-primary' : 'btn-outline'} btn-sm`}
            onClick={() => handleTabChange('payments')}
          >
            <CreditCard size={14} /> Salary Payments
          </button>
        )}
        {isAdmin && (
          <button
            className={`btn ${activeTab === 'ledger' ? 'btn-primary' : 'btn-outline'} btn-sm`}
            onClick={() => handleTabChange('ledger')}
          >
            <FileText size={14} /> Salary Ledger
          </button>
        )}
        {isAdmin && (
          <button
            className={`btn ${activeTab === 'database_backup' ? 'btn-primary' : 'btn-outline'} btn-sm`}
            onClick={() => handleTabChange('database_backup')}
            style={activeTab === 'database_backup' ? { background: '#0f172a', borderColor: '#0f172a' } : { borderColor: '#0f172a', color: '#0f172a' }}
          >
            <Database size={14} /> Database Backup (PDF)
          </button>
        )}
      </div>

      {/* Common Filter Controls Bar */}
      <div className="card" style={{ marginBottom: '24px', padding: '14px 18px', background: '#f8fafc' }}>
        <div style={{ display: 'flex', gap: '14px', alignItems: 'center', flexWrap: 'wrap' }}>
          {/* Date Picker (for Daily / Weekly) */}
          {(activeTab === 'daily_attendance' || activeTab === 'weekly_attendance' || activeTab === 'weekly_salary' || activeTab === 'timing_sheet') && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <label style={{ fontSize: '13px', fontWeight: 600, color: '#475569' }}>Date:</label>
              <input
                type="date"
                className="form-input"
                style={{ width: '145px', padding: '6px 8px' }}
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value)}
              />
            </div>
          )}

          {/* Date Range Picker (for Labour, Payments, Ledger) */}
          {(activeTab === 'shop_labour' || activeTab === 'payments' || activeTab === 'ledger') && (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <label style={{ fontSize: '13px', fontWeight: 600, color: '#475569' }}>From:</label>
                <input
                  type="date"
                  className="form-input"
                  style={{ width: '145px', padding: '6px 8px' }}
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <label style={{ fontSize: '13px', fontWeight: 600, color: '#475569' }}>To:</label>
                <input
                  type="date"
                  className="form-input"
                  style={{ width: '145px', padding: '6px 8px' }}
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                />
              </div>
            </>
          )}

          {/* Month / Year Pickers (Monthly, Yearly, Bonus, Database Backup) */}
          {(activeTab === 'employee_monthly' || activeTab === 'bonus' || activeTab === 'database_backup') && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <label style={{ fontSize: '13px', fontWeight: 600, color: '#475569' }}>Month:</label>
              <select
                className="form-select"
                style={{ width: '90px', padding: '6px 8px' }}
                value={selectedMonth}
                onChange={(e) => setSelectedMonth(e.target.value)}
              >
                {monthOptions.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            </div>
          )}

          {(activeTab === 'employee_monthly' || activeTab === 'employee_yearly' || activeTab === 'bonus' || activeTab === 'database_backup') && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <label style={{ fontSize: '13px', fontWeight: 600, color: '#475569' }}>Year:</label>
              <select
                className="form-select"
                style={{ width: '95px', padding: '6px 8px' }}
                value={selectedYear}
                onChange={(e) => setSelectedYear(Number(e.target.value))}
              >
                {yearOptions.map(y => <option key={y} value={y}>{y}</option>)}
              </select>
            </div>
          )}

          {/* Shop Selector */}
          {activeTab !== 'ledger' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <label style={{ fontSize: '13px', fontWeight: 600, color: '#475569' }}>Shop:</label>
              <select
                className="form-select"
                style={{ width: '150px', padding: '6px 8px' }}
                value={selectedShop}
                onChange={(e) => setSelectedShop(e.target.value)}
              >
                <option value="">All Shops</option>
                {shops.map(s => <option key={s._id} value={s._id}>{s.name}</option>)}
              </select>
            </div>
          )}

          {/* Employee Selector (Mandatory for Monthly, Yearly, Ledger; optional for others) */}
          {(activeTab === 'employee_monthly' || activeTab === 'employee_yearly' || activeTab === 'ledger' || activeTab === 'daily_attendance' || activeTab === 'weekly_attendance' || activeTab === 'weekly_salary' || activeTab === 'payments') && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <label style={{ fontSize: '13px', fontWeight: 600, color: '#475569' }}>
                Employee:
              </label>
              <select
                className="form-select"
                style={{ width: '180px', padding: '6px 8px' }}
                value={selectedEmployee}
                onChange={(e) => setSelectedEmployee(e.target.value)}
              >
                {['employee_monthly', 'employee_yearly', 'ledger'].includes(activeTab) ? null : <option value="">All Employees</option>}
                {employees.map(e => <option key={e._id} value={e._id}>{e.name}</option>)}
              </select>
            </div>
          )}

          {activeTab === 'employee_monthly' && (
            <fieldset style={{ display: 'flex', alignItems: 'center', gap: '12px', border: 0, margin: 0, padding: 0 }}>
              <legend style={{ fontSize: '13px', fontWeight: 600, color: '#475569', float: 'left', marginRight: '4px' }}>Attendance:</legend>
              {[
                { value: 'present', label: 'Present' },
                { value: 'absent', label: 'Absent' }
              ].map(option => (
                <label key={option.value} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '13px', color: '#334155' }}>
                  <input
                    type="checkbox"
                    checked={monthlyAttendanceTypes.includes(option.value)}
                    onChange={() => setMonthlyAttendanceTypes(current =>
                      current.includes(option.value)
                        ? current.filter(type => type !== option.value)
                        : [...current, option.value]
                    )}
                  />
                  {option.label}
                </label>
              ))}
            </fieldset>
          )}

          {/* Payment Method Selector */}
          {activeTab === 'payments' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <label style={{ fontSize: '13px', fontWeight: 600, color: '#475569' }}>Method:</label>
              <select
                className="form-select"
                style={{ width: '110px', padding: '6px 8px' }}
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value)}
              >
                <option value="">All Methods</option>
                <option value="Cash">Cash</option>
                <option value="Bank">Bank</option>
              </select>
            </div>
          )}
        </div>
      </div>

      {errorMsg && (
        <div style={{ padding: '12px 16px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '8px', color: '#991b1b', marginBottom: '20px', fontSize: '13px' }}>
          {errorMsg}
        </div>
      )}

      {/* ======================================================== */}
      {/* 1. TAB: DAILY ATTENDANCE                                 */}
      {/* ======================================================== */}
      {activeTab === 'daily_attendance' && dailyData && (
        <div>
          {/* Summary KPIs */}
          <div className="stat-grid" style={{ marginBottom: '20px' }}>
            <div className="stat-card">
              <div className="stat-lbl">Staff Recorded</div>
              <div className="stat-val">{dailyData.summary?.totalEmployees || 0}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Scheduled: {dailyData.summary?.totalScheduledHours || 0}h</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #10b981' }}>
              <div className="stat-lbl">Present / On Time</div>
              <div className="stat-val" style={{ color: '#059669' }}>{dailyData.summary?.present || 0}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Late: {dailyData.summary?.late || 0}</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #ef4444' }}>
              <div className="stat-lbl">Half / Absent</div>
              <div className="stat-val" style={{ color: '#dc2626' }}>{(dailyData.summary?.half || 0) + (dailyData.summary?.absent || 0)}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Absent: {dailyData.summary?.absent || 0}</div>
            </div>
            {isAdmin && <div className="stat-card" style={{ borderLeft: '4px solid #2563eb' }}>
              <div className="stat-lbl">Net Attendance Pay</div>
              <div className="stat-val" style={{ color: '#2563eb' }}>£{(dailyData.summary?.totalAttendancePay || 0).toFixed(2)}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Late Ded: £{(dailyData.summary?.totalLateDeductions || 0).toFixed(2)}</div>
            </div>}
          </div>

          {/* Export Actions Bar */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginBottom: '16px' }}>
            <button className="btn btn-outline btn-sm" onClick={copyWhatsApp}>
              <MessageSquare size={14} color="#16a34a" /> Copy WhatsApp Summary
            </button>
            <button
              className="btn btn-outline btn-sm"
              onClick={() => handleDownload('/reports/daily-attendance/pdf', { date: selectedDate, shopId: selectedShop || undefined, employeeId: selectedEmployee || undefined }, `Daily_Attendance_${selectedDate}.pdf`)}
              title="Download executive PDF report for mobile viewing"
            >
              <FileText size={14} color="#dc2626" /> Export PDF
            </button>
            <button
              className="btn btn-outline btn-sm"
              onClick={() => handleDownload('/reports/daily-attendance/excel', { date: selectedDate, shopId: selectedShop || undefined, employeeId: selectedEmployee || undefined }, `Daily_Attendance_${selectedDate}.xlsx`)}
            >
              <Download size={14} /> Export Excel
            </button>
          </div>

          {/* Records Table */}
          <div className="card">
            <div className="table-responsive">
              <table className="custom-table">
                <thead>
                  <tr>
                    <th>Shop</th>
                    <th>Employee Name</th>
                    <th>Shift</th>
                    <th>Actual Shift</th>
                    <th>Worked (h)</th>
                    <th>Late (m)</th>
                    {isAdmin && <th>Wage (£)</th>}
                    {isAdmin && <th>Late Ded (£)</th>}
                    {isAdmin && <th>Net Pay (£)</th>}
                    <th>Status</th>
                    <th>Approval</th>
                  </tr>
                </thead>
                <tbody>
                  {dailyData.records?.slice().sort((a, b) => {
                    const aAbsent = a.status === 'Absent';
                    const bAbsent = b.status === 'Absent';
                    if (aAbsent && !bAbsent) return 1;
                    if (!aAbsent && bAbsent) return -1;
                    if (!aAbsent && !bAbsent) {
                      const sDiff = (a.shopName || '').localeCompare(b.shopName || '');
                      if (sDiff !== 0) return sDiff;
                    }
                    return (a.employeeName || '').localeCompare(b.employeeName || '');
                  }).map(r => {
                    const isAbsent = r.status === 'Absent';
                    const shopStyle = getShopBadgeStyle(r.shopName);
                    return (
                    <tr key={r._id} style={{ backgroundColor: isAbsent ? '#fffafb' : undefined }}>
                      <td>
                        {isAbsent ? (
                          <span style={{
                            display: 'inline-block',
                            padding: '3px 10px',
                            borderRadius: '12px',
                            fontSize: '11.5px',
                            fontWeight: 700,
                            backgroundColor: '#fef2f2',
                            color: '#b91c1c',
                            border: '1px solid #fecaca'
                          }}>
                            Absent / Off
                          </span>
                        ) : (
                          <span style={{
                            display: 'inline-block',
                            padding: '3px 10px',
                            borderRadius: '12px',
                            fontSize: '11.5px',
                            fontWeight: 700,
                            backgroundColor: shopStyle.bg,
                            color: shopStyle.color,
                            border: `1px solid ${shopStyle.border}`
                          }}>
                            {r.shopName || '—'}
                          </span>
                        )}
                      </td>
                      <td style={{ fontWeight: 500 }}>{r.employeeName}</td>
                      <td>{r.status === 'Absent' ? '—' : `${formatTime12Hour(r.shiftStart)} - ${formatTime12Hour(r.shiftEnd)}`}</td>
                      <td>{r.status === 'Absent' ? 'Absent / Off' : `${formatTime12Hour(r.timeReached)} - ${formatTime12Hour(r.workerEndTime)}`}</td>
                      <td>{r.status === 'Absent' ? '—' : `${r.actualHours}h`}</td>
                      <td>{r.status === 'Absent' ? '—' : r.lateMinutes > 0 ? `${r.lateMinutes}m` : '-'}</td>
                      {isAdmin && <td>£{(r.dailyWage || 0).toFixed(2)}</td>}
                      {isAdmin && <td style={{ color: r.lateDeduction > 0 ? '#dc2626' : 'inherit' }}>
                        {r.lateDeduction > 0 ? `£${r.lateDeduction.toFixed(2)}` : '£0.00'}
                      </td>}
                      {isAdmin && <td style={{ fontWeight: 700, color: '#2563eb' }}>£{(r.attendancePay || 0).toFixed(2)}</td>}
                      <td>
                        <span className={`badge ${r.status === 'Present' ? 'badge-success' : r.status === 'Late' ? 'badge-warning' : 'badge-danger'}`}>
                          {r.status}
                        </span>
                      </td>
                      <td>
                        <span className="badge badge-info">{r.approvalStatus}</span>
                      </td>
                    </tr>
                    );
                  })}
                  {(!dailyData.records || dailyData.records.length === 0) && (
                    <tr>
                      <td colSpan={isAdmin ? 11 : 8} style={{ textAlign: 'center', padding: '30px', color: '#94a3b8' }}>
                        No attendance records found for the selected date and filters.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* 2. TAB: WEEKLY ATTENDANCE                                */}
      {/* ======================================================== */}
      {activeTab === 'weekly_attendance' && weeklyAttendanceData && (
        <div>
          <div className="stat-grid" style={{ marginBottom: '20px' }}>
            <div className="stat-card">
              <div className="stat-lbl">Staff Recorded</div>
              <div className="stat-val">{weeklyAttendanceData.summary?.totalEmployees || 0}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Week: {weeklyAttendanceData.weekLabel}</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #10b981' }}>
              <div className="stat-lbl">Total Working Days</div>
              <div className="stat-val" style={{ color: '#059669' }}>{weeklyAttendanceData.summary?.totalWorkingDays || 0}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Present: {weeklyAttendanceData.summary?.totalPresent || 0}</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #f59e0b' }}>
              <div className="stat-lbl">Total Hours Worked</div>
              <div className="stat-val" style={{ color: '#d97706' }}>{Number(weeklyAttendanceData.summary?.totalWorkedHours || 0).toFixed(1)}h</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Scheduled: {Number(weeklyAttendanceData.summary?.totalScheduledHours || 0).toFixed(1)}h</div>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginBottom: '16px' }}>
            <button
              className="btn btn-outline btn-sm"
              onClick={() => handleDownload('/reports/weekly-attendance/pdf', { weekLabel: selectedWeek || undefined, date: selectedDate || undefined, shopId: selectedShop || undefined, employeeId: selectedEmployee || undefined }, `Weekly_Attendance_${selectedDate}.pdf`)}
              title="Export Weekly Attendance PDF"
            >
              <FileText size={14} color="#dc2626" /> Export PDF
            </button>
            <button
              className="btn btn-outline btn-sm"
              onClick={() => handleDownload('/reports/weekly-attendance/excel', { weekLabel: selectedWeek || undefined, date: selectedDate || undefined, shopId: selectedShop || undefined, employeeId: selectedEmployee || undefined }, `Weekly_Attendance_${selectedDate}.xlsx`)}
            >
              <Download size={14} /> Export Excel
            </button>
          </div>

          <div className="card">
            <div className="table-responsive">
              <table className="custom-table">
                <thead>
                  <tr>
                    <th>Employee Name</th>
                    <th>Shop(s) Worked</th>
                    <th>Sun</th>
                    <th>Mon</th>
                    <th>Tue</th>
                    <th>Wed</th>
                    <th>Thu</th>
                    <th>Fri</th>
                    <th>Sat</th>
                    <th>Work Days</th>
                    <th>Hours Worked</th>
                  </tr>
                </thead>
                <tbody>
                  {weeklyAttendanceData.records?.map((r, idx) => (
                    <tr key={idx}>
                      <td style={{ fontWeight: 500 }}>
                        <div>{r.employeeName}</div>
                        {r.employeeId && <div style={{ fontSize: '11px', color: '#64748b' }}>{r.employeeId}</div>}
                      </td>
                      <td>
                        <span style={{ fontWeight: 600, color: '#0f766e', fontSize: '12px' }}>
                          {r.shopName || (r.shopsList && r.shopsList.length ? r.shopsList.join(' / ') : '—')}
                        </span>
                      </td>
                      {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => {
                        const val = r.dailySchedule?.[day] || 'Off';
                        const isOff = val === 'Off';
                        const badgeStyle = getShopBadgeStyle(isOff ? null : val);
                        return (
                          <td key={day}>
                            <span style={{
                              display: 'inline-block',
                              padding: '2px 8px',
                              borderRadius: '10px',
                              fontSize: '11px',
                              fontWeight: 600,
                              backgroundColor: isOff ? '#f8fafc' : badgeStyle.bg,
                              color: isOff ? '#94a3b8' : badgeStyle.color,
                              border: `1px solid ${isOff ? '#e2e8f0' : badgeStyle.border}`
                            }}>
                              {val}
                            </span>
                          </td>
                        );
                      })}
                      <td style={{ fontWeight: 600, color: '#059669' }}>{r.workingDays}d</td>
                      <td style={{ fontWeight: 600, color: '#2563eb' }}>{r.actualHours}h</td>
                    </tr>
                  ))}
                  {(!weeklyAttendanceData.records || weeklyAttendanceData.records.length === 0) && (
                    <tr>
                      <td colSpan={11} style={{ textAlign: 'center', padding: '30px', color: '#94a3b8' }}>
                        No weekly attendance records found for this period.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {weeklyAttendanceData.summary?.shopSummaries?.length > 0 && (
            <div className="card" style={{ marginTop: '20px' }}>
              <div style={{ padding: '16px 20px', borderBottom: '1px solid #e2e8f0', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                  Shop-Wise Attendance & Labor Hours Breakdown
                </h4>
                <span style={{ fontSize: '12px', color: '#64748b' }}>
                  {weeklyAttendanceData.summary.shopSummaries.length} Locations Active
                </span>
              </div>
              <div className="table-responsive">
                <table className="custom-table">
                  <thead>
                    <tr>
                      <th>Shop / Location</th>
                      <th style={{ textAlign: 'center' }}>Staff on Duty</th>
                      <th style={{ textAlign: 'center' }}>Total Days Worked</th>
                      <th style={{ textAlign: 'center' }}>Total Hours Worked</th>
                      <th style={{ textAlign: 'center' }}>Avg Hours / Shift</th>
                      <th style={{ textAlign: 'right' }}>Share of Labor</th>
                    </tr>
                  </thead>
                  <tbody>
                    {weeklyAttendanceData.summary.shopSummaries.map((s, idx) => {
                      const totalHrs = weeklyAttendanceData.summary?.totalWorkedHours || 1;
                      const share = ((s.totalHours / totalHrs) * 100).toFixed(1);
                      const avgShift = s.totalDays > 0 ? (s.totalHours / s.totalDays).toFixed(1) : '0.0';
                      return (
                        <tr key={idx}>
                          <td style={{ fontWeight: 600, color: '#0f172a' }}>• {s.shopName}</td>
                          <td style={{ textAlign: 'center' }}>{s.staffCount} Staff</td>
                          <td style={{ textAlign: 'center', fontWeight: 600, color: '#059669' }}>{s.totalDays} Days</td>
                          <td style={{ textAlign: 'center', fontWeight: 600, color: '#2563eb' }}>{s.totalHours} hrs</td>
                          <td style={{ textAlign: 'center', color: '#64748b' }}>{avgShift} hrs/day</td>
                          <td style={{ textAlign: 'right', fontWeight: 600 }}>{share}%</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ======================================================== */}
      {/* ======================================================== */}
      {/* 2.5 TAB: TIMING UK SALES STAFF (ARRIVAL TIMES)          */}
      {/* ======================================================== */}
      {activeTab === 'timing_sheet' && (() => {
        const weekLabelStr = typeof timingSheetData?.week === 'string'
          ? timingSheetData.week
          : (timingSheetData?.week?.weekLabel || timingSheetData?.weekLabel || selectedWeek || 'Current Week');
        const shopsList = timingSheetData?.shops || timingSheetData?.shopsData || [];
        const daysList = timingSheetData?.days || (timingSheetData?.dates || []).map(d => ({ dateStr: d.formattedDate, dayName: d.dayName }));
        return (
          <div>
            {/* Action Header & Stats */}
            <div className="card" style={{ marginBottom: '20px', padding: '16px 20px', background: '#ffffff', border: '1px solid #e2e8f0' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '14px' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ fontSize: '20px' }}>⏱️</span>
                    <h2 style={{ fontSize: '18px', fontWeight: 700, margin: 0, color: '#0f172a' }}>Timing UK Sales Staff</h2>
                    <span style={{ fontSize: '11px', background: '#fef08a', color: '#854d0e', padding: '3px 8px', borderRadius: '12px', fontWeight: 600 }}>
                      Arrival Times & Deductions
                    </span>
                  </div>
                  <div style={{ fontSize: '13px', color: '#64748b', marginTop: '4px' }}>
                    Week: <strong>{weekLabelStr}</strong> &bull; Shows official clock-in records verified by Sarfraz
                  </div>
                </div>

                <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <button
                    className="btn btn-outline btn-sm"
                    style={{ display: 'flex', alignItems: 'center', gap: '6px', borderColor: '#16a34a', color: '#16a34a', fontWeight: 600 }}
                    onClick={() => handleDownload(
                      '/reports/timing-sheet/excel',
                      { weekLabel: weekLabelStr, date: selectedDate },
                      `Timing_UK_Sales_Staff_${weekLabelStr.replace(/\s+/g, '_')}.xlsx`
                    )}
                    disabled={downloading.includes('timing-sheet/excel')}
                  >
                    <Download size={14} />
                    {downloading.includes('timing-sheet/excel') ? 'Generating Excel...' : 'Export Excel (.xlsx)'}
                  </button>
                  <button
                    className="btn btn-primary btn-sm"
                    style={{ display: 'flex', alignItems: 'center', gap: '6px', background: '#dc2626', borderColor: '#dc2626', fontWeight: 600 }}
                    onClick={() => handleDownload(
                      '/reports/timing-sheet/pdf',
                      { weekLabel: weekLabelStr, date: selectedDate },
                      `Timing_UK_Sales_Staff_${weekLabelStr.replace(/\s+/g, '_')}.pdf`
                    )}
                    disabled={downloading.includes('timing-sheet/pdf')}
                  >
                    <FileText size={14} />
                    {downloading.includes('timing-sheet/pdf') ? 'Generating PDF...' : 'Export PDF'}
                  </button>
                </div>
              </div>

              {/* Quick Metrics Bar */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '12px', marginTop: '16px', paddingTop: '14px', borderTop: '1px solid #f1f5f9' }}>
                <div style={{ background: '#f8fafc', padding: '10px 14px', borderRadius: '8px' }}>
                  <div style={{ fontSize: '11px', color: '#64748b', textTransform: 'uppercase', fontWeight: 600 }}>Total Shops</div>
                  <div style={{ fontSize: '18px', fontWeight: 700, color: '#0f172a' }}>{shopsList.length}</div>
                </div>
                <div style={{ background: '#f8fafc', padding: '10px 14px', borderRadius: '8px' }}>
                  <div style={{ fontSize: '11px', color: '#64748b', textTransform: 'uppercase', fontWeight: 600 }}>Active Workers</div>
                  <div style={{ fontSize: '18px', fontWeight: 700, color: '#2563eb' }}>
                    {shopsList.reduce((acc, s) => acc + (s.workers?.length || 0), 0)}
                  </div>
                </div>
                <div style={{ background: '#fef3c7', padding: '10px 14px', borderRadius: '8px' }}>
                  <div style={{ fontSize: '11px', color: '#92400e', textTransform: 'uppercase', fontWeight: 600 }}>Verified By</div>
                  <div style={{ fontSize: '14px', fontWeight: 700, color: '#b45309' }}>Sarfraz &amp; Operators</div>
                </div>
              </div>
            </div>

            {/* Table Container Matching User Sheet */}
            <div className="card" style={{ padding: 0, overflow: 'hidden', border: '1px solid #cbd5e1' }}>
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px', fontFamily: 'inherit' }}>
                  <thead>
                    {/* Title Bar */}
                    <tr style={{ background: '#ffffff' }}>
                      <th colSpan={8} style={{ padding: '10px', textAlign: 'center', borderBottom: '1px solid #cbd5e1' }}>
                        <div style={{ fontSize: '16px', fontWeight: 700, color: '#1e1b4b' }}>Timing UK Sales Staff</div>
                        <div style={{ fontSize: '13px', fontWeight: 600, color: '#334155', textDecoration: 'underline', marginTop: '2px' }}>
                          {weekLabelStr}
                        </div>
                      </th>
                    </tr>
                    {/* Dates Header Row */}
                    <tr style={{ background: '#f8fafc', borderBottom: '1px solid #cbd5e1' }}>
                      <th style={{ padding: '8px 12px', textAlign: 'center', fontWeight: 700, borderRight: '1px solid #cbd5e1', width: '160px', color: '#0f172a' }}>
                        Shop
                      </th>
                      {daysList.map((day, dIdx) => (
                        <th key={dIdx} style={{ padding: '6px 8px', textAlign: 'center', fontWeight: 600, borderRight: '1px solid #cbd5e1', fontSize: '11px', color: '#334155' }}>
                          {day.dateStr}
                        </th>
                      ))}
                    </tr>
                    {/* Day Names Header Row */}
                    <tr style={{ background: '#f8fafc', borderBottom: '2px solid #0f172a' }}>
                      <th style={{ padding: '4px', borderRight: '1px solid #cbd5e1' }}></th>
                      {daysList.map((day, dIdx) => (
                        <th key={dIdx} style={{ padding: '4px 8px', textAlign: 'center', fontWeight: 700, borderRight: '1px solid #cbd5e1', fontSize: '12px', color: '#0f172a' }}>
                          {day.dayName}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {shopsList.length === 0 ? (
                      <tr>
                        <td colSpan={8} style={{ padding: '40px', textAlign: 'center', color: '#64748b' }}>
                          No attendance records found for this week. Pick another date or week above.
                        </td>
                      </tr>
                    ) : (
                      shopsList.map((shop, sIdx) => (
                        <React.Fragment key={sIdx}>
                          {/* Shop Yellow Banner Row */}
                          <tr style={{ background: '#ffff00', borderTop: '1px solid #e2e8f0', borderBottom: '1px solid #e2e8f0' }}>
                            <td
                              colSpan={8}
                              style={{
                                padding: '6px 12px',
                                textAlign: 'center',
                                fontWeight: 700,
                                fontSize: '13px',
                                color: '#000000',
                                letterSpacing: '0.3px'
                              }}
                            >
                              {shop.shopName}
                            </td>
                          </tr>

                          {/* Workers */}
                          {(!shop.workers || shop.workers.length === 0) ? (
                            <tr>
                              <td colSpan={8} style={{ padding: '6px 12px', textAlign: 'center', color: '#94a3b8', fontStyle: 'italic', fontSize: '11px' }}>
                                No staff assigned or logged at this shop for this week
                              </td>
                            </tr>
                          ) : (
                            shop.workers.map((worker, wIdx) => (
                              <tr
                                key={wIdx}
                                style={{
                                  background: wIdx % 2 === 0 ? '#ffffff' : '#fafafa',
                                  borderBottom: '1px solid #e2e8f0'
                                }}
                              >
                                {/* Worker Name in Italic */}
                                <td
                                  style={{
                                    padding: '7px 12px',
                                    fontStyle: 'italic',
                                    fontWeight: 600,
                                    color: '#0f172a',
                                    borderRight: '1px solid #cbd5e1',
                                    whiteSpace: 'nowrap'
                                  }}
                                >
                                  {worker.workerName}
                                </td>

                                {/* Daily Cells */}
                                {(worker.days || []).map((cell, cIdx) => {
                                  const isAlert = cell.isAlert;
                                  return (
                                    <td
                                      key={cIdx}
                                      style={{
                                        padding: '6px 8px',
                                        textAlign: 'center',
                                        borderRight: '1px solid #cbd5e1',
                                        fontWeight: isAlert ? 700 : 500,
                                        color: isAlert ? '#dc2626' : (cell.text ? '#0f172a' : '#cbd5e1'),
                                        fontSize: '11px',
                                        background: cell.text === 'OFF' ? '#fef2f2' : (isAlert ? '#fff1f2' : 'transparent'),
                                        lineHeight: 1.3
                                      }}
                                    >
                                      {cell.text || '—'}
                                    </td>
                                  );
                                })}
                              </tr>
                            ))
                          )}
                        </React.Fragment>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ======================================================== */}
{/* 3. TAB: WEEKLY SALARY REPORT                             */}
      {/* ======================================================== */}
      {activeTab === 'weekly_salary' && weeklySalaryData && (
        <div>
          <div className="stat-grid" style={{ marginBottom: '20px' }}>
            <div className="stat-card">
              <div className="stat-lbl">Total Finalized Salary</div>
              <div className="stat-val" style={{ color: '#2563eb' }}>£{(weeklySalaryData.totals?.totalFinalSalary || 0).toFixed(2)}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Staff count: {weeklySalaryData.count || 0}</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #10b981' }}>
              <div className="stat-lbl">Disbursed / Paid</div>
              <div className="stat-val" style={{ color: '#059669' }}>£{(weeklySalaryData.totals?.totalPaid || 0).toFixed(2)}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Attendance: £{(weeklySalaryData.totals?.totalAttendancePay || 0).toFixed(2)}</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #ef4444' }}>
              <div className="stat-lbl">Outstanding Balance</div>
              <div className="stat-val" style={{ color: '#dc2626' }}>£{(weeklySalaryData.totals?.totalOutstanding || 0).toFixed(2)}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Remaining Liability</div>
            </div>
            <div className="stat-card">
              <div className="stat-lbl">Allowances & Bonus</div>
              <div className="stat-val">£{((weeklySalaryData.totals?.totalAllowances || 0) + (weeklySalaryData.totals?.totalBonus || 0)).toFixed(2)}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Bonus: £{(weeklySalaryData.totals?.totalBonus || 0).toFixed(2)}</div>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginBottom: '16px' }}>
            <button
              className="btn btn-outline btn-sm"
              onClick={() => handleDownload('/reports/weekly-salary/pdf', { weekLabel: selectedWeek || undefined, date: selectedDate || undefined, shopId: selectedShop || undefined, employeeId: selectedEmployee || undefined }, `Weekly_Salary_${selectedDate}.pdf`)}
              title="Export Weekly Salary PDF"
            >
              <FileText size={14} color="#dc2626" /> Export PDF
            </button>
            <button
              className="btn btn-outline btn-sm"
              onClick={() => handleDownload('/reports/weekly-salary/excel', { weekLabel: selectedWeek || undefined, date: selectedDate || undefined, shopId: selectedShop || undefined, employeeId: selectedEmployee || undefined }, `Weekly_Salary_${selectedDate}.xlsx`)}
            >
              <Download size={14} /> Export Excel
            </button>
          </div>

          <div className="card">
            <div className="table-responsive">
              <table className="custom-table">
                <thead>
                  <tr>
                    <th>Employee Name</th>
                    <th>Week</th>
                    {weeklySalaryDays.map(day => <th key={day.dateString}>{day.label}<br />Wages (£)</th>)}
                    <th>Attendance Pay</th>
                    <th>Allowances</th>
                    <th>Bonus</th>
                    <th>Deductions</th>
                    <th>Final Salary</th>
                    <th>Paid</th>
                    <th>Outstanding</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {weeklySalaryData.salaries?.map(s => {
                    const allow = (s.travelAllowance || 0) + (s.otherAllowances || 0);
                    const dailyAttendanceByDate = new Map(
                      (s.dailyAttendance || []).map(day => [day.dateString, day])
                    );
                    return (
                      <tr key={s._id}>
                        <td style={{ fontWeight: 500 }}>{s.employeeName}</td>
                        <td style={{ fontSize: '12px' }}>{s.weekLabel}</td>
                        {weeklySalaryDays.map(day => {
                          const attendance = dailyAttendanceByDate.get(day.dateString);
                          return (
                            <td key={day.dateString} style={{ minWidth: '90px', textAlign: 'center' }}>
                              <div style={{ fontWeight: 600 }}>£{(attendance?.attendancePay || 0).toFixed(2)}</div>
                              <div style={{ color: attendance ? '#64748b' : '#94a3b8', fontSize: '10px' }}>
                                {attendance?.status || 'No record'}
                              </div>
                            </td>
                          );
                        })}
                        <td>£{(s.netAttendancePay || 0).toFixed(2)}</td>
                        <td>£{allow.toFixed(2)}</td>
                        <td>£{(s.bonus || 0).toFixed(2)}</td>
                        <td style={{ color: s.manualDeductions > 0 ? '#dc2626' : 'inherit' }}>£{(s.manualDeductions || 0).toFixed(2)}</td>
                        <td style={{ fontWeight: 700, color: '#2563eb' }}>£{(s.finalSalary || 0).toFixed(2)}</td>
                        <td style={{ fontWeight: 600, color: '#059669' }}>£{(s.totalPaid || 0).toFixed(2)}</td>
                        <td style={{ fontWeight: 600, color: s.balanceRemaining > 0 ? '#dc2626' : '#64748b' }}>
                          £{(s.balanceRemaining || 0).toFixed(2)}
                        </td>
                        <td>
                          <span className={`badge ${s.status === 'PAID' ? 'badge-success' : s.status === 'PARTIALLY_PAID' ? 'badge-warning' : 'badge-info'}`}>
                            {s.status}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                  {(!weeklySalaryData.salaries || weeklySalaryData.salaries.length === 0) && (
                    <tr>
                      <td colSpan={17} style={{ textAlign: 'center', padding: '30px', color: '#94a3b8' }}>
                        No weekly salary records found for this period.
                      </td>
                    </tr>
                  )}
                </tbody>
                {weeklySalaryData.salaries?.length > 0 && (
                  <tfoot>
                    <tr style={{ background: '#f8fafc', fontWeight: 700 }}>
                      <td>Daily totals</td>
                      <td>{weeklySalaryData.weekLabel}</td>
                      {weeklySalaryDays.map(day => {
                        const total = weeklySalaryData.totals?.dailyAttendance?.find(item => item.dateString === day.dateString);
                        return <td key={day.dateString}>£{(total?.attendancePay || 0).toFixed(2)}</td>;
                      })}
                      <td>£{(weeklySalaryData.totals?.totalAttendancePay || 0).toFixed(2)}</td>
                      <td>£{(weeklySalaryData.totals?.totalAllowances || 0).toFixed(2)}</td>
                      <td>£{(weeklySalaryData.totals?.totalBonus || 0).toFixed(2)}</td>
                      <td>£{(weeklySalaryData.totals?.totalDeductions || 0).toFixed(2)}</td>
                      <td>£{(weeklySalaryData.totals?.totalFinalSalary || 0).toFixed(2)}</td>
                      <td>£{(weeklySalaryData.totals?.totalPaid || 0).toFixed(2)}</td>
                      <td>£{(weeklySalaryData.totals?.totalOutstanding || 0).toFixed(2)}</td>
                      <td />
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* 4. TAB: EMPLOYEE MONTHLY REPORT                          */}
      {/* ======================================================== */}
      {activeTab === 'employee_monthly' && monthlyData && (
        <div>
          {/* Monthly KPI Overview */}
          <div style={{ background: '#f8fafc', padding: '16px 20px', borderRadius: '10px', marginBottom: '20px', border: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '14px' }}>
            <div>
              <div style={{ fontSize: '18px', fontWeight: 700, color: '#0f172a' }}>
                {monthlyData.employeeName}
              </div>
              <div style={{ fontSize: '13px', color: '#64748b' }}>
                Location: {monthlyData.shopName} | Period: {monthlyData.monthLabel}
              </div>
            </div>
            <div style={{ display: 'flex', gap: '10px' }}>
              <button
                type="button"
                onClick={() => downloadMonthlyReport('pdf')}
                disabled={Boolean(downloadingMonthlyReport)}
                className="btn btn-outline btn-sm"
              >
                <FileText size={14} color="#dc2626" /> {downloadingMonthlyReport === 'pdf' ? 'Preparing PDF...' : 'Export PDF'}
              </button>
              <button
                type="button"
                onClick={() => downloadMonthlyReport('excel')}
                disabled={Boolean(downloadingMonthlyReport)}
                className="btn btn-outline btn-sm"
              >
                <Download size={14} /> {downloadingMonthlyReport === 'excel' ? 'Preparing Excel...' : 'Export Excel'}
              </button>
            </div>
          </div>

          {/* Monthly Attendance Card */}
          <div className="card" style={{ marginBottom: '20px', padding: '16px' }}>
            <h3 style={{ fontSize: '14px', fontWeight: 600, margin: '0 0 12px 0', color: '#334155' }}>
              Month Attendance Summary ({monthlyData.monthLabel})
            </h3>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: '10px', textAlign: 'center' }}>
              <div style={{ background: '#f1f5f9', padding: '10px', borderRadius: '6px' }}>
                <div style={{ fontSize: '18px', fontWeight: 700 }}>{filteredMonthlySummary.workingDays}</div>
                <div style={{ fontSize: '11px', color: '#64748b' }}>WORK DAYS</div>
              </div>
              <div style={{ background: '#ecfdf5', padding: '10px', borderRadius: '6px' }}>
                <div style={{ fontSize: '18px', fontWeight: 700, color: '#059669' }}>{filteredMonthlySummary.present}</div>
                <div style={{ fontSize: '11px', color: '#065f46' }}>PRESENT</div>
              </div>
              <div style={{ background: '#fffbeb', padding: '10px', borderRadius: '6px' }}>
                <div style={{ fontSize: '18px', fontWeight: 700, color: '#d97706' }}>{filteredMonthlySummary.late}</div>
                <div style={{ fontSize: '11px', color: '#92400e' }}>LATE</div>
              </div>
              <div style={{ background: '#fff7ed', padding: '10px', borderRadius: '6px' }}>
                <div style={{ fontSize: '18px', fontWeight: 700, color: '#c2410c' }}>{filteredMonthlySummary.totalLateMinutes} min</div>
                <div style={{ fontSize: '11px', color: '#9a3412' }}>TOTAL MINUTES LATE</div>
              </div>
              <div style={{ background: '#fef2f2', padding: '10px', borderRadius: '6px' }}>
                <div style={{ fontSize: '18px', fontWeight: 700, color: '#dc2626' }}>{filteredMonthlySummary.absent}</div>
                <div style={{ fontSize: '11px', color: '#991b1b' }}>ABSENT</div>
              </div>
              <div style={{ background: '#eff6ff', padding: '10px', borderRadius: '6px' }}>
                <div style={{ fontSize: '18px', fontWeight: 700, color: '#2563eb' }}>{filteredMonthlySummary.actualHours}h</div>
                <div style={{ fontSize: '11px', color: '#1e40af' }}>WORKED (H)</div>
              </div>
              <div style={{ background: '#fef2f2', padding: '10px', borderRadius: '6px' }}>
                <div style={{ fontSize: '18px', fontWeight: 700, color: '#dc2626' }}>£{filteredMonthlySummary.lateDeduction.toFixed(2)}</div>
                <div style={{ fontSize: '11px', color: '#991b1b' }}>LATE DED</div>
              </div>
              <div style={{ background: '#f0fdf4', padding: '10px', borderRadius: '6px' }}>
                <div style={{ fontSize: '18px', fontWeight: 700, color: '#16a34a' }}>£{filteredMonthlySummary.attendancePay.toFixed(2)}</div>
                <div style={{ fontSize: '11px', color: '#14532d' }}>NET ATT PAY</div>
              </div>
            </div>
          </div>

          {/* Weekly Salary & Payment Breakdown Table */}
          <div className="card">
            <h3 style={{ fontSize: '14px', fontWeight: 600, margin: '0 0 14px 0', color: '#334155' }}>
              Weekly Payroll & Payment Breakdown
            </h3>
            <div className="table-responsive">
              <table className="custom-table">
                <thead>
                  <tr>
                    <th>Week Dates</th>
                    <th>Days</th>
                    <th>Wage (£)</th>
                    <th>Deduction (£)</th>
                    <th>Bonus (£)</th>
                    <th>Total (£)</th>
                    <th>Payment Date</th>
                    <th>Cash (£)</th>
                    <th>Bank (£)</th>
                    <th>Total Paid (£)</th>
                    <th>Balance (£)</th>
                  </tr>
                </thead>
                <tbody>
                  {monthlyData.weeklyBreakdowns?.map((w, idx) => (
                    <tr key={idx}>
                      <td style={{ fontWeight: 600 }}>{w.weekDates}</td>
                      <td>{w.days || '-'}</td>
                      <td>£{(w.wage || 0).toFixed(2)}</td>
                      <td style={{ color: w.ded > 0 ? '#dc2626' : 'inherit' }}>£{(w.ded || 0).toFixed(2)}</td>
                      <td>£{(w.bonus || 0).toFixed(2)}</td>
                      <td style={{ fontWeight: 700, color: '#2563eb' }}>£{(w.total || 0).toFixed(2)}</td>
                      <td>{w.receivedDate || '-'}</td>
                      <td>£{(w.cash || 0).toFixed(2)}</td>
                      <td>£{(w.bank || 0).toFixed(2)}</td>
                      <td style={{ fontWeight: 600, color: '#059669' }}>£{(w.paymentTotal || 0).toFixed(2)}</td>
                      <td style={{ fontWeight: 600, color: w.balance > 0 ? '#dc2626' : '#64748b' }}>
                        £{(w.balance || 0).toFixed(2)}
                      </td>
                    </tr>
                  ))}
                  {/* Grand Totals */}
                  <tr style={{ background: '#f8fafc', fontWeight: 700 }}>
                    <td>Grand Total ({monthlyData.monthLabel})</td>
                    <td>{monthlyData.grandTotal?.days || 0}</td>
                    <td>£{(monthlyData.grandTotal?.wage || 0).toFixed(2)}</td>
                    <td>£{(monthlyData.grandTotal?.ded || 0).toFixed(2)}</td>
                    <td>£{(monthlyData.grandTotal?.bonus || 0).toFixed(2)}</td>
                    <td style={{ color: '#2563eb' }}>£{(monthlyData.grandTotal?.total || 0).toFixed(2)}</td>
                    <td>-</td>
                    <td>£{(monthlyData.grandTotal?.cash || 0).toFixed(2)}</td>
                    <td>£{(monthlyData.grandTotal?.bank || 0).toFixed(2)}</td>
                    <td style={{ color: '#059669' }}>£{(monthlyData.grandTotal?.paid || 0).toFixed(2)}</td>
                    <td style={{ color: monthlyData.balancePayable > 0 ? '#dc2626' : '#64748b' }}>
                      £{(monthlyData.balancePayable || 0).toFixed(2)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            {/* Total Balance Payable Banner */}
            <div style={{ marginTop: '16px', padding: '14px', background: '#ecfdf5', borderRadius: '8px', border: '1px solid #10b981', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '15px', fontWeight: 700, color: '#065f46' }}>TOTAL OUTSTANDING BALANCE PAYABLE:</span>
              <span style={{ fontSize: '20px', fontWeight: 800, color: '#059669' }}>£{(monthlyData.balancePayable || 0).toFixed(2)}</span>
            </div>
          </div>

          {/* Daily Workplace & Shop Location Log Table */}
          {monthlyData.dailyRecords && (
            <div className="card" style={{ marginTop: '20px', padding: '16px' }}>
              <h3 style={{ fontSize: '14px', fontWeight: 600, margin: '0 0 14px 0', color: '#334155', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Calendar size={16} color="#2563eb" /> Daily Workplace & Shop Location Log ({monthlyData.monthLabel})
              </h3>
              <div className="table-responsive">
                <table className="custom-table">
                  <thead>
                    <tr style={{ background: '#1e293b' }}>
                      <th style={{ color: '#ffffff' }}>Date & Day</th>
                      <th style={{ color: '#ffffff' }}>Shop Location Worked</th>
                      <th style={{ color: '#ffffff', textAlign: 'center' }}>Shift Start - End</th>
                      <th style={{ color: '#ffffff', textAlign: 'center' }}>Time In / Time Out</th>
                      <th style={{ color: '#ffffff', textAlign: 'center' }}>Hours</th>
                      <th style={{ color: '#ffffff', textAlign: 'center' }}>Minutes Late</th>
                      <th style={{ color: '#ffffff', textAlign: 'center' }}>Status</th>
                      <th style={{ color: '#ffffff', textAlign: 'right' }}>Daily Net Pay</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredMonthlyRecords.map((r, idx) => {
                      const isLate = r.status === 'Late' || (r.lateMinutes && r.lateMinutes > 0);
                      const statusColor = r.status === 'Present' ? '#059669' : (r.status === 'Late' ? '#d97706' : (r.status === 'Half' ? '#0284c7' : '#dc2626'));
                      const badgeStyle = getShopBadgeStyle(r.shopName);
                      const formattedTimeIn = r.timeReached ? formatTime12Hour(r.timeReached) : '--';
                      const formattedTimeOut = r.workerEndTime ? formatTime12Hour(r.workerEndTime) : '--';

                      return (
                        <tr key={idx} style={{ background: idx % 2 === 0 ? '#ffffff' : '#f8fafc' }}>
                          <td style={{ fontWeight: 600 }}>{r.formattedDate || r.dateString} ({r.dayOfWeek || ''})</td>
                          <td>
                            <span
                              style={{
                                display: 'inline-block',
                                padding: '4px 10px',
                                borderRadius: '12px',
                                fontSize: '12px',
                                fontWeight: 700,
                                background: badgeStyle.bg,
                                color: badgeStyle.color,
                                border: `1px solid ${badgeStyle.border}`
                              }}
                            >
                              {r.shopName || 'Shop'}
                            </span>
                          </td>
                          <td style={{ textAlign: 'center', fontSize: '12px' }}>
                            {r.shiftStart || '09:00'} - {r.shiftEnd || '19:00'}
                          </td>
                          <td style={{ textAlign: 'center', color: isLate ? '#d97706' : '#059669', fontWeight: 600, fontSize: '12px' }}>
                            {formattedTimeIn} / {formattedTimeOut}
                          </td>
                          <td style={{ textAlign: 'center', fontWeight: 600 }}>
                            {r.status !== 'Absent' ? `${Number(r.actualHours || 0).toFixed(1)}h` : '0.0h'}
                          </td>
                          <td style={{ textAlign: 'center', fontWeight: 600, color: Number(r.lateMinutes) > 0 ? '#c2410c' : '#64748b' }}>
                            {Number(r.lateMinutes) || 0}
                          </td>
                          <td style={{ textAlign: 'center' }}>
                            <span style={{ color: statusColor, fontWeight: 700, fontSize: '12px' }}>
                              {r.status || 'Present'} {isLate ? `(${r.lateMinutes}m late)` : ''}
                            </span>
                          </td>
                          <td style={{ textAlign: 'right', fontWeight: 700, color: '#059669' }}>
                            £{Number(r.attendancePay || 0).toFixed(2)}
                          </td>
                        </tr>
                      );
                    })}
                    {filteredMonthlyRecords.length === 0 && (
                      <tr>
                        <td colSpan="8" style={{ textAlign: 'center', padding: '20px', color: '#64748b' }}>
                          No attendance records match the selected statuses for this month.
                        </td>
                      </tr>
                    )}
                  </tbody>
                  {filteredMonthlyRecords.length > 0 && (
                    <tfoot>
                      <tr style={{ background: '#f1f5f9', fontWeight: 700 }}>
                        <td colSpan="5" style={{ textAlign: 'right' }}>Total minutes late this month</td>
                        <td style={{ textAlign: 'center', color: '#c2410c' }}>{filteredMonthlySummary.totalLateMinutes}</td>
                        <td colSpan="2" />
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ======================================================== */}
      {/* 5. TAB: EMPLOYEE YEARLY REPORT                           */}
      {/* ======================================================== */}
      {activeTab === 'employee_yearly' && yearlyData && (
        <div>
          <div style={{ background: '#f8fafc', padding: '16px 20px', borderRadius: '10px', marginBottom: '20px', border: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '14px' }}>
            <div>
              <div style={{ fontSize: '18px', fontWeight: 700, color: '#0f172a' }}>
                {yearlyData.employeeName}
              </div>
              <div style={{ fontSize: '13px', color: '#64748b' }}>
                Location: {yearlyData.shopName} | Annual Payroll Year: {yearlyData.year}
              </div>
            </div>
            <div style={{ display: 'flex', gap: '10px' }}>
              <button
                className="btn btn-outline btn-sm"
                onClick={() => handleDownload('/reports/employee-yearly/pdf', { employeeId: selectedEmployee, year: selectedYear }, `Employee_Yearly_${selectedEmployee}_${selectedYear}.pdf`)}
                title="Export Employee Yearly PDF"
              >
                <FileText size={14} color="#dc2626" /> Export PDF
              </button>
              <button
                className="btn btn-outline btn-sm"
                onClick={() => handleDownload('/reports/employee-yearly/excel', { employeeId: selectedEmployee, year: selectedYear }, `Employee_Yearly_${selectedEmployee}_${selectedYear}.xlsx`)}
              >
                <Download size={14} /> Export Excel
              </button>
            </div>
          </div>

          <div className="card">
            <div className="table-responsive">
              <table className="custom-table">
                <thead>
                  <tr>
                    <th>Month</th>
                    <th>Work Days</th>
                    <th>Worked (h)</th>
                    <th>Attendance Pay</th>
                    <th>Allowances</th>
                    <th>Bonus</th>
                    <th>Deductions</th>
                    <th>Final Salary</th>
                    <th>Paid</th>
                    <th>Outstanding</th>
                  </tr>
                </thead>
                <tbody>
                  {yearlyData.monthlyRows?.map(m => (
                    <tr key={m.monthNumber}>
                      <td style={{ fontWeight: 600 }}>{m.monthName}</td>
                      <td>{m.workingDays}</td>
                      <td>{m.actualHours}h</td>
                      <td>£{(m.attendancePay || 0).toFixed(2)}</td>
                      <td>£{(m.allowances || 0).toFixed(2)}</td>
                      <td>£{(m.bonus || 0).toFixed(2)}</td>
                      <td style={{ color: m.deductions > 0 ? '#dc2626' : 'inherit' }}>£{(m.deductions || 0).toFixed(2)}</td>
                      <td style={{ fontWeight: 700, color: '#2563eb' }}>£{(m.finalSalary || 0).toFixed(2)}</td>
                      <td style={{ fontWeight: 600, color: '#059669' }}>£{(m.paid || 0).toFixed(2)}</td>
                      <td style={{ fontWeight: 600, color: m.outstanding > 0 ? '#dc2626' : '#64748b' }}>
                        £{(m.outstanding || 0).toFixed(2)}
                      </td>
                    </tr>
                  ))}
                  {/* Annual Totals */}
                  <tr style={{ background: '#f8fafc', fontWeight: 800 }}>
                    <td>ANNUAL TOTAL ({yearlyData.year})</td>
                    <td>{yearlyData.yearlyTotals?.totalWorkingDays || 0}</td>
                    <td>{yearlyData.yearlyTotals?.totalActualHours || 0}h</td>
                    <td>£{(yearlyData.yearlyTotals?.totalAttendancePay || 0).toFixed(2)}</td>
                    <td>£{(yearlyData.yearlyTotals?.totalAllowances || 0).toFixed(2)}</td>
                    <td>£{(yearlyData.yearlyTotals?.totalBonus || 0).toFixed(2)}</td>
                    <td>£{(yearlyData.yearlyTotals?.totalDeductions || 0).toFixed(2)}</td>
                    <td style={{ color: '#2563eb' }}>£{(yearlyData.yearlyTotals?.totalFinalSalary || 0).toFixed(2)}</td>
                    <td style={{ color: '#059669' }}>£{(yearlyData.yearlyTotals?.totalPaid || 0).toFixed(2)}</td>
                    <td style={{ color: (yearlyData.yearlyTotals?.totalOutstanding || 0) > 0 ? '#dc2626' : '#64748b' }}>
                      £{(yearlyData.yearlyTotals?.totalOutstanding || 0).toFixed(2)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* 6. TAB: BONUS & COMMISSION REPORT                        */}
      {/* ======================================================== */}
      {activeTab === 'bonus' && bonusData && (
        <div>
          <div className="stat-grid" style={{ marginBottom: '20px' }}>
            <div className="stat-card">
              <div className="stat-lbl">Qualified Staff</div>
              <div className="stat-val">{bonusData.count || 0}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Month: {selectedMonth} {selectedYear}</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #f59e0b' }}>
              <div className="stat-lbl">Total Sales Logged</div>
              <div className="stat-val" style={{ color: '#d97706' }}>£{(bonusData.totals?.totalSales || 0).toLocaleString()}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Retail Bicycle Sales</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #10b981' }}>
              <div className="stat-lbl">Total Commission Payable</div>
              <div className="stat-val" style={{ color: '#059669' }}>£{(bonusData.totals?.totalBonus || 0).toFixed(2)}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Sales Incentives</div>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginBottom: '16px' }}>
            <button
              onClick={() => handleDownload('/reports/bonus/pdf', { month: selectedMonth, year: selectedYear, employeeId: selectedEmployee || undefined, shopId: selectedShop || undefined }, `Bonus_${selectedMonth}_${selectedYear}.pdf`)}
              className="btn btn-outline btn-sm"
              title="Export Bonus PDF"
            >
              <FileText size={14} color="#dc2626" /> Export PDF
            </button>
            <button
              onClick={() => handleDownload('/reports/bonus/excel', { month: selectedMonth, year: selectedYear, employeeId: selectedEmployee || undefined, shopId: selectedShop || undefined }, `Bonus_${selectedMonth}_${selectedYear}.xlsx`)}
              className="btn btn-outline btn-sm"
            >
              <Download size={14} /> Export Excel
            </button>
          </div>

          <div className="card">
            <div className="table-responsive">
              <table className="custom-table">
                <thead>
                  <tr>
                    <th>Employee Name</th>
                    <th>Shop</th>
                    <th>Commitment / Tier</th>
                    <th>Monthly Sale</th>
                    <th>Rate</th>
                    <th>Calculated Bonus</th>
                    <th>Notes</th>
                    <th>Date Logged</th>
                  </tr>
                </thead>
                <tbody>
                  {bonusData.bonuses?.map(b => (
                    <tr key={b._id}>
                      <td style={{ fontWeight: 600 }}>{b.employeeName}</td>
                      <td>{b.shopName}</td>
                      <td>{b.commitmentText || `${b.bonusPercentage}% - ${b.shopName}`}</td>
                      <td style={{ fontWeight: 600 }}>£{(b.salesAmount || 0).toLocaleString()}</td>
                      <td>{b.bonusPercentage}%</td>
                      <td style={{ fontWeight: 700, color: '#059669' }}>£{(b.bonusAmount || 0).toFixed(2)}</td>
                      <td style={{ fontSize: '12px', color: '#64748b' }}>{b.notes || '—'}</td>
                      <td style={{ fontSize: '12px', color: '#64748b' }}>{new Date(b.createdAt).toLocaleDateString('en-GB')}</td>
                    </tr>
                  ))}
                  {(!bonusData.bonuses || bonusData.bonuses.length === 0) && (
                    <tr>
                      <td colSpan="8" style={{ textAlign: 'center', padding: '30px', color: '#94a3b8' }}>
                        No bonus or commission records found for this period.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* 7. TAB: SHOP LABOUR HOURS REPORT                         */}
      {/* ======================================================== */}
      {activeTab === 'shop_labour' && labourData && (
        <div>
          <div className="stat-grid" style={{ marginBottom: '20px' }}>
            <div className="stat-card">
              <div className="stat-lbl">Active Locations</div>
              <div className="stat-val">{labourData.count || 0}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Total Shops Reporting</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #2563eb' }}>
              <div className="stat-lbl">Total Actual Hours</div>
              <div className="stat-val" style={{ color: '#2563eb' }}>{(labourData.grandTotals?.totalActualHours || 0).toFixed(1)}h</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Scheduled: {(labourData.grandTotals?.totalScheduledHours || 0).toFixed(1)}h</div>
            </div>
            {isAdmin && <div className="stat-card" style={{ borderLeft: '4px solid #10b981' }}>
              <div className="stat-lbl">Attendance Wage Cost</div>
              <div className="stat-val" style={{ color: '#059669' }}>£{(labourData.grandTotals?.totalWageCost || 0).toFixed(2)}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Working Days: {labourData.grandTotals?.totalWorkingDays || 0}</div>
            </div>}
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginBottom: '16px' }}>
            <button
              onClick={() => handleDownload('/reports/shop-labour/pdf', { startDate: startDate || undefined, endDate: endDate || undefined, shopId: selectedShop || undefined, employeeId: selectedEmployee || undefined }, `Shop_Labour_${startDate || 'all'}_${endDate || 'all'}.pdf`)}
              className="btn btn-outline btn-sm"
              title="Export Shop Labour PDF"
            >
              <FileText size={14} color="#dc2626" /> Export PDF
            </button>
            <button
              onClick={() => handleDownload('/reports/shop-labour/excel', { startDate: startDate || undefined, endDate: endDate || undefined, shopId: selectedShop || undefined, employeeId: selectedEmployee || undefined }, `Shop_Labour_${startDate || 'all'}_${endDate || 'all'}.xlsx`)}
              className="btn btn-outline btn-sm"
            >
              <Download size={14} /> Export Excel
            </button>
          </div>

          {labourData.data?.map((shop, sIdx) => (
            <div key={sIdx} className="card" style={{ marginBottom: '20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                <h3 style={{ fontSize: '15px', fontWeight: 700, margin: 0 }}>
                  🏬 {shop.shopName} ({shop.employeeCount} staff)
                </h3>
                <span style={{ fontSize: '13px', fontWeight: 600, color: '#2563eb' }}>
                  Total Hours: {shop.totalHours}h{isAdmin ? ` | Wage Cost: £${shop.totalWageCost.toFixed(2)}` : ''}
                </span>
              </div>
              <div className="table-responsive">
                <table className="custom-table">
                  <thead>
                    <tr>
                      <th>Employee Name</th>
                      <th>Work Days</th>
                      <th>Scheduled (h)</th>
                      <th>Actual Worked (h)</th>
                      <th>Late (m)</th>
                      {isAdmin && <th>Wage Cost (£)</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {shop.employees?.map((e, eIdx) => (
                      <tr key={eIdx}>
                        <td style={{ fontWeight: 500 }}>{e.employeeName}</td>
                        <td>{e.workingDays}</td>
                        <td>{e.scheduledHours}h</td>
                        <td style={{ fontWeight: 600 }}>{e.hours}h</td>
                        <td>{e.lateMinutes}m</td>
                        {isAdmin && <td style={{ fontWeight: 700, color: '#2563eb' }}>£{e.wageCost.toFixed(2)}</td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ======================================================== */}
      {/* 8. TAB: SALARY PAYMENTS REPORT                           */}
      {/* ======================================================== */}
      {activeTab === 'payments' && paymentsData && (
        <div>
          <div className="stat-grid" style={{ marginBottom: '20px' }}>
            <div className="stat-card">
              <div className="stat-lbl">Total Payments Count</div>
              <div className="stat-val">{paymentsData.totals?.paymentCount || 0}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Transactions Disbursed</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #10b981' }}>
              <div className="stat-lbl">Total Disbursed</div>
              <div className="stat-val" style={{ color: '#059669' }}>£{(paymentsData.totals?.totalPaid || 0).toFixed(2)}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Wages Paid Out</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #2563eb' }}>
              <div className="stat-lbl">Cash Disbursed</div>
              <div className="stat-val" style={{ color: '#2563eb' }}>£{(cashBankSummary?.cash?.totalAmount || paymentsData.totals?.cashTotal || 0).toFixed(2)}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>{cashBankSummary?.cash?.count || paymentsData.totals?.cashCount || 0} Transactions</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #8b5cf6' }}>
              <div className="stat-lbl">Bank Transfers</div>
              <div className="stat-val" style={{ color: '#7c3aed' }}>£{(cashBankSummary?.bank?.totalAmount || paymentsData.totals?.bankTotal || 0).toFixed(2)}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>{cashBankSummary?.bank?.count || paymentsData.totals?.bankCount || 0} Transfers</div>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginBottom: '16px' }}>
            <button
              onClick={() => handleDownload('/reports/payments/pdf', { startDate: startDate || undefined, endDate: endDate || undefined, shopId: selectedShop || undefined, employeeId: selectedEmployee || undefined, paymentMethod: paymentMethod || undefined }, `Payments_${startDate || 'all'}_${endDate || 'all'}.pdf`)}
              className="btn btn-outline btn-sm"
              title="Export Salary Payments PDF"
            >
              <FileText size={14} color="#dc2626" /> Export PDF
            </button>
            <button
              onClick={() => handleDownload('/reports/payments/excel', { startDate: startDate || undefined, endDate: endDate || undefined, shopId: selectedShop || undefined, employeeId: selectedEmployee || undefined, paymentMethod: paymentMethod || undefined }, `Payments_${startDate || 'all'}_${endDate || 'all'}.xlsx`)}
              className="btn btn-outline btn-sm"
            >
              <Download size={14} /> Export Excel
            </button>
          </div>

          <div className="card">
            <div className="table-responsive">
              <table className="custom-table">
                <thead>
                  <tr>
                    <th>Employee Name</th>
                    <th>Shop</th>
                    <th>Salary Week</th>
                    <th>Payment Date</th>
                    <th>Amount (£)</th>
                    <th>Method</th>
                    <th>Paid By</th>
                    <th>Notes / Ref</th>
                  </tr>
                </thead>
                <tbody>
                  {paymentsData.payments?.map(p => (
                    <tr key={p._id}>
                      <td style={{ fontWeight: 600 }}>{p.employeeName}</td>
                      <td>{p.shopName}</td>
                      <td style={{ fontSize: '12px' }}>{p.weekLabel}</td>
                      <td>{new Date(p.paymentDate).toLocaleDateString('en-GB')}</td>
                      <td style={{ fontWeight: 700, color: '#059669' }}>£{(p.amount || 0).toFixed(2)}</td>
                      <td>
                        <span className={`badge ${p.paymentMethod === 'Cash' ? 'badge-warning' : 'badge-info'}`}>
                          {p.paymentMethod}
                        </span>
                      </td>
                      <td>{p.paidByName}</td>
                      <td style={{ fontSize: '12px', color: '#64748b' }}>{p.notes || p.clientReference || '-'}</td>
                    </tr>
                  ))}
                  {(!paymentsData.payments || paymentsData.payments.length === 0) && (
                    <tr>
                      <td colSpan="8" style={{ textAlign: 'center', padding: '30px', color: '#94a3b8' }}>
                        No payment records found for the selected filters.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* 9. TAB: SALARY LEDGER REPORT                             */}
      {/* ======================================================== */}
      {activeTab === 'ledger' && ledgerData && (
        <div>
          <div style={{ background: '#f8fafc', padding: '16px 20px', borderRadius: '10px', marginBottom: '20px', border: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '14px' }}>
            <div>
              <div style={{ fontSize: '18px', fontWeight: 700, color: '#0f172a' }}>
                {ledgerData.employee?.name}
              </div>
              <div style={{ fontSize: '13px', color: '#64748b' }}>
                Official Financial Ledger & Running Balance
              </div>
            </div>
            <div style={{ display: 'flex', gap: '10px' }}>
              <button
                onClick={() => handleDownload(`/reports/ledger/${selectedEmployee}/pdf`, { startDate: startDate || undefined, endDate: endDate || undefined }, `Ledger_${selectedEmployee}.pdf`)}
                className="btn btn-outline btn-sm"
                title="Export Ledger PDF"
              >
                <FileText size={14} color="#dc2626" /> Export PDF
              </button>
              <button
                onClick={() => handleDownload(`/reports/ledger/${selectedEmployee}/excel`, {}, `Ledger_${selectedEmployee}.xlsx`)}
                className="btn btn-outline btn-sm"
              >
                <Download size={14} /> Export Excel
              </button>
            </div>
          </div>

          <div className="stat-grid" style={{ marginBottom: '20px' }}>
            <div className="stat-card" style={{ borderLeft: '4px solid #8b5cf6' }}>
              <div className="stat-lbl">Opening Balance</div>
              <div className="stat-val" style={{ color: '#8b5cf6' }}>
                £{(ledgerData.summary?.openingBalance || 0).toFixed(2)}
              </div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Balance Brought Forward</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #2563eb' }}>
              <div className="stat-lbl">Total Wages & Bonuses Earned</div>
              <div className="stat-val" style={{ color: '#2563eb' }}>£{(ledgerData.summary?.totalEarned || 0).toFixed(2)}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Finalized Payroll Total</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #10b981' }}>
              <div className="stat-lbl">Total Payments Disbursed</div>
              <div className="stat-val" style={{ color: '#059669' }}>£{(ledgerData.summary?.totalPaid || 0).toFixed(2)}</div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Cash & Bank Total</div>
            </div>
            <div className="stat-card" style={{ borderLeft: '4px solid #ef4444' }}>
              <div className="stat-lbl">Current Running Balance</div>
              <div className="stat-val" style={{ color: (ledgerData.summary?.outstanding || 0) > 0 ? '#dc2626' : '#10b981' }}>
                £{(ledgerData.summary?.outstanding || 0).toFixed(2)}
              </div>
              <div style={{ fontSize: '12px', color: '#64748b' }}>Amount Owed by Company</div>
            </div>
          </div>

          <div className="card">
            <div className="table-responsive">
              <table className="custom-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Transaction Type</th>
                    <th>Description</th>
                    <th>Reference</th>
                    <th style={{ textAlign: 'right' }}>Earned / Credit (£)</th>
                    <th style={{ textAlign: 'right' }}>Paid / Debit (£)</th>
                    <th style={{ textAlign: 'right' }}>Running Balance (£)</th>
                  </tr>
                </thead>
                <tbody>
                  {ledgerData.transactions?.map(t => {
                    const badgeStyle = {
                      OPENING_BALANCE: { background: '#ede9fe', color: '#7c3aed' },
                      BONUS_CREDIT: { background: '#ccfbf1', color: '#0f766e' },
                      SALARY_EARNED: { background: '#dbeafe', color: '#1d4ed8' },
                      SALARY_PAYMENT: { background: '#dcfce7', color: '#15803d' },
                      DEDUCTION: { background: '#fee2e2', color: '#b91c1c' },
                      WAGE_INCREASE: { background: '#fef3c7', color: '#92400e' }
                    }[t.transactionType] || { background: '#f1f5f9', color: '#475569' };

                    return (
                      <tr key={t._id}>
                        <td>{new Date(t.date).toLocaleDateString('en-GB')}</td>
                        <td>
                          <span style={{ ...badgeStyle, padding: '3px 8px', borderRadius: '12px', fontSize: '11px', fontWeight: 600, display: 'inline-block' }}>
                            {t.transactionType ? t.transactionType.replace(/_/g, ' ') : 'TRANSACTION'}
                          </span>
                        </td>
                        <td style={{ fontWeight: 500 }}>{t.description}</td>
                        <td style={{ color: '#64748b', fontSize: '12px' }}>{t.referenceType}</td>
                        <td style={{ fontWeight: 600, color: t.amountEarned > 0 ? '#2563eb' : '#94a3b8', textAlign: 'right' }}>
                          {t.amountEarned > 0 ? `+£${t.amountEarned.toFixed(2)}` : '—'}
                        </td>
                        <td style={{ fontWeight: 600, color: t.amountPaid > 0 ? '#10b981' : '#94a3b8', textAlign: 'right' }}>
                          {t.amountPaid > 0 ? `-£${t.amountPaid.toFixed(2)}` : '—'}
                        </td>
                        <td style={{ fontWeight: 700, color: (t.runningBalance || 0) > 0 ? '#d97706' : '#16a34a', fontSize: '14px', textAlign: 'right' }}>
                          £{(t.runningBalance || 0).toFixed(2)}
                        </td>
                      </tr>
                    );
                  })}
                  {(!ledgerData.transactions || ledgerData.transactions.length === 0) && (
                    <tr>
                      <td colSpan="7" style={{ textAlign: 'center', padding: '30px', color: '#94a3b8' }}>
                        No ledger transactions found for this employee.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* 9. TAB: SYSTEM DATABASE BACKUP & MONTH-END ARCHIVE */}
      {activeTab === 'database_backup' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {/* Hero Banner */}
          <div style={{
            background: 'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)',
            color: '#ffffff',
            borderRadius: '12px',
            padding: '24px',
            boxShadow: '0 4px 14px rgba(15, 23, 42, 0.15)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '16px'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
              <div style={{
                background: 'rgba(56, 189, 248, 0.15)',
                border: '1px solid rgba(56, 189, 248, 0.3)',
                borderRadius: '12px',
                padding: '14px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center'
              }}>
                <Database size={32} color="#38bdf8" />
              </div>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <h2 style={{ fontSize: '20px', fontWeight: 800, margin: 0, color: '#ffffff' }}>
                    System Database Backup & Month-End Archive
                  </h2>
                  <span style={{
                    background: '#059669',
                    color: '#ffffff',
                    fontSize: '11px',
                    fontWeight: 700,
                    padding: '3px 8px',
                    borderRadius: '20px',
                    letterSpacing: '0.5px'
                  }}>
                    LIVE DATABASE CONNECTED
                  </span>
                </div>
                <p style={{ margin: '6px 0 0 0', fontSize: '13px', color: '#94a3b8', maxWidth: '650px', lineHeight: '1.5' }}>
                  Export an official, comprehensive legal backup of all database records in PDF format at the end of each month. Includes Shops, Employees, Attendance Logs, Weekly Payroll Sheets, Payouts & Adjustments, and Worker Closing Ledgers.
                </p>
              </div>
            </div>

            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
              <button
                className="btn btn-sm"
                onClick={() => handleDownloadBackup('pdf')}
                disabled={Boolean(downloadingBackup)}
                style={{
                  background: '#2563eb',
                  color: '#ffffff',
                  border: 'none',
                  padding: '9px 18px',
                  fontWeight: 700,
                  fontSize: '13px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  boxShadow: '0 2px 8px rgba(37, 99, 235, 0.4)'
                }}
              >
                <FileText size={16} />
                {downloadingBackup.includes('backup_pdf_selected') ? 'Generating PDF Backup...' : `Download ${selectedMonth} ${selectedYear} Backup (PDF)`}
              </button>
              <button
                className="btn btn-sm"
                onClick={() => handleDownloadBackup('excel')}
                disabled={Boolean(downloadingBackup)}
                style={{
                  background: '#059669',
                  color: '#ffffff',
                  border: 'none',
                  padding: '9px 16px',
                  fontWeight: 600,
                  fontSize: '13px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px'
                }}
              >
                <Download size={16} />
                {downloadingBackup.includes('backup_excel_selected') ? 'Generating Excel...' : 'Export Excel'}
              </button>
            </div>
          </div>

          {/* Quick 1-Click Cards */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '16px' }}>
            {/* Card 1: Last Month Backup */}
            <div className="card" style={{ padding: '18px', borderLeft: '4px solid #2563eb', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                  <span style={{ fontSize: '11px', fontWeight: 700, color: '#2563eb', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                    1-Click Recommended
                  </span>
                  <Archive size={18} color="#2563eb" />
                </div>
                <h3 style={{ fontSize: '16px', fontWeight: 700, margin: '0 0 6px 0', color: '#0f172a' }}>
                  Last Month Database Backup
                </h3>
                <p style={{ fontSize: '12px', color: '#64748b', margin: '0 0 16px 0', lineHeight: '1.4' }}>
                  Instantly archive the previous completed month with all finalized weekly salaries, attendance records, and payouts in an official PDF.
                </p>
              </div>
              <button
                className="btn btn-sm"
                onClick={() => handleDownloadBackup('pdf', 'last')}
                disabled={Boolean(downloadingBackup)}
                style={{
                  background: '#2563eb',
                  color: '#ffffff',
                  border: 'none',
                  padding: '8px 14px',
                  fontWeight: 600,
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px'
                }}
              >
                <FileText size={14} />
                {downloadingBackup.includes('last') ? 'Preparing Last Month...' : 'Download Last Month Backup (PDF)'}
              </button>
            </div>

            {/* Card 2: Current Month Backup */}
            <div className="card" style={{ padding: '18px', borderLeft: '4px solid #059669', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                  <span style={{ fontSize: '11px', fontWeight: 700, color: '#059669', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                    Active Period
                  </span>
                  <Clock size={18} color="#059669" />
                </div>
                <h3 style={{ fontSize: '16px', fontWeight: 700, margin: '0 0 6px 0', color: '#0f172a' }}>
                  Current Month Database Backup
                </h3>
                <p style={{ fontSize: '12px', color: '#64748b', margin: '0 0 16px 0', lineHeight: '1.4' }}>
                  Export all data recorded for the current month ({new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' })}) to date.
                </p>
              </div>
              <button
                className="btn btn-sm"
                onClick={() => handleDownloadBackup('pdf', new Date().getMonth() + 1)}
                disabled={Boolean(downloadingBackup)}
                style={{
                  background: '#059669',
                  color: '#ffffff',
                  border: 'none',
                  padding: '8px 14px',
                  fontWeight: 600,
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px'
                }}
              >
                <FileText size={14} />
                Download Current Month Backup (PDF)
              </button>
            </div>

            {/* Card 3: Lifetime Database Backup */}
            <div className="card" style={{ padding: '18px', borderLeft: '4px solid #7c3aed', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                  <span style={{ fontSize: '11px', fontWeight: 700, color: '#7c3aed', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                    Complete Archive
                  </span>
                  <HardDrive size={18} color="#7c3aed" />
                </div>
                <h3 style={{ fontSize: '16px', fontWeight: 700, margin: '0 0 6px 0', color: '#0f172a' }}>
                  Full Lifetime System Backup
                </h3>
                <p style={{ fontSize: '12px', color: '#64748b', margin: '0 0 16px 0', lineHeight: '1.4' }}>
                  Export the entire database history (all historical attendance, payroll sheets, and ledger balances) into a single master PDF.
                </p>
              </div>
              <button
                className="btn btn-sm"
                onClick={() => handleDownloadBackup('pdf', null, 'all')}
                disabled={Boolean(downloadingBackup)}
                style={{
                  background: '#7c3aed',
                  color: '#ffffff',
                  border: 'none',
                  padding: '8px 14px',
                  fontWeight: 600,
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px'
                }}
              >
                <FileText size={14} />
                Download Lifetime System Backup (PDF)
              </button>
            </div>
          </div>

          {/* Database Metrics Preview */}
          {backupData && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                <h3 style={{ fontSize: '16px', fontWeight: 700, margin: 0, color: '#0f172a' }}>
                  Database Overview & Verification ({backupData.period?.monthLabel || `${selectedMonth} ${selectedYear}`})
                </h3>
                <span style={{ fontSize: '12px', color: '#64748b' }}>
                  Archive Date Range: <strong style={{ color: '#0f172a' }}>{backupData.period?.startStr}</strong> to <strong style={{ color: '#0f172a' }}>{backupData.period?.endStr}</strong>
                </span>
              </div>

              <div className="stat-grid">
                <div className="stat-card" style={{ borderLeft: '4px solid #0f172a' }}>
                  <div className="stat-lbl">Staff Registered</div>
                  <div className="stat-val" style={{ color: '#0f172a' }}>
                    {backupData.summary?.totalEmployees || 0}
                  </div>
                  <div style={{ fontSize: '12px', color: '#059669', marginTop: '4px' }}>
                    {backupData.summary?.activeEmployees || 0} Active Staff
                  </div>
                </div>

                <div className="stat-card" style={{ borderLeft: '4px solid #2563eb' }}>
                  <div className="stat-lbl">Operating Shops</div>
                  <div className="stat-val" style={{ color: '#2563eb' }}>
                    {backupData.summary?.totalShops || 0}
                  </div>
                  <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px' }}>
                    {backupData.summary?.activeShops || 0} Active Locations
                  </div>
                </div>

                <div className="stat-card" style={{ borderLeft: '4px solid #0284c7' }}>
                  <div className="stat-lbl">Attendance Logs</div>
                  <div className="stat-val" style={{ color: '#0284c7' }}>
                    {backupData.summary?.totalAttendanceRecords || 0}
                  </div>
                  <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px' }}>
                    Shifts Logged in Period
                  </div>
                </div>

                <div className="stat-card" style={{ borderLeft: '4px solid #059669' }}>
                  <div className="stat-lbl">Total Wages Earned</div>
                  <div className="stat-val" style={{ color: '#059669' }}>
                    £{(backupData.summary?.totalWagesEarned || 0).toFixed(2)}
                  </div>
                  <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px' }}>
                    Gross Attendance Wages
                  </div>
                </div>

                <div className="stat-card" style={{ borderLeft: '4px solid #d97706' }}>
                  <div className="stat-lbl">Total Disbursed</div>
                  <div className="stat-val" style={{ color: '#d97706' }}>
                    £{(backupData.summary?.totalPaid || 0).toFixed(2)}
                  </div>
                  <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px' }}>
                    Cash: £{(backupData.summary?.cashTotal || 0).toFixed(2)} | Bank: £{(backupData.summary?.bankTotal || 0).toFixed(2)}
                  </div>
                </div>

                <div className="stat-card" style={{ borderLeft: '4px solid #dc2626' }}>
                  <div className="stat-lbl">Closing Liability</div>
                  <div className="stat-val" style={{ color: (backupData.summary?.totalRemaining || 0) > 0 ? '#dc2626' : '#059669' }}>
                    £{(backupData.summary?.totalRemaining || 0).toFixed(2)}
                  </div>
                  <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px' }}>
                    Ledger Statement Balance
                  </div>
                </div>
              </div>

              {/* Security & Verification Card */}
              <div className="card" style={{ padding: '16px 20px', background: '#f8fafc', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '14px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <CheckCircle size={22} color="#059669" />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a' }}>
                      Official Audit Archive & Data Integrity Seal
                    </div>
                    <div style={{ fontSize: '12px', color: '#64748b' }}>
                      Certified by System Administrator: <strong>Fahad Rasheed</strong>. Generates an official, multi-page landscape PDF compliant with company accounting standards.
                    </div>
                  </div>
                </div>
                <button
                  className="btn btn-outline btn-sm"
                  onClick={() => handleDownloadBackup('pdf')}
                  disabled={Boolean(downloadingBackup)}
                  style={{ fontWeight: 600, borderColor: '#0f172a', color: '#0f172a' }}
                >
                  <FileText size={14} style={{ marginRight: '6px' }} />
                  Re-Download PDF
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
