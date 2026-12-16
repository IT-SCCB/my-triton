import type { VehicleMaintenanceState } from '../types/maintenance';
import { buildGasSyncPayload } from '../utils/maintenance';
import { hasImportableSheetsPayload } from '../utils/sheetsMerge';

export { hasImportableSheetsPayload };

export const GAS_URL_STORAGE_KEY = 'ouanpee_gas_webhook_url';
export const GAS_AUTO_SYNC_STORAGE_KEY = 'ouanpee_gas_auto_sync_enabled';
export const GAS_LAST_SYNC_STORAGE_KEY = 'ouanpee_gas_last_sync_at';

/**
 * ค่าตั้งต้นของ Google Apps Script Web App URL (/exec)
 * คุณสามารถวางลิงก์ https://script.google.com/macros/s/.../exec ไว้ที่นี่โดยตรง
 * หรือกำหนดผ่านตัวแปรสภาพแวดล้อม VITE_GAS_WEBHOOK_URL
 */
export const DEFAULT_GAS_WEBHOOK_URL = (
  typeof import.meta !== 'undefined' && import.meta.env?.VITE_GAS_WEBHOOK_URL
    ? String(import.meta.env.VITE_GAS_WEBHOOK_URL)
    : ''
).trim();

export type GasSyncStatus = 'unconfigured' | 'idle' | 'syncing' | 'synced' | 'error';

export function loadSavedGasWebhookUrl(): string {
  try {
    const stored = window.localStorage.getItem(GAS_URL_STORAGE_KEY);
    if (stored && stored.trim()) {
      return stored.trim();
    }
  } catch {
    // Ignore storage errors
  }
  return DEFAULT_GAS_WEBHOOK_URL;
}

