'use strict';

/* global browser */

const Progress = (() => {
  const PREFIX = 'otusHarvester:progress:';

  function slugify(value, fallback) {
    if (typeof value !== 'string') {
      value = value === undefined || value === null ? '' : String(value);
    }

    const trimmed = value.trim().toLowerCase();
    if (!trimmed) {
      return fallback;
    }

    return trimmed
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .replace(/--+/g, '-')
      .slice(0, 80) || fallback;
  }

  function buildKey(courseTitle, outputRoot) {
    const coursePart = slugify(courseTitle, 'course');
    const outputPart = slugify(outputRoot, 'output');
    return `${PREFIX}${coursePart}::${outputPart}`;
  }

  async function load(storageKey) {
    const result = await browser.storage.local.get(storageKey);
    return result[storageKey] || null;
  }

  async function save(storageKey, data) {
    await browser.storage.local.set({ [storageKey]: data });
  }

  async function clear(storageKey) {
    await browser.storage.local.remove(storageKey);
  }

  return {
    buildKey,
    load,
    save,
    clear,
  };
})();


