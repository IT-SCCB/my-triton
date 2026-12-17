import test from 'node:test';
import assert from 'node:assert/strict';
import { SEED_VEHICLE_STATE } from '../data/seedData';
import {
  dedupAdoptedState,
  findLatestFuelLog,
  isRemoteSheetAhead,
  mergeSheetsPayloadIntoState,
  normalizeLegacyGasPayload,
  normalizeSheetDateToIso,
  parseFuelPercentValue,
} from '../utils/sheetsMerge';
import { buildGasSyncPayload } from '../utils/maintenance';
import {
  formatLastSyncBadgeTime,
  hasImportableSheetsPayload,
  isValidGasWebhookUrl,
  pushToGoogleSheets,
} from './googleSheetsSync';

test('isValidGasWebhookUrl validates http/https GAS URLs and rejects invalid values', () => {
  assert.equal(
    isValidGasWebhookUrl('https://script.google.com/macros/s/AKfycbx123/exec'),
    true
  );
  assert.equal(isValidGasWebhookUrl('   '), false);
  assert.equal(isValidGasWebhookUrl('not-a-url'), false);
  assert.equal(isValidGasWebhookUrl('javascript:alert(1)'), false);
});

test('hasImportableSheetsPayload distinguishes full/sheet payloads from empty initial sheets', () => {
  assert.equal(hasImportableSheetsPayload(null), false);
  assert.equal(hasImportableSheetsPayload({}), false);
  assert.equal(hasImportableSheetsPayload({ initialServiceOdo: 233589 }), false);
  assert.equal(
    hasImportableSheetsPayload({ sheetFuelLogs: [], sheetMaintenanceLogs: [] }),
    false
  );
  assert.equal(
    hasImportableSheetsPayload({ fullState: SEED_VEHICLE_STATE }),
    true
  );
  assert.equal(
    hasImportableSheetsPayload({
      odometer: 234000,
      fuelLogs: SEED_VEHICLE_STATE.fuelLogs,
    }),
    true
  );
  assert.equal(
    hasImportableSheetsPayload({
      sheetFuelLogs: [{ date: '2026-11-18', odometer: 234300, amount: 1000 }],
    }),
    true
  );
  assert.equal(
    hasImportableSheetsPayload({
      sheetMaintenanceLogs: [{ date: '2026-11-18', odometer: 234300, title: 'สลับยาง' }],
    }),
    true
  );
});

test('formatLastSyncBadgeTime formats valid ISO timestamp in Bangkok time', () => {
  const formatted = formatLastSyncBadgeTime('2026-11-16T05:30:00.000Z');
  assert.match(formatted, /\d{2}:\d{2}\s*น\./);
  assert.equal(formatLastSyncBadgeTime('invalid-date'), '');
});

test('normalizeSheetDateToIso parses ISO, slash, and Thai Buddhist dates cleanly', () => {
  assert.equal(normalizeSheetDateToIso('2026-11-18'), '2026-11-18');
  assert.equal(normalizeSheetDateToIso('2569-11-18'), '2026-11-18');
  assert.equal(normalizeSheetDateToIso('18/11/2569'), '2026-11-18');
  assert.equal(normalizeSheetDateToIso('9 พ.ย. 2569'), '2026-11-09');
});

