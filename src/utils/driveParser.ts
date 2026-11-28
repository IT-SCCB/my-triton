import type {
  FuelLogEntry,
  OdometerLogEntry,
  ServiceCategory,
  ServiceRecord,
  VehicleMaintenanceState,
} from '../types/maintenance.ts';
import {
  getTodayIsoDate,
  reconcileFuelLogsWithOdometer,
} from './maintenance.ts';

export interface ImportedVehiclePatch {
  summary: string;
  replaceFullState?: VehicleMaintenanceState;
  updatedOdometer?: number | null;
  updatedFuelPercent?: number | null;
  updatedDate?: string | null;
  sourceLabel?: string;
  newFuelLogs: Array<Omit<FuelLogEntry, 'id'>>;
  newServices: Array<Omit<ServiceRecord, 'id' | 'totalCost'>>;
}

function normalizeCategory(raw?: string): ServiceCategory {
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
  return 'other';
}

function parseCsvRows(raw: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && raw[i + 1] === '\n') {
        i += 1;
      }
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) {
        rows.push(row);
      }
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  row.push(cell.trim());
  if (row.some((c) => c.length > 0)) {
    rows.push(row);
  }
  return rows;
}

function parseSlashDateToIso(raw: string): string | null {
  const match = /(\d{1,2})[/-](\d{1,2})[/-](\d{4})/.exec(raw);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const rawYear = Number(match[3]);
  const year = rawYear >= 2400 ? rawYear - 543 : rawYear;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseThaiDashboardCsv(
  text: string,
  fileName: string
): ImportedVehiclePatch | null {
  if (
    !text.includes('เลขไมล์ปัจจุบัน') &&
    !text.includes('แดชบอร์ดภาพรวมยานพาหนะ') &&
    !text.includes('ระดับน้ำมันคงเหลือปัจจุบัน')
  ) {
    return null;
  }

  const rows = parseCsvRows(text);
  if (rows.length === 0) return null;

  let updatedOdometer: number | null = null;
  let updatedFuelPercent: number | null = null;
  let updatedDate: string | null = null;
  let extraNote = '';

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    for (let c = 0; c < row.length; c++) {
      const label = row[c];
      if (label.includes('เลขไมล์ปัจจุบัน')) {
        const valueCell = rows[r + 1]?.[c] ?? '';
        const odoMatch = /([\d,]+(?:\.\d+)?)\s*(?:km|กม\.?)?/i.exec(valueCell);
        if (odoMatch) {
          const parsedOdo = Math.round(Number(odoMatch[1].replace(/,/g, '')));
          if (Number.isFinite(parsedOdo) && parsedOdo > 0) {
            updatedOdometer = parsedOdo;
          }
        }
        const metaCell = rows[r + 2]?.[c] ?? '';
        if (metaCell) {
          const iso = parseSlashDateToIso(metaCell);
          if (iso) updatedDate = iso;
          const noteMatch = /\(([^)]+)\)/.exec(metaCell);
          if (noteMatch?.[1]) {
            extraNote = noteMatch[1].trim();
          }
        }
      }

      if (label.includes('ระดับน้ำมันคงเหลือปัจจุบัน')) {
        const valueCell = rows[r + 1]?.[c] ?? '';
        const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(valueCell);
        if (pctMatch) {
          const parsedPct = Math.round(Number(pctMatch[1]));
          if (Number.isFinite(parsedPct) && parsedPct >= 0 && parsedPct <= 100) {
            updatedFuelPercent = parsedPct;
          }
        }
      }
    }
  }

  if (updatedOdometer === null && updatedFuelPercent === null) {
    return null;
  }

  const summaryParts: string[] = [];
  if (updatedOdometer !== null) {
    summaryParts.push(`เลขไมล์ ${updatedOdometer.toLocaleString('th-TH')} กม.`);
  }
  if (updatedFuelPercent !== null) {
    summaryParts.push(`น้ำมัน ${updatedFuelPercent}%`);
  }
  if (updatedDate) {
    summaryParts.push(`วันที่ ${updatedDate}`);
  }
  if (extraNote) {
    summaryParts.push(extraNote);
  }

  return {
    summary: `นำเข้าจากไฟล์ CSV (${fileName}): ${summaryParts.join(' · ')}`,
    updatedOdometer,
    updatedFuelPercent,
    updatedDate,
    sourceLabel: extraNote
      ? `Google Sheets CSV (${extraNote})`
      : `Google Sheets CSV (${fileName})`,
    newFuelLogs: [],
    newServices: [],
  };
}

