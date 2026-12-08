import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  Firestore,
  collection,
  doc,
  setDoc,
  getDocs,
  getDoc,
  getDocFromServer,
  deleteDoc,
  writeBatch,
  onSnapshot,
  Unsubscribe,
  query,
  orderBy,
  where,
  limit,
} from 'firebase/firestore';
import { Submission, StudentRecord, ClassGradebookDocument } from '../types';
import {
  sanitizeSubmission,
  getTodayDateString,
  upsertGradebookFromSubmissionClient,
  mergeGradebooksClient,
} from '../utils/storageManager';
import { normalizeClassName } from '../data/classes';
import firebaseConfigJson from '../../firebase-applet-config.json';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: { providerId?: string | null; email?: string | null }[];
  };
}

function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null, shouldThrow = false) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: null,
      email: null,
      emailVerified: null,
      isAnonymous: null,
      tenantId: null,
      providerInfo: [],
    },
    operationType,
    path,
  };
  console.warn('[Firebase Cloud Error]', JSON.stringify(errInfo));
  if (shouldThrow) {
    throw new Error(JSON.stringify(errInfo));
  }
}

function isQuotaError(err: any): boolean {
  const code = String(err?.code || '').toLowerCase();
  const msg = String(err?.message || err || '').toLowerCase();
  return code.includes('resource-exhausted') || msg.includes('resource-exhausted') || msg.includes('quota exceeded') || msg.includes('429');
}

function isPermissionError(err: any): boolean {
  const msg = String(err?.message || err || '').toLowerCase();
  return msg.includes('missing or insufficient permissions') || String(err?.code || '').includes('permission-denied');
}

async function withTimeout<T>(promise: Promise<T>, ms: number, fallbackValue: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallbackValue), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function withTimeoutReject<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`TIMEOUT:${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 3500): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function toFirestoreValue(val: any): any {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return {
      arrayValue: {
        values: val.filter((v) => v !== undefined).map((v) => toFirestoreValue(v)),
      },
    };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    Object.keys(val).forEach((k) => {
      if (val[k] !== undefined) {
        fields[k] = toFirestoreValue(val[k]);
      }
    });
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

async function patchFirestoreDocRest(
  collectionPath: string,
  docId: string,
  data: Record<string, any>,
  timeoutMs = 3500,
  useUpdateMask = false
): Promise<boolean> {
  if (!canUseCloudQuota() || !firebaseConfigJson?.projectId || !firebaseConfigJson?.apiKey) return false;
  try {
    const dbId = firebaseConfigJson.firestoreDatabaseId || '(default)';
    const maskParams = useUpdateMask
      ? Object.keys(data)
          .filter((k) => data[k] !== undefined)
          .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
          .join('&')
      : '';
    const base = `https://firestore.googleapis.com/v1/projects/${firebaseConfigJson.projectId}/databases/${dbId}/documents/${collectionPath}/${encodeURIComponent(docId)}`;
    const url = `${base}?${maskParams ? `${maskParams}&` : ''}key=${firebaseConfigJson.apiKey}`;
    const fields: Record<string, any> = {};
    Object.keys(data).forEach((k) => {
      if (data[k] !== undefined) {
        fields[k] = toFirestoreValue(data[k]);
      }
    });
    const res = await fetchWithTimeout(
      url,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields }),
      },
      timeoutMs
    );
    if (res.status === 429) {
      markCloudQuotaExhausted();
      return false;
    }
    return res.ok;
  } catch {
    return false;
  }
}

let app: FirebaseApp | null = null;
let db: Firestore | null = null;
let isInitialized = false;

async function testConnection() {
  if (!db) return;
  try {
    await withTimeout(getDocFromServer(doc(db, 'test', 'connection')), 3500, null);
  } catch (error) {
    if (isQuotaError(error)) {
      markCloudQuotaExhausted();
    } else if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn('[Firebase Cloud] Trình duyệt đang offline hoặc chưa thể kết nối Firestore.');
    }
  }
}

try {
  if (firebaseConfigJson && firebaseConfigJson.projectId) {
    app = getApps().length === 0 ? initializeApp(firebaseConfigJson) : getApp();
    const dbId = (firebaseConfigJson as any).firestoreDatabaseId;
    const isCustomDb = Boolean(dbId && dbId !== '(default)');
    try {
      const localCacheConfig = {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      };
      db = isCustomDb
        ? initializeFirestore(app, localCacheConfig, dbId)
        : initializeFirestore(app, localCacheConfig);
    } catch {
      db = isCustomDb ? getFirestore(app, dbId) : getFirestore(app);
    }
    isInitialized = true;
    console.log('[Firebase Cloud] ✅ Khởi tạo kết nối Firestore Cloud + Persistent Cache thành công:', firebaseConfigJson.projectId);
    let alreadyTested = false;
    try {
      alreadyTested = typeof sessionStorage !== 'undefined' && sessionStorage.getItem('labgrade_fb_tested') === '1';
      if (!alreadyTested && typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem('labgrade_fb_tested', '1');
      }
    } catch {}
    if (!alreadyTested) {
      testConnection();
    }
  }
} catch (err) {
  console.warn('[Firebase Cloud] Không thể khởi tạo Firestore:', err);
}

let isCloudQuotaExhausted = false;
let quotaCooldownUntil = 0;
const QUOTA_COOLDOWN_MS = 5 * 60 * 1000; // Tự động cho phép thử kết nối lại sau 5 phút (hữu ích sau mốc 15:00 VN)
const quotaListeners = new Set<(exhausted: boolean) => void>();

