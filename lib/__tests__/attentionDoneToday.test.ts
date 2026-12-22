import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dueSoonForHome } from '../attention';
import type { LastDoneItem } from '../lastDone';

const now = new Date(2026, 11, 22, 12, 0);

function reminder(id: string, remindAt: string, lastDone?: string): LastDoneItem {
  return {
    id,
    label: id,
    createdAt: '2026-12-01',
    remindAt,
    remindInterval: { value: 7, unit: 'days' },
    logs: lastDone ? [{ id: `log-${id}`, doneAt: lastDone }] : [],
  } as LastDoneItem;
}

describe('due soon skips reminders done today', () => {
  it('drops an overdue reminder that was logged today', () => {
    const list = dueSoonForHome(
      [],
      [reminder('done-today', '2026-12-20', '2026-12-22'), reminder('still-due', '2026-12-20')],
      [],
      [],
      3,
      now
    );
    assert.deepEqual(
      list.map((a) => a.title),
      ['still-due']
    );
  });

  it('keeps a reminder last logged on an earlier day', () => {
    const list = dueSoonForHome([], [reminder('yesterday', '2026-12-22', '2026-12-21')], [], [], 3, now);
    assert.equal(list.length, 1);
  });
});
