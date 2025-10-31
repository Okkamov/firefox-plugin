'use strict';

/* global browser, Logger, Downloads */

class Deferred {
  constructor(timeoutMs, onTimeout) {
    this._settled = false;
    this.promise = new Promise((resolve, reject) => {
      this._resolve = (value) => {
        if (this._settled) {
          return;
        }
        this._settled = true;
        clearTimeout(this._timer);
        resolve(value);
      };
      this._reject = (reason) => {
        if (this._settled) {
          return;
        }
        this._settled = true;
        clearTimeout(this._timer);
        reject(reason);
      };
    });

    if (timeoutMs) {
      this._timer = setTimeout(() => {
        if (!this._settled) {
          this._settled = true;
          if (typeof onTimeout === 'function') {
            try {
              onTimeout();
            } catch (err) {
              Logger.warn('Deferred timeout handler failed', err);
            }
          }
          this._reject(new Error('Operation timed out'));
        }
      }, timeoutMs);
    }
  }

  resolve(value) {
    this._resolve(value);
  }

  reject(reason) {
    this._reject(reason);
  }
}

class MediaCapture {
  constructor(payload, index) {
    this.index = index;
    this.mediaId = payload.mediaId;
    this.title = payload.title || `Media ${index + 1}`;
    this.boomstreamSrc = payload.boomstreamSrc || null;
    this.directSrc = payload.directSrc || null;
    this.signature = this._deriveSignature(this.boomstreamSrc);
    this.allowedHosts = this._deriveHosts(this.boomstreamSrc);
    this.captures = {
      key: null,
      playlist: null,
      chunklists: {},
    };
    this._waiters = {
      key: null,
      playlist: null,
    };
    this.captureWindowStart = 0;
  }

  _deriveSignature(src) {
    if (!src) {
      return null;
    }
    try {
      const url = new URL(src);
      if (url.pathname) {
        const idMatch = url.pathname.match(/id:[^/]+/i);
        if (idMatch) {
          return idMatch[0];
        }
        if (url.pathname.includes('/api/process/')) {
          return url.pathname;
        }
      }
      return src;
    } catch (error) {
      return src;
    }
  }

  _deriveHosts(src) {
    const hosts = new Set();
    if (!src) {
      return hosts;
    }
    try {
      const url = new URL(src);
      if (url.hostname) {
        hosts.add(url.hostname);
      }
    } catch (error) {
      // ignore parsing errors
    }
    return hosts;
  }

  get hasKey() {
    return Boolean(this.captures.key);
  }

  get hasPlaylist() {
    return Boolean(this.captures.playlist);
  }

  upsertWaiter(type, timeoutMs, onTimeout) {
    if (!this._waiters[type]) {
      this._waiters[type] = new Deferred(timeoutMs, onTimeout);
    }
    return this._waiters[type];
  }

  resolve(type, payload) {
    if (type === 'chunklist') {
      if (payload && payload.resolution) {
        this.captures.chunklists[payload.resolution] = payload.body;
      }
      return;
    }

    this.captures[type] = payload;
    const waiter = this._waiters[type];
    if (waiter) {
      waiter.resolve(payload);
    }
  }

  beginCaptureSession() {
    this.captures.key = null;
    this.captures.playlist = null;
    this.captures.chunklists = {};
    this._waiters = { key: null, playlist: null };
    this.captureWindowStart = 0;
  }

  markActivation() {
    this.captureWindowStart = Date.now();
  }

  shouldAcceptCapture(url) {
    if (this.captureWindowStart === 0) {
      return false;
    }
    if (Date.now() < this.captureWindowStart) {
      return false;
    }

    if (!url) {
      return true;
    }

    if (this.signature && url.includes(this.signature)) {
      return true;
    }

    try {
      const parsed = new URL(url);
      if (this.allowedHosts && this.allowedHosts.has(parsed.hostname)) {
        return true;
      }
    } catch (error) {
      // ignore parsing errors and fall through to pattern checks
    }

    if (/playlist\.m3u8|chunklist\.m3u8|\/api\/process\//.test(url)) {
      return true;
    }

    return !this.allowedHosts || this.allowedHosts.size === 0;
  }
}

class LessonContext {
  constructor(payload) {
    this.lessonId = payload.lessonId;
    this.sequenceNumber = payload.sequenceNumber;
    this.displayName = payload.displayName;
    this.nameText = payload.nameText;
    this.agenda = payload.agenda;
    this.media = (payload.media || []).map(
      (mediaPayload, index) => new MediaCapture(mediaPayload, index)
    );
    this.logEntries = [];
  }

  get folderName() {
    const raw = this.sequenceNumber;
    if (raw !== undefined && raw !== null) {
      const normalized = String(raw).trim();
      const digits = normalized.replace(/[^0-9]+/g, '');
      if (digits.length > 0) {
        return digits;
      }
      if (normalized.length > 0) {
        return normalized;
      }
    }

    if (this.displayName) {
      const safe = this.displayName
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
      if (safe.length > 0) {
        return safe;
      }
    }

    return 'lesson';
  }

  appendLog(message) {
    const timestamp = new Date().toISOString();
    const entry = `[${timestamp}] ${message}`;
    this.logEntries.push(entry);
    return entry;
  }
}

class RunStore {
  constructor() {
    this.reset();
  }

  reset() {
    this.active = false;
    this.tabId = null;
    this.lessons = [];
    this.currentLessonIndex = -1;
    this.currentMediaIndex = -1;
    this.startedAt = null;
    this.popupPorts = new Set();
    this.courseTitle = null;
    this.outputRoot = null;
    this.resumeLessonIndex = 0;
    this.lessonSignature = null;
  }

  isRunning() {
    return this.active;
  }

