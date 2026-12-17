import type {
  FuelLogEntry,
  OdometerLogEntry,
  ScheduleKey,
  ServiceCategory,
  ServiceRecord,
  VehicleMaintenanceState,
} from '../types/maintenance.ts';
import {
  getTodayIsoDate,
  reconcileFuelLogsWithOdometer,
} from './maintenance.ts';

const THAI_MONTH_MAP: Record<string, number> = {
  'ม.ค.': 1,
  มกราคม: 1,
  'ก.พ.': 2,
  กุมภาพันธ์: 2,
  'มี.ค.': 3,
  มีนาคม: 3,
  'เม.ย.': 4,
  เมษายน: 4,
  'พ.ค.': 5,
  พฤษภาคม: 5,
  'มิ.ย.': 6,
  มิถุนายน: 6,
  'ก.ค.': 7,
  กรกฎาคม: 7,
  'ส.ค.': 8,
  สิงหาคม: 8,
  'ก.ย.': 9,
  กันยายน: 9,
  'ต.ค.': 10,
  ตุลาคม: 10,
  'พ.ย.': 11,
  พฤศจิกายน: 11,
  'ธ.ค.': 12,
  ธันวาคม: 12,
};

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toGregorianYear(year: number): number {
  return year >= 2400 ? year - 543 : year;
}

export function normalizeSheetDateToIso(raw: unknown): string {
  if (typeof raw !== 'string') return getTodayIsoDate();
  const trimmed = raw.trim();
  if (!trimmed) return getTodayIsoDate();

  // YYYY-MM-DD (or YYYY-MM-DDTHH:mm:ss...) with Gregorian or Buddhist year
  const isoMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(trimmed);
  if (isoMatch) {
    const year = toGregorianYear(Number(isoMatch[1]));
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
    }
  }

  // DD/MM/YYYY or D/M/YYYY (Gregorian or Buddhist year)
  const slashMatch = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(trimmed);
  if (slashMatch) {
    const day = Number(slashMatch[1]);
    const month = Number(slashMatch[2]);
    const year = toGregorianYear(Number(slashMatch[3]));
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
    }
  }

  // Thai format e.g. "9 พ.ย. 2569" or "18 พฤศจิกายน 2569"
  const thaiMatch = /^(\d{1,2})\s+([^\s\d]+)\s+(\d{4})$/.exec(trimmed);
  if (thaiMatch) {
    const day = Number(thaiMatch[1]);
    const month = THAI_MONTH_MAP[thaiMatch[2]];
    const year = toGregorianYear(Number(thaiMatch[3]));
    if (month && day >= 1 && day <= 31) {
      return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
    }
  }

  return getTodayIsoDate();
}

function parseFlexibleNumber(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : 0;
  }
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/,/g, '').replace(/[^\d.-]/g, '').trim();
    if (!cleaned) return 0;
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : 0;
  }
  return 0;
}

function normalizeServiceCategory(raw: unknown, title = ''): ServiceCategory {
  if (
    raw === 'engine_belt' ||
    raw === 'fluids' ||
    raw === 'filters' ||
    raw === 'brakes_tires' ||
    raw === 'ac_electrical' ||
    raw === 'other'
  ) {
    return raw;
  }
  const lower = title.toLowerCase();
  if (lower.includes('สายพาน') || lower.includes('เครื่องยนต์')) return 'engine_belt';
  if (lower.includes('น้ำมันเครื่อง') || lower.includes('เกียร์') || lower.includes('หล่อเย็น') || lower.includes('เฟืองท้าย')) return 'fluids';
  if (lower.includes('กรอง')) return 'filters';
  if (lower.includes('เบรก') || lower.includes('ยาง') || lower.includes('ช่วงล่าง') || lower.includes('โช้ค')) return 'brakes_tires';
  if (lower.includes('แอร์') || lower.includes('แบต') || lower.includes('ไฟ')) return 'ac_electrical';
  return 'other';
}

