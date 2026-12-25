// progress.js — pure presentation helpers over the canonical plan view.
//
// Small, DOM-free functions shared by the plan step's filter, min-level
// grouping, XP rollup and completion celebration. Progress counting itself
// stays in plan-view.js (planProgress); this module only reshapes what a
// view already says. Nothing here writes checks or selections.

import { XP_RISK_VALUES } from './xp.js';

// Group quest tasks by their minimum level so the quest route reads as
// "do these at 10, these at 15, these at 18+". Tasks without a minLevel
// land in a trailing bucket rather than being dropped. Within a bucket
// the view's original order is preserved.
export function groupByMinLevel(quests) {
  const buckets = [];
  const byLabel = new Map();
  const bucketFor = (minLevel) => {
    const label = minLevel == null ? 'No min level'
      : minLevel <= 10 ? 'Min ≤ 10'
      : minLevel === 15 ? 'Min 15'
      : 'Min 18+';
    if (!byLabel.has(label)) {
      byLabel.set(label, { label, minLevel: minLevel ?? Infinity, tasks: [] });
      buckets.push(byLabel.get(label));
    }
    return byLabel.get(label);
  };
  for (const task of quests ?? []) bucketFor(task.minLevel).tasks.push(task);
  buckets.sort((a, b) => a.minLevel - b.minLevel);
  return buckets;
}

// Filter checklist tasks by free text. An empty query returns the input
// unchanged (same reference, so callers can cheaply detect "no filter").
export function filterTasks(tasks, query) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return tasks;
  return (tasks ?? []).filter((task) => {
    const haystack = [task.text, task.sub, task.name, task.slot, task.reward,
      task.id, task.key, task.kind, task.section, task.risk,
      ...(task.tags ?? [])].filter(Boolean).join(' ').toLowerCase();
    return haystack.includes(needle);
  });
}

// Split a view's tasks into XP actions (any risk above `none`) and the
// zero-XP safe list, plus per-risk counts. Unchecked XP actions come
// first so the rollup reads as "what is still dangerous". `safe` here is
// the xp.js sense only — no XP awarded — and never a promise that a task
// is harmless in every other respect.
export function xpRollup(view, checks = {}) {
  const tasks = view?.tasks ?? [];
  const byRisk = {};
  for (const risk of XP_RISK_VALUES) byRisk[risk] = 0;
  for (const task of tasks) byRisk[task.risk] = (byRisk[task.risk] ?? 0) + 1;
  const isDone = (task) => checks[task.key] === true;
  const actions = tasks
    .filter((task) => task.risk !== 'none')
    .sort((a, b) => Number(isDone(a)) - Number(isDone(b)));
  return {
    actions,
    safe: tasks.filter((task) => task.risk === 'none'),
    byRisk,
    xpActions: actions.length,
    xpActionsRemaining: actions.filter((task) => !isDone(task)).length,
    safeCount: tasks.filter((task) => task.risk === 'none').length,
  };
}

// True only when the view has tasks and every one is manually checked.
// Auto/evidence state never counts: celebration is about the author's
// own checklist, not derived evidence.
export function planComplete(view, checks = {}) {
  return Boolean(view?.tasks?.length)
    && view.tasks.every((task) => checks[task.key] === true);
}