function notifyQuotaListeners(exhausted: boolean) {
  quotaListeners.forEach((cb) => {
    try {
      cb(exhausted);
    } catch {}
  });
}

function canUseCloudQuota(): boolean {
  if (!isCloudQuotaExhausted) return true;
  if (quotaCooldownUntil > 0 && Date.now() >= quotaCooldownUntil) {
    isCloudQuotaExhausted = false;
    quotaCooldownUntil = 0;
    notifyQuotaListeners(false);
    return true;
  }
  return false;
}

export function getIsCloudQuotaExhausted(): boolean {
  canUseCloudQuota();
  return isCloudQuotaExhausted;
}

export function subscribeQuotaStatus(cb: (exhausted: boolean) => void): () => void {
  quotaListeners.add(cb);
  cb(getIsCloudQuotaExhausted());
  return () => {
    quotaListeners.delete(cb);
  };
}

export function markCloudQuotaExhausted(): void {
  quotaCooldownUntil = Date.now() + QUOTA_COOLDOWN_MS;
  if (!isCloudQuotaExhausted) {
    isCloudQuotaExhausted = true;
    console.warn('[Firebase Cloud] ⚠️ Hạn ngạch đọc/ghi hàng ngày của Firebase Spark đã đạt giới hạn (resource-exhausted). Hệ thống tự động chuyển sang bộ nhớ đệm cục bộ và sẽ thử đồng bộ lại sau.');
    notifyQuotaListeners(true);
  }
}

export function resetCloudQuotaStatus(): void {
  quotaCooldownUntil = 0;
  if (isCloudQuotaExhausted) {
    isCloudQuotaExhausted = false;
    notifyQuotaListeners(false);
  }
}

export { db, isInitialized as isFirebaseReady };

/**
 * Nén và làm sạch bài nộp trước khi ghi vào Cloud Firestore (đảm bảo luôn < 1MB / document và tiết kiệm băng thông)
 */
export function sanitizeSubmissionForCloud(sub: Submission): Submission {
  const clean = sanitizeSubmission(sub);
  const attemptsCount = clean.attempts.length;
  const trimmedAttempts = clean.attempts.map((att, idx) => {
    const isLatest = idx === attemptsCount - 1;
    const rawFileContent = typeof att.fileContent === 'string' ? att.fileContent : '';
    const safeFileContent = rawFileContent.length > 3500 ? rawFileContent.slice(0, 3500) : rawFileContent;
    const rawDataUrl = isLatest && typeof att.fileDataUrl === 'string' && att.fileDataUrl.length <= 220000
      ? att.fileDataUrl
      : undefined;
    const rawImg = isLatest && typeof att.imageBase64 === 'string' && att.imageBase64.length <= 220000
      ? att.imageBase64
      : undefined;
    return {
      ...att,
      fileContent: safeFileContent,
      fileDataUrl: rawDataUrl,
      imageBase64: rawImg,
    };
  });

  const candidate: Submission = {
    ...clean,
    attempts: trimmedAttempts,
  };

  try {
    if (JSON.stringify(candidate).length > 550000) {
      return {
        ...candidate,
        attempts: candidate.attempts.map((att) => ({
          ...att,
          fileContent: typeof att.fileContent === 'string' ? att.fileContent.slice(0, 1200) : '',
          fileDataUrl: undefined,
          imageBase64: undefined,
        })),
      };
    }
  } catch {}

  return candidate;
}

/**
 * Đẩy một bài nộp lên Firebase Cloud Firestore (có timeout 4s + dự phòng REST API chống treo máy học sinh)
 */
export async function saveSubmissionToCloud(sub: Submission): Promise<boolean> {
  if (!db || !canUseCloudQuota()) return false;
  const cleanSub = sanitizeSubmissionForCloud(sub);
  const payload = JSON.parse(JSON.stringify(cleanSub));
  try {
    const subRef = doc(db, 'submissions', cleanSub.id);
    await withTimeoutReject(setDoc(subRef, payload, { merge: true }), 4000, 'saveSubmissionToCloud');
    return true;
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
      return false;
    }
    if (isPermissionError(err)) {
      handleFirestoreError(err, OperationType.WRITE, `submissions/${cleanSub.id}`);
      return false;
    }
    // Dự phòng qua Firestore REST API nếu WebChannel SDK bị nghẽn/chặn ở mạng phòng máy
    const restOk = await patchFirestoreDocRest('submissions', cleanSub.id, payload, 3500);
    if (!restOk) {
      console.warn('[Firebase Cloud] Lỗi lưu bài nộp:', err?.message || err);
    }
    return restOk;
  }
}

/**
 * Đẩy hàng loạt bài nộp lên Firebase Cloud Firestore
 */
export async function batchSaveSubmissionsToCloud(submissions: Submission[]): Promise<boolean> {
  if (!db || !canUseCloudQuota() || submissions.length === 0) return false;
  try {
    const batch = writeBatch(db);
    // Giới hạn Firestore batch là tối đa 500 documents
    const toProcess = submissions.slice(0, 450);
    for (const sub of toProcess) {
      const cleanSub = sanitizeSubmissionForCloud(sub);
      const subRef = doc(db, 'submissions', cleanSub.id);
      const payload = JSON.parse(JSON.stringify(cleanSub));
      batch.set(subRef, payload, { merge: true });
    }
    await withTimeoutReject(batch.commit(), 5500, 'batchSaveSubmissionsToCloud');
    return true;
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
    } else {
      console.warn('[Firebase Cloud] Lỗi lưu batch bài nộp:', err?.message || err);
    }
    return false;
  }
}