function normalizeScheduleKey(raw: unknown): ScheduleKey | undefined {
  if (
    raw === 'engine_oil' ||
    raw === 'air_cabin_filter' ||
    raw === 'coolant' ||
    raw === 'timing_belt' ||
    raw === 'custom'
  ) {
    return raw;
  }
  return undefined;
}

export interface CloudSheetsPayload {
  odometer?: unknown;
  fuelPercent?: unknown;
  fuelLogs?: unknown;
  maintenanceItems?: unknown;
  maintenanceLogs?: unknown;
  fullState?: VehicleMaintenanceState;
  sheetFuelLogs?: unknown;
  sheetMaintenanceLogs?: unknown;
  vehicle?: VehicleMaintenanceState['vehicle'];
  services?: VehicleMaintenanceState['services'];
}

/** เปรียบเทียบชื่อรายการซ่อมแบบหลวมๆ: ตัวพิมพ์เล็ก + ตัดเครื่องหมาย : ( ) · + ช่องว่างซ้ำ
 *  (ชื่อจากชีตกับในแอปอาจต่างกันเล็กน้อย เช่น "ระบบแอร์: ..." กับ "ระบบแอร์ (...)") */
export function normalizeServiceTitleForCompare(raw: unknown): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[:()·]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function readOptionalFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/,/g, '').replace(/[^\d.-]/g, '').trim();
    if (!cleaned) return null;
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function countDistinctFuelEntries(entries: unknown[]): number {
  const seenIds = new Set<string>();
  let count = 0;
  for (const entry of entries) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const rawId = (entry as { id?: unknown }).id;
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (id) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
    }
    count += 1;
  }
  return count;
}

export interface SheetFreshnessResult {
  ahead: boolean;
  remoteOdometer: number | null;
  remoteFuelCount: number;
}

/**
 * ตรวจสอบว่าข้อมูลใน Google Sheets ใหม่กว่าสถานะในเครื่องหรือไม่
 * ใช้เลขไมล์จาก fullState.vehicle.currentOdometer (สำรอง top-level odometer)
 * และจำนวน fuelLogs (เทียบแบบไม่นับ id ซ้ำเพื่อกันลูปนำเข้าซ้ำหลัง dedup)
 */
export function isRemoteSheetAhead(
  localState: VehicleMaintenanceState,
  cloudPayload: unknown
): SheetFreshnessResult {
  if (!cloudPayload || typeof cloudPayload !== 'object') {
    return { ahead: false, remoteOdometer: null, remoteFuelCount: 0 };
  }
  const candidate = cloudPayload as CloudSheetsPayload;
  const fullOdo = readOptionalFiniteNumber(candidate.fullState?.vehicle?.currentOdometer);
  const topOdo = readOptionalFiniteNumber(candidate.odometer);
  const remoteOdometer =
    fullOdo !== null && fullOdo > 0 ? fullOdo : topOdo !== null ? topOdo : fullOdo;

  const fullFuelCount = Array.isArray(candidate.fullState?.fuelLogs)
    ? countDistinctFuelEntries(candidate.fullState.fuelLogs)
    : null;
  const topFuelCount = Array.isArray(candidate.fuelLogs)
    ? countDistinctFuelEntries(candidate.fuelLogs)
    : null;
  const remoteFuelCount =
    fullFuelCount !== null && topFuelCount !== null
      ? Math.max(fullFuelCount, topFuelCount)
      : fullFuelCount ?? topFuelCount ?? 0;

  const localOdometer = Number.isFinite(localState.vehicle.currentOdometer)
    ? localState.vehicle.currentOdometer
    : 0;
  const localFuelCount = Array.isArray(localState.fuelLogs)
    ? localState.fuelLogs.length
    : 0;

  const ahead =
    (remoteOdometer !== null && remoteOdometer > localOdometer) ||
    remoteFuelCount > localFuelCount;

  return { ahead, remoteOdometer, remoteFuelCount };
}

