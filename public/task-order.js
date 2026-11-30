(function (root, factory) {
  const order = factory();
  if (typeof module === 'object' && module.exports) module.exports = order;
  else root.TaskOrder = order;
}(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  /** @typedef {{id: string, createdAt: string, tags?: string[], releaseKey?: string, releaseCycleName?: string, name?: string}} SortableTask */

  /** @param {SortableTask} task */
  function taskVersionTuple(task) {
    const tagged = task.tags?.find(tag => /^version:\d+\.\d+\.\d+/i.test(tag));
    for (const value of [tagged, task.releaseKey, task.releaseCycleName, task.name, task.id]) {
      const match = String(value || '').match(/(?:^|[^\d])v?(\d+)\.(\d+)\.(\d+)(?=$|[^\d])/i);
      if (match) {
        const version = match.slice(1).map(Number);
        if (version.every(Number.isFinite)) return version;
      }
    }
    return null;
  }

  /** @param {string} left @param {string} right */
  function compareNames(left, right) {
    return left < right ? -1 : left > right ? 1 : 0;
  }

  /** @param {SortableTask} left @param {SortableTask} right */
  function compareTasks(left, right) {
    const created = Date.parse(right.createdAt) - Date.parse(left.createdAt);
    if (created) return created;
    const leftVersion = taskVersionTuple(left) || [-1, -1, -1];
    const rightVersion = taskVersionTuple(right) || [-1, -1, -1];
    for (let index = 0; index < 3; index++) {
      if (leftVersion[index] !== rightVersion[index]) return rightVersion[index] - leftVersion[index];
    }
    return compareNames(left.id, right.id);
  }

  /** @param {SortableTask} task */
  function taskCursor(task) {
    return JSON.stringify([task.createdAt, ...(taskVersionTuple(task) || [-1, -1, -1]), task.id]);
  }

  return { taskVersionTuple, compareNames, compareTasks, taskCursor };
}));