test('mergeSheetsPayloadIntoState merges new sheetFuelLogs and sheetMaintenanceLogs, deduplicates existing rows, and updates odometer', () => {
  const payload = {
    fullState: SEED_VEHICLE_STATE,
    sheetFuelLogs: [
      // Duplicate of fuel-3 (Thai date string matching 2026-11-09 + 233850) -> skipped
      {
        date: '9 พ.ย. 2569',
        odometer: '233,850',
        amount: 1200,
        liters: 35.768,
        pricePerLiter: 33.55,
        kml: 16.27,
        note: 'บางจาก กม.22 (ดีเซล B20)',
      },
      // New entry appended via Gemini Chat into Google Sheets -> merged!
      {
        date: '2026-11-18',
        odometer: '234,320',
        amount: '1,100',
        pricePerLiter: 33.55,
        note: 'PTT บางพลี (เพิ่มจาก Gemini)',
      },
    ],
    sheetMaintenanceLogs: [
      // Duplicate of existing service -> skipped
      {
        date: '2026-11-09',
        odometer: 233850,
        title: 'ระบบแอร์: ตรวจเช็กและเติมน้ำยาแอร์เพิ่ม',
        cost: 400,
      },
      // New service appended via Gemini Chat -> merged!
      {
        date: '18/11/2569',
        odometer: 234350,
        title: 'สลับยางและตั้งศูนย์ล้อ',
        cost: '650 บาท',
        notes: 'B-Quik (เพิ่มจาก Gemini)',
      },
    ],
  };

  const result = mergeSheetsPayloadIntoState(SEED_VEHICLE_STATE, payload);
  assert.equal(result.addedFuelCount, 1);
  assert.equal(result.addedServiceCount, 1);
  assert.equal(result.updatedOdometer, true);
  assert.equal(result.state.fuelLogs.length, 4);
  assert.equal(result.state.services.length, 6);
  assert.equal(result.state.vehicle.currentOdometer, 234350);

  const addedFuel = result.state.fuelLogs.find((f) => f.odometer === 234320);
  assert.ok(addedFuel, 'added sheet fuel log should exist');
  assert.equal(addedFuel.distance, 470); // 234320 - 233850
  assert.equal(addedFuel.liters, 32.787); // 1100 / 33.55
  assert.equal(addedFuel.kml, 14.33); // 470 / 32.787

  const addedService = result.state.services.find(
    (s) => s.title === 'สลับยางและตั้งศูนย์ล้อ'
  );
  assert.ok(addedService, 'added sheet service should exist');
  assert.equal(addedService.date, '2026-11-18');
  assert.equal(addedService.totalCost, 650);
  assert.equal(addedService.category, 'brakes_tires');

  // Re-pulling the exact same standalone sheetFuelLogs/sheetMaintenanceLogs must NOT duplicate
  const secondPull = mergeSheetsPayloadIntoState(result.state, {
    sheetFuelLogs: payload.sheetFuelLogs,
    sheetMaintenanceLogs: payload.sheetMaintenanceLogs,
  });
  assert.equal(secondPull.addedFuelCount, 0);
  assert.equal(secondPull.addedServiceCount, 0);
  assert.equal(secondPull.state.fuelLogs.length, 4);
  assert.equal(secondPull.state.services.length, 6);
});


test('hasImportableSheetsPayload recognizes the legacy GAS array-row payload', () => {
  assert.equal(
    hasImportableSheetsPayload({
      status: 'success',
      fuelLogs: [
        ['2026-11-09T08:00:00.000Z', 233850, 189, 0, 33.55, 35.768, 5.28, 0, '', '', 'บางจาก กม.22 (ดีเซล B20)'],
      ],
      maintenanceLogs: [],
    }),
    true
  );
  assert.equal(
    hasImportableSheetsPayload({ status: 'success', fuelLogs: [], maintenanceLogs: [] }),
    false
  );
  // fuelLogs แบบ object (full-state push) ไม่ใช่ legacy — ไม่โดนแปลง
  assert.equal(
    normalizeLegacyGasPayload({
      odometer: 233850,
      fuelLogs: SEED_VEHICLE_STATE.fuelLogs,
    }),
    null
  );
});