export function dedupFuelLogsById(logs: FuelLogEntry[]): FuelLogEntry[] {
  const seenIds = new Set<string>();
  const result: FuelLogEntry[] = [];
  for (const log of logs) {
    const id = typeof log.id === 'string' ? log.id.trim() : '';
    if (id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    }
    result.push(log);
  }
  return result;
}

export function dedupServices(services: ServiceRecord[]): ServiceRecord[] {
  const seenIds = new Set<string>();
  const seenSignatures = new Set<string>();
  const result: ServiceRecord[] = [];
  for (const service of services) {
    const id = typeof service.id === 'string' ? service.id.trim() : '';
    const dateKey = String(service.date ?? '').trim();
    const odoKey = Number.isFinite(Number(service.odometer))
      ? Math.round(Number(service.odometer))
      : 0;
    const titleKey = normalizeServiceTitleForCompare(service.title);
    const costKey = Number.isFinite(Number(service.totalCost))
      ? Number(service.totalCost)
      : Number(service.partsCost || 0) + Number(service.laborCost || 0);
    const fallbackKey = `${dateKey}|${odoKey}|${titleKey}|${costKey}`;

    if ((id && seenIds.has(id)) || seenSignatures.has(fallbackKey)) {
      continue;
    }
    if (id) seenIds.add(id);
    seenSignatures.add(fallbackKey);
    result.push(service);
  }
  return result;
}

export function dedupAdoptedState(
  state: VehicleMaintenanceState
): VehicleMaintenanceState {
  return {
    ...state,
    services: dedupServices(Array.isArray(state.services) ? state.services : []),
    fuelLogs: dedupFuelLogsById(Array.isArray(state.fuelLogs) ? state.fuelLogs : []),
  };
}

export interface NormalizedLegacyGasPayload {
  sheetFuelLogs: Record<string, unknown>[];
  sheetMaintenanceLogs: Record<string, unknown>[];
}

/**
 * แปลง payload รูปแบบ legacy ที่ Google Apps Script ส่งกลับจริง
 * ({ status, fuelLogs: [แถว array], maintenanceLogs: [แถว array] })
 * เป็น sheetFuelLogs/sheetMaintenanceLogs แบบ object ที่ merge logic รู้จัก
 * คืน null ถ้าไม่มีแถวแบบ array เลย (payload รูปแบบอื่นไม่โดนแตะ)
 * แถวน้ำมัน: [วันที่ ISO, เลขไมล์, ระยะทาง, -, ราคา/ลิตร, ลิตร, กม./ล., -, -, -, ปั๊ม/หมายเหตุ]
 * แถวซ่อม: [วันที่ ISO, รายการ, เลขไมล์, รอบระยะ กม., ค่าใช้จ่ายรวม, เลขไมล์รอบถัดไป, กม.คงเหลือ, สถานะ, หมายเหตุ]
 * ยอดเงินของแถวน้ำมันไม่ได้อยู่ใน array — merge จะคำนวณจาก ลิตร × ราคา/ลิตร เอง
 */
/**
 * แปลงค่าระดับน้ำมันจากชีตเป็นเปอร์เซ็นต์ 0–100:
 * - ตัวเลข 0–1 = สัดส่วน (0.45 → 45), ตัวเลข 1–100 = เปอร์เซ็นต์ตรงตัว
 * - ข้อความ "45%" / "0.45" แปลงแบบเดียวกัน, ค่าว่าง/นอกช่วง → undefined
 */
export function parseFuelPercentValue(raw: unknown): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  let value: number;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string') {
    const text = raw.trim().replace(/%$/, '').trim();
    if (text === '') return undefined;
    value = Number(text);
  } else {
    return undefined;
  }
  if (!Number.isFinite(value) || value < 0 || value > 100) return undefined;
  if (value > 0 && value <= 1) return Number((value * 100).toFixed(2));
  return value;
}

