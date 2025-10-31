'use strict';

/* global browser, Logger */

const Downloads = (() => {
  const activeDownloads = new Map();

  function buildBlob(contents, mime) {
    if (contents instanceof Blob) {
      return contents;
    }

    if (contents instanceof ArrayBuffer) {
      return new Blob([contents], { type: mime });
    }

    if (ArrayBuffer.isView(contents)) {
      return new Blob([contents.buffer], { type: mime });
    }

    return new Blob([String(contents)], { type: mime });
  }

  function finalizeDownload(downloadId, outcome) {
    const entry = activeDownloads.get(downloadId);
    if (!entry) {
      return;
    }

    const { objectUrl, listener, resolve, reject, timeoutId } = entry;

    if (listener) {
      browser.downloads.onChanged.removeListener(listener);
    }

    if (timeoutId) {
      clearTimeout(timeoutId);
    }

    try {
      URL.revokeObjectURL(objectUrl);
    } catch (error) {
      Logger.warn('Failed to revoke object URL', { error });
    }

    activeDownloads.delete(downloadId);

    if (outcome instanceof Error) {
      reject(outcome);
    } else {
      resolve(outcome);
    }
  }

  async function saveFile({ filename, contents, mime = 'text/plain' }) {
    const normalizedMime = mime.includes('charset=') ? mime : `${mime};charset=utf-8`;
    const blob = buildBlob(contents, normalizedMime);
    const objectUrl = URL.createObjectURL(blob);
    Logger.debug(`Saving file ${filename}`);

    return new Promise(async (resolve, reject) => {
      let downloadId;
      try {
        downloadId = await browser.downloads.download({
          url: objectUrl,
          filename,
          conflictAction: 'overwrite',
          saveAs: false,
        });
      } catch (error) {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch (revokeError) {
          Logger.warn('Failed to revoke object URL after download error', { revokeError });
        }
        reject(error);
        return;
      }

      const listener = (delta) => {
        if (delta.id !== downloadId) {
          return;
        }

        if (delta.state) {
          if (delta.state.current === 'complete') {
            finalizeDownload(downloadId, true);
          } else if (delta.state.current === 'interrupted') {
            const reason = delta.error ? new Error(delta.error.current || 'Download interrupted') : new Error('Download interrupted');
            finalizeDownload(downloadId, reason);
          }
        }
      };

      const timeoutId = setTimeout(() => {
        finalizeDownload(downloadId, new Error('Download timeout'));
      }, 60000);

      const entry = {
        objectUrl,
        listener,
        resolve,
        reject,
        timeoutId,
      };

      activeDownloads.set(downloadId, entry);

      browser.downloads.onChanged.addListener(listener);

      try {
        const [info] = await browser.downloads.search({ id: downloadId });
        if (info) {
          if (info.state === 'complete') {
            finalizeDownload(downloadId, true);
            return;
          }
          if (info.state === 'interrupted') {
            const reason = info.error ? new Error(info.error) : new Error('Download interrupted');
            finalizeDownload(downloadId, reason);
            return;
          }
        }
      } catch (error) {
        Logger.warn('Failed to inspect download immediately after start', { error, downloadId, filename });
      }
    });
  }

  return {
    saveFile,
  };
})();