export function parseDriveTextDeterministic(
  text: string,
  fileName: string
): ImportedVehiclePatch | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return parseThaiDashboardCsv(trimmed, fileName);
  }

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;

    // 0. AppState wrapper JSON exported from Google Sheets AppState!A1
    if (
      parsed.fullState &&
      typeof parsed.fullState === 'object' &&
      (parsed.fullState as VehicleMaintenanceState).vehicle &&
      Array.isArray((parsed.fullState as VehicleMaintenanceState).services) &&
      Array.isArray((parsed.fullState as VehicleMaintenanceState).fuelLogs)
    ) {
      const fullState = parsed.fullState as VehicleMaintenanceState;
      return {
        summary: `พบข้อมูลฉบับเต็มจากไฟล์ ${fileName} (เลขไมล์ ${fullState.vehicle.currentOdometer.toLocaleString('th-TH')} กม., เติมน้ำมัน ${fullState.fuelLogs.length} รอบ, ซ่อมบำรุง ${fullState.services.length} รายการ)`,
        replaceFullState: fullState,
        updatedOdometer: fullState.vehicle.currentOdometer,
        updatedFuelPercent: fullState.vehicle.fuelPercent,
        newFuelLogs: [],
        newServices: [],
      };
    }

    // 1. Full VehicleMaintenanceState JSON
    if (
      parsed.vehicle &&
      typeof parsed.vehicle === 'object' &&
      Array.isArray(parsed.services) &&
      Array.isArray(parsed.fuelLogs)
    ) {
      const fullState = parsed as unknown as VehicleMaintenanceState;
      return {
        summary: `พบข้อมูลฉบับเต็มจากไฟล์ ${fileName} (เลขไมล์ ${fullState.vehicle.currentOdometer.toLocaleString('th-TH')} กม., เติมน้ำมัน ${fullState.fuelLogs.length} รอบ, ซ่อมบำรุง ${fullState.services.length} รายการ)`,
        replaceFullState: fullState,
        updatedOdometer: fullState.vehicle.currentOdometer,
        updatedFuelPercent: fullState.vehicle.fuelPercent,
        newFuelLogs: [],
        newServices: [],
      };
    }

    // 2. Prototype INITIAL_STATE / Google Sheets AppState JSON
    if (
      typeof parsed.odometer === 'number' &&
      (Array.isArray(parsed.fuelLogs) || Array.isArray(parsed.maintenanceItems))
    ) {
      const fuelLogsRaw = Array.isArray(parsed.fuelLogs)
        ? (parsed.fuelLogs as Array<Record<string, unknown>>)
        : [];
      const maintRaw = Array.isArray(parsed.maintenanceItems)
        ? (parsed.maintenanceItems as Array<Record<string, unknown>>)
        : [];

      const newFuelLogs = fuelLogsRaw
        .filter((f) => typeof f.odometer === 'number' && typeof f.amount === 'number')
        .map((f) => ({
          date:
            typeof f.isoDate === 'string'
              ? f.isoDate
              : typeof f.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(f.date)
                ? f.date
                : getTodayIsoDate(),
          odometer: Number(f.odometer),
          distance: Number(f.distance ?? 0),
          amount: Number(f.amount),
          liters: Number(f.liters ?? 0),
          pricePerLiter: Number(f.pricePerLiter ?? 0),
          kml: Number(f.kml ?? f.kmPerLiter ?? 0),
          note: String(f.note ?? 'นำเข้าจาก Google Drive'),
        }));

      const newServices = maintRaw
        .filter((m) => typeof m.title === 'string')
        .map((m) => {
          const parts = Number(m.partsCost ?? m.cost ?? 0);
          const labor = Number(m.laborCost ?? 0);
          return {
            date:
              typeof m.isoDate === 'string'
                ? m.isoDate
                : typeof m.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(m.date)
                  ? m.date
                  : getTodayIsoDate(),
            title: String(m.title),
            category: normalizeCategory(
              typeof m.category === 'string' ? m.category : undefined
            ),
            odometer: Number(m.doneOdo ?? m.odometer ?? parsed.odometer),
            partsCost: parts,
            laborCost: labor,
            intervalKm: m.interval ? Number(m.interval) : null,
            notes: String(m.notes ?? `นำเข้าจากไฟล์ ${fileName}`),
          };
        });

      return {
        summary: `พบข้อมูล JSON จากไฟล์ ${fileName}: เลขไมล์ ${Number(parsed.odometer).toLocaleString('th-TH')} กม., เติมน้ำมัน ${newFuelLogs.length} รายการ, ซ่อมบำรุง ${newServices.length} รายการ`,
        updatedOdometer: Number(parsed.odometer),
        updatedFuelPercent:
          typeof parsed.fuelPercent === 'number' ? parsed.fuelPercent : null,
        sourceLabel: `Google Drive (${fileName})`,
        newFuelLogs,
        newServices,
      };
    }

    // 3. Direct patch object
    if (
      typeof parsed.updatedOdometer === 'number' ||
      Array.isArray(parsed.newFuelLogs) ||
      Array.isArray(parsed.newServices)
    ) {
      return {
        summary:
          typeof parsed.summary === 'string'
            ? parsed.summary
            : `พบข้อมูลอัปเดตจากไฟล์ ${fileName}`,
        updatedOdometer:
          typeof parsed.updatedOdometer === 'number' ? parsed.updatedOdometer : null,
        updatedFuelPercent:
          typeof parsed.updatedFuelPercent === 'number'
            ? parsed.updatedFuelPercent
            : null,
        sourceLabel: `Google Drive (${fileName})`,
        newFuelLogs: Array.isArray(parsed.newFuelLogs)
          ? (parsed.newFuelLogs as Array<Omit<FuelLogEntry, 'id'>>)
          : [],
        newServices: Array.isArray(parsed.newServices)
          ? (parsed.newServices as Array<Omit<ServiceRecord, 'id' | 'totalCost'>>)
          : [],
      };
    }
  } catch {
    return null;
  }

  return null;
}