/**
 * Tải danh sách bài nộp từ Firebase Cloud Firestore.
 * Mặc định ưu tiên lọc theo practiceDate (chỉ 1 điều kiện where -> KHÔNG cần Composite Index)
 * để giảm >90% lượt đọc Firebase Spark!
 */
export async function fetchSubmissionsFromCloud(options?: {
  practiceDate?: string;
  machineNumber?: string;
  maxLimit?: number;
}): Promise<Submission[]> {
  if (!db || !canUseCloudQuota()) return [];
  const maxLimit = options?.maxLimit ?? 150;
  const practiceDate = options?.practiceDate;
  const machineNumber = options?.machineNumber;
  try {
    const subCol = collection(db, 'submissions');
    let snap;
    if (machineNumber) {
      const qMachine = query(subCol, where('machineNumber', '==', machineNumber), limit(maxLimit));
      snap = await withTimeoutReject(getDocs(qMachine), 4500, 'fetchSubmissionsMachine');
    } else if (practiceDate) {
      const qToday = query(subCol, where('practiceDate', '==', practiceDate), limit(maxLimit));
      snap = await withTimeoutReject(getDocs(qToday), 4500, 'fetchSubmissionsToday');
    } else {
      try {
        const q = query(subCol, orderBy('latestSubmittedAt', 'desc'), limit(maxLimit));
        snap = await withTimeoutReject(getDocs(q), 4500, 'fetchSubmissionsAll');
      } catch {
        const qFallback = query(subCol, limit(maxLimit));
        snap = await withTimeoutReject(getDocs(qFallback), 4500, 'fetchSubmissionsFallback');
      }
    }
    const results: Submission[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      if (data && !String(data.id || docSnap.id).startsWith('mock-')) {
        const cleanSub = sanitizeSubmission({ ...data, id: data.id || docSnap.id });
        if (!practiceDate || cleanSub.practiceDate === practiceDate) {
          results.push(cleanSub);
        }
      }
    });
    results.sort((a, b) => (b.latestSubmittedAt || '').localeCompare(a.latestSubmittedAt || ''));
    return results;
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
    } else if (isPermissionError(err)) {
      handleFirestoreError(err, OperationType.LIST, 'submissions');
    } else {
      console.warn('[Firebase Cloud] Lỗi đọc bài nộp:', err?.message || err);
    }
    return [];
  }
}

/**
 * Xóa bài nộp trên Firebase Cloud Firestore (toàn bộ hoặc theo tên lớp)
 */
export async function deleteSubmissionsFromCloud(className?: string): Promise<boolean> {
  if (!db || !canUseCloudQuota()) return false;
  try {
    const subCol = collection(db, 'submissions');
    const normTarget = className ? normalizeClassName(className) : '';
    const q = normTarget
      ? query(subCol, where('className', '==', className), limit(300))
      : query(subCol, limit(400));
    const snap = await withTimeoutReject(getDocs(q), 5500, 'deleteSubmissionsGet');
    const batch = writeBatch(db);
    let count = 0;

    snap.forEach((docSnap) => {
      const data = docSnap.data();
      if (!normTarget || normalizeClassName(data.className || '') === normTarget) {
        batch.delete(docSnap.ref);
        count++;
      }
    });

    if (count > 0) {
      await withTimeoutReject(batch.commit(), 5500, 'deleteSubmissionsCommit');
    }
    return true;
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
    } else {
      handleFirestoreError(err, OperationType.DELETE, 'submissions');
    }
    return false;
  }
}

/**
 * Lắng nghe bài nộp thời gian thực HÔM NAY (Real-time Snapshot) từ Firebase Cloud Firestore.
 * Dùng 1 bộ lọc đơn where('practiceDate', '==', todayStr) để tránh tốn lượt đọc các ngày cũ và không cần index phức hợp.
 */
export function subscribeToSubmissionsCloud(
  onUpdate: (subs: Submission[]) => void,
  onError?: (err: any) => void
): Unsubscribe | null {
  if (!db || !canUseCloudQuota()) return null;
  try {
    const subCol = collection(db, 'submissions');
    const todayStr = getTodayDateString();
    const q = query(subCol, where('practiceDate', '==', todayStr), limit(150));
    return onSnapshot(
      q,
      (snapshot) => {
        try {
          if (!snapshot.metadata?.fromCache) {
            resetCloudQuotaStatus();
          }
          const results: Submission[] = [];
          snapshot.forEach((docSnap) => {
            const data = docSnap.data();
            if (data && !String(data.id || docSnap.id).startsWith('mock-')) {
              results.push(sanitizeSubmission({ ...data, id: data.id || docSnap.id }));
            }
          });
          results.sort((a, b) => (b.latestSubmittedAt || '').localeCompare(a.latestSubmittedAt || ''));
          onUpdate(results);
        } catch (procErr) {
          console.warn('[Firebase Cloud] Lỗi xử lý snapshot bài nộp:', procErr);
        }
      },
      (err) => {
        if (isQuotaError(err)) {
          markCloudQuotaExhausted();
        } else if (isPermissionError(err)) {
          handleFirestoreError(err, OperationType.LIST, 'submissions');
        } else {
          console.warn('[Firebase Cloud] Snapshot submissions:', err?.message || err);
        }
        if (onError) onError(err);
      }
    );
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
    } else {
      console.warn('[Firebase Cloud] Không thể subscribe submissions:', err);
    }
    return null;
  }
}

let inFlightRosterFetch: Promise<StudentRecord[]> | null = null;

/**
 * Lưu danh sách học sinh (Roster) lên Firebase Cloud Firestore
 * Dùng document đơn lẻ tối ưu chi phí Spark plan
 */
