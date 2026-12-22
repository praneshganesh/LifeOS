import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  appendLog,
  createLastDoneItem,
  dropCompletionLog,
  getLastDoneAt,
  labelsMatch,
  normalizeItem,
  normalizeLabel,
  normalizeRemindTime,
  parseDateInput,
  resolveRemindAt,
  sortByMostRecent,
  startOfDayISO,
  type LastDoneItem,
  type LogDoneInput,
  type RemindInterval,
} from '@/lib/lastDone';
import { finalizeReminderLabel } from '@/lib/dates';
import {
  cancelLastDoneReminder,
  ensureNotificationHandler,
  syncLastDoneReminders,
} from '@/lib/lastDoneNotifications';
import {
  loadVersionedArray,
  saveVersionedArray,
} from '@/lib/storage/versioned';
import { queueReminderDelete, queueReminderUpsert } from '@/lib/sync/outbox';
import { subscribeSyncApplied } from '@/lib/sync/engine';

const STORAGE_KEY = 'lifeos:last-done:v2';
const LEGACY_STORAGE_KEY = 'lifeos:last-done:v1';
const SCHEMA_VERSION = 1;

type LastDoneContextValue = {
  items: LastDoneItem[];
  ready: boolean;
  /**
   * Mark done. Reuses the activity label and **appends** a new log entry.
   * Optional doneAt / remind fields layer on when provided.
   */
  logDone: (input: LogDoneInput) => Promise<LastDoneItem>;
  /** One-off future reminder, does not mark the activity done. */
  setReminder: (input: {
    label: string;
    remindAt: string;
    remindTime?: string;
    notes?: string;
    remindInterval?: RemindInterval;
    inventoryItemId?: string | null;
    personId?: string | null;
    assignedTo?: string | null;
  }) => Promise<LastDoneItem>;
  /**
   * Rename an activity and/or change its repeat reminder.
   * `remindInterval: null` clears the reminder; an interval re-anchors it
   * from the most recent done date.
   */
  updateActivity: (
    id: string,
    patch: {
      label?: string;
      notes?: string | null;
      remindAt?: string | null;
      remindTime?: string | null;
      remindInterval?: RemindInterval | null;
      alertMode?: 'auto' | 'custom' | null;
      userAlerts?: import('@/lib/reminderAlerts').UserAlertSpec[] | null;
    }
  ) => Promise<LastDoneItem>;
  /** Delete the whole activity (all logs). */
  remove: (id: string) => Promise<void>;
  /** Delete one mistaken log. Removes the activity if no logs remain. */
  removeLog: (itemId: string, logId: string) => Promise<void>;
};

const LastDoneContext = createContext<LastDoneContextValue | null>(null);

async function loadItems(): Promise<LastDoneItem[]> {
  try {
    const fromVersioned = await loadVersionedArray<LastDoneItem>(
      STORAGE_KEY,
      SCHEMA_VERSION,
      normalizeItem
    );
    if (fromVersioned.length) return sortByMostRecent(fromVersioned);

    // Legacy bare array under v2 or v1 key
    for (const key of [STORAGE_KEY, LEGACY_STORAGE_KEY]) {
      const raw = await AsyncStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) continue;
      const items = parsed
        .map(normalizeItem)
        .filter((i): i is LastDoneItem => i != null);
      const sorted = sortByMostRecent(items);
      if (sorted.length) {
        await saveVersionedArray(STORAGE_KEY, SCHEMA_VERSION, sorted);
        return sorted;
      }
    }
    return [];
  } catch {
    return [];
  }
}

async function saveItems(items: LastDoneItem[]) {
  await saveVersionedArray(STORAGE_KEY, SCHEMA_VERSION, items);
}

/** Stamp the last-write-wins clock right before persisting a mutation. */
function touch(item: LastDoneItem): LastDoneItem {
  return { ...item, updatedAt: new Date().toISOString() };
}

