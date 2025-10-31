'use strict';

/* global browser, Logger, State */

const Network = (() => {
  const boomstreamHosts = ['play.boomstream.com', 'cdnv.boomstream.com', 'cdnv-m7.boomstream.com'];

  function shouldCapture(details) {
    try {
      const url = new URL(details.url);
      if (!boomstreamHosts.includes(url.hostname)) {
        return false;
      }
      if (details.type !== 'xmlhttprequest' && details.type !== 'media') {
        return false;
      }
      return /playlist\.m3u8|chunklist\.m3u8|\/api\/process\//.test(url.pathname);
    } catch (error) {
      Logger.warn('Failed to parse URL for capture', { url: details.url, error });
      return false;
    }
  }

  browser.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (!State.isRunning()) {
        return;
      }

      if (!shouldCapture(details)) {
        return;
      }

      const filter = browser.webRequest.filterResponseData(details.requestId);
      const chunks = [];

      filter.ondata = (event) => {
        chunks.push(event.data);
        filter.write(event.data);
      };

      filter.onstop = () => {
        try {
          filter.close();
        } catch (closeError) {
          Logger.warn('Failed to close filter', closeError);
        }

        const blob = new Blob(chunks);
        const reader = new FileReader();

        reader.onloadend = () => {
          const text = reader.result;
          State.captureFromNetwork(details.url, text);
        };

        reader.onerror = (error) => {
          Logger.error('Failed to read captured response', error);
        };

        reader.readAsText(blob);
      };
    },
    { urls: ['<all_urls>'] },
    ['blocking']
  );

  return {};
})();