export async function saveRosterToCloud(roster: StudentRecord[]): Promise<boolean> {
  if (!db || !canUseCloudQuota()) return false;
  try {
    const rosterRef = doc(db, 'app_settings', 'student_roster');
    await withTimeoutReject(
      setDoc(rosterRef, {
        students: roster,
        updatedAt: new Date().toISOString(),
        count: roster.length,
      }),
      5000,
      'saveRosterToCloud'
    );
    return true;
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
    } else {
      console.warn('[Firebase Cloud] Lỗi lưu danh sách học sinh:', err?.message || err);
    }
    return false;
  }
}

/**
 * Tải danh sách học sinh (Roster) từ Firebase Cloud Firestore (chống gọi trùng lặp đồng thời)
 */
export async function fetchRosterFromCloud(): Promise<StudentRecord[]> {
  if (!db || !canUseCloudQuota()) return [];
  if (inFlightRosterFetch) return inFlightRosterFetch;

  inFlightRosterFetch = (async () => {
    try {
      const rosterRef = doc(db, 'app_settings', 'student_roster');
      const snap = await withTimeoutReject(getDoc(rosterRef), 4500, 'fetchRosterFromCloud');
      if (snap.exists()) {
        const data = snap.data();
        if (Array.isArray(data.students)) {
          return data.students;
        }
      }
      return [];
    } catch (err: any) {
      if (isQuotaError(err)) {
        markCloudQuotaExhausted();
      } else {
        console.warn('[Firebase Cloud] Lỗi đọc danh sách học sinh:', err?.message || err);
      }
      return [];
    }
  })();

  try {
    return await inFlightRosterFetch;
  } finally {
    inFlightRosterFetch = null;
  }
}

/**
 * Lắng nghe danh sách học sinh thời gian thực
 */
export function subscribeToRosterCloud(
  onUpdate: (roster: StudentRecord[]) => void,
  onError?: (err: any) => void
): Unsubscribe | null {
  if (!db || !canUseCloudQuota()) return null;
  try {
    const rosterRef = doc(db, 'app_settings', 'student_roster');
    return onSnapshot(
      rosterRef,
      (snap) => {
        try {
          if (snap.exists()) {
            const data = snap.data();
            if (Array.isArray(data.students)) {
              onUpdate(data.students);
            }
          }
        } catch (procErr) {
          console.warn('[Firebase Cloud] Lỗi xử lý snapshot roster:', procErr);
        }
      },
      (err) => {
        if (isQuotaError(err)) {
          markCloudQuotaExhausted();
        } else {
          console.warn('[Firebase Cloud] Snapshot roster:', err?.message || err);
        }
        if (onError) onError(err);
      }
    );
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
    } else {
      console.warn('[Firebase Cloud] Lỗi subscribe roster:', err);
    }
    return null;
  }
}

export interface CloudSessionSettings {
  allowSubmission?: boolean;
  allowedClasses?: string[];
  lockedClasses?: string[];
  teacherPin?: string;
  rosterVersion?: string;
  lockVersion?: number;
  updatedAt?: string;
}

let cachedCloudSettings: CloudSessionSettings | null = null;
let cachedSettingsFetchedAt = 0;
let hasLiveSettingsSnapshot = false;
let inFlightSettingsFetch: Promise<CloudSessionSettings | null> | null = null;
let lastWrittenSettingsSignature = '';
const SETTINGS_MEM_TTL_MS = 15000;

export function getCachedCloudSettings(): CloudSessionSettings | null {
  return cachedCloudSettings;
}

export function hasLiveCloudSettings(): boolean {
  return hasLiveSettingsSnapshot && cachedCloudSettings !== null;
}

function buildSettingsSignature(settings: CloudSessionSettings): string {
  return JSON.stringify({
    allowSubmission: typeof settings.allowSubmission === 'boolean' ? settings.allowSubmission : null,
    allowedClasses: Array.isArray(settings.allowedClasses) ? settings.allowedClasses : null,
    lockedClasses: Array.isArray(settings.lockedClasses) ? settings.lockedClasses : null,
    teacherPin: typeof settings.teacherPin === 'string' ? settings.teacherPin.trim() : null,
    rosterVersion: typeof settings.rosterVersion === 'string' ? settings.rosterVersion : null,
  });
}

function updateSettingsMemoryCache(next: CloudSessionSettings, fromLiveSnapshot = false) {
  const merged: CloudSessionSettings = {
    ...(cachedCloudSettings || {}),
    ...next,
  };
  cachedCloudSettings = merged;
  cachedSettingsFetchedAt = Date.now();
  if (fromLiveSnapshot) {
    hasLiveSettingsSnapshot = true;
    resetCloudQuotaStatus();
  }
  // Chỉ lưu teacherPin vào localStorage nếu máy đang ở quyền Giáo viên (tránh lộ trên máy học sinh)
  if (typeof next.teacherPin === 'string' && next.teacherPin.trim()) {
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem('labgrade_user_role') === 'teacher') {
        const pin = next.teacherPin.trim();
        localStorage.setItem('labgrade_teacher_pin_v1', pin);
        localStorage.setItem('labgrade_teacher_pin', pin);
      }
    } catch {}
  }
}

/**
 * Lưu cài đặt phiên thực hành (quyền nộp bài, danh sách lớp mở/khóa, mã pin, phiên bản danh sách...) lên Firebase Cloud
 * Có kiểm tra thay đổi (no-op detection) để không ghi trùng lặp tốn tài nguyên Firestore.
 */