export function mergeImportedPatch(
  current: VehicleMaintenanceState,
  patch: ImportedVehiclePatch
): VehicleMaintenanceState {
  if (patch.replaceFullState) {
    const cloned = structuredClone(patch.replaceFullState);
    cloned.fuelLogs = reconcileFuelLogsWithOdometer(cloned.fuelLogs, {
      odometerLogs: cloned.odometerLogs,
    }).logs;
    cloned.legalDocuments = Array.isArray(cloned.legalDocuments)
      ? cloned.legalDocuments
      : Array.isArray(current.legalDocuments)
        ? structuredClone(current.legalDocuments)
        : [];
    return cloned;
  }

  const next = structuredClone(current);
  next.legalDocuments = Array.isArray(next.legalDocuments) ? next.legalDocuments : [];
  const nowStamp = Date.now();
  const patchDate =
    patch.updatedDate && /^\d{4}-\d{2}-\d{2}$/.test(patch.updatedDate)
      ? patch.updatedDate
      : getTodayIsoDate();
  const sourceLabel = patch.sourceLabel ?? 'นำเข้าจาก Google Drive';

  let highestOdometer = next.vehicle.currentOdometer;

  // Merge fuel logs with deduplication by (date + odometer + amount)
  for (let i = 0; i < patch.newFuelLogs.length; i++) {
    const incoming = patch.newFuelLogs[i];
    const duplicate = next.fuelLogs.some(
      (existing) =>
        existing.date === incoming.date &&
        existing.odometer === incoming.odometer &&
        Math.abs(existing.amount - incoming.amount) < 0.01
    );
    if (!duplicate) {
      const incomingWithAlias = incoming as Partial<FuelLogEntry> & { kmPerLiter?: number };
      const rawKml = Number(incomingWithAlias.kml ?? incomingWithAlias.kmPerLiter ?? 0);
      const kml = Number.isFinite(rawKml) && rawKml > 0 ? rawKml : 0;

      next.fuelLogs.push({
        id: `fuel-drive-${nowStamp}-${i}`,
        date: incoming.date,
        odometer: incoming.odometer,
        distance: Math.max(0, Number(incoming.distance || 0)),
        amount: incoming.amount,
        liters: incoming.liters,
        pricePerLiter: incoming.pricePerLiter,
        kml,
        note: incoming.note,
      });
    }
    if (incoming.odometer > highestOdometer) {
      highestOdometer = incoming.odometer;
    }
  }

  // Reconcile all fuel distances chronologically against previous odometer readings
  next.fuelLogs = reconcileFuelLogsWithOdometer(next.fuelLogs, {
    odometerLogs: next.odometerLogs,
  }).logs;

  // Merge services with deduplication by (date + odometer + title)
  for (let i = 0; i < patch.newServices.length; i++) {
    const incoming = patch.newServices[i];
    const normalizedTitle = incoming.title.trim().toLowerCase();
    const duplicate = next.services.some(
      (existing) =>
        existing.date === incoming.date &&
        existing.odometer === incoming.odometer &&
        existing.title.trim().toLowerCase() === normalizedTitle
    );
    if (!duplicate) {
      const partsCost = Math.max(0, Number(incoming.partsCost || 0));
      const laborCost = Math.max(0, Number(incoming.laborCost || 0));
      next.services.unshift({
        id: `srv-drive-${nowStamp}-${i}`,
        date: incoming.date,
        title: incoming.title.trim(),
        category: normalizeCategory(incoming.category),
        odometer: incoming.odometer,
        partsCost,
        laborCost,
        totalCost: partsCost + laborCost,
        intervalKm: incoming.intervalKm ?? null,
        intervalMonths: incoming.intervalMonths ?? null,
        scheduleKey: incoming.scheduleKey,
        notes: incoming.notes ?? '',
        revisionNote: `นำเข้าจาก ${sourceLabel}`,
      });
    }
    if (incoming.odometer > highestOdometer) {
      highestOdometer = incoming.odometer;
    }
  }

  const targetOdo =
    typeof patch.updatedOdometer === 'number' && patch.updatedOdometer > 0
      ? Math.max(highestOdometer, patch.updatedOdometer)
      : highestOdometer;

  if (targetOdo !== next.vehicle.currentOdometer) {
    next.vehicle.currentOdometer = targetOdo;
    next.vehicle.lastUpdatedDate = patchDate;
    next.vehicle.lastUpdatedSource = sourceLabel;
    const newOdoLog: OdometerLogEntry = {
      id: `odo-drive-${nowStamp}`,
      date: patchDate,
      odometer: targetOdo,
      source: sourceLabel,
      note: patch.summary,
    };
    next.odometerLogs = [newOdoLog, ...next.odometerLogs];
  }

  if (
    typeof patch.updatedFuelPercent === 'number' &&
    Number.isFinite(patch.updatedFuelPercent)
  ) {
    next.vehicle.fuelPercent = Math.max(
      0,
      Math.min(100, Math.round(patch.updatedFuelPercent))
    );
  }

  return next;
}