function applyLog(existing: LastDoneItem | null, input: LogDoneInput): LastDoneItem {
  const doneDate =
    (input.doneAt ? parseDateInput(input.doneAt) : null) ?? new Date();

  const hasExplicitRemind =
    input.remindInterval !== undefined || input.remindAt !== undefined;

  const linkOpts =
    input.inventoryItemId === null
      ? { inventoryItemId: null as string | null }
      : input.inventoryItemId
        ? { inventoryItemId: input.inventoryItemId }
        : {};
  const personOpts =
    input.personId === null
      ? { personId: null as string | null, assignedTo: null as string | null }
      : input.personId
        ? {
            personId: input.personId,
            assignedTo: input.assignedTo || undefined,
          }
        : input.assignedTo
          ? { assignedTo: input.assignedTo }
          : {};

  if (existing) {
    if (hasExplicitRemind) {
      const remindFields = resolveRemindAt(doneDate, {
        remindInterval: input.remindInterval,
        remindAt: input.remindAt,
      });
      return appendLog(existing, {
        doneAt: doneDate,
        ...remindFields,
        ...linkOpts,
        ...personOpts,
        replaceRemind: true,
      });
    }

    if (existing.remindInterval) {
      // Weekday series: done today means today's slot is handled, even if it
      // was marked before the reminder time. Look from the end of the day.
      const rollFrom =
        existing.remindInterval.unit === 'weekdays'
          ? new Date(
              doneDate.getFullYear(),
              doneDate.getMonth(),
              doneDate.getDate(),
              23,
              59,
              59,
              999
            )
          : doneDate;
      const rolled = resolveRemindAt(rollFrom, {
        remindInterval: existing.remindInterval,
      });
      return appendLog(existing, {
        doneAt: doneDate,
        ...rolled,
        ...linkOpts,
        ...personOpts,
        replaceRemind: true,
      });
    }

    // Once: keep the date so the schedule still says Once, and stop reminding.
    if (existing.remindAt) {
      return appendLog(existing, {
        doneAt: doneDate,
        remindAt: existing.remindAt,
        onceDone: true,
        ...linkOpts,
        ...personOpts,
        replaceRemind: true,
      });
    }
    return appendLog(existing, {
      doneAt: doneDate,
      ...linkOpts,
      ...personOpts,
      replaceRemind: true,
    });
  }

  const label = normalizeLabel(input.label ?? '');
  const remindFields = hasExplicitRemind
    ? resolveRemindAt(doneDate, {
        remindInterval: input.remindInterval,
        remindAt: input.remindAt,
      })
    : {};

  return createLastDoneItem(label, {
    doneAt: doneDate,
    ...remindFields,
    ...(typeof input.inventoryItemId === 'string' && input.inventoryItemId
      ? { inventoryItemId: input.inventoryItemId }
      : {}),
    ...(typeof input.personId === 'string' && input.personId
      ? { personId: input.personId, assignedTo: input.assignedTo || undefined }
      : {}),
  });
}