export async function saveSettingsToCloud(settings: CloudSessionSettings): Promise<boolean> {
  if (!db || !canUseCloudQuota()) return false;
  const sig = buildSettingsSignature(settings);
  if (sig === lastWrittenSettingsSignature) {
    return true;
  }

  const nowIso = new Date().toISOString();
  const payload: Record<string, any> = {
    updatedAt: nowIso,
    lockVersion: Date.now(),
  };
  if (typeof settings.allowSubmission === 'boolean') {
    payload.allowSubmission = settings.allowSubmission;
  }
  if (Array.isArray(settings.allowedClasses)) {
    payload.allowedClasses = settings.allowedClasses;
  }
  if (Array.isArray(settings.lockedClasses)) {
    payload.lockedClasses = settings.lockedClasses;
  }
  if (typeof settings.teacherPin === 'string') {
    payload.teacherPin = settings.teacherPin;
  }
  if (typeof settings.rosterVersion === 'string') {
    payload.rosterVersion = settings.rosterVersion;
  }

  updateSettingsMemoryCache(payload, false);

  try {
    const settingsRef = doc(db, 'app_settings', 'session_config');
    await withTimeoutReject(setDoc(settingsRef, payload, { merge: true }), 3500, 'saveSettingsToCloud');
    lastWrittenSettingsSignature = sig;
    return true;
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
      return false;
    }
    const restOk = await patchFirestoreDocRest('app_settings', 'session_config', payload, 3500, true);
    if (restOk) {
      lastWrittenSettingsSignature = sig;
    } else {
      console.warn('[Firebase Cloud] Lỗi lưu cài đặt:', err?.message || err);
    }
    return restOk;
  }
}

/**
 * Tải cài đặt phiên thực hành (quyền nộp bài, mã pin, lớp mở/khóa...)
 * Ưu tiên dữ liệu từ listener thời gian thực và bộ nhớ đệm để KHÔNG lặp lại lượt đọc Firestore không cần thiết.
 */
export async function fetchSettingsFromCloud(options?: { forceServer?: boolean }): Promise<CloudSessionSettings | null> {
  const forceServer = Boolean(options?.forceServer);
  if (!forceServer) {
    if (hasLiveSettingsSnapshot && cachedCloudSettings) {
      return cachedCloudSettings;
    }
    if (cachedCloudSettings && Date.now() - cachedSettingsFetchedAt < SETTINGS_MEM_TTL_MS) {
      return cachedCloudSettings;
    }
  }

  if (!canUseCloudQuota()) {
    return cachedCloudSettings;
  }

  if (inFlightSettingsFetch) {
    return inFlightSettingsFetch;
  }

  inFlightSettingsFetch = (async () => {
    // 1. Thử truy vấn qua REST API với timeout 3s (ưu tiên cache HTTP bình thường trừ khi forceServer)
    try {
      if (firebaseConfigJson?.projectId && firebaseConfigJson?.apiKey) {
        const dbId = firebaseConfigJson.firestoreDatabaseId || '(default)';
        const url = `https://firestore.googleapis.com/v1/projects/${firebaseConfigJson.projectId}/databases/${dbId}/documents/app_settings/session_config?key=${firebaseConfigJson.apiKey}`;
        const res = await fetchWithTimeout(url, forceServer ? { cache: 'no-cache' } : {}, 3000);
        if (res.status === 429) {
          markCloudQuotaExhausted();
          return cachedCloudSettings;
        }
        if (res.ok) {
          const json = await res.json();
          const fields = json?.fields || {};
          const teacherPin = fields.teacherPin?.stringValue ? fields.teacherPin.stringValue.trim() : undefined;
          const allowSubmission = typeof fields.allowSubmission?.booleanValue === 'boolean' ? fields.allowSubmission.booleanValue : undefined;
          const rosterVersion = fields.rosterVersion?.stringValue ? fields.rosterVersion.stringValue.trim() : undefined;
          const lockVersion = fields.lockVersion?.integerValue ? Number(fields.lockVersion.integerValue) : undefined;
          const updatedAt = fields.updatedAt?.stringValue || undefined;

          let allowedClasses: string[] | undefined = undefined;
          if (fields.allowedClasses?.arrayValue?.values) {
            allowedClasses = fields.allowedClasses.arrayValue.values
              .map((v: any) => v?.stringValue)
              .filter(Boolean);
          }

          let lockedClasses: string[] | undefined = undefined;
          if (fields.lockedClasses?.arrayValue?.values) {
            lockedClasses = fields.lockedClasses.arrayValue.values
              .map((v: any) => v?.stringValue)
              .filter(Boolean);
          }

          const parsed: CloudSessionSettings = {
            allowSubmission,
            allowedClasses,
            lockedClasses,
            teacherPin,
            rosterVersion,
            lockVersion,
            updatedAt,
          };
          updateSettingsMemoryCache(parsed, false);
          return parsed;
        }
      }
    } catch (restErr) {
      console.warn('[Firebase Cloud REST] Lỗi/timeout đọc cài đặt:', restErr);
    }

    // 2. Dự phòng bằng Firestore JS SDK (hưởng lợi từ Persistent IndexedDB Cache)
    if (!db || !canUseCloudQuota()) return cachedCloudSettings;
    try {
      const settingsRef = doc(db, 'app_settings', 'session_config');
      const snap = await withTimeoutReject(getDoc(settingsRef), 2500, 'fetchSettingsSdk');
      if (snap.exists()) {
        const data = snap.data();
        const teacherPin = typeof data.teacherPin === 'string' && data.teacherPin.trim() ? data.teacherPin.trim() : undefined;
        const parsed: CloudSessionSettings = {
          allowSubmission: typeof data.allowSubmission === 'boolean' ? data.allowSubmission : undefined,
          allowedClasses: Array.isArray(data.allowedClasses) ? data.allowedClasses : undefined,
          lockedClasses: Array.isArray(data.lockedClasses) ? data.lockedClasses : undefined,
          teacherPin,
          rosterVersion: typeof data.rosterVersion === 'string' ? data.rosterVersion : undefined,
          lockVersion: typeof data.lockVersion === 'number' ? data.lockVersion : undefined,
          updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : undefined,
        };
        updateSettingsMemoryCache(parsed, false);
        return parsed;
      }
      return cachedCloudSettings;
    } catch (err: any) {
      if (isQuotaError(err)) {
        markCloudQuotaExhausted();
      } else {
        console.warn('[Firebase Cloud SDK] Lỗi đọc cài đặt phiên:', err?.message || err);
      }
      return cachedCloudSettings;
    }
  })();

  try {
    return await inFlightSettingsFetch;
  } finally {
    inFlightSettingsFetch = null;
  }
}