export function saveGasWebhookUrl(url: string): string {
  const cleaned = url.trim();
  try {
    if (cleaned) {
      window.localStorage.setItem(GAS_URL_STORAGE_KEY, cleaned);
    } else {
      window.localStorage.removeItem(GAS_URL_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
  return cleaned;
}

export function loadGasAutoSyncEnabled(): boolean {
  try {
    const raw = window.localStorage.getItem(GAS_AUTO_SYNC_STORAGE_KEY);
    if (raw === 'false') return false;
    if (raw === 'true') return true;
  } catch {
    // Ignore storage errors
  }
  return true;
}

export function saveGasAutoSyncEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(GAS_AUTO_SYNC_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage errors
  }
}

export function loadGasLastSyncAt(): string | null {
  try {
    const raw = window.localStorage.getItem(GAS_LAST_SYNC_STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function saveGasLastSyncAt(isoTimestamp: string): void {
  try {
    window.localStorage.setItem(GAS_LAST_SYNC_STORAGE_KEY, isoTimestamp);
  } catch {
    // Ignore storage errors
  }
}

export function isValidGasWebhookUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

const GAS_FETCH_TIMEOUT_MS = 20000;

export function assertUsableGasUrl(trimmed: string): void {
  if (!isValidGasWebhookUrl(trimmed)) {
    throw new Error('URL ของ Google Apps Script Web App ไม่ถูกต้อง');
  }
  const parsed = new URL(trimmed);
  if (parsed.hostname.includes('docs.google.com') && parsed.pathname.includes('/spreadsheets')) {
    throw new Error(
      'ลิงก์นี้เป็นลิงก์ไฟล์ Google Sheets ไม่ใช่ลิงก์ Google Apps Script Web App กรุณาเปิด Extensions > Apps Script > Deploy แล้วคัดลอกลิงก์ที่ลงท้ายด้วย /exec'
    );
  }
  const pathname = parsed.pathname;
  if (trimmed.includes('script.google.com') && pathname.endsWith('/edit')) {
    throw new Error(
      'ลิงก์นี้เป็นหน้าแก้ไขสคริปต์ (/edit) กรุณา Deploy เป็น Web App แล้วใช้ลิงก์ลงท้ายด้วย /exec'
    );
  }
  if (trimmed.includes('script.google.com') && pathname.endsWith('/dev')) {
    throw new Error(
      'ลิงก์นี้เป็นลิงก์ทดสอบ (/dev) ซึ่งติดสิทธิ์ล็อกอิน Google กรุณาใช้ลิงก์ Deploy จริงที่ลงท้ายด้วย /exec และตั้งสิทธิ์เป็น "ทุกคน / Anyone"'
    );
  }
}

async function parseGasJsonResponse<T>(res: Response): Promise<T> {
  const rawText = await res.text();
  const trimmed = rawText.trim();

  if (
    trimmed.startsWith('<!DOCTYPE') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<HTML') ||
    trimmed.includes('accounts.google.com')
  ) {
    throw new Error(
      'Google Apps Script ตอบกลับเป็นหน้าเว็บ/ล็อกอินแทน JSON (กรุณาตั้งค่าสิทธิ์ Deploy Web App เป็น "ทุกคน / Anyone")'
    );
  }

  if (!trimmed) {
    return {} as T;
  }

  try {
    return JSON.parse(trimmed) as T;
  } catch {
    throw new Error('ข้อมูลตอบกลับจาก Google Apps Script ไม่ใช่ JSON ที่ถูกต้อง');
  }
}

class GasTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GasTimeoutError';
  }
}

async function fetchGasWithTimeout(
  url: string,
  init: RequestInit
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GAS_FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new GasTimeoutError('หมดเวลาเชื่อมต่อ Google Sheets (เกิน 20 วินาที)');
    }
    throw new Error(
      'เชื่อมต่อ Google Apps Script ไม่ได้ (ตรวจสอบอินเทอร์เน็ต, URL ลงท้าย /exec หรือตั้งค่าสิทธิ์ Web App เป็น "ทุกคน / Anyone")'
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function pullFromGoogleSheets(url: string): Promise<{
  hasData: boolean;
  data: unknown;
}> {
  const trimmed = url.trim();
  assertUsableGasUrl(trimmed);

  const separator = trimmed.includes('?') ? '&' : '?';
  const fetchUrl = `${trimmed}${separator}_ts=${Date.now()}`;
  const res = await fetchGasWithTimeout(fetchUrl, { method: 'GET' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const cloudData = await parseGasJsonResponse<unknown>(res);
  return {
    hasData: hasImportableSheetsPayload(cloudData),
    data: cloudData,
  };
}

export async function pushToGoogleSheets(
  url: string,
  state: VehicleMaintenanceState
): Promise<void> {
  const trimmed = url.trim();
  assertUsableGasUrl(trimmed);

  const body = JSON.stringify(buildGasSyncPayload(state));
  let res: Response;
  try {
    // Do not set Content-Type: application/json so Google Apps Script accepts CORS simple POST
    res = await fetchGasWithTimeout(trimmed, { method: 'POST', body });
  } catch (err) {
    if (!(err instanceof GasTimeoutError)) {
      throw err;
    }
    res = await fetchGasWithTimeout(trimmed, { method: 'POST', body });
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const result = await parseGasJsonResponse<{ status?: string; message?: string }>(res);
  if (result.status !== 'success') {
    throw new Error(result.message ?? 'ไม่สามารถบันทึกข้อมูลขึ้น Sheets ได้');
  }
}

export function formatLastSyncBadgeTime(isoTimestamp: string): string {
  try {
    const date = new Date(isoTimestamp);
    if (Number.isNaN(date.getTime())) return '';

    const nowKey = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Bangkok',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());

    const syncKey = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Bangkok',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);

    const timePart = new Intl.DateTimeFormat('th-TH', {
      timeZone: 'Asia/Bangkok',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);

    if (nowKey === syncKey) {
      return `${timePart} น.`;
    }

    const datePart = new Intl.DateTimeFormat('th-TH', {
      timeZone: 'Asia/Bangkok',
      day: 'numeric',
      month: 'short',
    }).format(date);
    return `${datePart} ${timePart} น.`;
  } catch {
    return '';
  }
}
