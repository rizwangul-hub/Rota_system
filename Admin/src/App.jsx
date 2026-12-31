import React, { lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { PanelLeftOpen } from 'lucide-react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { SidebarProvider, useSidebar } from './context/SidebarContext';
import { SystemUpdateProvider } from './context/SystemUpdateContext';
import { ThemeProvider } from './context/ThemeContext';
import { AnnouncementProvider } from './context/AnnouncementContext';
import Sidebar from './components/Sidebar';
import Navbar from './components/Navbar';

const Login = lazy(() => import('./pages/Login'));
const AdminDashboard = lazy(() => import('./pages/AdminDashboard'));
const SarfrazAttendance = lazy(() => import('./pages/SarfrazAttendance'));
const WeeklySalaryPage = lazy(() => import('./pages/WeeklySalaryPage'));
const SalaryDistributor = lazy(() => import('./pages/SalaryDistributor'));
const Employees = lazy(() => import('./pages/Employees'));
const EmployeeDetail = lazy(() => import('./pages/EmployeeDetail'));
const WorkerAccountsPage = lazy(() => import('./pages/WorkerAccountsPage'));
const BonusPage = lazy(() => import('./pages/BonusPage'));
const ReportsPage = lazy(() => import('./pages/ReportsPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const AuditPage = lazy(() => import('./pages/AuditPage'));
const WeeklyRotaPlanner = lazy(() => import('./pages/WeeklyRotaPlanner'));
const AiRotaAssistantPage = lazy(() => import('./pages/AiRotaAssistantPage'));
const LeaveManagementPage = lazy(() => import('./pages/LeaveManagementPage'));
const AnnouncementManagementPage = lazy(() => import('./pages/AnnouncementManagementPage'));
const IdVerificationPage = lazy(() => import('./pages/IdVerificationPage'));
import AiAssistantWidget from './components/AiAssistantWidget';
import AuthLoadingScreen from './components/AuthLoadingScreen';
import DaroodLoadingOverlay from './components/DaroodLoadingOverlay';
import ClickTakbeer from './components/ClickTakbeer';

function ProtectedLayout({ children, allowedRoles }) {
  const { user, loading, retryAuth } = useAuth();
  const { sidebarCollapsed, mobileOpen, setMobileOpen, toggleSidebar, isSidebarHidden } = useSidebar();

  if (loading) {
    return <AuthLoadingScreen onRetry={retryAuth} />;
  }

  if (!user) {
    return <Navigate to="/login" replace />;
  }

  if (allowedRoles && !allowedRoles.includes(user.role)) {
    // Redirect to permitted landing screen
    if (user.role === 'ATTENDANCE_CHECKER' || user.role === 'ATTENDANCE_OPERATOR') {
      return <Navigate to="/attendance-checker" replace />;
    } else if (user.role === 'SALARY_DISTRIBUTOR') {
      return <Navigate to="/distributor" replace />;
    } else {
      return <Navigate to="/dashboard" replace />;
    }
  }

  return (
    <div className={`app-layout ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      <div
        className={`sidebar-backdrop ${mobileOpen ? 'active' : ''}`}
        onClick={() => setMobileOpen(false)}
        aria-hidden="true"
      />
      <Sidebar />
      <div className="main-content">
        <Navbar />
        {children}
      </div>

      {/* Floating AI Assistant Widget (accessible on every page) */}
      <AiAssistantWidget />

      {/* Persistent floating button to easily restore sidebar from any page */}
      {isSidebarHidden && (
        <button
          type="button"
          onClick={toggleSidebar}
          className="floating-show-sidebar-btn"
          title="Click to show sidebar menu"
          aria-label="Click to show sidebar menu"
        >
          <PanelLeftOpen size={18} color="#38bdf8" />
          <span>Show Sidebar</span>
        </button>
      )}
    </div>
  );
}

function RoleDefaultRedirect() {
  const { user, loading, retryAuth } = useAuth();
  if (loading) return <AuthLoadingScreen onRetry={retryAuth} />;
  if (!user) return <Navigate to="/login" replace />;
  if (user.role === 'ATTENDANCE_CHECKER' || user.role === 'ATTENDANCE_OPERATOR') return <Navigate to="/attendance-checker" replace />;
  if (user.role === 'SALARY_DISTRIBUTOR') return <Navigate to="/distributor" replace />;
  return <Navigate to="/dashboard" replace />;
}

export default function App() {
  return (
    <ThemeProvider>
      <DaroodLoadingOverlay />
      <ClickTakbeer />
      <AuthProvider>
        <AnnouncementProvider>
          <SystemUpdateProvider>
            <SidebarProvider>
              <BrowserRouter>
              <Suspense fallback={<div role="status" style={{ minHeight: '60vh', display: 'grid', placeItems: 'center' }}>Loading page...</div>}>
              <Routes>
                <Route path="/login" element={<Login />} />

                {/* Admin Dashboard */}
                <Route
                  path="/dashboard"
                  element={
                    <ProtectedLayout allowedRoles={['ADMIN']}>
                      <AdminDashboard />
                    </ProtectedLayout>
                  }
                />

                {/* Weekly Rota Planner */}
                <Route
                  path="/rota-planner"
                  element={
                    <ProtectedLayout allowedRoles={['ADMIN', 'ATTENDANCE_CHECKER', 'ATTENDANCE_OPERATOR']}>
                      <WeeklyRotaPlanner />
                    </ProtectedLayout>
                  }
                />

                {/* Attendance Checker & Review */}
                <Route
                  path="/attendance-checker"
                  element={
                    <ProtectedLayout allowedRoles={['ATTENDANCE_CHECKER', 'ATTENDANCE_OPERATOR', 'ADMIN']}>
                      <SarfrazAttendance />
                    </ProtectedLayout>
                  }
                />

                {/* Weekly Salaries (Admin) */}
                <Route
                  path="/salaries"
                  element={
                    <ProtectedLayout allowedRoles={['ADMIN']}>
                      <WeeklySalaryPage />
                    </ProtectedLayout>
                  }
                />

                {/* Salary Distributor (Distributor & Admin) */}
                <Route
                  path="/distributor"
                  element={
                    <ProtectedLayout allowedRoles={['SALARY_DISTRIBUTOR', 'ADMIN']}>
                      <SalaryDistributor />
                    </ProtectedLayout>
                  }
                />

                {/* Employee Directory & Profile (Admin) */}
                <Route
                  path="/employees"
                  element={
                    <ProtectedLayout allowedRoles={['ADMIN']}>
                      <Employees />
                    </ProtectedLayout>
                  }
                />
                <Route
                  path="/employees/:id"
                  element={
                    <ProtectedLayout allowedRoles={['ADMIN']}>
                      <EmployeeDetail />
                    </ProtectedLayout>
                  }
                />
                <Route
                  path="/worker-accounts"
                  element={
                    <ProtectedLayout allowedRoles={['ADMIN']}>
                      <WorkerAccountsPage />
                    </ProtectedLayout>
                  }
                />
                <Route
                  path="/leaves"
                  element={
                    <ProtectedLayout allowedRoles={['ADMIN']}>
                      <LeaveManagementPage />
                    </ProtectedLayout>
                  }
                />
                <Route
                  path="/announcements"
                  element={
                    <ProtectedLayout allowedRoles={['ADMIN']}>
                      <AnnouncementManagementPage />
                    </ProtectedLayout>
                  }
                />
                <Route
                  path="/verify-id"
                  element={<IdVerificationPage />}
                />
                <Route
                  path="/verify-id/:code"
                  element={<IdVerificationPage />}
                />

                {/* Commission Details (Admin) */}
                <Route
                  path="/bonuses"
                  element={
                    <ProtectedLayout allowedRoles={['ADMIN']}>
                      <BonusPage />
                    </ProtectedLayout>
                  }
                />

                {/* AI Workforce & Finance Assistant */}
                <Route
                  path="/ai-assistant"
                  element={
                    <ProtectedLayout allowedRoles={['ADMIN', 'ATTENDANCE_CHECKER', 'ATTENDANCE_OPERATOR', 'SALARY_DISTRIBUTOR']}>
                      <AiRotaAssistantPage />
                    </ProtectedLayout>
                  }
                />

                {/* Reports & Exports (Admin, Sarfraz, Adeel, Usman) */}
                <Route
                  path="/reports"
                  element={
                    <ProtectedLayout allowedRoles={['ADMIN', 'ATTENDANCE_CHECKER', 'ATTENDANCE_OPERATOR']}>
                      <ReportsPage />
                    </ProtectedLayout>
                  }
                />

                {/* Shop Settings & Schedules (Admin) */}
                <Route
                  path="/settings"
                  element={
                    <ProtectedLayout allowedRoles={['ADMIN']}>
                      <SettingsPage />
                    </ProtectedLayout>
                  }
                />

                {/* Audit Logs (Admin) */}
                <Route
                  path="/audit"
                  element={
                    <ProtectedLayout allowedRoles={['ADMIN']}>
                      <AuditPage />
                    </ProtectedLayout>
                  }
                />

                {/* Default Route */}
                <Route path="*" element={<RoleDefaultRedirect />} />
              </Routes>
              </Suspense>
            </BrowserRouter>
          </SidebarProvider>
        </SystemUpdateProvider>
      </AnnouncementProvider>
    </AuthProvider>
  </ThemeProvider>
);
}