/** รอบเติมน้ำมันล่าสุด (วันที่มากสุด, เสมอกันใช้เลขไมล์มากสุด) */
export function findLatestFuelLog(
  logs: FuelLogEntry[]
): FuelLogEntry | undefined {
  let latest: FuelLogEntry | undefined;
  for (const log of logs) {
    if (!latest) {
      latest = log;
      continue;
    }
    if (
      log.date > latest.date ||
      (log.date === latest.date && log.odometer > latest.odometer)
    ) {
      latest = log;
    }
  }
  return latest;
}

export function normalizeLegacyGasPayload(
  cloudPayload: unknown
): NormalizedLegacyGasPayload | null {
  if (!cloudPayload || typeof cloudPayload !== 'object') return null;
  const data = cloudPayload as Record<string, unknown>;
  const fuelRows = Array.isArray(data.fuelLogs) ? data.fuelLogs : [];
  const maintenanceRows = Array.isArray(data.maintenanceLogs)
    ? data.maintenanceLogs
    : [];
  const hasLegacyFuel = fuelRows.some((row) => Array.isArray(row));
  const hasLegacyMaintenance = maintenanceRows.some((row) =>
    Array.isArray(row)
  );
  if (!hasLegacyFuel && !hasLegacyMaintenance) return null;

  return {
    sheetFuelLogs: fuelRows
      .filter((row): row is unknown[] => Array.isArray(row))
      .map((row) => {
        const litersRemaining = parseFlexibleNumber(row[9]);
        return {
          isoDate: row[0],
          odometer: row[1],
          distance: row[2],
          pricePerLiter: row[4],
          liters: row[5],
          kml: row[6],
          note: row[10],
          // คอลัมน์ 8 = ระดับน้ำมันหลังเติม (0.45 หรือ "45%"), คอลัมน์ 9 = ลิตรคงเหลือ
          fuelPercent: parseFuelPercentValue(row[8]),
          fuelLitersRemaining:
            litersRemaining > 0
              ? Number(litersRemaining.toFixed(2))
              : undefined,
        };
      }),
    sheetMaintenanceLogs: maintenanceRows
      .filter((row): row is unknown[] => Array.isArray(row))
      .map((row) => ({
        isoDate: row[0],
        title: row[1],
        odometer: row[2],
        intervalKm: row[3],
        totalCost: row[4],
        notes: row[8],
      })),
  };
}

export function hasImportableSheetsPayload(cloudData: unknown): boolean {
  if (!cloudData || typeof cloudData !== 'object') return false;
  const candidate = cloudData as CloudSheetsPayload;
  if (
    candidate.fullState &&
    candidate.fullState.vehicle &&
    Array.isArray(candidate.fullState.services)
  ) {
    return true;
  }
  if (
    candidate.vehicle &&
    Array.isArray(candidate.services) &&
    Array.isArray(candidate.fuelLogs)
  ) {
    return true;
  }
  if (typeof candidate.odometer === 'number' && Array.isArray(candidate.fuelLogs)) {
    return true;
  }
  if (Array.isArray(candidate.sheetFuelLogs) && candidate.sheetFuelLogs.length > 0) {
    return true;
  }
  if (
    Array.isArray(candidate.sheetMaintenanceLogs) &&
    candidate.sheetMaintenanceLogs.length > 0
  ) {
    return true;
  }
  // รูปแบบ legacy จาก GAS: fuelLogs/maintenanceLogs เป็น array ของแถว
  const legacy = normalizeLegacyGasPayload(cloudData);
  if (
    legacy &&
    (legacy.sheetFuelLogs.length > 0 ||
      legacy.sheetMaintenanceLogs.length > 0)
  ) {
    return true;
  }
  return false;
}

export interface MergeSheetsResult {
  state: VehicleMaintenanceState;
  addedFuelCount: number;
  addedServiceCount: number;
  updatedOdometer: boolean;
}