test('normalizeLegacyGasPayload maps GAS array rows to sheet objects', () => {
  const normalized = normalizeLegacyGasPayload({
    status: 'success',
    fuelLogs: [
      ['2026-11-09T08:00:00.000Z', 233850, 189, 0, 33.55, 35.768, 5.28, 0, '', '', 'บางจาก กม.22 (ดีเซล B20)'],
    ],
    maintenanceLogs: [
      ['2026-09-14T07:00:00.000Z', 'เปลี่ยนชุดสายพานไทม์มิ่ง (สายพานราวลิ้น + สายพานปั๊ม) พร้อมค่าแรง', 233589, 100000, 3550, 333589, 99739, 'ปกติ', 'อะไหล่ 2,850 + ค่าแรง 700'],
    ],
  });
  assert.ok(normalized);
  assert.equal(normalized.sheetFuelLogs.length, 1);
  assert.deepEqual(normalized.sheetFuelLogs[0], {
    isoDate: '2026-11-09T08:00:00.000Z',
    odometer: 233850,
    distance: 189,
    pricePerLiter: 33.55,
    liters: 35.768,
    kml: 5.28,
    note: 'บางจาก กม.22 (ดีเซล B20)',
    fuelPercent: undefined,
    fuelLitersRemaining: undefined,
  });
  assert.deepEqual(normalized.sheetMaintenanceLogs[0], {
    isoDate: '2026-09-14T07:00:00.000Z',
    title: 'เปลี่ยนชุดสายพานไทม์มิ่ง (สายพานราวลิ้น + สายพานปั๊ม) พร้อมค่าแรง',
    odometer: 233589,
    intervalKm: 100000,
    totalCost: 3550,
    notes: 'อะไหล่ 2,850 + ค่าแรง 700',
  });
});

test('mergeSheetsPayloadIntoState imports real legacy GAS rows, deduplicates, and keeps existing data', () => {
  // แถวจริงจากชีต (ดึงสด 17 พ.ย. 2569): แถวน้ำมันล่าสุดซ้ำกับ fuel-3 ใน seed,
  // แถวซ่อมทั้ง 5 แถวมีใน seed แล้ว (2 แถวชื่อต่างเล็กน้อย — ต้องไม่ซ้ำ)
  const payload = {
    status: 'success',
    fuelLogs: [
      ['2026-11-09T08:00:00.000Z', 233850, 189, 0, 33.55, 35.768, 5.28, 0, '', '', 'บางจาก กม.22 (ดีเซล B20)'],
      ['2026-11-18T07:00:00.000Z', 234320, 470, 0, 33.55, 32.787, 14.33, 0, '', '', 'PTT บางพลี'],
    ],
    maintenanceLogs: [
      ['2026-09-14T07:00:00.000Z', 'เปลี่ยนชุดสายพานไทม์มิ่ง (สายพานราวลิ้น + สายพานปั๊ม) พร้อมค่าแรง', 233589, 100000, 3550, 333589, 99739, 'ปกติ', 'อะไหล่ 2,850 + ค่าแรง 700'],
      ['2026-09-14T07:00:00.000Z', 'เปลี่ยนถ่ายน้ำมันเครื่อง', 233589, 10000, 1250, 243589, 9739, 'ปกติ', 'เช็กทุก 10,000 km'],
      ['2026-09-14T07:00:00.000Z', 'เปลี่ยนกรองอากาศเครื่องยนต์และกรองแอร์', 233589, 10000, 0, 243589, 9739, 'ปกติ', 'รวมในรอบเซอร์วิส'],
      ['2026-09-29T07:00:00.000Z', 'เปลี่ยนถ่ายน้ำยาหล่อเย็น (Coolant) สีฟ้า', 231895, 40000, 0, 271895, 38045, 'ปกติ', 'น้ำยาหล่อเย็น Coolant แท้ศูนย์'],
      ['2026-11-09T08:00:00.000Z', 'ระบบแอร์ (ตรวจเช็กและเติมน้ำยาแอร์เพิ่ม)', 233850, '', 400, '', '', 'ปกติ', 'เย็นปกติ ตัดต่อดี เติมน้ำยาแอร์เพิ่ม'],
    ],
  };

  const result = mergeSheetsPayloadIntoState(SEED_VEHICLE_STATE, payload);
  assert.equal(result.addedFuelCount, 1);
  assert.equal(result.addedServiceCount, 0);
  assert.equal(result.updatedOdometer, true);
  assert.equal(result.state.fuelLogs.length, 4);
  assert.equal(result.state.services.length, 5);
  assert.equal(result.state.vehicle.currentOdometer, 234320);

  const addedFuel = result.state.fuelLogs.find((f) => f.odometer === 234320);
  assert.ok(addedFuel, 'added legacy fuel log should exist');
  assert.equal(addedFuel.distance, 470);
  assert.equal(addedFuel.liters, 32.787);
  assert.equal(addedFuel.amount, 1100); // 32.787 × 33.55 (ยอดเงินไม่อยู่ใน array)
  assert.equal(addedFuel.kml, 14.33);
  assert.equal(addedFuel.note, 'PTT บางพลี');

  // ดึงซ้ำต้องไม่ซ้ำ
  const secondPull = mergeSheetsPayloadIntoState(result.state, payload);
  assert.equal(secondPull.addedFuelCount, 0);
  assert.equal(secondPull.addedServiceCount, 0);
  assert.equal(secondPull.state.fuelLogs.length, 4);
  assert.equal(secondPull.state.services.length, 5);
});