  registerPopupPort(port) {
    this.popupPorts.add(port);
    port.onDisconnect.addListener(() => {
      this.popupPorts.delete(port);
    });
  }

  broadcastStatus(payload) {
    this.popupPorts.forEach((port) => {
      try {
        port.postMessage({ type: 'status', payload });
      } catch (error) {
        Logger.warn('Failed to send status to popup', error);
      }
    });
  }

  start({
    tabId,
    lessonsPayload,
    courseTitle,
    outputRoot,
    resumeLessonIndex = 0,
    lessonSignature = null,
  }) {
    this.reset();
    this.active = true;
    this.startedAt = new Date();
    this.tabId = tabId;
    this.lessons = lessonsPayload.map((payload) => new LessonContext(payload));
    this.courseTitle = courseTitle || null;
    this.outputRoot = outputRoot || null;
    this.lessonSignature = lessonSignature;
    this.resumeLessonIndex = Math.max(0, Math.min(resumeLessonIndex, this.lessons.length));
    this.currentLessonIndex = this.resumeLessonIndex - 1;
    this.broadcastStatus({ state: 'running', totalLessons: this.lessons.length });
    Logger.info(`Run started for ${this.lessons.length} lesson(s)`);
    if (this.resumeLessonIndex > 0) {
      Logger.info(`Resuming from lesson index ${this.resumeLessonIndex}`);
    }
  }

  stop(reason) {
    if (!this.active) {
      return;
    }
    Logger.info(`Run stopped: ${reason || 'no reason provided'}`);
    this.broadcastStatus({ state: 'stopped', reason: reason || 'stopped' });
    this.reset();
  }

  complete() {
    if (!this.active) {
      return;
    }
    Logger.info('Run completed successfully');
    this.broadcastStatus({ state: 'completed' });
    this.reset();
  }

  getCurrentLesson() {
    if (!this.active) {
      return null;
    }
    return this.lessons[this.currentLessonIndex] || null;
  }

  getCurrentMedia() {
    const lesson = this.getCurrentLesson();
    if (!lesson) {
      return null;
    }
    return lesson.media[this.currentMediaIndex] || null;
  }

  advanceLesson() {
    if (!this.active) {
      return null;
    }

    this.currentLessonIndex += 1;
    this.currentMediaIndex = -1;
    const lesson = this.getCurrentLesson();

    if (!lesson) {
      Logger.info('No more lessons to process');
      this.broadcastStatus({ state: 'completed' });
      return null;
    }

    Logger.info(`Processing lesson ${lesson.sequenceNumber} (${lesson.displayName})`);
    this.broadcastStatus({
      state: 'running',
      lessonNumber: lesson.sequenceNumber,
      lessonTitle: lesson.displayName,
      mediaTotal: lesson.media.length,
    });
    return lesson;
  }

  advanceMedia() {
    const lesson = this.getCurrentLesson();
    if (!lesson) {
      return null;
    }

    this.currentMediaIndex += 1;
    const media = this.getCurrentMedia();
    if (!media) {
      Logger.info(`All media processed for lesson ${lesson.sequenceNumber}`);
      return null;
    }

    Logger.info(
      `Processing media ${media.index + 1}/${lesson.media.length} for lesson ${lesson.sequenceNumber}`
    );
    this.broadcastStatus({
      state: 'running',
      lessonNumber: lesson.sequenceNumber,
      mediaIndex: media.index + 1,
      mediaTitle: media.title,
    });
    return media;
  }

  logLesson(message) {
    const lesson = this.getCurrentLesson();
    if (!lesson) {
      return;
    }
    const entry = lesson.appendLog(message);
    Logger.debug(entry);
  }

  prepareMediaCapture() {
    const media = this.getCurrentMedia();
    if (media) {
      media.beginCaptureSession();
    }
  }

  markMediaActivation() {
    const media = this.getCurrentMedia();
    if (media) {
      media.markActivation();
    }
  }

  captureFromNetwork(url, body) {
    const lesson = this.getCurrentLesson();
    const media = this.getCurrentMedia();

    if (!lesson || !media) {
      Logger.warn('Received network capture without active lesson/media', { url });
      return;
    }

    if (!media.shouldAcceptCapture(url)) {
      Logger.debug('Ignoring captured response outside capture window', { url });
      return;
    }

    if (url.includes('/api/process/')) {
      media.resolve('key', body);
      this.logLesson(`Captured playback key for media ${media.index + 1}`);
      return;
    }

    if (url.includes('playlist.m3u8')) {
      media.resolve('playlist', { url, body });
      this.logLesson(`Captured playlist for media ${media.index + 1}`);
      return;
    }

    if (url.includes('chunklist.m3u8')) {
      const resolution = this._extractResolution(url, body);
      media.resolve('chunklist', { url, body, resolution });
      this.logLesson(
        `Captured chunklist${resolution ? ` (${resolution})` : ''} for media ${media.index + 1}`
      );
    }
  }

  waitForMediaAsset(type, timeoutMs = 45000) {
    const media = this.getCurrentMedia();
    if (!media) {
      return Promise.reject(new Error('No active media context'));
    }

    const deferred = media.upsertWaiter(type, timeoutMs, () => {
      this.logLesson(`Timeout waiting for ${type} for media ${media.index + 1}`);
    });

    return deferred.promise;
  }

  _extractResolution(url, body) {
    const resolutionMatch = /RESOLUTION=(\d+x\d+)/i.exec(url);
    if (resolutionMatch) {
      return resolutionMatch[1];
    }

    if (body) {
      const hint = /RESOLUTION=(\d+x\d+)/i.exec(body);
      if (hint) {
        return hint[1];
      }
    }
    return null;
  }
}

const State = new RunStore();

/* global window */
if (typeof window !== 'undefined') {
  window.State = State;
}