/**
 * Lắng nghe cài đặt phiên thực hành thời gian thực từ Firebase Cloud
 */
export function subscribeToSettingsCloud(
  onUpdate: (settings: CloudSessionSettings) => void,
  onError?: (err: any) => void
): Unsubscribe | null {
  if (!db || !canUseCloudQuota()) return null;
  try {
    const settingsRef = doc(db, 'app_settings', 'session_config');
    return onSnapshot(
      settingsRef,
      (snap) => {
        try {
          if (snap.exists()) {
            const data = snap.data();
            const nextSettings: CloudSessionSettings = {
              allowSubmission: typeof data.allowSubmission === 'boolean' ? data.allowSubmission : undefined,
              allowedClasses: Array.isArray(data.allowedClasses) ? data.allowedClasses : undefined,
              lockedClasses: Array.isArray(data.lockedClasses) ? data.lockedClasses : undefined,
              teacherPin: typeof data.teacherPin === 'string' && data.teacherPin.trim() ? data.teacherPin.trim() : undefined,
              rosterVersion: typeof data.rosterVersion === 'string' ? data.rosterVersion : undefined,
              lockVersion: typeof data.lockVersion === 'number' ? data.lockVersion : undefined,
              updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : undefined,
            };
            updateSettingsMemoryCache(nextSettings, !snap.metadata?.fromCache);
            onUpdate(nextSettings);
          }
        } catch (procErr) {
          console.warn('[Firebase Cloud] Lỗi xử lý snapshot cài đặt:', procErr);
        }
      },
      (err) => {
        if (isQuotaError(err)) {
          markCloudQuotaExhausted();
        } else if (isPermissionError(err)) {
          handleFirestoreError(err, OperationType.GET, 'app_settings/session_config');
        } else {
          console.warn('[Firebase Cloud] Snapshot settings:', err?.message || err);
        }
        if (onError) onError(err);
      }
    );
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
    } else {
      handleFirestoreError(err, OperationType.GET, 'app_settings/session_config');
    }
    return null;
  }
}

const gradebookReadCache = new Map<string, { doc: ClassGradebookDocument; cachedAt: number }>();
const GRADEBOOK_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * Lưu Bảng Tổng Hợp Điểm Vĩnh Viễn của 1 lớp (SP1, SP2,...) lên Firestore collection `gradebooks/{normClass}`
 */
export async function saveClassGradebookToCloud(gradebook: ClassGradebookDocument): Promise<boolean> {
  if (!db || !canUseCloudQuota() || !gradebook?.className) return false;
  const normCls = normalizeClassName(gradebook.className);
  if (!normCls) return false;
  const docPath = `gradebooks/${normCls}`;
  try {
    const ref = doc(db, 'gradebooks', normCls);
    let finalDoc: ClassGradebookDocument = {
      ...gradebook,
      className: normCls,
    };

    const cachedEntry = gradebookReadCache.get(normCls);
    let existingData: ClassGradebookDocument | null =
      cachedEntry && Date.now() - cachedEntry.cachedAt < GRADEBOOK_CACHE_TTL_MS
        ? cachedEntry.doc
        : null;

    if (!existingData) {
      const snap = await withTimeout(getDoc(ref), 3500, null);
      if (snap && snap.exists()) {
        existingData = snap.data() as ClassGradebookDocument;
      }
    }

    if (existingData) {
      const mergedMap = mergeGradebooksClient(
        { [normCls]: existingData },
        { [normCls]: finalDoc }
      );
      finalDoc = mergedMap[normCls] || finalDoc;
    }

    const payload = JSON.parse(JSON.stringify(finalDoc));
    gradebookReadCache.set(normCls, { doc: finalDoc, cachedAt: Date.now() });
    try {
      await withTimeoutReject(setDoc(ref, payload), 3500, 'saveClassGradebook');
      return true;
    } catch (writeErr: any) {
      if (isQuotaError(writeErr)) {
        markCloudQuotaExhausted();
        return false;
      }
      return await patchFirestoreDocRest('gradebooks', normCls, payload, 3500);
    }
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
    } else {
      handleFirestoreError(err, OperationType.WRITE, docPath);
    }
    return false;
  }
}

/**
 * Cập nhật ngay kết quả SP1, SP2,... từ 1 bài nộp vào Bảng Tổng Hợp Điểm Vĩnh Viễn trên Cloud Firestore
 * Tái sử dụng cache nội bộ hoặc localClassGradebook để tránh phát sinh 1 lượt đọc getDoc trước mỗi lần lưu.
 */