export function mergeSheetsPayloadIntoState(
  currentState: VehicleMaintenanceState,
  cloudPayload: unknown
): MergeSheetsResult {
  if (!cloudPayload || typeof cloudPayload !== 'object') {
    throw new Error('ไม่พบโครงสร้างข้อมูลที่รองรับจาก Google Sheets');
  }

  // รูปแบบ legacy จาก GAS: แปลงแถว array เป็น sheetFuelLogs/sheetMaintenanceLogs
  // ก่อน แล้วใช้ logic เดิมต่อ (payload รูปแบบอื่นไม่โดนแตะ)
  const rawPayload = cloudPayload as CloudSheetsPayload;
  const legacy = normalizeLegacyGasPayload(cloudPayload);
  const cloudData: CloudSheetsPayload = legacy
    ? {
        ...rawPayload,
        sheetFuelLogs: [
          ...(Array.isArray(rawPayload.sheetFuelLogs)
            ? rawPayload.sheetFuelLogs
            : []),
          ...legacy.sheetFuelLogs,
        ],
        sheetMaintenanceLogs: [
          ...(Array.isArray(rawPayload.sheetMaintenanceLogs)
            ? rawPayload.sheetMaintenanceLogs
            : []),
          ...legacy.sheetMaintenanceLogs,
        ],
      }
    : rawPayload;

  let next: VehicleMaintenanceState;
  let recognizedBase = false;

  if (
    cloudData.fullState &&
    cloudData.fullState.vehicle &&
    Array.isArray(cloudData.fullState.services)
  ) {
    next = structuredClone(cloudData.fullState);
    recognizedBase = true;
  } else if (
    cloudData.vehicle &&
    Array.isArray(cloudData.services) &&
    Array.isArray(cloudData.fuelLogs)
  ) {
    next = structuredClone(cloudData as unknown as VehicleMaintenanceState);
    recognizedBase = true;
  } else if (
    typeof cloudData.odometer === 'number' &&
    Array.isArray(cloudData.fuelLogs)
  ) {
    next = structuredClone(currentState);
    next.vehicle.currentOdometer = cloudData.odometer;
    if (typeof cloudData.fuelPercent === 'number' && Number.isFinite(cloudData.fuelPercent)) {
      next.vehicle.fuelPercent = cloudData.fuelPercent;
    }
    next.fuelLogs = structuredClone(cloudData.fuelLogs as FuelLogEntry[]);
    recognizedBase = true;
  } else if (
    Array.isArray(cloudData.sheetFuelLogs) ||
    Array.isArray(cloudData.sheetMaintenanceLogs)
  ) {
    next = structuredClone(currentState);
    recognizedBase = true;
  } else {
    throw new Error('ไม่พบโครงสร้างข้อมูลที่รองรับจาก Google Sheets');
  }

  if (!recognizedBase) {
    throw new Error('ไม่พบโครงสร้างข้อมูลที่รองรับจาก Google Sheets');
  }

  next.fuelLogs = Array.isArray(next.fuelLogs) ? next.fuelLogs : [];
  next.services = Array.isArray(next.services) ? next.services : [];
  next.odometerLogs = Array.isArray(next.odometerLogs) ? next.odometerLogs : [];
  next.scheduleIntervals = next.scheduleIntervals ?? { ...currentState.scheduleIntervals };

  const currentLegalDocs = Array.isArray(currentState.legalDocuments)
    ? currentState.legalDocuments
    : [];
  if (Array.isArray(next.legalDocuments)) {
    next.legalDocuments = next.legalDocuments.map((incomingDoc) => {
      if (incomingDoc.imageDataUrl) return incomingDoc;
      const matched = currentLegalDocs.find(
        (existingDoc) =>
          existingDoc.id === incomingDoc.id ||
          (existingDoc.docType === incomingDoc.docType &&
            existingDoc.title === incomingDoc.title &&
            existingDoc.policyNumber === incomingDoc.policyNumber)
      );
      return matched?.imageDataUrl
        ? { ...incomingDoc, imageDataUrl: matched.imageDataUrl }
        : incomingDoc;
    });
  } else {
    next.legalDocuments = structuredClone(currentLegalDocs);
  }

  const previousOdometer = next.vehicle.currentOdometer;
  let highestOdometer = previousOdometer;
  let highestOdoDate = next.vehicle.lastUpdatedDate;
  let highestOdoSource = next.vehicle.lastUpdatedSource;
  let addedFuelCount = 0;
  let addedServiceCount = 0;
  const nowStamp = Date.now();

  // 1. Merge external sheetFuelLogs (e.g. appended directly in Google Sheets via Gemini Chat)
  if (Array.isArray(cloudData.sheetFuelLogs)) {
    for (let i = 0; i < cloudData.sheetFuelLogs.length; i++) {
      const raw = cloudData.sheetFuelLogs[i];
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;

      const odometer = Math.round(
        parseFlexibleNumber(item.odometer ?? item.odo ?? item.mileage ?? item['เลขไมล์'])
      );
      if (odometer <= 0) continue;

      const date = normalizeSheetDateToIso(
        item.isoDate ?? item.date ?? item['วันที่']
      );

      let amount = parseFlexibleNumber(
        item.amount ?? item.cost ?? item.total ?? item['ยอดเงิน']
      );
      let pricePerLiter = parseFlexibleNumber(
        item.pricePerLiter ?? item.price ?? item['ราคาต่อลิตร']
      );
      let liters = parseFlexibleNumber(
        item.liters ?? item.volume ?? item['ปริมาณ'] ?? item['ลิตร']
      );

      if (liters <= 0 && amount > 0 && pricePerLiter > 0) {
        liters = Number((amount / pricePerLiter).toFixed(3));
      } else if (pricePerLiter <= 0 && amount > 0 && liters > 0) {
        pricePerLiter = Number((amount / liters).toFixed(2));
      } else if (amount <= 0 && liters > 0 && pricePerLiter > 0) {
        amount = Number((liters * pricePerLiter).toFixed(2));
      }

      if (amount <= 0 && liters <= 0) continue;

      const distance = Math.max(
        0,
        Math.round(parseFlexibleNumber(item.distance ?? item['ระยะทาง']))
      );
      const kml = Math.max(
        0,
        Number(
          parseFlexibleNumber(
            item.kml ?? item.kmPerLiter ?? item['อัตราสิ้นเปลือง']
          ).toFixed(2)
        )
      );
      const note =
        String(
          item.note ??
            item.station ??
            item.fuelType ??
            item.notes ??
            item['ปั๊ม'] ??
            item['หมายเหตุ'] ??
            'เพิ่มจาก Google Sheets'
        ).trim() || 'เพิ่มจาก Google Sheets';
      const incomingId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';

      const sheetFuelPercent = parseFuelPercentValue(
        item.fuelPercent ?? item.fuelPct ?? item.fuelLevel ?? item['ระดับน้ำมัน']
      );
      const sheetFuelLiters = parseFlexibleNumber(
        item.fuelLitersRemaining ?? item.fuelLiters ?? item.remainingLiters
      );

      const existingLog = next.fuelLogs.find(
        (existing) =>
          (incomingId && existing.id === incomingId) ||
          existing.odometer === odometer
      );
      if (existingLog) {
        // รอบนี้มีอยู่แล้ว แต่ยังไม่มีระดับน้ำมัน — เติมระดับจากชีตลงไป
        // (รอบเก่าที่สร้างด้วยโค้ดก่อนมีฟีเจอร์ % น้ำมัน) เกจจะตามรอบล่าสุดเอง
        if (
          (existingLog.fuelPercent === undefined ||
            existingLog.fuelPercent === null) &&
          sheetFuelPercent !== undefined
        ) {
          existingLog.fuelPercent = sheetFuelPercent;
          if (sheetFuelLiters > 0) {
            existingLog.fuelLitersRemaining = Number(
              sheetFuelLiters.toFixed(2)
            );
          }
        } else if (
          (existingLog.fuelLitersRemaining === undefined ||
            existingLog.fuelLitersRemaining === null) &&
          sheetFuelLiters > 0
        ) {
          existingLog.fuelLitersRemaining = Number(
            sheetFuelLiters.toFixed(2)
          );
        }
        continue;
      }

      next.fuelLogs.push({
        id: incomingId || `fuel-sheet-${nowStamp}-${i}`,
        date,
        odometer,
        distance,
        amount: Number(amount.toFixed(2)),
        liters: Number(liters.toFixed(3)),
        pricePerLiter: Number(pricePerLiter.toFixed(2)),
        kml,
        note,
        fuelPercent: sheetFuelPercent,
        fuelLitersRemaining:
          sheetFuelLiters > 0 ? Number(sheetFuelLiters.toFixed(2)) : undefined,
      });
      addedFuelCount += 1;

      if (odometer > highestOdometer) {
        highestOdometer = odometer;
        highestOdoDate = date;
        highestOdoSource = `เติมน้ำมันจาก Google Sheets (${note})`;
      }
    }
  }

  // 2. Merge external sheetMaintenanceLogs (e.g. appended directly in Google Sheets via Gemini Chat)
  if (Array.isArray(cloudData.sheetMaintenanceLogs)) {
    for (let i = 0; i < cloudData.sheetMaintenanceLogs.length; i++) {
      const raw = cloudData.sheetMaintenanceLogs[i];
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;

      const title = String(
        item.title ?? item.item ?? item.name ?? item.service ?? item['รายการ'] ?? ''
      ).trim();
      if (!title) continue;

      const date = normalizeSheetDateToIso(
        item.isoDate ?? item.date ?? item['วันที่']
      );
      const rawOdo = Math.round(
        parseFlexibleNumber(
          item.odometer ?? item.doneOdo ?? item.odo ?? item.mileage ?? item['เลขไมล์']
        )
      );
      const odometer = rawOdo > 0 ? rawOdo : highestOdometer;

      let partsCost = Math.max(
        0,
        parseFlexibleNumber(item.partsCost ?? item.parts ?? item['ค่าอะไหล่'])
      );
      const laborCost = Math.max(
        0,
        parseFlexibleNumber(item.laborCost ?? item.labor ?? item['ค่าแรง'])
      );
      const totalFallback = Math.max(
        0,
        parseFlexibleNumber(
          item.totalCost ?? item.cost ?? item.amount ?? item['ค่าใช้จ่าย'] ?? item['ราคา']
        )
      );
      if (partsCost === 0 && laborCost === 0 && totalFallback > 0) {
        partsCost = totalFallback;
      }

      const intervalRaw = Math.round(
        parseFlexibleNumber(item.intervalKm ?? item.interval ?? item['รอบระยะ'])
      );
      const intervalKm = intervalRaw > 0 ? intervalRaw : null;
      const intervalMonthsRaw = Math.round(parseFlexibleNumber(item.intervalMonths));
      const intervalMonths = intervalMonthsRaw > 0 ? intervalMonthsRaw : null;
      const category = normalizeServiceCategory(
        item.category ?? item['หมวดหมู่'],
        title
      );
      const scheduleKey = normalizeScheduleKey(item.scheduleKey);
      const notes =
        String(
          item.notes ?? item.note ?? item['รายละเอียด'] ?? item['หมายเหตุ'] ?? 'นำเข้าจาก Google Sheets'
        ).trim() || 'นำเข้าจาก Google Sheets';
      const incomingId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';

      const totalCost = partsCost + laborCost;
      const normalizedTitle = normalizeServiceTitleForCompare(title);
      const isDuplicate = next.services.some((existing) => {
        if (incomingId && existing.id === incomingId) return true;
        const existingNorm = normalizeServiceTitleForCompare(existing.title);
        let titleMatches = existingNorm === normalizedTitle;
        if (!titleMatches) {
          // ชื่อเดียวกันแต่ต่อท้ายต่างกันเล็กน้อย (เช่น "พร้อมค่าแรง") — ถือว่าเป็นรายการเดิม
          const shorter =
            existingNorm.length <= normalizedTitle.length
              ? existingNorm
              : normalizedTitle;
          const longer =
            existingNorm.length <= normalizedTitle.length
              ? normalizedTitle
              : existingNorm;
          titleMatches = shorter.length >= 8 && longer.includes(shorter);
        }
        if (!titleMatches) return false;
        const existingTotalCost = Number.isFinite(Number(existing.totalCost))
          ? Number(existing.totalCost)
          : Number(existing.partsCost || 0) + Number(existing.laborCost || 0);
        const sameTotalCost = existingTotalCost === totalCost;
        const sameDateAndOdo = existing.date === date && existing.odometer === odometer;
        return sameTotalCost || sameDateAndOdo;
      });
      if (isDuplicate) continue;

      next.services.unshift({
        id: incomingId || `srv-sheet-${nowStamp}-${i}`,
        date,
        title,
        category,
        odometer,
        partsCost,
        laborCost,
        totalCost,
        intervalKm,
        intervalMonths,
        scheduleKey,
        notes,
        revisionNote: 'นำเข้าจาก Google Sheets',
      });
      addedServiceCount += 1;

      if (odometer > highestOdometer) {
        highestOdometer = odometer;
        highestOdoDate = date;
        highestOdoSource = `ซ่อมบำรุงจาก Google Sheets (${title})`;
      }
    }
  }

  if (typeof cloudData.odometer === 'number' && cloudData.odometer > highestOdometer) {
    highestOdometer = cloudData.odometer;
  }

  let updatedOdometer = false;
  if (highestOdometer > previousOdometer) {
    updatedOdometer = true;
    next.vehicle.currentOdometer = highestOdometer;
    next.vehicle.lastUpdatedDate = highestOdoDate || getTodayIsoDate();
    next.vehicle.lastUpdatedSource = highestOdoSource || 'ซิงค์จาก Google Sheets';

    const hasOdoLog = next.odometerLogs.some(
      (o) => o.date === next.vehicle.lastUpdatedDate && o.odometer === highestOdometer
    );
    if (!hasOdoLog) {
      const odoEntry: OdometerLogEntry = {
        id: `odo-sheet-${nowStamp}`,
        date: next.vehicle.lastUpdatedDate,
        odometer: highestOdometer,
        source: next.vehicle.lastUpdatedSource,
        note: 'อัปเดตอัตโนมัติจากการซิงค์ Google Sheets',
      };
      next.odometerLogs = [odoEntry, ...next.odometerLogs];
    }
  }

  const reconciled = reconcileFuelLogsWithOdometer(next.fuelLogs, {
    odometerLogs: next.odometerLogs,
  });
  if (reconciled.changedLogs.length > 0) {
    next.fuelLogs = reconciled.logs;
  }

  // เกจน้ำมันตามรอบเติมล่าสุด: อัปเดตเฉพาะเมื่อรอบล่าสุดเปลี่ยน (รอบใหม่มา หรือ
  // ระดับของรอบล่าสุดเปลี่ยน) — ถ้ารอบล่าสุดเหมือนเดิม ปล่อยเกจที่พีปรับมือไว้ตามเดิม
  const prevLatestLog = findLatestFuelLog(currentState.fuelLogs);
  const nextLatestLog = findLatestFuelLog(next.fuelLogs);
  if (nextLatestLog && nextLatestLog.fuelPercent !== undefined) {
    const latestChanged =
      !prevLatestLog ||
      prevLatestLog.date !== nextLatestLog.date ||
      prevLatestLog.odometer !== nextLatestLog.odometer ||
      prevLatestLog.fuelPercent !== nextLatestLog.fuelPercent;
    if (latestChanged) {
      next.vehicle = {
        ...next.vehicle,
        fuelPercent: nextLatestLog.fuelPercent,
      };
    }
  }

  return {
    state: next,
    addedFuelCount,
    addedServiceCount,
    updatedOdometer,
  };
}
