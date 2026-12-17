import { useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import { RotateCcw } from 'lucide-react';
import { AiAssistantDrawer } from './components/AiAssistantDrawer';
import { AnalyticsSection } from './components/AnalyticsSection';
import { FuelCalculator } from './components/FuelCalculator';
import { FuelFormModal } from './components/FuelFormModal';
import { FuelHistorySection } from './components/FuelHistorySection';
import { GitHubSyncStatus } from './components/GitHubSyncStatus';
import { GoogleDriveModal } from './components/GoogleDriveModal';
import { GoogleSheetsSyncModal } from './components/GoogleSheetsSyncModal';
import { LegalDocumentsDashboardCard } from './components/LegalDocumentsDashboardCard';
import { LegalDocumentsModal } from './components/LegalDocumentsModal';
import { MaintenanceAlertToast } from './components/MaintenanceAlertToast';
import { MonthlyMaintenanceChart } from './components/MonthlyMaintenanceChart';
import { OcrScannerModal } from './components/OcrScannerModal';
import { OdometerLogView } from './components/OdometerLogView';
import { ScheduleSection } from './components/ScheduleSection';
import { ServiceFormModal } from './components/ServiceFormModal';
import { ServiceHistoryTable } from './components/ServiceHistoryTable';
import { SheetsSyncStatusBadge } from './components/SheetsSyncStatusBadge';
import { StatusBanner } from './components/StatusBanner';
import { TopBar, type ActiveTab } from './components/TopBar';
import { TripPlannerSection } from './components/TripPlannerSection';
import { VehicleHero } from './components/VehicleHero';
import { normalizeVehicleImageUrl, SEED_VEHICLE_STATE } from './data/seedData';
import firebaseConfig from '../firebase-applet-config.json';
import {
  ensureSeededAndSubscribeToVehicle,
  fsAddFuelLog,
  fsBatchUpdateFuelLogs,
  fsCreateOrResetVehicleWithBatch,
  fsDeleteFuelLog,
  fsDeleteLegalDocument,
  fsDeleteService,
  fsLoadGasWebhookUrl,
  fsResetServiceCycle,
  fsSaveGasWebhookUrl,
  fsSaveLegalDocument,
  fsSaveService,
  fsUpdateFuelGauge,
  fsUpdateFuelLog,
  fsUpdateOdometer,
  fsUpdateScheduleIntervals,
} from './services/firestoreSync';
import {
  googleSignIn,
  logoutGoogle,
  subscribeAuthUser,
  testFirestoreConnection,
} from './services/googleAuth';
import {
  isUsableGasWebhookUrl,
  isValidGasWebhookUrl,
  loadGasAutoSyncEnabled,
  loadGasLastSyncAt,
  loadSavedGasWebhookUrl,
  pullFromGoogleSheets,
  pushToGoogleSheets,
  saveGasAutoSyncEnabled,
  saveGasLastSyncAt,
  saveGasWebhookUrl,
  type GasSyncStatus,
} from './services/googleSheetsSync';
import type {
  FuelLogEntry,
  LegalDocuments,
  NotificationPreferences,
  OcrExtractedFuelData,
  ScheduleKey,
  ServiceCategory,
  ServiceRecord,
  VehicleMaintenanceState,
} from './types/maintenance';
import {
  mergeImportedPatch,
  type ImportedVehiclePatch,
} from './utils/driveParser';
import { evaluateLegalDocumentAlerts } from './utils/legalDocuments';
import {
  buildMaintenanceSchedules,
  computeCostSummary,
  computeFleetHealthBanner,
  computeFuelAnalytics,
  evaluateMaintenanceAlerts,
  formatThaiDate,
  getTodayIsoDate,
  reconcileFuelLogsWithOdometer,
} from './utils/maintenance';
import {
  dispatchBrowserMaintenanceNotifications,
  getBrowserNotificationPermission,
  loadNotificationPreferences,
  requestBrowserNotificationPermission,
  saveNotificationPreferences,
  sendTestBrowserNotification,
  type BrowserPermissionState,
} from './utils/notifications';
import { apiFetch, ServerUnavailableError } from './utils/serverApi';
import {
  dedupAdoptedState,
  isRemoteSheetAhead,
  mergeSheetsPayloadIntoState,
} from './utils/sheetsMerge';
import {
  applyThemeToBody,
  resolveInitialTheme,
  saveThemePreference,
  type ThemeMode,
} from './utils/theme';
import type { TripPlanEstimate } from './utils/tripPlanner';

const STORAGE_KEY = 'ouanpee_triton_dashboard_v3';

function readCachedLocalState(): VehicleMaintenanceState | null {
  try {
    const cached = window.localStorage.getItem(STORAGE_KEY);
    if (!cached) return null;
    const parsed = JSON.parse(cached) as VehicleMaintenanceState;
    if (
      parsed?.vehicle &&
      Array.isArray(parsed.services) &&
      Array.isArray(parsed.fuelLogs)
    ) {
      return {
        ...parsed,
        vehicle: {
          ...parsed.vehicle,
          imageUrl: normalizeVehicleImageUrl(parsed.vehicle.imageUrl),
        },
        legalDocuments: Array.isArray(parsed.legalDocuments) ? parsed.legalDocuments : [],
      };
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

function isIdenticalToSeed(candidate: VehicleMaintenanceState): boolean {
  return (
    candidate.vehicle.currentOdometer === SEED_VEHICLE_STATE.vehicle.currentOdometer &&
    candidate.vehicle.fuelPercent === SEED_VEHICLE_STATE.vehicle.fuelPercent &&
    candidate.services.length === SEED_VEHICLE_STATE.services.length &&
    candidate.fuelLogs.length === SEED_VEHICLE_STATE.fuelLogs.length &&
    candidate.odometerLogs.length === SEED_VEHICLE_STATE.odometerLogs.length &&
    (candidate.legalDocuments?.length ?? 0) === 0
  );
}

function formatCloudErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('Quota exceeded')) {
    const upgradeUrl = `https://console.firebase.google.com/project/${firebaseConfig.projectId}/firestore/databases/${firebaseConfig.firestoreDatabaseId}/data?openUpgradeDialog=true`;
    return `โควต้าการใช้งาน Firestore ฟรีรายวันเต็มแล้ว (จะรีเซ็ตในวันถัดไป) สามารถอัปเกรดได้ที่ ${upgradeUrl}`;
  }
  if (raw.includes('auth/permission-denied-on-the-service')) {
    return `API key หรือโปรเจกต์ Firebase (${firebaseConfig.projectId}) ถูกบล็อกจากบริการของ Google (403) กรุณาตรวจสอบ API/Referrer restrictions ของคีย์ใน Google Cloud Console (APIs & Services > Credentials) และสถานะโปรเจกต์/การเปิดใช้งาน Token Service API, Identity Toolkit API และ Cloud Firestore API`;
  }
  if (raw.includes('auth/api-key-not-valid')) {
    return `Firebase API key ของโปรเจกต์ ${firebaseConfig.projectId} ไม่ถูกต้อง กรุณาตรวจสอบการตั้งค่า Firebase`;
  }
  if (raw.includes('Missing or insufficient permissions') || raw.includes('permission-denied')) {
    return 'ไม่มีสิทธิ์เข้าถึงข้อมูล Firestore (ตรวจสอบว่าได้อัปเดต Firestore Rules ล่าสุดแล้ว และบัญชี Google ยืนยันอีเมลแล้ว)';
  }
  if (raw.includes('auth/unauthorized-domain')) {
    const host = typeof window !== 'undefined' ? window.location.hostname : 'โดเมนนี้';
    return `โดเมน ${host} ยังไม่ได้รับอนุญาตใน Firebase Authentication (Authorized domains)`;
  }
  if (raw.includes('auth/popup-blocked')) {
    return 'เบราว์เซอร์บล็อกหน้าต่างล็อกอิน Google กรุณาอนุญาต Pop-up แล้วลองใหม่อีกครั้ง';
  }
  if (raw.includes('auth/popup-closed-by-user')) {
    return 'ปิดหน้าต่างล็อกอินก่อนดำเนินการเสร็จสิ้น';
  }
  if (raw.includes('client is offline') || raw.includes('auth/network-request-failed')) {
    return 'เชื่อมต่อฐานข้อมูล Firestore ไม่ได้ (ออฟไลน์หรือการยืนยันตัวตนกับ Firebase ถูกปฏิเสธ) กรุณาตรวจสอบอินเทอร์เน็ตและสิทธิ์ API key ใน Google Cloud Console ระบบยังคงบันทึกข้อมูลในเครื่องให้ตามปกติ';
  }
  if (raw.includes('NOT_FOUND') || raw.includes('No document to update')) {
    return 'ไม่พบเอกสารเดิมใน Firestore ระบบได้บันทึกในเครื่องไว้ให้แล้ว กรุณาลองซิงค์ใหม่อีกครั้ง';
  }
  return 'ไม่สามารถเชื่อมต่อ Firestore ได้ในขณะนี้ (ระบบยังคงบันทึกข้อมูลในเครื่องให้ตามปกติ)';
}

export default function App() {
  const [state, setState] = useState<VehicleMaintenanceState>(() => {
    return readCachedLocalState() ?? SEED_VEHICLE_STATE;
  });

  const latestStateRef = useRef(state);
  latestStateRef.current = state;
  const autoReconciledSigRef = useRef<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [authReady, setAuthReady] = useState(false);
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [cloudSyncStatus, setCloudSyncStatus] = useState<
    'local' | 'connecting' | 'synced' | 'error'
  >('local');
  const [cloudSyncError, setCloudSyncError] = useState<string | null>(null);
  const [cloudReconnectTick, setCloudReconnectTick] = useState(0);

  const [activeTab, setActiveTab] = useState<ActiveTab>('overview');
  const [serviceModalOpen, setServiceModalOpen] = useState(false);
  const [editingService, setEditingService] = useState<ServiceRecord | null>(null);
  const [fuelModalOpen, setFuelModalOpen] = useState(false);
  const [fuelCalculatorOpen, setFuelCalculatorOpen] = useState(false);
  const [editingFuelLog, setEditingFuelLog] = useState<FuelLogEntry | null>(null);
  const [ocrPrefill, setOcrPrefill] = useState<OcrExtractedFuelData | null>(null);
  const [ocrModalOpen, setOcrModalOpen] = useState(false);
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [driveModalOpen, setDriveModalOpen] = useState(false);
  const [legalModalOpen, setLegalModalOpen] = useState(false);
  const [legalSelectedDocId, setLegalSelectedDocId] = useState<string | null>(null);
  const [aiDrawerOpen, setAiDrawerOpen] = useState(false);
  const [aiDrawerMode, setAiDrawerMode] = useState<'chat' | 'voice'>('chat');
  const [activeTripEstimate, setActiveTripEstimate] = useState<TripPlanEstimate | null>(null);
  const [pendingTripPrompt, setPendingTripPrompt] = useState<{ id: number; text: string } | null>(
    null
  );
  const [confirmReset, setConfirmReset] = useState(false);
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState(false);
  const [theme, setTheme] = useState<ThemeMode>(() => resolveInitialTheme());
  const [notificationPrefs, setNotificationPrefs] = useState<NotificationPreferences>(
    () => loadNotificationPreferences()
  );
  const [browserPermission, setBrowserPermission] = useState<BrowserPermissionState>(
    () => getBrowserNotificationPermission()
  );

  const [gasUrl, setGasUrl] = useState<string>(() => loadSavedGasWebhookUrl());
  const [gasAutoSyncEnabled, setGasAutoSyncEnabled] = useState<boolean>(() =>
    loadGasAutoSyncEnabled()
  );
  const [gasLastSyncAt, setGasLastSyncAt] = useState<string | null>(() =>
    loadGasLastSyncAt()
  );
  const [gasLastDirection, setGasLastDirection] = useState<'pull' | 'push' | null>(null);
  const [gasSyncStatus, setGasSyncStatus] = useState<GasSyncStatus>(() =>
    loadSavedGasWebhookUrl() ? (loadGasLastSyncAt() ? 'synced' : 'idle') : 'unconfigured'
  );
  const [gasSyncError, setGasSyncError] = useState<string | null>(null);

  const [gasFreshnessTick, setGasFreshnessTick] = useState(0);

  const authUserRef = useRef(authUser);
  authUserRef.current = authUser;
  const prevAuthUidRef = useRef<string | null>(null);
  const gasUrlRef = useRef(gasUrl);
  gasUrlRef.current = gasUrl;
  // คิวงาน Sheets แบบต่อกันทีละครั้ง (ตรวจความใหม่ + ส่งข้อมูล)
  const gasPushChainRef = useRef<Promise<void>>(Promise.resolve());
  const gasUrlSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gasConfigLoadGenRef = useRef(0);
  const lastSavedRemoteGasUrlRef = useRef<string | null>(null);
  const hasFirstFirestoreSnapshotRef = useRef(false);
  const gasConfigLoadedRef = useRef(false);
  const startupFreshnessCheckedKeyRef = useRef<string | null>(null);
  const sheetAdoptionGenRef = useRef(0);
  const lastMirroredSigRef = useRef<string | null>(null);

  function updateNotificationPrefs(
    updater:
      | NotificationPreferences
      | ((prev: NotificationPreferences) => NotificationPreferences)
  ) {
    setNotificationPrefs((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      saveNotificationPreferences(next);
      return next;
    });
  }

  function persistGasUrl(saved: string) {
    if (saved && !isUsableGasWebhookUrl(saved)) {
      return;
    }

    const currentUser = authUserRef.current;
    if (currentUser && saved !== lastSavedRemoteGasUrlRef.current) {
      const prevRemote = lastSavedRemoteGasUrlRef.current;
      lastSavedRemoteGasUrlRef.current = saved;
      void fsSaveGasWebhookUrl(currentUser.uid, saved).catch(() => {
        if (lastSavedRemoteGasUrlRef.current === saved) {
          lastSavedRemoteGasUrlRef.current = prevRemote;
        }
      });
    }
  }

  async function checkSheetFreshnessAndAdopt(
    targetUrl: string,
    compareState: VehicleMaintenanceState
  ): Promise<{ ahead: boolean; adopted: boolean }> {
    const { hasData, data } = await pullFromGoogleSheets(targetUrl);
    if (!hasData) {
      return { ahead: false, adopted: false };
    }
    const freshness = isRemoteSheetAhead(compareState, data);
    if (!freshness.ahead) {
      return { ahead: false, adopted: false };
    }
    const importResult = await handleImportCloudState(data, {
      skipMirrorPush: true,
      dedup: true,
    });
    sheetAdoptionGenRef.current += 1;
    lastMirroredSigRef.current = `${targetUrl}\n${JSON.stringify(importResult.state)}`;
    const nowIso = new Date().toISOString();
    setGasSyncStatus('synced');
    setGasSyncError(null);
    setGasLastDirection('pull');
    setGasLastSyncAt(nowIso);
    saveGasLastSyncAt(nowIso);
    return { ahead: true, adopted: true };
  }

  function mirrorSignedInEdit(
    baseline: VehicleMaintenanceState,
    fallbackNext: VehicleMaintenanceState
  ) {
    const targetUrl = gasUrlRef.current.trim();
    if (!targetUrl || !isUsableGasWebhookUrl(targetUrl)) return;
    void triggerBackgroundGasPush(fallbackNext, {
      urlOverride: targetUrl,
      freshnessBaseline: baseline,
      useLatestOnPush: true,
    }).catch(() => {});
  }

  async function triggerBackgroundGasPush(
    nextState: VehicleMaintenanceState,
    options?: {
      forceManual?: boolean;
      urlOverride?: string;
      freshnessBaseline?: VehicleMaintenanceState;
      useLatestOnPush?: boolean;
    }
  ): Promise<{ ok: boolean; message: string }> {
    const targetUrl = (options?.urlOverride ?? gasUrlRef.current).trim();
    if (!targetUrl) {
      return { ok: false, message: 'กรุณาวาง URL ของ Google Apps Script Web App ก่อน' };
    }
    if (!options?.forceManual && !isUsableGasWebhookUrl(targetUrl)) {
      return { ok: false, message: 'URL ของ Google Apps Script Web App ไม่ถูกต้อง' };
    }
    if (!isValidGasWebhookUrl(targetUrl)) {
      const msg = 'URL ของ Google Apps Script Web App ไม่ถูกต้อง';
      setGasSyncStatus('error');
      setGasSyncError(msg);
      return { ok: false, message: msg };
    }

    const isManual = Boolean(options?.forceManual);
    const startAdoptionGen = sheetAdoptionGenRef.current;
    const baseline = options?.freshnessBaseline ?? nextState;

    // ต่อคิวหลังงาน Sheets ก่อนหน้า: รอให้จบก่อน แล้วค่อยตรวจสอบ/ส่งของตัวเอง
    // ผลที่คืนคือผลของ push ตัวเองจริง ๆ (ไม่ใช่แค่ "กำลังรอ")
    const run = gasPushChainRef.current.then(async () => {
      if (!isManual && sheetAdoptionGenRef.current !== startAdoptionGen) {
        return { ok: true, message: 'ใช้ข้อมูลล่าสุดจาก Google Sheets แล้ว' };
      }

      const resolveStateToPush = () =>
        options?.useLatestOnPush && latestStateRef.current !== baseline
          ? latestStateRef.current
          : nextState;

      const initialCandidate = isManual ? nextState : resolveStateToPush();
      const initialSig = `${targetUrl}\n${JSON.stringify(initialCandidate)}`;
      if (!isManual && lastMirroredSigRef.current === initialSig) {
        return { ok: true, message: 'ส่งข้อมูลขึ้น Google Sheets สำเร็จเรียบร้อยแล้ว' };
      }

      setGasSyncStatus('syncing');
      setGasSyncError(null);

      try {
        if (!isManual) {
          const check = await checkSheetFreshnessAndAdopt(targetUrl, baseline);
          if (check.ahead) {
            return {
              ok: true,
              message: 'พบข้อมูลใหม่กว่าใน Google Sheets จึงดึงมาใช้แทนการส่งทับ',
            };
          }
        }

        const stateToPush = isManual ? nextState : resolveStateToPush();
        const sig = `${targetUrl}\n${JSON.stringify(stateToPush)}`;
        if (!isManual && lastMirroredSigRef.current === sig) {
          setGasSyncStatus('synced');
          setGasSyncError(null);
          return { ok: true, message: 'ส่งข้อมูลขึ้น Google Sheets สำเร็จเรียบร้อยแล้ว' };
        }

        await pushToGoogleSheets(targetUrl, stateToPush);
        lastMirroredSigRef.current = sig;
        const nowIso = new Date().toISOString();
        setGasSyncStatus('synced');
        setGasSyncError(null);
        setGasLastDirection('push');
        setGasLastSyncAt(nowIso);
        saveGasLastSyncAt(nowIso);
        return { ok: true, message: 'ส่งข้อมูลขึ้น Google Sheets สำเร็จเรียบร้อยแล้ว' };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'เชื่อมต่อไม่สำเร็จ';
        setGasSyncStatus('error');
        setGasSyncError(msg);
        return { ok: false, message: `เชื่อมต่อไม่สำเร็จ: ${msg}` };
      }
    });
    // เก็บคิวไว้โดยไม่ให้ error หลุดมาทำลายลูกโซ่
    gasPushChainRef.current = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  function commitState(
    next: VehicleMaintenanceState,
    options?: {
      autoPush?: boolean;
      skipMirrorPush?: boolean;
      freshnessBaseline?: VehicleMaintenanceState;
      useLatestOnPush?: boolean;
    }
  ) {
    const previous = options?.freshnessBaseline ?? latestStateRef.current;
    latestStateRef.current = next;
    setState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage errors
    }
    if (!options?.skipMirrorPush) {
      const targetUrl = gasUrlRef.current.trim();
      if (targetUrl && isUsableGasWebhookUrl(targetUrl)) {
        void triggerBackgroundGasPush(next, {
          urlOverride: targetUrl,
          freshnessBaseline: previous,
          useLatestOnPush: options?.useLatestOnPush,
        }).catch(() => {});
      }
    }
  }

  useEffect(() => {
    applyThemeToBody(theme);
  }, [theme]);

  function handleToggleTheme() {
    setTheme((prev) => {
      const next: ThemeMode = prev === 'dark' ? 'light' : 'dark';
      saveThemePreference(next);
      applyThemeToBody(next);
      return next;
    });
  }

  useEffect(() => {
    const handleGmpQuota = () => setGmpQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', handleGmpQuota);
    return () => window.removeEventListener('gmp-quota-exceeded', handleGmpQuota);
  }, []);

  useEffect(() => {
    void testFirestoreConnection();
    const unsubAuth = subscribeAuthUser((user) => {
      setAuthUser(user);
      setAuthReady(true);
    });
    return () => unsubAuth();
  }, []);

  useEffect(() => {
    return () => {
      if (gasUrlSaveTimerRef.current !== null) {
        clearTimeout(gasUrlSaveTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!authReady) return;
    let active = true;
    const nextUid = authUser?.uid ?? null;
    if (prevAuthUidRef.current !== null && prevAuthUidRef.current !== nextUid) {
      lastSavedRemoteGasUrlRef.current = null;
      hasFirstFirestoreSnapshotRef.current = false;
      gasConfigLoadedRef.current = false;
      startupFreshnessCheckedKeyRef.current = null;
      lastMirroredSigRef.current = null;
    }
    prevAuthUidRef.current = nextUid;

    if (!authUser) {
      setCloudSyncStatus('local');
      setCloudSyncError(null);
      apiFetch('/api/maintenance')
        .then((res) => {
          if (!res.ok) throw new Error('Network error');
          return res.json() as Promise<VehicleMaintenanceState>;
        })
        .then((remoteState) => {
          if (!active) return;
          const localCached = readCachedLocalState();
          // Protect local edits if the ephemeral server container reset back to seed data
          const baseState =
            localCached && isIdenticalToSeed(remoteState) && !isIdenticalToSeed(localCached)
              ? localCached
              : remoteState;
          const reconciled = reconcileFuelLogsWithOdometer(baseState.fuelLogs, {
            odometerLogs: baseState.odometerLogs,
          });
          const nextState =
            reconciled.changedLogs.length > 0
              ? { ...baseState, fuelLogs: reconciled.logs }
              : baseState;
          commitState(nextState, { skipMirrorPush: true });
          if (baseState === localCached || reconciled.changedLogs.length > 0) {
            void apiFetch('/api/sync-import', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ fullState: nextState }),
            }).catch(() => {});
          }
        })
        .catch(() => {
          // Fallback already initialized from localStorage or SEED_VEHICLE_STATE
        })
        .finally(() => {
          if (active) setLoading(false);
        });

      return () => {
        active = false;
      };
    }

    let unsubscribeFirestore: (() => void) | null = null;
    setCloudSyncStatus('connecting');
    setCloudSyncError(null);

    async function startFirestoreSync() {
      let initialFallback = latestStateRef.current;
      if (isIdenticalToSeed(initialFallback)) {
        try {
          const res = await apiFetch('/api/maintenance');
          if (res.ok) {
            const serverState = (await res.json()) as VehicleMaintenanceState;
            if (!isIdenticalToSeed(serverState)) {
              initialFallback = serverState;
            }
          }
        } catch {
          // Ignore server fallback errors and proceed with local state
        }
      }
      if (!active || !authUser) return;

      hasFirstFirestoreSnapshotRef.current = false;
      gasConfigLoadedRef.current = false;
      const configLoadGen = ++gasConfigLoadGenRef.current;
      void fsLoadGasWebhookUrl(authUser.uid)
        .then((remoteUrl) => {
          if (!active || gasConfigLoadGenRef.current !== configLoadGen) return;
          const normalized = (remoteUrl ?? '').trim();
          lastSavedRemoteGasUrlRef.current = normalized;
          if (!normalized) return;

          const saved = saveGasWebhookUrl(normalized);
          gasUrlRef.current = saved;
          setGasUrl(saved);
          setGasSyncError(null);
          setGasSyncStatus((prev) =>
            prev === 'unconfigured' || prev === 'error'
              ? loadGasLastSyncAt()
                ? 'synced'
                : 'idle'
              : prev
          );
        })
        .catch(() => {
          // Never block Firestore sync if optional config/app doc cannot be read
        })
        .finally(() => {
          if (!active) return;
          gasConfigLoadedRef.current = true;
          setGasFreshnessTick((tick) => tick + 1);
        });

      let isFirstSnapshot = true;
      unsubscribeFirestore = ensureSeededAndSubscribeToVehicle(
        authUser.uid,
        initialFallback,
        (remoteState) => {
          if (!active) return;
          const reconciled = reconcileFuelLogsWithOdometer(remoteState.fuelLogs, {
            odometerLogs: remoteState.odometerLogs,
          });
          const effectiveRemote: VehicleMaintenanceState =
            reconciled.changedLogs.length > 0
              ? { ...remoteState, fuelLogs: reconciled.logs }
              : remoteState;

          const wasFirstSnapshot = isFirstSnapshot;
          isFirstSnapshot = false;
          commitState(effectiveRemote, { skipMirrorPush: true });
          setCloudSyncStatus('synced');
          setCloudSyncError(null);
          setLoading(false);
          if (wasFirstSnapshot) {
            hasFirstFirestoreSnapshotRef.current = true;
            setGasFreshnessTick((tick) => tick + 1);
          }

          const sig = remoteState.fuelLogs.map((l) => `${l.id}:${l.odometer}:${l.distance}`).join('|');
          if (
            reconciled.changedLogs.length > 0 &&
            autoReconciledSigRef.current !== sig &&
            authUser
          ) {
            autoReconciledSigRef.current = sig;
            void fsBatchUpdateFuelLogs(authUser.uid, reconciled.changedLogs).catch(() => {});
          }

          void apiFetch('/api/sync-import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fullState: effectiveRemote }),
          }).catch(() => {});
        },
        (err) => {
          if (!active) return;
          setCloudSyncStatus('error');
          setCloudSyncError(formatCloudErrorMessage(err));
          setLoading(false);
        }
      );
    }

    void startFirestoreSync();

    return () => {
      active = false;
      unsubscribeFirestore?.();
    };
  }, [authReady, authUser, cloudReconnectTick]);

  useEffect(() => {
    if (!authUser || loading || cloudSyncStatus !== 'synced') return;
    if (!hasFirstFirestoreSnapshotRef.current || !gasConfigLoadedRef.current) return;
    const targetUrl = gasUrlRef.current.trim();
    if (!targetUrl || !isUsableGasWebhookUrl(targetUrl)) return;
    const checkKey = `${authUser.uid}\n${targetUrl}`;
    if (startupFreshnessCheckedKeyRef.current === checkKey) return;
    startupFreshnessCheckedKeyRef.current = checkKey;

    const expectedUid = authUser.uid;
    const run = gasPushChainRef.current.then(async () => {
      if (authUserRef.current?.uid !== expectedUid) return;
      try {
        await checkSheetFreshnessAndAdopt(targetUrl, latestStateRef.current);
      } catch {
        // Never block Firestore sync or UI if startup freshness check fails
      }
    });
    gasPushChainRef.current = run.then(
      () => undefined,
      () => undefined
    );
  }, [authUser, cloudSyncStatus, gasFreshnessTick, loading]);

  async function handleConnectCloud() {
    setCloudSyncError(null);
    setCloudSyncStatus('connecting');
    try {
      await googleSignIn();
      setCloudReconnectTick((tick) => tick + 1);
    } catch (err) {
      setCloudSyncStatus('error');
      setCloudSyncError(formatCloudErrorMessage(err));
    }
  }

  async function handleDisconnectCloud() {
    if (gasUrlSaveTimerRef.current !== null) {
      clearTimeout(gasUrlSaveTimerRef.current);
      gasUrlSaveTimerRef.current = null;
    }
    lastSavedRemoteGasUrlRef.current = null;
    hasFirstFirestoreSnapshotRef.current = false;
    gasConfigLoadedRef.current = false;
    startupFreshnessCheckedKeyRef.current = null;
    lastMirroredSigRef.current = null;
    await logoutGoogle();
    setCloudSyncStatus('local');
    setCloudSyncError(null);
  }

  async function handleQuickUpdateOdometer(odometer: number) {
    await handleAddOdometerLog({
      odometer,
      date: getTodayIsoDate(),
      source: 'อัปเดตผ่านหน้าเว็บ',
    });
  }

  async function handleUpdateFuelGauge(fuelPercent: number) {
    if (authUser) {
      const baseline = latestStateRef.current;
      try {
        await fsUpdateFuelGauge(authUser.uid, fuelPercent);
        mirrorSignedInEdit(baseline, {
          ...baseline,
          vehicle: { ...baseline.vehicle, fuelPercent },
        });
        return;
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }
    try {
      const res = await apiFetch('/api/fuel-gauge', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fuelPercent }),
      });
      if (!res.ok) throw new Error('Failed to update gauge');
      const next = (await res.json()) as VehicleMaintenanceState;
      commitState(next, { autoPush: true });
    } catch {
      commitState(
        {
          ...state,
          vehicle: { ...state.vehicle, fuelPercent },
        },
        { autoPush: true }
      );
    }
  }

  async function handleAddOdometerLog(payload: {
    odometer: number;
    date: string;
    source: string;
    note?: string;
  }) {
    if (authUser) {
      const baseline = latestStateRef.current;
      try {
        await fsUpdateOdometer(authUser.uid, payload);
        mirrorSignedInEdit(baseline, {
          ...baseline,
          vehicle: {
            ...baseline.vehicle,
            currentOdometer: payload.odometer,
            lastUpdatedDate: payload.date,
            lastUpdatedSource: payload.source,
          },
          odometerLogs: [
            {
              id: `odo-${Date.now()}`,
              date: payload.date,
              odometer: payload.odometer,
              source: payload.source,
              note: payload.note,
            },
            ...baseline.odometerLogs,
          ],
        });
        return;
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }
    try {
      const res = await apiFetch('/api/odometer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error('Failed to save');
      const next = (await res.json()) as VehicleMaintenanceState;
      commitState(next, { autoPush: true });
    } catch {
      commitState(
        {
          ...state,
          vehicle: {
            ...state.vehicle,
            currentOdometer: payload.odometer,
            lastUpdatedDate: payload.date,
            lastUpdatedSource: payload.source,
          },
          odometerLogs: [
            {
              id: `odo-${Date.now()}`,
              date: payload.date,
              odometer: payload.odometer,
              source: payload.source,
              note: payload.note,
            },
            ...state.odometerLogs,
          ],
        },
        { autoPush: true }
      );
    }
  }

  async function handleSaveFuelLog(payload: {
    id?: string;
    date: string;
    odometer: number;
    amount: number;
    pricePerLiter: number;
    liters: number;
    distance: number;
    kml?: number;
    note: string;
    newFuelPercent?: number;
  }) {
    if (payload.id) {
      const existing = state.fuelLogs.find((l) => l.id === payload.id);
      const updatedEntry: FuelLogEntry = {
        id: payload.id,
        date: payload.date,
        odometer: payload.odometer,
        distance: payload.distance,
        amount: payload.amount,
        liters: Number(payload.liters.toFixed(3)),
        pricePerLiter: Number(payload.pricePerLiter.toFixed(2)),
        kml:
          typeof payload.kml === 'number'
            ? Number(payload.kml.toFixed(2))
            : payload.distance > 0 && payload.liters > 0
              ? Number((payload.distance / payload.liters).toFixed(2))
              : existing?.kml ?? 0,
        note: payload.note,
      };

      if (authUser) {
        const baseline = latestStateRef.current;
        try {
          await fsUpdateFuelLog(authUser.uid, updatedEntry);
          mirrorSignedInEdit(baseline, {
            ...baseline,
            fuelLogs: baseline.fuelLogs.map((l) =>
              l.id === payload.id ? updatedEntry : l
            ),
          });
          return;
        } catch (err) {
          setCloudSyncError(formatCloudErrorMessage(err));
        }
      }

      try {
        const res = await apiFetch(`/api/fuel-logs/${payload.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updatedEntry),
        });
        if (!res.ok) throw new Error('Failed to update fuel log');
        const next = (await res.json()) as VehicleMaintenanceState;
        commitState(next, { autoPush: true });
      } catch {
        commitState(
          {
            ...state,
            fuelLogs: state.fuelLogs.map((l) =>
              l.id === payload.id ? updatedEntry : l
            ),
          },
          { autoPush: true }
        );
      }
      return;
    }

    const kml =
      payload.distance > 0 && payload.liters > 0
        ? Number((payload.distance / payload.liters).toFixed(2))
        : 0;
    const newEntry: FuelLogEntry = {
      id: `fuel-${Date.now()}`,
      date: payload.date,
      odometer: payload.odometer,
      distance: payload.distance,
      amount: payload.amount,
      liters: payload.liters,
      pricePerLiter: payload.pricePerLiter,
      kml,
      note: payload.note,
    };

    if (authUser) {
      const baseline = latestStateRef.current;
      try {
        await fsAddFuelLog(authUser.uid, newEntry, {
          updateVehicleOdo: payload.odometer > baseline.vehicle.currentOdometer,
          newFuelPercent: payload.newFuelPercent,
        });
        mirrorSignedInEdit(baseline, {
          ...baseline,
          vehicle: {
            ...baseline.vehicle,
            currentOdometer: Math.max(baseline.vehicle.currentOdometer, payload.odometer),
            fuelPercent:
              payload.newFuelPercent !== undefined
                ? payload.newFuelPercent
                : baseline.vehicle.fuelPercent,
          },
          fuelLogs: [...baseline.fuelLogs, newEntry],
        });
        return;
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }

    try {
      const res = await apiFetch('/api/fuel-logs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error('Failed to add fuel log');
      const next = (await res.json()) as VehicleMaintenanceState;
      commitState(next, { autoPush: true });
    } catch {
      commitState(
        {
          ...state,
          vehicle: {
            ...state.vehicle,
            currentOdometer: Math.max(state.vehicle.currentOdometer, payload.odometer),
            fuelPercent:
              payload.newFuelPercent !== undefined
                ? payload.newFuelPercent
                : state.vehicle.fuelPercent,
          },
          fuelLogs: [...state.fuelLogs, newEntry],
        },
        { autoPush: true }
      );
    }
  }

  async function handleDeleteFuelLog(id: string) {
    if (authUser) {
      const baseline = latestStateRef.current;
      try {
        await fsDeleteFuelLog(authUser.uid, id);
        mirrorSignedInEdit(baseline, {
          ...baseline,
          fuelLogs: baseline.fuelLogs.filter((l) => l.id !== id),
        });
        return;
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }
    try {
      const res = await apiFetch(`/api/fuel-logs/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Failed to delete fuel log');
      const next = (await res.json()) as VehicleMaintenanceState;
      commitState(next, { autoPush: true });
    } catch {
      commitState(
        {
          ...state,
          fuelLogs: state.fuelLogs.filter((l) => l.id !== id),
        },
        { autoPush: true }
      );
    }
  }

  async function handleRecalculateAllFuelLogs() {
    const result = reconcileFuelLogsWithOdometer(state.fuelLogs, {
      odometerLogs: state.odometerLogs,
      forceRecalculateAllKml: true,
    });
    if (result.changedLogs.length === 0) return;

    const baseline = latestStateRef.current;
    if (authUser) {
      try {
        await fsBatchUpdateFuelLogs(authUser.uid, result.changedLogs);
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }

    const nextState: VehicleMaintenanceState = {
      ...state,
      fuelLogs: result.logs,
    };
    commitState(nextState, {
      autoPush: true,
      freshnessBaseline: baseline,
      useLatestOnPush: Boolean(authUser),
    });
    void apiFetch('/api/sync-import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullState: nextState }),
    }).catch(() => {});
  }

  async function handleSaveService(payload: {
    id?: string;
    date: string;
    title: string;
    category: ServiceCategory;
    scheduleKey?: ScheduleKey;
    odometer: number;
    partsCost: number;
    laborCost: number;
    intervalKm: number | null;
    notes: string;
    revisionNote?: string;
  }) {
    const isEdit = Boolean(payload.id);
    const record: ServiceRecord = {
      id: payload.id ?? `srv-${Date.now()}`,
      date: payload.date,
      title: payload.title,
      category: payload.category,
      scheduleKey: payload.scheduleKey,
      odometer: payload.odometer,
      partsCost: payload.partsCost,
      laborCost: payload.laborCost,
      totalCost: payload.partsCost + payload.laborCost,
      intervalKm: payload.intervalKm,
      notes: payload.notes,
      revisionNote: payload.revisionNote,
    };

    if (authUser) {
      const baseline = latestStateRef.current;
      try {
        const shouldBumpOdo = !isEdit && record.odometer > baseline.vehicle.currentOdometer;
        await fsSaveService(authUser.uid, record, isEdit, shouldBumpOdo);
        mirrorSignedInEdit(baseline, {
          ...baseline,
          vehicle: shouldBumpOdo
            ? { ...baseline.vehicle, currentOdometer: record.odometer }
            : baseline.vehicle,
          services: isEdit
            ? baseline.services.map((s) => (s.id === record.id ? record : s))
            : [record, ...baseline.services],
        });
        return;
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }

    if (payload.id) {
      try {
        const res = await apiFetch(`/api/services/${payload.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error('Failed to update');
        const next = (await res.json()) as VehicleMaintenanceState;
        commitState(next, { autoPush: true });
      } catch {
        commitState(
          {
            ...state,
            services: state.services.map((s) =>
              s.id === payload.id
                ? {
                    ...s,
                    ...payload,
                    id: s.id,
                    totalCost: payload.partsCost + payload.laborCost,
                  }
                : s
            ),
          },
          { autoPush: true }
        );
      }
      return;
    }

    try {
      const res = await apiFetch('/api/services', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error('Failed to create');
      const next = (await res.json()) as VehicleMaintenanceState;
      commitState(next, { autoPush: true });
    } catch {
      commitState(
        {
          ...state,
          services: [record, ...state.services],
        },
        { autoPush: true }
      );
    }
  }

  async function handleResetCycle(serviceId: string) {
    const todayIso = getTodayIsoDate();
    const revisionNote = `รีเซ็ตรอบใหม่ที่เลขไมล์ ${state.vehicle.currentOdometer.toLocaleString('th-TH')} กม.`;
    if (authUser) {
      const baseline = latestStateRef.current;
      try {
        await fsResetServiceCycle(
          authUser.uid,
          serviceId,
          todayIso,
          baseline.vehicle.currentOdometer,
          revisionNote
        );
        mirrorSignedInEdit(baseline, {
          ...baseline,
          services: baseline.services.map((s) =>
            s.id === serviceId
              ? {
                  ...s,
                  date: todayIso,
                  odometer: baseline.vehicle.currentOdometer,
                  revisionNote,
                }
              : s
          ),
        });
        return;
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }
    try {
      const res = await apiFetch(`/api/services/${serviceId}/reset-cycle`, {
        method: 'POST',
      });
      if (!res.ok) throw new Error('Failed to reset cycle');
      const next = (await res.json()) as VehicleMaintenanceState;
      commitState(next, { autoPush: true });
    } catch {
      commitState(
        {
          ...state,
          services: state.services.map((s) =>
            s.id === serviceId
              ? {
                  ...s,
                  date: todayIso,
                  odometer: state.vehicle.currentOdometer,
                  revisionNote,
                }
              : s
          ),
        },
        { autoPush: true }
      );
    }
  }

  async function handleDeleteService(id: string) {
    if (authUser) {
      const baseline = latestStateRef.current;
      try {
        await fsDeleteService(authUser.uid, id);
        mirrorSignedInEdit(baseline, {
          ...baseline,
          services: baseline.services.filter((s) => s.id !== id),
        });
        return;
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }
    try {
      const res = await apiFetch(`/api/services/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Failed to delete');
      const next = (await res.json()) as VehicleMaintenanceState;
      commitState(next, { autoPush: true });
    } catch {
      commitState(
        {
          ...state,
          services: state.services.filter((s) => s.id !== id),
        },
        { autoPush: true }
      );
    }
  }

  async function handleSaveLegalDocument(docItem: LegalDocuments, isEdit: boolean) {
    if (authUser) {
      const baseline = latestStateRef.current;
      try {
        await fsSaveLegalDocument(authUser.uid, docItem, isEdit);
        const existingDocs = baseline.legalDocuments ?? [];
        const nextDocs = isEdit
          ? existingDocs.map((d) => (d.id === docItem.id ? docItem : d))
          : [docItem, ...existingDocs];
        mirrorSignedInEdit(baseline, {
          ...baseline,
          legalDocuments: [...nextDocs].sort((a, b) =>
            a.expiryDate.localeCompare(b.expiryDate)
          ),
        });
        return;
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }

    const endpoint = isEdit ? `/api/legal-documents/${docItem.id}` : '/api/legal-documents';
    const method = isEdit ? 'PATCH' : 'POST';
    try {
      const res = await apiFetch(endpoint, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(docItem),
      });
      if (!res.ok) throw new Error('Failed to save legal document');
      const next = (await res.json()) as VehicleMaintenanceState;
      commitState(next, { autoPush: true });
    } catch {
      const existingDocs = state.legalDocuments ?? [];
      const nextDocs = isEdit
        ? existingDocs.map((d) => (d.id === docItem.id ? docItem : d))
        : [docItem, ...existingDocs];
      commitState(
        {
          ...state,
          legalDocuments: [...nextDocs].sort((a, b) =>
            a.expiryDate.localeCompare(b.expiryDate)
          ),
        },
        { autoPush: true }
      );
    }
  }

  async function handleDeleteLegalDocument(docId: string) {
    if (authUser) {
      const baseline = latestStateRef.current;
      try {
        await fsDeleteLegalDocument(authUser.uid, docId);
        mirrorSignedInEdit(baseline, {
          ...baseline,
          legalDocuments: (baseline.legalDocuments ?? []).filter((d) => d.id !== docId),
        });
        return;
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }

    try {
      const res = await apiFetch(`/api/legal-documents/${docId}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Failed to delete legal document');
      const next = (await res.json()) as VehicleMaintenanceState;
      commitState(next, { autoPush: true });
    } catch {
      commitState(
        {
          ...state,
          legalDocuments: (state.legalDocuments ?? []).filter((d) => d.id !== docId),
        },
        { autoPush: true }
      );
    }
  }

  async function handleUpdateScheduleInterval(key: string, intervalKm: number) {
    const nextIntervals = {
      ...state.scheduleIntervals,
      [key]: intervalKm,
    };
    if (authUser) {
      const baseline = latestStateRef.current;
      try {
        await fsUpdateScheduleIntervals(authUser.uid, nextIntervals);
        mirrorSignedInEdit(baseline, {
          ...baseline,
          scheduleIntervals: nextIntervals,
        });
        return;
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }
    try {
      const res = await apiFetch(`/api/schedules/${key}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intervalKm }),
      });
      if (!res.ok) throw new Error('Failed to update interval');
      const next = (await res.json()) as VehicleMaintenanceState;
      commitState(next, { autoPush: true });
    } catch {
      commitState(
        {
          ...state,
          scheduleIntervals: nextIntervals,
        },
        { autoPush: true }
      );
    }
  }

  async function handleImportCloudState(
    cloudPayload: unknown,
    options?: { skipMirrorPush?: boolean; dedup?: boolean }
  ): Promise<{
    state: VehicleMaintenanceState;
    addedFuelCount: number;
    addedServiceCount: number;
    updatedOdometer: boolean;
  }> {
    const activeUser = authUserRef.current;
    const currentBaseline = latestStateRef.current;
    const localMerge = mergeSheetsPayloadIntoState(currentBaseline, cloudPayload);

    let next: VehicleMaintenanceState;
    if (activeUser) {
      // เมื่อเชื่อมต่อ Firestore แล้ว ให้ผสานข้อมูลกับสถานะล่าสุดจาก Firestore โดยตรง
      next = localMerge.state;
    } else {
      try {
        const res = await apiFetch('/api/sync-import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cloudPayload),
        });
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          if (res.status === 400 && err.error) {
            throw new Error(err.error);
          }
          throw new ServerUnavailableError();
        }
        next = (await res.json()) as VehicleMaintenanceState;
      } catch (err) {
        if (!(err instanceof ServerUnavailableError)) {
          throw err;
        }
        next = localMerge.state;
      }
    }

    const deduped = options?.dedup === false ? next : dedupAdoptedState(next);
    const reconciled = reconcileFuelLogsWithOdometer(deduped.fuelLogs, {
      odometerLogs: deduped.odometerLogs,
    });
    const normalizedNext: VehicleMaintenanceState = {
      ...deduped,
      vehicle: {
        ...deduped.vehicle,
        imageUrl: normalizeVehicleImageUrl(deduped.vehicle.imageUrl),
      },
      fuelLogs: reconciled.changedLogs.length > 0 ? reconciled.logs : deduped.fuelLogs,
    };

    if (activeUser) {
      try {
        await fsCreateOrResetVehicleWithBatch(activeUser.uid, currentBaseline, normalizedNext);
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }
    commitState(normalizedNext, { skipMirrorPush: options?.skipMirrorPush ?? true });
    return {
      state: normalizedNext,
      addedFuelCount: localMerge.addedFuelCount,
      addedServiceCount: localMerge.addedServiceCount,
      updatedOdometer: localMerge.updatedOdometer,
    };
  }

  async function handleApplyDrivePatch(patch: ImportedVehiclePatch) {
    const baseline = latestStateRef.current;
    const next = mergeImportedPatch(baseline, patch);
    if (authUser) {
      try {
        await fsCreateOrResetVehicleWithBatch(authUser.uid, baseline, next);
        commitState(next, { freshnessBaseline: baseline, useLatestOnPush: true });
        void apiFetch('/api/sync-import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fullState: next }),
        }).catch(() => {});
        return;
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }

    try {
      const res = await apiFetch('/api/drive-apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ patch }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error ?? 'อัปเดตข้อมูลไม่สำเร็จ');
      }
      const serverNext = (await res.json()) as VehicleMaintenanceState;
      commitState(serverNext, { autoPush: true, freshnessBaseline: baseline });
    } catch {
      commitState(next, { autoPush: true, freshnessBaseline: baseline });
    }
  }

  async function handleResetSeed() {
    const baseline = latestStateRef.current;
    let firestoreSucceeded = false;
    if (authUser) {
      try {
        await fsCreateOrResetVehicleWithBatch(authUser.uid, baseline, SEED_VEHICLE_STATE);
        firestoreSucceeded = true;
      } catch (err) {
        setCloudSyncError(formatCloudErrorMessage(err));
      }
    }
    try {
      const res = await apiFetch('/api/reset', { method: 'POST' });
      if (!res.ok) throw new Error('Failed to reset');
      const next = (await res.json()) as VehicleMaintenanceState;
      commitState(next, {
        autoPush: !firestoreSucceeded,
        freshnessBaseline: baseline,
        useLatestOnPush: firestoreSucceeded,
      });
    } catch {
      commitState(SEED_VEHICLE_STATE, {
        autoPush: !firestoreSucceeded,
        freshnessBaseline: baseline,
        useLatestOnPush: firestoreSucceeded,
      });
    } finally {
      setConfirmReset(false);
    }
  }

  function handleChangeGasUrl(nextRawUrl: string) {
    gasConfigLoadGenRef.current += 1;
    const saved = saveGasWebhookUrl(nextRawUrl);
    gasUrlRef.current = saved;
    setGasUrl(saved);
    setGasSyncError(null);
    if (!saved) {
      setGasSyncStatus('unconfigured');
    } else if (gasSyncStatus === 'unconfigured' || gasSyncStatus === 'error') {
      setGasSyncStatus(gasLastSyncAt ? 'synced' : 'idle');
    }

    if (gasUrlSaveTimerRef.current !== null) {
      clearTimeout(gasUrlSaveTimerRef.current);
    }
    gasUrlSaveTimerRef.current = setTimeout(() => {
      gasUrlSaveTimerRef.current = null;
      persistGasUrl(saved);
    }, 1000);
  }

  function handleToggleGasAutoSync(enabled: boolean) {
    saveGasAutoSyncEnabled(enabled);
    setGasAutoSyncEnabled(enabled);
  }

  async function handleManualGasSync(
    direction: 'push' | 'pull',
    urlOverride?: string
  ): Promise<{ ok: boolean; message: string }> {
    const targetUrl = (urlOverride ?? gasUrl).trim();
    if (!targetUrl) {
      return { ok: false, message: 'กรุณาวาง URL ของ Google Apps Script Web App ก่อน' };
    }

    if (gasUrlSaveTimerRef.current !== null) {
      clearTimeout(gasUrlSaveTimerRef.current);
      gasUrlSaveTimerRef.current = null;
    }
    persistGasUrl(targetUrl);

    if (direction === 'push') {
      return triggerBackgroundGasPush(latestStateRef.current, {
        forceManual: true,
        urlOverride: targetUrl,
      });
    }

    setGasSyncStatus('syncing');
    setGasSyncError(null);
    try {
      const { hasData, data } = await pullFromGoogleSheets(targetUrl);
      let importSummary = {
        addedFuelCount: 0,
        addedServiceCount: 0,
        updatedOdometer: false,
      };
      if (hasData) {
        const importResult = await handleImportCloudState(data, {
          skipMirrorPush: true,
          dedup: true,
        });
        importSummary = importResult;
        sheetAdoptionGenRef.current += 1;
        lastMirroredSigRef.current = `${targetUrl}\n${JSON.stringify(importResult.state)}`;
      }
      const nowIso = new Date().toISOString();
      setGasSyncStatus('synced');
      setGasSyncError(null);
      setGasLastDirection('pull');
      setGasLastSyncAt(nowIso);
      saveGasLastSyncAt(nowIso);

      let successMessage = hasData
        ? 'ดึงข้อมูลจาก Google Sheets ลงแดชบอร์ดสำเร็จแล้ว'
        : 'เชื่อมต่อ Google Sheets สำเร็จ (ยังไม่มีข้อมูลใหม่ในชีต)';
      if (importSummary.addedFuelCount > 0 || importSummary.addedServiceCount > 0) {
        const parts: string[] = [];
        if (importSummary.addedFuelCount > 0) {
          parts.push(`เติมน้ำมัน +${importSummary.addedFuelCount} รอบ`);
        }
        if (importSummary.addedServiceCount > 0) {
          parts.push(`ซ่อมบำรุง +${importSummary.addedServiceCount} รายการ`);
        }
        successMessage = `ดึงข้อมูลจาก Google Sheets สำเร็จ (เพิ่มรายการใหม่: ${parts.join(', ')}${
          importSummary.updatedOdometer ? ' และอัปเดตเลขไมล์ล่าสุดแล้ว' : ''
        })`;
      }

      return {
        ok: true,
        message: successMessage,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'เชื่อมต่อไม่สำเร็จ';
      setGasSyncStatus('error');
      setGasSyncError(msg);
      return { ok: false, message: `เชื่อมต่อไม่สำเร็จ: ${msg}` };
    }
  }

  const schedules = buildMaintenanceSchedules(
    state.services,
    state.vehicle.currentOdometer,
    state.scheduleIntervals,
    notificationPrefs.thresholdKm
  );
  const maintenanceAlerts = evaluateMaintenanceAlerts(
    state.services,
    state.vehicle.currentOdometer,
    state.scheduleIntervals,
    notificationPrefs.thresholdKm
  );
  const legalDocuments = state.legalDocuments ?? [];
  const legalDocumentAlerts = evaluateLegalDocumentAlerts(legalDocuments);
  const unacknowledgedAlerts = maintenanceAlerts.filter(
    (a) => !notificationPrefs.dismissedAlertIds.includes(a.id)
  );
  const fuelStats = computeFuelAnalytics(
    state.fuelLogs,
    state.vehicle.fuelPercent,
    state.vehicle.tankCapacityLiters
  );
  const costSummary = computeCostSummary(state.services, state.fuelLogs);
  const fleetBanner = computeFleetHealthBanner(
    schedules,
    state.services,
    state.vehicle.currentOdometer,
    state.scheduleIntervals,
    notificationPrefs.thresholdKm
  );

  useEffect(() => {
    if (
      loading ||
      !notificationPrefs.browserEnabled ||
      browserPermission !== 'granted' ||
      maintenanceAlerts.length === 0
    ) {
      return;
    }
    const updatedSent = dispatchBrowserMaintenanceNotifications(
      maintenanceAlerts,
      notificationPrefs.sentBrowserKeys
    );
    if (updatedSent !== notificationPrefs.sentBrowserKeys) {
      updateNotificationPrefs((prev) => ({
        ...prev,
        sentBrowserKeys: updatedSent,
      }));
    }
  }, [
    loading,
    maintenanceAlerts,
    notificationPrefs.browserEnabled,
    notificationPrefs.sentBrowserKeys,
    browserPermission,
  ]);

  function handleJumpToSchedule() {
    if (activeTab !== 'overview' && activeTab !== 'maintenance') {
      setActiveTab('maintenance');
    }
    window.setTimeout(() => {
      document
        .getElementById('schedule-heading')
        ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  }

  async function handleRequestBrowserPermission() {
    const nextPerm = await requestBrowserNotificationPermission();
    setBrowserPermission(nextPerm);
    if (nextPerm === 'granted') {
      updateNotificationPrefs((prev) => {
        const updatedSent =
          maintenanceAlerts.length > 0
            ? dispatchBrowserMaintenanceNotifications(
                maintenanceAlerts,
                prev.sentBrowserKeys
              )
            : prev.sentBrowserKeys;
        return {
          ...prev,
          browserEnabled: true,
          sentBrowserKeys: updatedSent,
        };
      });
    }
  }

  function handleDismissAlert(alertId: string) {
    updateNotificationPrefs((prev) => ({
      ...prev,
      dismissedAlertIds: prev.dismissedAlertIds.includes(alertId)
        ? prev.dismissedAlertIds
        : [...prev.dismissedAlertIds, alertId],
    }));
  }

  function handleDismissAllAlerts() {
    updateNotificationPrefs((prev) => ({
      ...prev,
      dismissedAlertIds: Array.from(
        new Set([
          ...prev.dismissedAlertIds,
          ...maintenanceAlerts.map((a) => a.id),
        ])
      ),
    }));
  }

  function handleRestoreDismissedAlerts() {
    updateNotificationPrefs((prev) => ({
      ...prev,
      dismissedAlertIds: [],
    }));
  }

  function handleAskAiAboutTrip(estimate: TripPlanEstimate) {
    setActiveTripEstimate(estimate);
    setAiDrawerMode('chat');
    setPendingTripPrompt({
      id: Date.now(),
      text: `ช่วยวิเคราะห์ทริป "${estimate.routeLabel}" ระยะทางรวม ${estimate.totalDistanceKm.toLocaleString('th-TH')} กม. (ใช้น้ำมันประมาณ ${estimate.bufferedLitersNeeded.toFixed(1)} ลิตร, ค่าน้ำมันประมาณ ${estimate.estimatedFuelCostBaht.toLocaleString('th-TH')} บาท) ให้หน่อยครับว่าน้ำมันในถังตอนนี้ต้องแวะเติมช่วงไหน และต้องเช็กอะไหล่อะไรเป็นพิเศษก่อนเดินทางไหม?`,
    });
    setAiDrawerOpen(true);
  }

  return (
    <div id="top" className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 transition-colors duration-200">
      {gmpQuotaExceeded && (
        <div
          role="alert"
          className="bg-amber-50 dark:bg-amber-950/60 border-b border-amber-200 dark:border-amber-800/70 text-amber-900 dark:text-amber-200 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm"
        >
          <span>
            Google Maps Platform quota reached. If you are the app owner, visit{' '}
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-semibold text-amber-950 dark:text-amber-100 hover:text-amber-800 dark:hover:text-amber-200"
            >
              maps developer site
            </a>{' '}
            for instructions to update your account.
          </span>
        </div>
      )}
      <StatusBanner banner={fleetBanner} onViewSchedule={handleJumpToSchedule} />

      <TopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        onOpenAddFuel={() => {
          setOcrPrefill(null);
          setFuelModalOpen(true);
        }}
        onOpenAiAssistant={() => {
          setAiDrawerMode('chat');
          setAiDrawerOpen(true);
        }}
        alerts={maintenanceAlerts}
        legalAlerts={legalDocumentAlerts}
        unacknowledgedCount={unacknowledgedAlerts.length}
        dismissedAlertIds={notificationPrefs.dismissedAlertIds}
        thresholdKm={notificationPrefs.thresholdKm}
        browserEnabled={notificationPrefs.browserEnabled}
        browserPermission={browserPermission}
        onChangeThresholdKm={(km) =>
          updateNotificationPrefs((prev) => ({
            ...prev,
            thresholdKm: km,
          }))
        }
        onRequestBrowserPermission={handleRequestBrowserPermission}
        onToggleBrowserEnabled={(enabled) =>
          updateNotificationPrefs((prev) => ({
            ...prev,
            browserEnabled: enabled,
          }))
        }
        onTestBrowserNotification={() =>
          sendTestBrowserNotification(
            maintenanceAlerts,
            notificationPrefs.thresholdKm
          )
        }
        onDismissAlert={handleDismissAlert}
        onRestoreDismissedAlerts={handleRestoreDismissedAlerts}
        onJumpToSchedule={handleJumpToSchedule}
        onOpenLegalDocs={(docId) => {
          setLegalSelectedDocId(docId ?? null);
          setLegalModalOpen(true);
        }}
      />

      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-8">
        {loading ? (
          <div className="space-y-4" aria-busy="true" aria-label="กำลังโหลดข้อมูล">
            <div className="h-72 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl animate-pulse" />
            <div className="h-24 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl animate-pulse" />
          </div>
        ) : (
          <>
            {activeTab === 'overview' && (
              <>
                <VehicleHero
                  vehicle={state.vehicle}
                  fuelStats={fuelStats}
                  costSummary={costSummary}
                  schedules={schedules}
                  onQuickUpdateOdometer={handleQuickUpdateOdometer}
                  onUpdateFuelGauge={handleUpdateFuelGauge}
                  onOpenOcrModal={() => setOcrModalOpen(true)}
                  onOpenFuelModal={() => {
                    setOcrPrefill(null);
                    setFuelModalOpen(true);
                  }}
                  onOpenServiceModal={() => {
                    setEditingService(null);
                    setServiceModalOpen(true);
                  }}
                  onOpenSyncModal={() => setSyncModalOpen(true)}
                  onOpenDriveModal={() => setDriveModalOpen(true)}
                  onOpenLegalDocsModal={() => {
                    setLegalSelectedDocId(null);
                    setLegalModalOpen(true);
                  }}
                  onOpenFuelCalculator={() => setFuelCalculatorOpen(true)}
                  legalAlertCount={legalDocumentAlerts.length}
                  cloudUserEmail={authUser?.email ?? authUser?.displayName ?? null}
                  cloudSyncStatus={cloudSyncStatus}
                  cloudSyncError={cloudSyncError}
                  onConnectCloud={handleConnectCloud}
                  onDisconnectCloud={handleDisconnectCloud}
                />

                <LegalDocumentsDashboardCard
                  documents={legalDocuments}
                  onOpenModal={(docId) => {
                    setLegalSelectedDocId(docId ?? null);
                    setLegalModalOpen(true);
                  }}
                />

                <AnalyticsSection
                  fuelLogs={state.fuelLogs}
                  costSummary={costSummary}
                  services={state.services}
                  odometerLogs={state.odometerLogs}
                  isDark={theme === 'dark'}
                  onEditFuelLog={(log) => {
                    setOcrPrefill(null);
                    setEditingFuelLog(log);
                    setFuelModalOpen(true);
                  }}
                />

                <MonthlyMaintenanceChart
                  services={state.services}
                  isDark={theme === 'dark'}
                />

                <ScheduleSection
                  schedules={schedules}
                  currentOdometer={state.vehicle.currentOdometer}
                  alertThresholdKm={notificationPrefs.thresholdKm}
                  onUpdateInterval={handleUpdateScheduleInterval}
                  onResetCycle={handleResetCycle}
                />

                <FuelHistorySection
                  fuelLogs={state.fuelLogs}
                  odometerLogs={state.odometerLogs}
                  tankCapacityLiters={state.vehicle.tankCapacityLiters}
                  averageKml={fuelStats.avgKml}
                  onOpenAddFuel={() => {
                    setOcrPrefill(null);
                    setEditingFuelLog(null);
                    setFuelModalOpen(true);
                  }}
                  onEditFuelLog={(log) => {
                    setOcrPrefill(null);
                    setEditingFuelLog(log);
                    setFuelModalOpen(true);
                  }}
                  onDeleteFuelLog={handleDeleteFuelLog}
                  onRecalculateAllFuelLogs={handleRecalculateAllFuelLogs}
                />

                <TripPlannerSection
                  currentOdometer={state.vehicle.currentOdometer}
                  fuelPercent={state.vehicle.fuelPercent}
                  tankCapacityLiters={state.vehicle.tankCapacityLiters}
                  fuelStats={fuelStats}
                  schedules={schedules}
                  alertThresholdKm={notificationPrefs.thresholdKm}
                  odometerLogs={state.odometerLogs}
                  fuelLogs={state.fuelLogs}
                  isDark={theme === 'dark'}
                  onTripEstimateChange={setActiveTripEstimate}
                  onAskAiAboutTrip={handleAskAiAboutTrip}
                />

                <ServiceHistoryTable
                  services={state.services}
                  onEditService={(srv) => {
                    setEditingService(srv);
                    setServiceModalOpen(true);
                  }}
                  onDeleteService={handleDeleteService}
                  onOpenAddService={() => {
                    setEditingService(null);
                    setServiceModalOpen(true);
                  }}
                />
              </>
            )}

            {activeTab === 'trip' && (
              <TripPlannerSection
                currentOdometer={state.vehicle.currentOdometer}
                fuelPercent={state.vehicle.fuelPercent}
                tankCapacityLiters={state.vehicle.tankCapacityLiters}
                fuelStats={fuelStats}
                schedules={schedules}
                alertThresholdKm={notificationPrefs.thresholdKm}
                odometerLogs={state.odometerLogs}
                fuelLogs={state.fuelLogs}
                isDark={theme === 'dark'}
                onTripEstimateChange={setActiveTripEstimate}
                onAskAiAboutTrip={handleAskAiAboutTrip}
              />
            )}

            {activeTab === 'fuel' && (
              <>
                <AnalyticsSection
                  fuelLogs={state.fuelLogs}
                  costSummary={costSummary}
                  services={state.services}
                  odometerLogs={state.odometerLogs}
                  isDark={theme === 'dark'}
                  onEditFuelLog={(log) => {
                    setOcrPrefill(null);
                    setEditingFuelLog(log);
                    setFuelModalOpen(true);
                  }}
                />
                <FuelHistorySection
                  fuelLogs={state.fuelLogs}
                  odometerLogs={state.odometerLogs}
                  tankCapacityLiters={state.vehicle.tankCapacityLiters}
                  averageKml={fuelStats.avgKml}
                  onOpenAddFuel={() => {
                    setOcrPrefill(null);
                    setEditingFuelLog(null);
                    setFuelModalOpen(true);
                  }}
                  onEditFuelLog={(log) => {
                    setOcrPrefill(null);
                    setEditingFuelLog(log);
                    setFuelModalOpen(true);
                  }}
                  onDeleteFuelLog={handleDeleteFuelLog}
                  onRecalculateAllFuelLogs={handleRecalculateAllFuelLogs}
                />
              </>
            )}

            {activeTab === 'maintenance' && (
              <>
                <MonthlyMaintenanceChart
                  services={state.services}
                  isDark={theme === 'dark'}
                />
                <ScheduleSection
                  schedules={schedules}
                  currentOdometer={state.vehicle.currentOdometer}
                  alertThresholdKm={notificationPrefs.thresholdKm}
                  onUpdateInterval={handleUpdateScheduleInterval}
                  onResetCycle={handleResetCycle}
                />
                <ServiceHistoryTable
                  services={state.services}
                  onEditService={(srv) => {
                    setEditingService(srv);
                    setServiceModalOpen(true);
                  }}
                  onDeleteService={handleDeleteService}
                  onOpenAddService={() => {
                    setEditingService(null);
                    setServiceModalOpen(true);
                  }}
                />
              </>
            )}

            {activeTab === 'odometer' && (
              <OdometerLogView
                currentOdometer={state.vehicle.currentOdometer}
                odometerLogs={state.odometerLogs}
                onAddOdometerLog={handleAddOdometerLog}
              />
            )}
          </>
        )}
      </main>

      <footer className="border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 mt-12 transition-colors duration-200">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-5 flex flex-col lg:flex-row items-start lg:items-center justify-between gap-3 text-xs text-slate-500 dark:text-slate-400">
          <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 sm:gap-3">
            <p>
              สมุดบันทึกอ้วนพี ({state.vehicle.make} {state.vehicle.model} {state.vehicle.engineSpec}) · อัปเดตล่าสุด {formatThaiDate(state.vehicle.lastUpdatedDate, 'full')}
            </p>
            <span className="hidden sm:inline text-slate-300 dark:text-slate-700" aria-hidden="true">|</span>
            <GitHubSyncStatus />
          </div>

          <div>
            {confirmReset ? (
              <div className="inline-flex items-center gap-2">
                <span className="text-slate-700 dark:text-slate-300 font-medium">คืนค่าข้อมูลต้นฉบับ?</span>
                <button
                  type="button"
                  onClick={handleResetSeed}
                  className="px-2.5 py-1 rounded bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 font-medium hover:bg-slate-800 dark:hover:bg-white cursor-pointer"
                >
                  ยืนยัน
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmReset(false)}
                  className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  ยกเลิก
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmReset(true)}
                className="inline-flex items-center gap-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 transition-colors cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>คืนค่าข้อมูลเริ่มต้น</span>
              </button>
            )}
          </div>
        </div>
      </footer>

      <FuelFormModal
        isOpen={fuelModalOpen}
        defaultOdometer={state.vehicle.currentOdometer}
        tankCapacityLiters={state.vehicle.tankCapacityLiters}
        fuelLogs={state.fuelLogs}
        editingFuelLog={editingFuelLog}
        prefillFromOcr={ocrPrefill}
        onClose={() => {
          setFuelModalOpen(false);
          setEditingFuelLog(null);
          setOcrPrefill(null);
        }}
        onSubmit={handleSaveFuelLog}
      />

      <FuelCalculator
        isOpen={fuelCalculatorOpen}
        fuelStats={fuelStats}
        tankCapacityLiters={state.vehicle.tankCapacityLiters}
        fuelPercent={state.vehicle.fuelPercent}
        onClose={() => setFuelCalculatorOpen(false)}
      />

      <ServiceFormModal
        isOpen={serviceModalOpen}
        editingService={editingService}
        defaultOdometer={state.vehicle.currentOdometer}
        onClose={() => {
          setServiceModalOpen(false);
          setEditingService(null);
        }}
        onSubmit={handleSaveService}
      />

      <OcrScannerModal
        isOpen={ocrModalOpen}
        onClose={() => setOcrModalOpen(false)}
        onExtracted={(extracted) => {
          setOcrModalOpen(false);
          setOcrPrefill(extracted);
          setFuelModalOpen(true);
        }}
      />

      <GoogleSheetsSyncModal
        isOpen={syncModalOpen}
        gasUrl={gasUrl}
        autoSyncEnabled={gasAutoSyncEnabled}
        syncStatus={gasSyncStatus}
        lastSyncAt={gasLastSyncAt}
        lastDirection={gasLastDirection}
        syncError={gasSyncError}
        onClose={() => setSyncModalOpen(false)}
        onChangeGasUrl={handleChangeGasUrl}
        onToggleAutoSync={handleToggleGasAutoSync}
        onManualSync={handleManualGasSync}
      />

      <GoogleDriveModal
        isOpen={driveModalOpen}
        currentState={state}
        onClose={() => setDriveModalOpen(false)}
        onApplyPatch={handleApplyDrivePatch}
      />

      <LegalDocumentsModal
        isOpen={legalModalOpen}
        documents={legalDocuments}
        initialSelectedDocId={legalSelectedDocId}
        onClose={() => {
          setLegalModalOpen(false);
          setLegalSelectedDocId(null);
        }}
        onSaveDocument={handleSaveLegalDocument}
        onDeleteDocument={handleDeleteLegalDocument}
      />

      <AiAssistantDrawer
        isOpen={aiDrawerOpen}
        initialMode={aiDrawerMode}
        pendingTripPrompt={pendingTripPrompt}
        vehicle={state.vehicle}
        fuelStats={fuelStats}
        schedules={schedules}
        activeTrip={activeTripEstimate}
        legalDocuments={legalDocuments}
        recentServices={[...state.services]
          .sort((a, b) =>
            b.date !== a.date ? b.date.localeCompare(a.date) : b.odometer - a.odometer
          )
          .slice(0, 6)
          .map((s) => ({
            date: s.date,
            title: s.title,
            odometer: s.odometer,
            totalCost: s.totalCost,
            notes: s.notes,
          }))}
        onClose={() => setAiDrawerOpen(false)}
      />

      {!loading && (
        <SheetsSyncStatusBadge
          gasUrl={gasUrl}
          autoSyncEnabled={gasAutoSyncEnabled}
          status={gasSyncStatus}
          lastSyncAt={gasLastSyncAt}
          lastDirection={gasLastDirection}
          errorMessage={gasSyncError}
          onOpenSyncModal={() => setSyncModalOpen(true)}
        />
      )}

      {!loading && (
        <MaintenanceAlertToast
          alerts={unacknowledgedAlerts}
          thresholdKm={notificationPrefs.thresholdKm}
          onJumpToSchedule={handleJumpToSchedule}
          onDismissAlert={handleDismissAlert}
          onDismissAll={handleDismissAllAlerts}
        />
      )}
    </div>
  );
}