test('mergeSheetsPayloadIntoState adds a genuinely new legacy maintenance row with correct mapping', () => {
  const result = mergeSheetsPayloadIntoState(SEED_VEHICLE_STATE, {
    status: 'success',
    fuelLogs: [],
    maintenanceLogs: [
      ['2026-11-20T07:00:00.000Z', 'เปลี่ยนผ้าเบรกหน้า', 234500, 40000, 2800, 274500, '', 'ปกติ', 'B-Quik'],
    ],
  });
  assert.equal(result.addedFuelCount, 0);
  assert.equal(result.addedServiceCount, 1);
  assert.equal(result.state.vehicle.currentOdometer, 234500);

  const added = result.state.services.find((s) => s.title === 'เปลี่ยนผ้าเบรกหน้า');
  assert.ok(added, 'added legacy service should exist');
  assert.equal(added.date, '2026-11-20');
  assert.equal(added.partsCost, 2800); // totalCost ตกเป็นค่าอะไหล่เมื่อไม่มีแยกค่าแรง
  assert.equal(added.totalCost, 2800);
  assert.equal(added.intervalKm, 40000);
  assert.equal(added.category, 'brakes_tires');
});

test('buildGasSyncPayload strips oversized legal document images to stay under Google Sheets cell limit and merge preserves local photos', () => {
  const largePhoto = `data:image/jpeg;base64,${'A'.repeat(120000)}`;
  const stateWithPhoto = {
    ...SEED_VEHICLE_STATE,
    legalDocuments: [
      {
        id: 'doc-por-ror-bor',
        docType: 'compulsory_insurance' as const,
        title: 'พ.ร.บ. รถยนต์ 2569',
        provider: 'วิริยะประกันภัย',
        policyNumber: 'PRB-9999',
        issueDate: '2026-01-01',
        expiryDate: '2027-01-01',
        alertDaysBefore: 30,
        alertEnabled: true,
        cost: 967,
        imageDataUrl: largePhoto,
      },
    ],
  };

  const payload = buildGasSyncPayload(stateWithPhoto);
  const serialized = JSON.stringify(payload);
  assert.ok(
    serialized.length < 50000,
    `GAS payload (${serialized.length} chars) must stay under Google Sheets 50,000 char cell limit`
  );
  assert.equal(payload.fullState.legalDocuments?.[0]?.imageDataUrl, undefined);

  const merged = mergeSheetsPayloadIntoState(stateWithPhoto, { fullState: payload.fullState });
  assert.equal(merged.state.legalDocuments?.length, 1);
  assert.equal(merged.state.legalDocuments?.[0]?.imageDataUrl, largePhoto);
});