export async function saveSubmissionIntoCloudGradebook(
  sub: Submission,
  localClassGradebook?: ClassGradebookDocument
): Promise<boolean> {
  if (!db || !canUseCloudQuota() || !sub?.className || !sub?.assignmentId) return false;
  const normCls = normalizeClassName(sub.className);
  if (!normCls) return false;
  const docPath = `gradebooks/${normCls}`;
  try {
    const ref = doc(db, 'gradebooks', normCls);
    const currentMap: Record<string, ClassGradebookDocument> = {};
    const cachedEntry = gradebookReadCache.get(normCls);

    if (cachedEntry && Date.now() - cachedEntry.cachedAt < GRADEBOOK_CACHE_TTL_MS) {
      currentMap[normCls] = cachedEntry.doc;
    } else if (!localClassGradebook) {
      const snap = await withTimeout(getDoc(ref), 3000, null);
      if (snap && snap.exists()) {
        currentMap[normCls] = snap.data() as ClassGradebookDocument;
      }
    }

    if (localClassGradebook) {
      const mergedSeed = mergeGradebooksClient(currentMap, { [normCls]: localClassGradebook });
      if (mergedSeed[normCls]) currentMap[normCls] = mergedSeed[normCls];
    }

    const updatedMap = upsertGradebookFromSubmissionClient(currentMap, sub);
    const targetDoc = updatedMap[normCls];
    if (!targetDoc) return false;
    gradebookReadCache.set(normCls, { doc: targetDoc, cachedAt: Date.now() });
    const payload = JSON.parse(JSON.stringify(targetDoc));
    try {
      await withTimeoutReject(setDoc(ref, payload, { merge: true }), 3500, 'saveSubIntoGradebook');
      return true;
    } catch (writeErr: any) {
      if (isQuotaError(writeErr)) {
        markCloudQuotaExhausted();
        return false;
      }
      return await patchFirestoreDocRest('gradebooks', normCls, payload, 3500);
    }
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
    } else {
      handleFirestoreError(err, OperationType.WRITE, docPath);
    }
    return false;
  }
}

/**
 * Lưu đồng loạt toàn bộ Bảng Tổng Hợp Điểm Vĩnh Viễn các lớp lên Firestore Cloud
 */
export async function batchSaveGradebooksToCloud(
  gradebooks: Record<string, ClassGradebookDocument>
): Promise<boolean> {
  if (!db || !canUseCloudQuota() || !gradebooks) return false;
  const entries = Object.values(gradebooks).filter((g) => g && g.className && Object.keys(g.students || {}).length > 0);
  if (entries.length === 0) return true;
  try {
    for (const gb of entries) {
      await saveClassGradebookToCloud(gb);
    }
    return true;
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
    } else {
      handleFirestoreError(err, OperationType.WRITE, 'gradebooks');
    }
    return false;
  }
}

/**
 * Tải toàn bộ Bảng Tổng Hợp Điểm Vĩnh Viễn các lớp từ Cloud Firestore (rất nhẹ: tối đa ~13-20 doc)
 */
export async function fetchAllGradebooksFromCloud(): Promise<Record<string, ClassGradebookDocument>> {
  if (!db || !canUseCloudQuota()) return {};
  try {
    const colRef = collection(db, 'gradebooks');
    const q = query(colRef, limit(100));
    const snap = await withTimeoutReject(getDocs(q), 4500, 'fetchAllGradebooks');
    const map: Record<string, ClassGradebookDocument> = {};
    const now = Date.now();
    snap.forEach((docSnap) => {
      const data = docSnap.data() as ClassGradebookDocument;
      if (data && (data.className || docSnap.id)) {
        const normCls = normalizeClassName(data.className || docSnap.id);
        const gbDoc: ClassGradebookDocument = {
          className: normCls,
          students: data.students || {},
          updatedAt: data.updatedAt || new Date().toISOString(),
        };
        map[normCls] = gbDoc;
        gradebookReadCache.set(normCls, { doc: gbDoc, cachedAt: now });
      }
    });
    return map;
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
    } else {
      handleFirestoreError(err, OperationType.LIST, 'gradebooks');
    }
    return {};
  }
}

/**
 * Xóa bảng điểm vĩnh viễn trên Cloud Firestore (chỉ khi giáo viên chủ động xác nhận xóa)
 */
export async function deleteGradebooksFromCloud(className?: string): Promise<boolean> {
  if (!db || !canUseCloudQuota()) return false;
  try {
    if (className && className !== 'Tất cả') {
      const normCls = normalizeClassName(className);
      gradebookReadCache.delete(normCls);
      await withTimeoutReject(deleteDoc(doc(db, 'gradebooks', normCls)), 4500, 'deleteGradebook');
      return true;
    }
    gradebookReadCache.clear();
    const colRef = collection(db, 'gradebooks');
    const snap = await withTimeoutReject(getDocs(colRef), 4500, 'getGradebooksForDelete');
    const batch = writeBatch(db);
    let count = 0;
    snap.forEach((docSnap) => {
      batch.delete(docSnap.ref);
      count++;
    });
    if (count > 0) await withTimeoutReject(batch.commit(), 5000, 'commitDeleteGradebooks');
    return true;
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
    } else {
      handleFirestoreError(err, OperationType.DELETE, 'gradebooks');
    }
    return false;
  }
}

export interface OnlinePresenceRecord {
  id?: string;
  clientId: string;
  machineNumber: string;
  className: string;
  studentLeader: string;
  lastSeen: number;
  online?: boolean;
}

export const PRESENCE_CLOUD_TTL_MS = 180000;

