'use strict';

/* global browser */

const ContentCollector = (() => {
  function bySelector(root, selector) {
    return Array.from(root.querySelectorAll(selector));
  }

  function extractText(element) {
    if (!element) {
      return '';
    }
    return element.textContent.trim();
  }

  function sanitizeNumber(value, fallback) {
    const parsed = Number(String(value || '').trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
    return fallback;
  }

  function parseLesson(root, index) {
    const numberEl = root.querySelector('.learning-near__number');
    const headerText = root.querySelector('.learning-near__header-text');
    const agendaItems = bySelector(root, '.learning-near__item').map((item) => {
      const header = extractText(item.querySelector('.learning-near__header'));
      const desc = extractText(item.querySelector('.learning-near__desc'));
      const plain = item.innerText.replace(/\s+$/g, '').trim();
      return { header, desc, plain };
    });

    const mediaNodes = bySelector(root, '.js-media-player');
    const media = mediaNodes.flatMap((mediaNode) => collectMedia(mediaNode));

    const sequenceNumber = sanitizeNumber(numberEl?.textContent, index + 1);

    return {
      lessonId: root.dataset.id || root.getAttribute('data-id') || extractText(headerText),
      sequenceNumber,
      displayName: extractText(headerText),
      nameText: extractText(headerText),
      agenda: agendaItems,
      media,
    };
  }

  function collectMedia(mediaNode) {
    const parser = new DOMParser();
    const templatesById = new Map();

    bySelector(mediaNode, 'script.js-media-player-content').forEach((template) => {
      const id = template.dataset.id || `template-${templatesById.size}`;
      let boomstreamSrc = undefined;
      let directSrc = undefined;
      let parsedTitle = '';

      if (template.textContent) {
        const parsed = parser.parseFromString(template.textContent, 'text/html');
        const video = parsed.querySelector('video[data-boomstream-src]');
        if (video) {
          boomstreamSrc = video.getAttribute('data-boomstream-src');
          if (boomstreamSrc && boomstreamSrc.startsWith('https://cdn.otus.ru/')) {
            directSrc = boomstreamSrc;
            boomstreamSrc = undefined;
          }
        }
        const titleNode = parsed.querySelector('.media-player__item-title');
        if (titleNode) {
          parsedTitle = extractText(titleNode);
        }
      }

      templatesById.set(id, {
        boomstreamSrc,
        directSrc,
        parsedTitle,
      });
    });

    const collected = [];

    bySelector(mediaNode, '.js-media-player-item').forEach((itemNode, index) => {
      const id = itemNode.dataset.id || `item-${index}`;
      const titleEl = itemNode.querySelector('.media-player__item-title');
      const template = templatesById.get(id) || templatesById.values().next().value;
      const title = extractText(titleEl) || template?.parsedTitle || `Media ${index + 1}`;

      collected.push({
        mediaId: id,
        title,
        boomstreamSrc: template?.boomstreamSrc,
        directSrc: template?.directSrc,
      });
    });

    if (collected.length === 0 && templatesById.size > 0) {
      templatesById.forEach((template, id) => {
        collected.push({
          mediaId: id,
          title: template.parsedTitle || `Media ${collected.length + 1}`,
          boomstreamSrc: template.boomstreamSrc,
          directSrc: template.directSrc,
        });
      });
    }

    return collected;
  }

  function collectLessons() {
    const lessonNodes = bySelector(document, '.js-lesson.learning-near');
    return lessonNodes.map((lessonNode, index) => parseLesson(lessonNode, index));
  }

  function findLessonNode({ lessonId, sequenceNumber, displayName }) {
    if (lessonId) {
      const byId = document.querySelector(`.js-lesson[data-id="${lessonId}"]`);
      if (byId) {
        return byId;
      }
    }

    if (sequenceNumber) {
      const nodes = bySelector(document, '.js-lesson.learning-near');
      const byNumber = nodes.find((node) => {
        const numberEl = node.querySelector('.learning-near__number');
        return numberEl && Number(numberEl.textContent.trim()) === sequenceNumber;
      });
      if (byNumber) {
        return byNumber;
      }
    }

    if (displayName) {
      const nodes = bySelector(document, '.js-lesson.learning-near');
      const byTitle = nodes.find((node) => {
        const titleEl = node.querySelector('.learning-near__header-text');
        return titleEl && extractText(titleEl) === displayName;
      });
      if (byTitle) {
        return byTitle;
      }
    }

    return null;
  }

  function waitForCondition(check, { timeout = 5000, interval = 50 } = {}) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const tick = () => {
        try {
          const result = check();
          if (result) {
            resolve(result);
            return;
          }
        } catch (error) {
          reject(error);
          return;
        }

        if (Date.now() - start >= timeout) {
          reject(new Error('timeout'));
          return;
        }

        setTimeout(tick, interval);
      };

      tick();
    });
  }

  async function ensureLessonOpen(payload) {
    const lessonNode = findLessonNode(payload);
    if (!lessonNode) {
      throw new Error('lesson node not found');
    }

    const content = lessonNode.querySelector('.learning-near__content');
    if (!content) {
      return true;
    }

    const isVisible = () => !content.classList.contains('hide');
    if (isVisible()) {
      return true;
    }

    const trigger = lessonNode.querySelector(
      `.js-learning-open[data-id="${payload.lessonId ?? lessonNode.dataset.id}"]`
    );

    if (trigger) {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    } else {
      // fall back to clicking the header link
      const link = lessonNode.querySelector('.learning-near__header-link a');
      if (link) {
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      }
    }

    await waitForCondition(isVisible, { timeout: 4000 }).catch(() => {});
    return isVisible();
  }

  async function activateMedia(payload) {
    const lessonNode = findLessonNode(payload);
    if (!lessonNode) {
      throw new Error('lesson node not found');
    }

    await ensureLessonOpen(payload);

    const mediaContainer = lessonNode.querySelector('.js-media-player');
    if (!mediaContainer) {
      throw new Error('media container not found');
    }

    const mediaId = payload.mediaId;
    const item = mediaId
      ? mediaContainer.querySelector(`.js-media-player-item[data-id="${mediaId}"]`)
      : mediaContainer.querySelector('.js-media-player-item');

    if (item) {
      item.scrollIntoView({ block: 'center', behavior: 'smooth' });
      item.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      item.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      item.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }

    // ensure the media pane is visible
    mediaContainer.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    const playerBox = mediaContainer.querySelector('.js-media-player-box');
    if (playerBox) {
      await waitForCondition(
        () => playerBox.querySelector('iframe, video, source'),
        { timeout: 5000 }
      ).catch(() => {});
    }

    return true;
  }

  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'collect-lessons') {
      try {
        const payload = {
          courseTitle: document.title,
          lessons: collectLessons(),
        };
        sendResponse({ ok: true, payload });
      } catch (error) {
        console.error('Failed to collect lessons', error);
        sendResponse({ ok: false, error: error?.message || String(error) });
      }
      return true;
    }

    if (message?.type === 'open-lesson') {
      (async () => {
        try {
          const success = await ensureLessonOpen(message.payload || {});
          sendResponse({ ok: success });
        } catch (error) {
          sendResponse({ ok: false, error: error?.message || String(error) });
        }
      })();
      return true;
    }

    if (message?.type === 'activate-media') {
      (async () => {
        try {
          await activateMedia(message.payload || {});
          sendResponse({ ok: true });
        } catch (error) {
          sendResponse({ ok: false, error: error?.message || String(error) });
        }
      })();
      return true;
    }
    return undefined;
  });
})();

