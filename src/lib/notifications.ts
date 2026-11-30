export type AppNotificationType = 'attendance_updated' | 'class_rescheduled';

export interface AppNotificationItem {
  id: string;
  type: AppNotificationType;
  title: string;
  message: string;
  entityType: string | null;
  entityId: string | null;
  isRead: boolean;
  createdAt: string;
  createdAtIST: string;
}

export interface AppToast {
  id: string;
  type: AppNotificationType;
  title: string;
  message: string;
}

const TOAST_EVENT_NAME = 'sbit:notification-toast';

export function pushNotificationToast(toast: Omit<AppToast, 'id'>): void {
  if (typeof window === 'undefined') return;
  const detail: AppToast = {
    ...toast,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  };
  window.dispatchEvent(new CustomEvent<AppToast>(TOAST_EVENT_NAME, { detail }));
}

export function subscribeNotificationToasts(handler: (toast: AppToast) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (ev: Event) => {
    const customEv = ev as CustomEvent<AppToast>;
    if (customEv.detail) {
      handler(customEv.detail);
    }
  };
  window.addEventListener(TOAST_EVENT_NAME, listener);
  return () => window.removeEventListener(TOAST_EVENT_NAME, listener);
}