export function buildPresenceDocId(clientId: string, className?: string, machineNumber?: string): string {
  const cleanMach = (machineNumber || '').trim();
  if (cleanMach) {
    const normCls = normalizeClassName(className || '') || 'ALL';
    const safeMach = cleanMach.replace(/[^a-zA-Z0-9_\-]/g, '_');
    return `${normCls}__${safeMach}`;
  }
  return `cli_${(clientId || 'anon').replace(/[^a-zA-Z0-9_\-]/g, '_')}`;
}

/**
 * Cập nhật trạng thái Online / Offline của máy học sinh lên Cloud Firestore (dành cho Vercel)
 */
export async function updatePresenceCloud(info: {
  clientId: string;
  machineNumber: string;
  className: string;
  studentLeader: string;
  online: boolean;
}): Promise<boolean> {
  if (!db || !canUseCloudQuota()) return false;
  const docId = buildPresenceDocId(info.clientId, info.className, info.machineNumber);
  try {
    const ref = doc(db, 'lab_presence', docId);
    if (!info.online || !info.machineNumber.trim()) {
      await withTimeout(
        setDoc(
          ref,
          {
            id: docId,
            clientId: info.clientId,
            machineNumber: info.machineNumber || '',
            className: info.className || '',
            studentLeader: info.studentLeader || '',
            lastSeen: 0,
            online: false,
          },
          { merge: true }
        ),
        3500,
        undefined
      );
      return true;
    }

    await withTimeout(
      setDoc(
        ref,
        {
          id: docId,
          clientId: info.clientId,
          machineNumber: info.machineNumber.trim(),
          className: info.className || '',
          studentLeader: (info.studentLeader || '').trim(),
          lastSeen: Date.now(),
          online: true,
        },
        { merge: true }
      ),
      3500,
      undefined
    );
    return true;
  } catch (err: any) {
    if (isQuotaError(err)) {
      markCloudQuotaExhausted();
    }
    return false;
  }
}

/**
 * Gửi tín hiệu Offline ngay khi học sinh đóng tab trình duyệt trên Vercel (keepalive REST)
 */
export function markPresenceOfflineBeaconCloud(docId: string): void {
  if (!canUseCloudQuota() || !docId || !firebaseConfigJson?.projectId || !firebaseConfigJson?.apiKey) return;
  try {
    const dbId = firebaseConfigJson.firestoreDatabaseId || '(default)';
    const url = `https://firestore.googleapis.com/v1/projects/${firebaseConfigJson.projectId}/databases/${dbId}/documents/lab_presence/${encodeURIComponent(docId)}?updateMask.fieldPaths=online&updateMask.fieldPaths=lastSeen&key=${firebaseConfigJson.apiKey}`;
    fetch(url, {
      method: 'PATCH',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          online: { booleanValue: false },
          lastSeen: { integerValue: '0' },
        },
      }),
    }).catch(() => {});
  } catch {}
}

/**
 * Tải danh sách máy học sinh đang Online từ Cloud Firestore (chỉ lọc online == true)
 */
export async function fetchPresenceFromCloud(): Promise<OnlinePresenceRecord[]> {
  if (!db || !canUseCloudQuota()) return [];
  try {
    const colRef = collection(db, 'lab_presence');
    const q = query(colRef, where('online', '==', true), limit(100));
    const snap = await withTimeoutReject(getDocs(q), 4000, 'fetchPresence');
    const cutoff = Date.now() - PRESENCE_CLOUD_TTL_MS;
    const list: OnlinePresenceRecord[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data() as OnlinePresenceRecord;
      if (data && data.online !== false && Number(data.lastSeen) > cutoff && data.machineNumber) {
        list.push({
          id: docSnap.id,
          clientId: data.clientId || docSnap.id,
          machineNumber: data.machineNumber,
          className: data.className || '',
          studentLeader: data.studentLeader || '',
          lastSeen: Number(data.lastSeen),
          online: true,
        });
      }
    });
    return list;
  } catch (err: any) {
    if (isQuotaError(err)) markCloudQuotaExhausted();
    return [];
  }
}

/**
 * Lắng nghe trạng thái Online / Offline theo thời gian thực (chỉ bật ở Máy Chiếu / Giáo Viên trên Vercel)
 */
export function subscribeToPresenceCloud(
  onUpdate: (machines: OnlinePresenceRecord[]) => void,
  onError?: (err: any) => void
): Unsubscribe | null {
  if (!db || !canUseCloudQuota()) return null;
  try {
    const colRef = collection(db, 'lab_presence');
    const q = query(colRef, where('online', '==', true), limit(100));
    return onSnapshot(
      q,
      (snapshot) => {
        try {
          if (!snapshot.metadata?.fromCache) {
            resetCloudQuotaStatus();
          }
          const cutoff = Date.now() - PRESENCE_CLOUD_TTL_MS;
          const list: OnlinePresenceRecord[] = [];
          snapshot.forEach((docSnap) => {
            const data = docSnap.data() as OnlinePresenceRecord;
            if (data && data.online !== false && Number(data.lastSeen) > cutoff && data.machineNumber) {
              list.push({
                id: docSnap.id,
                clientId: data.clientId || docSnap.id,
                machineNumber: data.machineNumber,
                className: data.className || '',
                studentLeader: data.studentLeader || '',
                lastSeen: Number(data.lastSeen),
                online: true,
              });
            }
          });
          onUpdate(list);
        } catch {}
      },
      (err) => {
        if (isQuotaError(err)) {
          markCloudQuotaExhausted();
        }
        if (onError) onError(err);
      }
    );
  } catch {
    return null;
  }
}