export function LastDoneProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<LastDoneItem[]>([]);
  const [ready, setReady] = useState(false);
  /** Always-current list so rapid logDone / Talk turns don’t drop writes. */
  const itemsRef = useRef<LastDoneItem[]>([]);

  const resyncReminders = useCallback(() => {
    void syncLastDoneReminders(itemsRef.current);
  }, []);

  useEffect(() => {
    let alive = true;
    void ensureNotificationHandler();
    loadItems().then((loaded) => {
      if (!alive) return;
      itemsRef.current = loaded;
      setItems(loaded);
      setReady(true);
      // Persist migrated shape to v2
      if (loaded.length) void saveItems(loaded);
      void syncLastDoneReminders(loaded);
    });
    return () => {
      alive = false;
    };
  }, []);

  // Rebuild soonest-64 when returning to foreground so later alerts fill in.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      resyncReminders();
    });
    return () => sub.remove();
  }, [resyncReminders]);

  // Reload when the sync engine merges remote rows into the local store.
  useEffect(() => {
    return subscribeSyncApplied((tables) => {
      if (!tables.includes('reminders')) return;
      void loadItems().then((loaded) => {
        const prev = itemsRef.current;
        // Skip React updates when sync echoes the same rows — otherwise the
        // activity detail screen re-binds drafts and visibly jitters every few seconds.
        const unchanged =
          prev.length === loaded.length &&
          prev.every(
            (p, i) =>
              p.id === loaded[i]?.id &&
              p.updatedAt === loaded[i]?.updatedAt &&
              p.label === loaded[i]?.label &&
              p.notes === loaded[i]?.notes &&
              p.remindAt === loaded[i]?.remindAt &&
              p.remindTime === loaded[i]?.remindTime &&
              JSON.stringify(p.remindInterval ?? null) ===
                JSON.stringify(loaded[i]?.remindInterval ?? null) &&
              (p.logs?.length ?? 0) === (loaded[i]?.logs?.length ?? 0)
          );
        if (unchanged) return;
        itemsRef.current = loaded;
        setItems(loaded);
        void syncLastDoneReminders(loaded);
      });
    });
  }, []);

  const persist = useCallback(async (next: LastDoneItem[]) => {
    const sorted = sortByMostRecent(next);
    itemsRef.current = sorted;
    setItems(sorted);
    await saveItems(sorted);
  }, []);

  const logDone = useCallback(
    async (input: LogDoneInput) => {
      const list = itemsRef.current;
      if (input.id) {
        const existing = list.find((i) => i.id === input.id);
        if (!existing) throw new Error('Item not found');
        const updated = touch(applyLog(existing, input));
        await persist(list.map((i) => (i.id === updated.id ? updated : i)));
        await syncLastDoneReminders(itemsRef.current);
        void queueReminderUpsert(updated);
        return updated;
      }

      const label = normalizeLabel(input.label ?? '');
      if (!label) throw new Error('Label required');

      const linkId =
        typeof input.inventoryItemId === 'string' && input.inventoryItemId
          ? input.inventoryItemId
          : undefined;

      const personId =
        typeof input.personId === 'string' && input.personId
          ? input.personId
          : undefined;

      const samePerson = (i: LastDoneItem) =>
        personId ? i.personId === personId || !i.personId : true;

      // Prefer same label on the same linked thing; else same label unlinked (then attach)
      const match =
        (linkId
          ? list.find(
              (i) =>
                labelsMatch(i.label, label) &&
                i.inventoryItemId === linkId &&
                samePerson(i)
            )
          : undefined) ||
        list.find(
          (i) =>
            labelsMatch(i.label, label) &&
            samePerson(i) &&
            (!linkId || !i.inventoryItemId || i.inventoryItemId === linkId)
        );

      if (match) {
        const updated = touch(applyLog(match, { ...input, id: match.id }));
        await persist(list.map((i) => (i.id === updated.id ? updated : i)));
        await syncLastDoneReminders(itemsRef.current);
        void queueReminderUpsert(updated);
        return updated;
      }

      const created = touch(applyLog(null, { ...input, label }));
      await persist([created, ...list]);
      resyncReminders();
      void queueReminderUpsert(created);
      return created;
    },
    [persist, resyncReminders]
  );

  const setReminder = useCallback(
    async (input: {
      label: string;
      remindAt: string;
      remindTime?: string;
      notes?: string;
      remindInterval?: RemindInterval;
      inventoryItemId?: string | null;
      personId?: string | null;
      assignedTo?: string | null;
    }) => {
      const list = itemsRef.current;
      const label = finalizeReminderLabel(normalizeLabel(input.label ?? ''));
      if (!label) throw new Error('Label required');
      const remindFields = resolveRemindAt(new Date(), {
        // Keep the caller's first due date when setting a cadence (don't jump
        // "Every 1 wk" / "every day" to the next period).
        remindAt: input.remindAt,
        remindInterval: input.remindInterval,
      });
      if (!remindFields.remindAt) throw new Error('Invalid reminder date');
      const clock =
        !input.remindInterval && !remindFields.remindInterval
          ? normalizeRemindTime(input.remindTime)
          : '';
      const linkId =
        typeof input.inventoryItemId === 'string' && input.inventoryItemId
          ? input.inventoryItemId
          : undefined;
      const personId =
        typeof input.personId === 'string' && input.personId
          ? input.personId
          : undefined;
      const assignedTo = input.assignedTo?.trim() || undefined;

      const samePerson = (i: LastDoneItem) =>
        personId ? i.personId === personId || !i.personId : true;

      const match =
        (linkId
          ? list.find(
              (i) =>
                labelsMatch(i.label, label) &&
                i.inventoryItemId === linkId &&
                samePerson(i)
            )
          : undefined) ||
        list.find((i) => labelsMatch(i.label, label) && samePerson(i));

      if (match) {
        const updated: LastDoneItem = touch({
          ...match,
          ...remindFields,
          remindTime: clock || undefined,
          ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
          ...(linkId ? { inventoryItemId: linkId } : {}),
          ...(personId ? { personId, assignedTo: assignedTo || match.assignedTo } : {}),
        });
        if (!clock) delete updated.remindTime;
        await persist(list.map((i) => (i.id === updated.id ? updated : i)));
        resyncReminders();
        void queueReminderUpsert(updated);
        return updated;
      }

      const created = touch(
        createLastDoneItem(label, {
          doneAt: null,
          remindAt: remindFields.remindAt,
          remindTime: clock || undefined,
          remindInterval: remindFields.remindInterval,
          notes: input.notes?.trim(),
          inventoryItemId: linkId,
          personId,
          assignedTo,
        })
      );
      await persist([created, ...list]);
      resyncReminders();
      void queueReminderUpsert(created);
      return created;
    },
    [persist, resyncReminders]
  );

  const updateActivity = useCallback(
    async (
      id: string,
      patch: {
        label?: string;
        notes?: string | null;
        remindAt?: string | null;
        remindTime?: string | null;
        remindInterval?: RemindInterval | null;
        alertMode?: 'auto' | 'custom' | null;
        userAlerts?: import('@/lib/reminderAlerts').UserAlertSpec[] | null;
      }
    ) => {
      const list = itemsRef.current;
      const existing = list.find((i) => i.id === id);
      if (!existing) throw new Error('Item not found');
      let updated: LastDoneItem = { ...existing };
      if (patch.label !== undefined) {
        const label = finalizeReminderLabel(normalizeLabel(patch.label));
        if (!label) throw new Error('Label required');
        updated = { ...updated, label };
      }
      if (patch.notes !== undefined) {
        const notes = patch.notes?.trim();
        updated = notes
          ? { ...updated, notes }
          : { ...updated, notes: undefined };
      }
      if (patch.remindAt !== undefined) {
        if (patch.remindAt === null) {
          updated = {
            ...updated,
            remindAt: undefined,
            remindTime: undefined,
            remindInterval: undefined,
            onceDone: undefined,
          };
        } else {
          const parsed = parseDateInput(patch.remindAt);
          if (!parsed) throw new Error('Invalid reminder date');
          updated = {
            ...updated,
            remindAt: startOfDayISO(parsed),
            // Keep one-shot clock when only the date changes.
            remindTime: updated.remindTime,
            // Snooze / date nudge must not wipe a recurring cadence.
            remindInterval: updated.remindInterval,
            onceDone: undefined,
          };
        }
      }
      if (patch.remindTime !== undefined) {
        if (patch.remindTime === null || patch.remindTime === '') {
          const { remindTime: _drop, ...rest } = updated;
          updated = rest;
        } else {
          const clock = normalizeRemindTime(patch.remindTime);
          if (!clock) throw new Error('Invalid reminder time');
          updated = {
            ...updated,
            remindTime: clock,
            remindInterval: undefined,
            onceDone: undefined,
          };
        }
      }
      if (patch.remindInterval !== undefined) {
        if (patch.remindInterval === null) {
          updated = {
            ...updated,
            remindAt: undefined,
            remindTime: undefined,
            remindInterval: undefined,
            onceDone: undefined,
          };
        } else {
          const anchor = parseDateInput(getLastDoneAt(updated)) ?? new Date();
          updated = {
            ...updated,
            remindTime: undefined,
            ...resolveRemindAt(anchor, {
              remindInterval: patch.remindInterval,
              // Keep today's due when attaching "Every 1 wk" to an open reminder.
              remindAt: updated.remindAt,
            }),
            onceDone: undefined,
          };
        }
      }
      if (patch.alertMode !== undefined) {
        if (patch.alertMode === null || patch.alertMode === 'auto') {
          updated = {
            ...updated,
            alertMode: 'auto',
            userAlerts: undefined,
          };
        } else {
          updated = { ...updated, alertMode: 'custom' };
        }
      }
      if (patch.userAlerts !== undefined) {
        if (patch.userAlerts === null || patch.userAlerts.length === 0) {
          updated = {
            ...updated,
            userAlerts: undefined,
            // Empty custom list must not kick back to automatic.
            alertMode:
              patch.alertMode === 'custom' || updated.alertMode === 'custom'
                ? 'custom'
                : updated.alertMode,
          };
        } else {
          updated = {
            ...updated,
            alertMode: 'custom',
            userAlerts: patch.userAlerts.slice(0, 2),
          };
        }
      }
      updated = touch(updated);
      await persist(list.map((i) => (i.id === id ? updated : i)));
      // Full rebuild so one-offs and series share the soonest-64 cap.
      if (updated.remindAt || updated.remindInterval?.unit === 'weekdays') {
        resyncReminders();
      } else {
        void cancelLastDoneReminder(id);
      }
      void queueReminderUpsert(updated);
      return updated;
    },
    [persist, resyncReminders]
  );

  const remove = useCallback(
    async (id: string) => {
      await persist(itemsRef.current.filter((i) => i.id !== id));
      void cancelLastDoneReminder(id);
      // Refill soonest-64 from remaining items.
      resyncReminders();
      void queueReminderDelete(id);
    },
    [persist, resyncReminders]
  );

  const removeLog = useCallback(
    async (itemId: string, logId: string) => {
      let removedActivity = false;
      let changedItem: LastDoneItem | null = null;
      const next = itemsRef.current
        .map((item) => {
          if (item.id !== itemId) return item;
          const updated = dropCompletionLog(item, logId);
          if (!updated) {
            removedActivity = true;
            return null;
          }
          if (updated === item) return item;
          changedItem = touch(updated);
          return changedItem;
        })
        .filter((i): i is LastDoneItem => i != null);
      await persist(sortByMostRecent(next));
      if (removedActivity) {
        void cancelLastDoneReminder(itemId);
        resyncReminders();
        void queueReminderDelete(itemId);
      } else if (changedItem) {
        resyncReminders();
        void queueReminderUpsert(changedItem);
      }
    },
    [persist, resyncReminders]
  );

  const value = useMemo(
    () => ({ items, ready, logDone, setReminder, updateActivity, remove, removeLog }),
    [items, ready, logDone, setReminder, updateActivity, remove, removeLog]
  );

  return (
    <LastDoneContext.Provider value={value}>{children}</LastDoneContext.Provider>
  );
}

export function useLastDone() {
  const ctx = useContext(LastDoneContext);
  if (!ctx) throw new Error('useLastDone must be used within LastDoneProvider');
  return ctx;
}
