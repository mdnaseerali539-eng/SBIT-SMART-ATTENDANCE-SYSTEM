import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, CalendarClock, Check, CheckCircle2, X } from 'lucide-react';
import { apiFetch, subscribeDataChange } from '../lib/api';
import {
  AppNotificationItem,
  AppToast,
  pushNotificationToast,
  subscribeNotificationToasts,
} from '../lib/notifications';

const MAX_VISIBLE_TOASTS = 4;
const TOAST_TTL_MS = 6500;

export const NotificationToastHost: React.FC = () => {
  const [toasts, setToasts] = useState<AppToast[]>([]);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const dismissToast = useCallback((id: string) => {
    const t = timersRef.current.get(id);
    if (t) {
      clearTimeout(t);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  useEffect(() => {
    const unsub = subscribeNotificationToasts((toast) => {
      setToasts((prev) => [toast, ...prev].slice(0, MAX_VISIBLE_TOASTS));
      const timer = setTimeout(() => {
        timersRef.current.delete(toast.id);
        setToasts((prev) => prev.filter((item) => item.id !== toast.id));
      }, TOAST_TTL_MS);
      timersRef.current.set(toast.id, timer);
    });

    return () => {
      unsub();
      for (const t of timersRef.current.values()) clearTimeout(t);
      timersRef.current.clear();
    };
  }, []);

  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      aria-label="Notifications"
      className="fixed top-4 right-4 z-50 flex flex-col gap-2.5 w-full max-w-sm pointer-events-none px-4 sm:px-0"
    >
      {toasts.map((toast) => {
        const isAttendance = toast.type === 'attendance_updated';
        return (
          <div
            key={toast.id}
            role="status"
            className={`pointer-events-auto rounded-xl border bg-white shadow-lg p-3.5 flex items-start gap-3 transition-all ${
              isAttendance ? 'border-emerald-200' : 'border-amber-200'
            }`}
          >
            <div
              className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                isAttendance
                  ? 'bg-emerald-50 text-emerald-700'
                  : 'bg-amber-50 text-amber-700'
              }`}
            >
              {isAttendance ? (
                <CheckCircle2 className="h-4 w-4" />
              ) : (
                <CalendarClock className="h-4 w-4" />
              )}
            </div>
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="text-xs font-bold text-slate-900">{toast.title}</div>
              <p className="text-xs text-slate-600 leading-relaxed">{toast.message}</p>
            </div>
            <button
              type="button"
              onClick={() => dismissToast(toast.id)}
              aria-label="Dismiss notification"
              className="p-1 text-slate-400 hover:text-slate-700 rounded-md hover:bg-slate-100 shrink-0"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
};

interface NotificationBellProps {
  userId: string;
  refreshSignal?: number | string | null;
}

function loadToastedIdSet(storageKey: string): Set<string> {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return new Set();
    const raw = window.sessionStorage.getItem(storageKey);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.filter((v): v is string => typeof v === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function saveToastedIdSet(storageKey: string, ids: Set<string>): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    window.sessionStorage.setItem(storageKey, JSON.stringify(Array.from(ids).slice(-100)));
  } catch {
    // Ignore storage errors
  }
}

export const NotificationBell: React.FC<NotificationBellProps> = ({ userId, refreshSignal }) => {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<AppNotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const storageKey = `sbit_toasted_notifs:${userId}`;
  const toastedIdsRef = useRef<Set<string>>(loadToastedIdSet(storageKey));

  useEffect(() => {
    toastedIdsRef.current = loadToastedIdSet(storageKey);
  }, [storageKey]);

  const fetchNotifications = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{ items: AppNotificationItem[]; unreadCount: number }>(
        '/api/notifications',
        { cache: 'no-store' }
      );
      setItems(res.items || []);
      setUnreadCount(res.unreadCount || 0);

      const newUnread = (res.items || []).filter(
        (n) => !n.isRead && !toastedIdsRef.current.has(n.id)
      );
      if (newUnread.length > 0) {
        // Show up to 2 most recent unseen alerts as toasts
        for (const n of newUnread.slice(0, 2).reverse()) {
          pushNotificationToast({
            type: n.type,
            title: n.title,
            message: n.message,
          });
        }
        for (const n of newUnread) {
          toastedIdsRef.current.add(n.id);
        }
        saveToastedIdSet(storageKey, toastedIdsRef.current);
      }
    } catch {
      // Ignore transient network errors
    } finally {
      setLoading(false);
    }
  }, [storageKey]);

  useEffect(() => {
    void fetchNotifications();
  }, [fetchNotifications, refreshSignal]);

  useEffect(() => {
    return subscribeDataChange((type) => {
      if (type === 'ATTENDANCE_MARKED' || type === 'DATA_UPDATED' || type === 'SETTINGS_UPDATED') {
        void fetchNotifications();
      }
    });
  }, [fetchNotifications]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  async function handleMarkRead(id: string) {
    setItems((prev) => prev.map((n) => (n.id === id ? { ...n, isRead: true } : n)));
    setUnreadCount((c) => Math.max(0, c - 1));
    try {
      await apiFetch(`/api/notifications/${id}/read`, { method: 'PATCH' });
    } catch {
      void fetchNotifications();
    }
  }

  async function handleMarkAllRead() {
    setItems((prev) => prev.map((n) => ({ ...n, isRead: true })));
    setUnreadCount(0);
    try {
      await apiFetch('/api/notifications/read-all', { method: 'POST' });
    } catch {
      void fetchNotifications();
    }
  }

  return (
    <div ref={panelRef} className="relative">
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) void fetchNotifications();
        }}
        aria-label="Toggle notifications"
        className="relative inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 whitespace-nowrap"
      >
        <Bell className="h-3.5 w-3.5 text-slate-700" />
        <span className="hidden sm:inline">Alerts</span>
        {unreadCount > 0 && (
          <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-blue-600 text-[10px] font-bold text-white font-mono-tabular">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-80 sm:w-96 rounded-xl border border-slate-200 bg-white shadow-xl z-40 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2 bg-slate-50">
            <div>
              <h4 className="text-xs font-bold text-slate-900">Notifications</h4>
              <p className="text-[11px] text-slate-500">
                Attendance updates & class schedule alerts
              </p>
            </div>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={handleMarkAllRead}
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-700 hover:underline"
              >
                <Check className="h-3 w-3" />
                Mark all read
              </button>
            )}
          </div>

          <div className="max-h-80 overflow-y-auto divide-y divide-slate-100">
            {loading && items.length === 0 ? (
              <div className="p-4 text-center text-xs text-slate-500">Loading alerts...</div>
            ) : items.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                No notifications yet. You will be alerted here when your attendance is updated or a class is rescheduled.
              </div>
            ) : (
              items.map((n) => {
                const isAttendance = n.type === 'attendance_updated';
                return (
                  <div
                    key={n.id}
                    className={`p-3.5 flex items-start gap-2.5 text-xs transition-colors ${
                      n.isRead ? 'bg-white' : 'bg-blue-50/40'
                    }`}
                  >
                    <div
                      className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                        isAttendance
                          ? 'bg-emerald-50 text-emerald-700'
                          : 'bg-amber-50 text-amber-700'
                      }`}
                    >
                      {isAttendance ? (
                        <CheckCircle2 className="h-3.5 w-3.5" />
                      ) : (
                        <CalendarClock className="h-3.5 w-3.5" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-slate-900 flex items-center gap-1.5">
                          {n.title}
                          {!n.isRead && (
                            <span className="h-1.5 w-1.5 rounded-full bg-blue-600 inline-block" />
                          )}
                        </span>
                      </div>
                      <p className="text-slate-600 leading-relaxed">{n.message}</p>
                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        <span className="text-[10px] font-mono-tabular text-slate-400">
                          {n.createdAtIST}
                        </span>
                        {!n.isRead && (
                          <button
                            type="button"
                            onClick={() => handleMarkRead(n.id)}
                            className="text-[11px] font-medium text-blue-700 hover:underline"
                          >
                            Mark read
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
};