const GAS_TEST_URL = 'https://script.google.com/macros/s/AKfycbx123/exec';

function gasSuccessResponse() {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ status: 'success' }),
  };
}

function timeoutError(): Error {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

test('pushToGoogleSheets retries once after a timeout and then succeeds', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as unknown as { fetch: unknown }).fetch = async () => {
    calls += 1;
    if (calls === 1) throw timeoutError();
    return gasSuccessResponse();
  };
  try {
    await pushToGoogleSheets(GAS_TEST_URL, SEED_VEHICLE_STATE);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pushToGoogleSheets does not retry when Apps Script itself rejects the payload', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as unknown as { fetch: unknown }).fetch = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ status: 'error', message: 'เขียนชีตไม่สำเร็จ' }),
    };
  };
  try {
    await assert.rejects(
      pushToGoogleSheets(GAS_TEST_URL, SEED_VEHICLE_STATE),
      /เขียนชีตไม่สำเร็จ/
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pushToGoogleSheets gives up after one retry on repeated timeouts', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as unknown as { fetch: unknown }).fetch = async () => {
    calls += 1;
    throw timeoutError();
  };
  try {
    await assert.rejects(
      pushToGoogleSheets(GAS_TEST_URL, SEED_VEHICLE_STATE),
      /หมดเวลาเชื่อมต่อ Google Sheets/
    );
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('parseFuelPercentValue accepts fractions, percents and percent strings', () => {
  assert.equal(parseFuelPercentValue(0.45), 45);
  assert.equal(parseFuelPercentValue(45), 45);
  assert.equal(parseFuelPercentValue('45%'), 45);
  assert.equal(parseFuelPercentValue('0.45'), 45);
  assert.equal(parseFuelPercentValue(0), 0);
  assert.equal(parseFuelPercentValue(''), undefined);
  assert.equal(parseFuelPercentValue(null), undefined);
  assert.equal(parseFuelPercentValue(undefined), undefined);
  assert.equal(parseFuelPercentValue(150), undefined);
  assert.equal(parseFuelPercentValue('abc'), undefined);
});

test('normalizeLegacyGasPayload reads fuel level columns (fuelPct + fuelLiters)', () => {
  const normalized = normalizeLegacyGasPayload({
    status: 'success',
    fuelLogs: [
      // แถวจริงจากชีต 27 พ.ย. 2569: คอลัมน์ 8 = 0.45, คอลัมน์ 9 = 33.75 ลิตร
      ['2026-11-27T08:00:00.000Z', 235087, 551, 500, 32.95, 15.175, 11.19, 3.002, 0.45, 33.75, 'ตำบล ศีรษะจรเข้ใหญ่ - บางจาก กม.22 (ดีเซล B20)'],
      // แถวเก่าไม่มีระดับน้ำมัน
      ['2026-11-09T08:00:00.000Z', 233850, 189, 0, 33.55, 35.768, 5.28, 0, '', '', 'บางจาก กม.22 (ดีเซล B20)'],
    ],
    maintenanceLogs: [],
  });
  assert.ok(normalized);
  assert.equal(normalized.sheetFuelLogs[0].fuelPercent, 45);
  assert.equal(normalized.sheetFuelLogs[0].fuelLitersRemaining, 33.75);
  assert.equal(normalized.sheetFuelLogs[1].fuelPercent, undefined);
  assert.equal(normalized.sheetFuelLogs[1].fuelLitersRemaining, undefined);
});

const RECENT_FUEL_ROWS_PAYLOAD = {
  status: 'success',
  fuelLogs: [
    ['2026-11-20T07:00:00.000Z', 234232, 382, 1000, 33.55, 29.806, 9.69, 3.461, 0.73, 54.98, 'ตำบล ศีรษะจรเข้ใหญ่ - บางจาก กม.22'],
    ['2026-11-22T07:00:00.000Z', 234536, 304, 1200, 33.6, 35.714, 13.28, 2.527, 0.9, 67.8, 'ตำบล บางวัว - ESSO'],
    ['2026-11-27T08:00:00.000Z', 235087, 551, 500, 32.95, 15.175, 11.19, 3.002, 0.45, 33.75, 'ตำบล ศีรษะจรเข้ใหญ่ - บางจาก กม.22 (ดีเซล B20)'],
  ],
  maintenanceLogs: [],
};

test('mergeSheetsPayloadIntoState updates the fuel gauge from the newest fill', () => {
  // seed เกจ 55% — รอบล่าสุด 27 พ.ย. มีระดับ 45% เกจต้องตามเป็น 45%
  const result = mergeSheetsPayloadIntoState(
    SEED_VEHICLE_STATE,
    RECENT_FUEL_ROWS_PAYLOAD
  );
  assert.equal(result.addedFuelCount, 3);
  assert.equal(result.state.vehicle.fuelPercent, 45);
  const latest = findLatestFuelLog(result.state.fuelLogs);
  assert.ok(latest);
  assert.equal(latest.odometer, 235087);
  assert.equal(latest.fuelPercent, 45);
  assert.equal(latest.fuelLitersRemaining, 33.75);
});

test('mergeSheetsPayloadIntoState keeps a manually adjusted gauge when the newest fill is unchanged', () => {
  const first = mergeSheetsPayloadIntoState(
    SEED_VEHICLE_STATE,
    RECENT_FUEL_ROWS_PAYLOAD
  );
  assert.equal(first.state.vehicle.fuelPercent, 45);
  // พีปรับเกจมือเป็น 40% หลังขับไปแล้ว ดึงซ้ำต้องไม่เด้งกลับไป 45%
  const manualState = {
    ...first.state,
    vehicle: { ...first.state.vehicle, fuelPercent: 40 },
  };
  const second = mergeSheetsPayloadIntoState(manualState, RECENT_FUEL_ROWS_PAYLOAD);
  assert.equal(second.addedFuelCount, 0);
  assert.equal(second.state.vehicle.fuelPercent, 40);
});

test('mergeSheetsPayloadIntoState keeps the gauge when the newest fill has no fuel level', () => {
  const first = mergeSheetsPayloadIntoState(
    SEED_VEHICLE_STATE,
    RECENT_FUEL_ROWS_PAYLOAD
  );
  assert.equal(first.state.vehicle.fuelPercent, 45);
  // รอบใหม่ 28 พ.ย. ไม่มีระดับน้ำมัน — เกจต้องคง 45% ไว้
  const second = mergeSheetsPayloadIntoState(first.state, {
    status: 'success',
    fuelLogs: [
      ['2026-11-28T07:00:00.000Z', 235300, 213, 700, 33.0, 21.0, 10.14, 0, '', '', 'บางจาก กม.22'],
    ],
    maintenanceLogs: [],
  });
  assert.equal(second.addedFuelCount, 1);
  assert.equal(second.state.vehicle.fuelPercent, 45);
});

test('mergeSheetsPayloadIntoState enriches an existing fill with the fuel level from the sheet', () => {
  const rowWithoutLevel = [
    '2026-11-27T08:00:00.000Z', 235087, 551, 500, 32.95, 15.175, 11.19, 3.002, '', '', 'ตำบล ศีรษะจรเข้ใหญ่ - บางจาก กม.22 (ดีเซล B20)',
  ];
  const rowWithLevel = [
    '2026-11-27T08:00:00.000Z', 235087, 551, 500, 32.95, 15.175, 11.19, 3.002, 0.45, 33.75, 'ตำบล ศีรษะจรเข้ใหญ่ - บางจาก กม.22 (ดีเซล B20)',
  ];
  // รอบ 27 พ.ย. เข้ามาครั้งแรกโดยไม่มีระดับน้ำมัน (เหมือนรอบที่สร้างด้วยโค้ดเก่า)
  const first = mergeSheetsPayloadIntoState(SEED_VEHICLE_STATE, {
    status: 'success',
    fuelLogs: [rowWithoutLevel],
    maintenanceLogs: [],
  });
  assert.equal(first.addedFuelCount, 1);
  assert.equal(first.state.vehicle.fuelPercent, 55);
  const logBefore = findLatestFuelLog(first.state.fuelLogs);
  assert.ok(logBefore);
  assert.equal(logBefore.fuelPercent, undefined);
  // ดึงซ้ำโดยชีตมีระดับน้ำมันแล้ว — รอบเดิมต้องได้ระดับ 45% และเกจตามเป็น 45% (ไม่เพิ่มรอบใหม่)
  const second = mergeSheetsPayloadIntoState(first.state, {
    status: 'success',
    fuelLogs: [rowWithLevel],
    maintenanceLogs: [],
  });
  assert.equal(second.addedFuelCount, 0);
  assert.equal(second.state.fuelLogs.length, first.state.fuelLogs.length);
  const logAfter = findLatestFuelLog(second.state.fuelLogs);
  assert.ok(logAfter);
  assert.equal(logAfter.odometer, 235087);
  assert.equal(logAfter.fuelPercent, 45);
  assert.equal(logAfter.fuelLitersRemaining, 33.75);
  assert.equal(second.state.vehicle.fuelPercent, 45);
  // หลังจากนั้นพีปรับเกจมือเป็น 40% ดึงซ้ำต้องไม่เด้งกลับไป 45%
  const manualState = {
    ...second.state,
    vehicle: { ...second.state.vehicle, fuelPercent: 40 },
  };
  const third = mergeSheetsPayloadIntoState(manualState, {
    status: 'success',
    fuelLogs: [rowWithLevel],
    maintenanceLogs: [],
  });
  assert.equal(third.addedFuelCount, 0);
  assert.equal(third.state.vehicle.fuelPercent, 40);
});

test('isRemoteSheetAhead prefers fullState odometer, falls back to top-level odometer, and checks fuelLogs count', () => {
  const local = structuredClone(SEED_VEHICLE_STATE);
  local.vehicle.currentOdometer = 240000;

  assert.equal(
    isRemoteSheetAhead(local, {
      odometer: 230000,
      fullState: {
        ...local,
        vehicle: { ...local.vehicle, currentOdometer: 240500 },
      },
    }).ahead,
    true
  );

  assert.equal(
    isRemoteSheetAhead(local, {
      odometer: 241000,
      fullState: {
        ...local,
        vehicle: { ...local.vehicle, currentOdometer: 239000 },
      },
    }).ahead,
    false
  );

  assert.equal(isRemoteSheetAhead(local, { odometer: 241000 }).ahead, true);
  assert.equal(isRemoteSheetAhead(local, { odometer: 240000 }).ahead, false);

  const extraFuel = {
    ...local.fuelLogs[0],
    id: 'fuel-extra-remote',
    date: '2026-12-01',
    odometer: 240000,
  };
  assert.equal(
    isRemoteSheetAhead(local, {
      fullState: { ...local, fuelLogs: [...local.fuelLogs, extraFuel] },
    }).ahead,
    true
  );

  // Duplicate fuelLog id in remote must not inflate count and falsely trigger ahead
  assert.equal(
    isRemoteSheetAhead(local, {
      fullState: { ...local, fuelLogs: [...local.fuelLogs, { ...local.fuelLogs[0] }] },
    }).ahead,
    false
  );

  assert.equal(isRemoteSheetAhead(local, {}).ahead, false);
});

test('dedupAdoptedState deduplicates services by id and fallback key, and fuelLogs by id', () => {
  const base = structuredClone(SEED_VEHICLE_STATE);
  const firstSrv = base.services[0];
  const firstFuel = base.fuelLogs[0];

  const withDups = {
    ...base,
    services: [
      firstSrv,
      { ...firstSrv, title: 'Renamed duplicate id' },
      {
        ...firstSrv,
        id: 'srv-sheet-dup-fallback',
        title: ` ${firstSrv.title.replace(/:/g, ' ')} `,
      },
      { ...firstSrv, id: 'srv-distinct-cost', totalCost: firstSrv.totalCost + 100 },
    ],
    fuelLogs: [
      firstFuel,
      { ...firstFuel, note: 'Duplicate fuel id' },
      { ...firstFuel, id: 'fuel-distinct-id' },
    ],
  };

  const cleaned = dedupAdoptedState(withDups);
  assert.equal(cleaned.services.length, 2);
  assert.equal(cleaned.services[0].id, firstSrv.id);
  assert.equal(cleaned.services[1].id, 'srv-distinct-cost');
  assert.equal(cleaned.fuelLogs.length, 2);
  assert.equal(cleaned.fuelLogs[0].id, firstFuel.id);
  assert.equal(cleaned.fuelLogs[1].id, 'fuel-distinct-id');
});

test('mergeSheetsPayloadIntoState deduplicates maintenance by normalized title + totalCost (or date+odometer) and fuel logs by odometer regardless of date', () => {
  const existingSrv = SEED_VEHICLE_STATE.services.find((s) => s.title === 'เปลี่ยนถ่ายน้ำมันเครื่อง');
  assert.ok(existingSrv);
  const existingFuel = SEED_VEHICLE_STATE.fuelLogs.find((f) => f.odometer === 233850);
  assert.ok(existingFuel);

  const result = mergeSheetsPayloadIntoState(SEED_VEHICLE_STATE, {
    sheetMaintenanceLogs: [
      // Missing/different date and odometer, but normalized title + totalCost match -> duplicate
      {
        title: `  ${existingSrv.title}  `,
        date: '2026-12-17',
        odometer: 0,
        totalCost: existingSrv.totalCost,
      },
      // Punctuation-variant title + matching totalCost, different date & odometer -> duplicate
      {
        title: 'ระบบแอร์ (ตรวจเช็กและเติมน้ำยาแอร์เพิ่ม)',
        date: '',
        odometer: '',
        totalCost: 400,
      },
      // Matching title + date + odometer, different totalCost -> duplicate
      {
        title: existingSrv.title,
        date: existingSrv.date,
        odometer: existingSrv.odometer,
        totalCost: existingSrv.totalCost + 250,
      },
      // Matching title, but different cost AND different date/odometer -> genuinely new
      {
        title: existingSrv.title,
        date: '2026-12-20',
        odometer: 243589,
        totalCost: existingSrv.totalCost + 150,
      },
    ],
    sheetFuelLogs: [
      // Same odometer as existing fuel log, different date -> duplicate (still enriches fuelPercent)
      {
        date: '2026-12-17',
        odometer: existingFuel.odometer,
        amount: 1200,
        liters: 35.768,
        pricePerLiter: 33.55,
        fuelPercent: 62,
      },
      // Missing date, same odometer -> duplicate
      {
        date: '',
        odometer: existingFuel.odometer,
        amount: 1200,
        liters: 35.768,
        pricePerLiter: 33.55,
      },
    ],
  });

  assert.equal(result.addedServiceCount, 1);
  assert.equal(result.addedFuelCount, 0);
  assert.equal(
    result.state.fuelLogs.find((f) => f.odometer === existingFuel.odometer)?.fuelPercent,
    62
  );
  assert.ok(
    result.state.services.some(
      (s) => s.title === existingSrv.title && s.odometer === 243589 && s.totalCost === existingSrv.totalCost + 150
    )
  );
});
