'use strict';

const crypto = require('node:crypto');
const { WebApp } = require('../../../src');

const tasks = new Map(); // taskId -> { id, ownerUserId, status, progress, result }

const TaskTracker = {
  startExport(ownerUserId, itemCount) {
    const id = crypto.randomUUID();
    const info = { id, ownerUserId, status: 'running', progress: 0, result: null };
    tasks.set(id, info);

    WebApp.backgroundWork(async (signal) => {
      for (const pct of [35, 70, 100]) {
        if (signal.aborted) {
          info.status = 'cancelled';
          return;
        }
        await new Promise((r) => setTimeout(r, 120));
        info.progress = pct;
      }
      info.status = 'done';
      info.result = `Exported ${itemCount} book(s) at ${new Date().toISOString()}`;
    });

    return { ...info };
  },

  getForUser(taskId, ownerUserId) {
    const info = tasks.get(taskId);
    if (!info || info.ownerUserId !== ownerUserId) return null;
    return { ...info };
  },
};

module.exports = { TaskTracker };
