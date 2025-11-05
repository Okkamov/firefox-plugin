'use strict';

/* global browser, Logger, State, Downloads, Progress */

const Runner = (() => {
  let cancelReason = null;
  let runningPromise = null;

  function resetCancellation() {
    cancelReason = null;
  }

  function requestStop(reason) {
    if (!cancelReason) {
      cancelReason = reason || 'cancelled';
      Logger.info(`Получен запрос на остановку: ${cancelReason}`);
    }
  }

  function ensureNotCancelled() {
    if (cancelReason) {
      const error = new Error(cancelReason);
      error.name = 'RunCancelledError';
      throw error;
    }
  }

  async function collectLessons(tabId) {
    const response = await browser.tabs.sendMessage(tabId, { type: 'collect-lessons' });
    if (!response?.ok) {
      throw new Error(response?.error || 'Unknown error collecting lessons');
    }
    return response.payload;
  }

  const MEDIA_ASSET_TIMEOUT = 45000;

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function escapeRegexFragment(fragment) {
    return fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function formatAgenda(agenda) {
    if (!Array.isArray(agenda) || agenda.length === 0) {
      return 'Нет данных по повестке.';
    }

    return agenda
      .map((item, index) => {
        const header = item.header || `Раздел ${index + 1}`;
        const desc = item.desc || '';
        const plain = item.plain || '';
        if (plain && plain !== desc) {
          return `${header}\n${plain}`;
        }
        return `${header}\n${desc}`.trim();
      })
      .join('\n\n');
  }

  async function ensureLessonVisible(tabId, lesson) {
    const response = await browser.tabs.sendMessage(tabId, {
      type: 'open-lesson',
      payload: {
        lessonId: lesson.lessonId,
        sequenceNumber: lesson.sequenceNumber,
        displayName: lesson.displayName,
      },
    });

    if (!response?.ok) {
      throw new Error(response?.error || 'Не удалось открыть урок на странице');
    }
  }

  async function activateLessonMedia(tabId, lesson, media) {
    const response = await browser.tabs.sendMessage(tabId, {
      type: 'activate-media',
      payload: {
        lessonId: lesson.lessonId,
        sequenceNumber: lesson.sequenceNumber,
        mediaId: media.mediaId,
      },
    });

    if (!response?.ok) {
      throw new Error(response?.error || 'Не удалось активировать медиа на странице');
    }
  }

  function buildLessonSignature(lessons) {
    return (lessons || [])
      .map((lesson) => {
        const number = lesson.sequenceNumber !== undefined ? lesson.sequenceNumber : '';
        const title = lesson.displayName || lesson.nameText || '';
        return `${number}:${title}`.trim();
      })
      .join('|');
  }

  async function lessonAlreadyProcessed(outputRoot, folderName) {
    const escapedRoot = escapeRegexFragment(outputRoot);
    const escapedFolder = escapeRegexFragment(folderName);
    const pattern = `.*/${escapedRoot}/${escapedFolder}/.+`;
    try {
      const matches = await browser.downloads.search({ filenameRegex: pattern });
      return matches.some((entry) => entry.state === 'complete' && entry.exists !== false);
    } catch (error) {
      Logger.warn('Не удалось проверить существование каталога урока', error);
      return false;
    }
  }

  async function processLesson(tabId, lesson, lessonIndex, outputRoot) {
    ensureNotCancelled();

    State.logLesson(`Начало обработки урока #${lesson.sequenceNumber}`);
    const folderName = lesson.folderName || String(lesson.sequenceNumber || lessonIndex + 1);
    const lessonFolder = `${outputRoot}/${folderName}`;
    try {
      if (await lessonAlreadyProcessed(outputRoot, folderName)) {
        State.logLesson('Каталог урока уже существует, пропуск продления действий');
        return false;
      }

      await ensureLessonVisible(tabId, lesson);

      await Downloads.saveFile({
        filename: `${lessonFolder}/name.txt`,
        contents: lesson.nameText || lesson.displayName || `Lesson ${lesson.sequenceNumber}`,
      });
      State.logLesson('Сохранен файл name.txt');

      const agendaContent = formatAgenda(lesson.agenda);
      await Downloads.saveFile({
        filename: `${lessonFolder}/agenda.txt`,
        contents: agendaContent,
      });
      State.logLesson('Сохранен файл agenda.txt');

      if (!lesson.media || lesson.media.length === 0) {
        State.logLesson('Медиа материалы не найдены, пропуск шага 3-5');
        return true;
      }

      let media;
      while ((media = State.advanceMedia())) {
        ensureNotCancelled();
        await processMedia(tabId, lesson, lessonFolder, media);
      }
      return true;
    } finally {
      await flushLessonLog(lessonFolder, lesson);
    }
  }

  async function processMedia(tabId, lesson, lessonFolder, media) {
    ensureNotCancelled();
    const mediaFolder = `${lessonFolder}/${media.index + 1}`;

    await Downloads.saveFile({
      filename: `${mediaFolder}/file_name.txt`,
      contents: media.title || `Media ${media.index + 1}`,
    });
    State.logLesson(`Сохранен файл file_name.txt для медиа ${media.index + 1}`);

    if (media.directSrc) {
      State.logLesson('Обнаружен прямой источник, загрузка файла напрямую');
      await downloadDirectMedia(mediaFolder, media);
      return;
    }

    if (!media.boomstreamSrc) {
      State.logLesson('Отсутствует ссылка на Boomstream, пропуск загрузок');
      return;
    }

    State.prepareMediaCapture();

    const keyPromise = State.waitForMediaAsset('key', MEDIA_ASSET_TIMEOUT).catch((error) => {
      State.logLesson(`Не удалось получить ключ воспроизведения: ${error.message}`);
      return null;
    });

    const playlistPromise = State.waitForMediaAsset('playlist', MEDIA_ASSET_TIMEOUT).catch(
      (error) => {
        State.logLesson(`Не удалось получить плейлист: ${error.message}`);
        return null;
      }
    );

    State.markMediaActivation();

    try {
      await activateLessonMedia(tabId, lesson, media);
    } catch (error) {
      State.logLesson(`Не удалось активировать медиа ${media.index + 1}: ${error.message}`);
    }

    await delay(1000);

    const playbackKey = await keyPromise;
    const playlistData = await playlistPromise;

    if (playbackKey) {
      await Downloads.saveFile({
        filename: `${mediaFolder}/[KEY]`,
        contents: playbackKey,
      });
      State.logLesson('Сохранен файл [KEY]');
    }

    let playlistBody = playlistData?.body || null;
    let playlistUrl = playlistData?.url || null;

    if (!playlistBody) {
      const fallback = await fetchPlaylistFallback(media.boomstreamSrc);
      if (fallback && fallback.body) {
        playlistBody = fallback.body;
        playlistUrl = fallback.url;
        State.logLesson('Плейлист получен через fallback запрос');
      }
    }

    if (!playlistBody) {
      State.logLesson('Плейлист не получен, chunklist пропущен');
      return;
    }

    await Downloads.saveFile({
      filename: `${mediaFolder}/playlist.m3u8`,
      contents: playlistBody,
    });
    State.logLesson('Сохранен файл playlist.m3u8');

    if (playlistUrl) {
      await Downloads.saveFile({
        filename: `${mediaFolder}/playlist_url.txt`,
        contents: playlistUrl,
      });
      State.logLesson('Сохранен файл playlist_url.txt');
    }

    const chunklistEntries = extractChunklistUrls(playlistBody, playlistUrl);
    const chunkAssets = await fetchChunklists(chunklistEntries);

    let primaryChunk = null;
    for (const chunk of chunkAssets) {
      ensureNotCancelled();
      const resolution = chunk.resolution || extractResolutionFromUrl(chunk.url);
      const suffix = resolution ? `_${resolution}` : '';
      await Downloads.saveFile({
        filename: `${mediaFolder}/chunklist${suffix}.m3u8`,
        contents: chunk.body,
      });
      State.logLesson(
        `Сохранен файл chunklist${resolution ? ` (${resolution})` : ''} для медиа ${
          media.index + 1
        }`
      );

      if (!primaryChunk || isBetterResolution(resolution, primaryChunk.resolution)) {
        primaryChunk = { resolution, body: chunk.body, url: chunk.url };
      }
    }

    if (primaryChunk) {
      await Downloads.saveFile({
        filename: `${mediaFolder}/chunklist.m3u8`,
        contents: primaryChunk.body,
      });
      State.logLesson(
        `Сохранен основной chunklist${
          primaryChunk.resolution ? ` (${primaryChunk.resolution})` : ''
        } для медиа ${media.index + 1}`
      );

      try {
        await downloadOutFileFromChunklist({
          mediaFolder,
          chunk: primaryChunk,
          playbackKey,
          playlistUrl,
        });
      } catch (error) {
        State.logLesson(`Не удалось собрать out.mp4: ${error.message}`);
        Logger.error('Failed to assemble out.mp4', error);
      }
    }
  }

  async function fetchPlaylistFallback(boomstreamUrl) {
    try {
      const sessionResponse = await fetch(boomstreamUrl, { credentials: 'include' });
      const sessionText = await sessionResponse.text();
      const playlistUrl = extractPlaylistUrl(sessionText);
      if (!playlistUrl) {
        return null;
      }

      const playlistResponse = await fetch(playlistUrl, { credentials: 'include' });
      if (!playlistResponse.ok) {
        throw new Error(`HTTP ${playlistResponse.status}`);
      }
      const playlistBody = await playlistResponse.text();
      return { url: playlistUrl, body: playlistBody };
    } catch (error) {
      Logger.warn('Fallback запрос за плейлистом завершился с ошибкой', {
        error,
        boomstreamUrl,
      });
      return null;
    }
  }

  function extractPlaylistUrl(text) {
    if (!text) {
      return null;
    }
    const match = text.match(/(https:\/\/[\s\S]*?playlist\.m3u8[^"']*)/);
    return match ? match[1] : null;
  }

  function extractChunklistUrls(playlistBody, baseUrl = null) {
    const results = [];
    if (!playlistBody) {
      return results;
    }

    const lines = playlistBody.split(/\r?\n/);
    let currentResolution = null;

    lines.forEach((line) => {
      if (line.startsWith('#EXT-X-STREAM-INF')) {
        const match = line.match(/RESOLUTION=(\d+x\d+)/i);
        currentResolution = match ? match[1] : null;
      } else if (line && !line.startsWith('#') && line.includes('chunklist')) {
        let url = line.trim();
        if (!/^https?:/i.test(url) && baseUrl) {
          try {
            url = new URL(url, baseUrl).toString();
          } catch (error) {
            // ignore malformed url
          }
        }
        results.push({ url, resolution: currentResolution });
        currentResolution = null;
      }
    });

    return results;
  }

  async function fetchChunklists(entries) {
    const assets = [];
    for (const entry of entries) {
      try {
        const response = await fetch(entry.url, { credentials: 'include' });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const body = await response.text();
        assets.push({ url: entry.url, resolution: entry.resolution, body });
      } catch (error) {
        Logger.warn('Не удалось загрузить chunklist', {
          error,
          url: entry.url,
        });
      }
    }
    return assets;
  }

  function parseAttributeList(attributeLine) {
    const attributes = {};
    const regex = /([A-Z0-9\-]+)=(("[^"]*")|[^,]*)/gi;
    let match;
    while ((match = regex.exec(attributeLine)) !== null) {
      const key = match[1].toUpperCase();
      let value = match[2] || '';
      value = value.trim();
      if (value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1);
      }
      attributes[key] = value;
    }
    return attributes;
  }

  function parseChunklistMetadata(body) {
    const segments = [];
    let keyInfo = null;
    let mediaSequence = 0;

    const lines = body.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE')) {
        const parts = line.split(':', 2);
        if (parts.length === 2) {
          const value = parseInt(parts[1].trim(), 10);
          if (!Number.isNaN(value)) {
            mediaSequence = value;
          }
        }
      } else if (line.startsWith('#EXT-X-KEY')) {
        const attrs = parseAttributeList(line);
        keyInfo = {
          method: attrs.METHOD || null,
          uri: attrs.URI || null,
          iv: attrs.IV || null,
        };
      } else if (!line.startsWith('#')) {
        segments.push(line);
      }
    }

    return { segments, keyInfo, mediaSequence };
  }

  function resolveResourceUrl(reference, chunkUrl, playlistUrl) {
    if (!reference) {
      return null;
    }
    try {
      return new URL(reference, chunkUrl).toString();
    } catch (error) {
      Logger.debug('Failed to resolve URL relative to chunklist', {
        reference,
        base: chunkUrl,
        error,
      });
    }

    if (playlistUrl) {
      try {
        return new URL(reference, playlistUrl).toString();
      } catch (error) {
        Logger.debug('Failed to resolve URL relative to playlist', {
          reference,
          base: playlistUrl,
          error,
        });
      }
    }

    return reference;
  }

  function tryDecodeKeyString(text) {
    if (!text) {
      return null;
    }

    const trimmed = String(text).trim();
    if (!trimmed) {
      return null;
    }

    const base64Candidate = trimmed.replace(/\s+/g, '');
    try {
      const decoded = atob(base64Candidate);
      if (decoded.length === 16) {
        const bytes = new Uint8Array(16);
        for (let index = 0; index < 16; index += 1) {
          bytes[index] = decoded.charCodeAt(index);
        }
        return bytes;
      }
    } catch (error) {
      // ignore base64 errors
    }

    let hexCandidate = trimmed.replace(/^0x/i, '');
    hexCandidate = hexCandidate.replace(/\s+/g, '');
    if (hexCandidate.length === 32) {
      try {
        const bytes = new Uint8Array(16);
        for (let index = 0; index < 16; index += 1) {
          const byteHex = hexCandidate.slice(index * 2, index * 2 + 2);
          bytes[index] = parseInt(byteHex, 16);
        }
        return bytes;
      } catch (error) {
        // ignore hex errors
      }
    }

    if (trimmed.length === 16) {
      return new TextEncoder().encode(trimmed);
    }

    return null;
  }

  function collectKeyCandidates(value, bucket) {
    if (!value) {
      return;
    }

    if (typeof value === 'string') {
      bucket.push(value);
      return;
    }

    if (Array.isArray(value)) {
      value.forEach((item) => collectKeyCandidates(item, bucket));
      return;
    }

    if (typeof value === 'object') {
      Object.values(value).forEach((item) => collectKeyCandidates(item, bucket));
    }
  }

  async function resolvePlaybackKeyBytes(playbackKey, keyInfo, chunkUrl, playlistUrl) {
    if (!keyInfo || !keyInfo.method || keyInfo.method.toUpperCase() !== 'AES-128') {
      return null;
    }

    if (playbackKey) {
      if (typeof playbackKey === 'string') {
        const direct = tryDecodeKeyString(playbackKey);
        if (direct) {
          return direct;
        }
        try {
          const parsed = JSON.parse(playbackKey);
          const candidates = [];
          collectKeyCandidates(parsed, candidates);
          for (const candidate of candidates) {
            const decoded = tryDecodeKeyString(candidate);
            if (decoded) {
              return decoded;
            }
          }
        } catch (error) {
          // not JSON, ignore
        }
      }
    }

    if (keyInfo.uri) {
      const resolvedKeyUrl = resolveResourceUrl(keyInfo.uri, chunkUrl, playlistUrl);
      if (resolvedKeyUrl) {
        try {
          const response = await fetch(resolvedKeyUrl, { credentials: 'include' });
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          }
          const buffer = await response.arrayBuffer();
          if (buffer.byteLength >= 16) {
            return new Uint8Array(buffer.slice(0, 16));
          }
          const decoded = tryDecodeKeyString(new TextDecoder().decode(new Uint8Array(buffer)));
          if (decoded) {
            return decoded;
          }
        } catch (error) {
          Logger.warn('Не удалось получить ключ расшифровки по URI', {
            uri: keyInfo.uri,
            resolvedKeyUrl,
            error,
          });
        }
      }
    }

    return null;
  }

  function parseIv(ivString, sequenceNumber) {
    if (!ivString) {
      const iv = new Uint8Array(16);
      const view = new DataView(iv.buffer);
      const high = Math.floor(sequenceNumber / 0x100000000);
      const low = sequenceNumber >>> 0;
      view.setUint32(8, high, false);
      view.setUint32(12, low, false);
      return iv;
    }

    let cleaned = ivString.trim();
    if (cleaned.startsWith('0x') || cleaned.startsWith('0X')) {
      cleaned = cleaned.slice(2);
    }
    if (cleaned.length % 2 === 1) {
      cleaned = `0${cleaned}`;
    }

    const bytes = new Uint8Array(16);
    const endOffset = Math.min(cleaned.length / 2, 16);
    for (let index = 0; index < endOffset; index += 1) {
      const byteHex = cleaned.slice(cleaned.length - (index + 1) * 2, cleaned.length - index * 2);
      bytes[15 - index] = parseInt(byteHex, 16);
    }
    return bytes;
  }

  async function downloadOutFileFromChunklist({ mediaFolder, chunk, playbackKey, playlistUrl }) {
    const metadata = parseChunklistMetadata(chunk.body);
    if (!metadata.segments.length) {
      State.logLesson('chunklist не содержит сегментов, пропуск сборки out.mp4');
      return;
    }

    let keyBytes = null;
    if (metadata.keyInfo && metadata.keyInfo.method) {
      keyBytes = await resolvePlaybackKeyBytes(
        playbackKey,
        metadata.keyInfo,
        chunk.url,
        playlistUrl
      );
      if (metadata.keyInfo.method.toUpperCase() === 'AES-128' && !keyBytes) {
        State.logLesson('Не удалось получить ключ для расшифровки, пропуск out.mp4');
        return;
      }
    }

    let cryptoKey = null;
    if (keyBytes) {
      try {
        cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
      } catch (error) {
        State.logLesson(`Не удалось подготовить ключ шифрования: ${error.message}`);
        return;
      }
    }

    State.logLesson(
      `Начата загрузка сегментов для out.mp4 (${metadata.segments.length} шт.)`
    );

    const segmentBuffers = [];
    let totalSize = 0;

    for (let index = 0; index < metadata.segments.length; index += 1) {
      ensureNotCancelled();
      const reference = metadata.segments[index];
      const url = resolveResourceUrl(reference, chunk.url, playlistUrl);

      let response;
      try {
        response = await fetch(url, { credentials: 'include' });
      } catch (error) {
        throw new Error(`Не удалось загрузить сегмент ${index + 1}: ${error.message}`);
      }

      if (!response.ok) {
        throw new Error(`Не удалось загрузить сегмент ${index + 1}: HTTP ${response.status}`);
      }

      let data = await response.arrayBuffer();
      if (cryptoKey) {
        const iv = parseIv(metadata.keyInfo.iv, metadata.mediaSequence + index);
        try {
          data = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, data);
        } catch (error) {
          throw new Error(`Ошибка расшифровки сегмента ${index + 1}: ${error.message}`);
        }
      }

      const byteView = new Uint8Array(data);
      segmentBuffers.push(byteView);
      totalSize += byteView.byteLength;

      if ((index + 1) % 20 === 0 || index === metadata.segments.length - 1) {
        State.logLesson(`Загружено ${index + 1}/${metadata.segments.length} сегментов`);
      }
    }

    const merged = new Uint8Array(totalSize);
    let offset = 0;
    for (const buffer of segmentBuffers) {
      merged.set(buffer, offset);
      offset += buffer.byteLength;
    }

    await Downloads.saveFile({
      filename: `${mediaFolder}/out.mp4`,
      contents: merged,
      mime: 'video/mp4',
    });
    State.logLesson('Файл out.mp4 сохранен');
  }

  async function downloadDirectMedia(mediaFolder, media) {
    try {
      const response = await fetch(media.directSrc, { credentials: 'include' });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const arrayBuffer = await response.arrayBuffer();
      const mime = response.headers.get('content-type') || 'video/mp4';
      const extension = mime.includes('mp4') ? 'mp4' : mime.split('/')[1] || 'bin';
      const safeTitle = media.title
        .replace(/[^a-z0-9_\-]+/gi, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 80) || `media_${media.index + 1}`;
      const filename = `${mediaFolder}/${safeTitle}.${extension}`;

      await Downloads.saveFile({
        filename,
        contents: arrayBuffer,
        mime,
      });
      State.logLesson(`Сохранен прямой медиафайл ${filename}`);
    } catch (error) {
      State.logLesson(
        `Ошибка загрузки прямого медиафайла (${media.directSrc}): ${error.message}`
      );
    }
  }

  function extractResolutionFromUrl(url) {
    if (!url) {
      return null;
    }
    const match = url.match(/(\d+x\d+)/);
    return match ? match[1] : null;
  }

  function isBetterResolution(candidate, current) {
    if (!candidate && !current) {
      return false;
    }
    if (candidate && !current) {
      return true;
    }
    if (!candidate) {
      return false;
    }

    const candidateScore = resolutionScore(candidate);
    const currentScore = resolutionScore(current);
    return candidateScore >= currentScore;
  }

  function resolutionScore(resolution) {
    if (!resolution) {
      return 0;
    }
    const parts = resolution.split('x').map((value) => Number(value));
    if (parts.length !== 2 || parts.some((value) => !Number.isFinite(value))) {
      return 0;
    }
    return parts[0] * parts[1];
  }

  async function flushLessonLog(lessonFolder, lesson) {
    const entries = Array.isArray(lesson.logEntries) ? lesson.logEntries : [];
    const logLines = entries.length > 0 ? entries : [`[${new Date().toISOString()}] Нет записей действий`];
    const logContent = logLines.join('\n');
    const logName = lesson.folderName || 'lesson';
    await Downloads.saveFile({ filename: `${lessonFolder}/${logName}.log`, contents: logContent });
  }

  async function start({ tabId, outputRoot }) {
    if (runningPromise) {
      throw new Error('Run already in progress');
    }

    resetCancellation();

    runningPromise = (async () => {
      let progressKey = null;
      try {
        const collection = await collectLessons(tabId);
        const lessons = collection.lessons || [];
        if (lessons.length === 0) {
          throw new Error('Уроки не найдены на странице');
        }

        const lessonSignature = buildLessonSignature(lessons);
        const courseTitle = collection.courseTitle || 'Course';
        progressKey = Progress.buildKey(courseTitle, outputRoot);

        let resumeLessonIndex = 0;
        let completedLessons = new Set();
        const storedProgress = await Progress.load(progressKey);
        if (storedProgress && storedProgress.lessonSignature === lessonSignature) {
          resumeLessonIndex = Math.max(
            0,
            Math.min(storedProgress.nextLessonIndex || 0, lessons.length)
          );
          if (Array.isArray(storedProgress.completedLessons)) {
            completedLessons = new Set(storedProgress.completedLessons);
          }
          if (resumeLessonIndex > 0) {
            Logger.info(
              `Обнаружен незавершенный прогресс. Продолжение с урока №${resumeLessonIndex + 1}`
            );
          }
        } else if (storedProgress) {
          Logger.info('Структура уроков изменилась, прогресс сброшен');
          await Progress.clear(progressKey);
        }

        State.start({
          tabId,
          lessonsPayload: lessons,
          courseTitle,
          outputRoot,
          resumeLessonIndex,
          lessonSignature,
        });

        const baseProgressSnapshot = {
          nextLessonIndex: resumeLessonIndex,
          updatedAt: new Date().toISOString(),
          lessonSignature,
          courseTitle,
          outputRoot,
          totalLessons: lessons.length,
          completedLessons: Array.from(completedLessons),
        };

        try {
          await Progress.save(progressKey, baseProgressSnapshot);
        } catch (storageError) {
          Logger.warn('Не удалось сохранить прогресс перед запуском', storageError);
        }

        for (let lessonIndex = resumeLessonIndex; lessonIndex < lessons.length; lessonIndex += 1) {
          ensureNotCancelled();
          const lesson = State.advanceLesson();
          if (!lesson) {
            break;
          }
          if (completedLessons.has(lesson.folderName)) {
            State.logLesson(`Каталог ${lesson.folderName} уже был сохранен, пропуск`);
          } else {
            const processed = await processLesson(tabId, lesson, lessonIndex, outputRoot);
            if (processed !== false) {
              completedLessons.add(lesson.folderName);
            }
          }
          const progressSnapshot = {
            nextLessonIndex: lessonIndex + 1,
            updatedAt: new Date().toISOString(),
            lessonSignature,
            courseTitle,
            outputRoot,
            totalLessons: lessons.length,
            completedLessons: Array.from(completedLessons),
          };
          try {
            await Progress.save(progressKey, progressSnapshot);
          } catch (storageError) {
            Logger.warn('Не удалось сохранить прогресс', storageError);
          }
        }

        ensureNotCancelled();
        if (progressKey) {
          try {
            await Progress.clear(progressKey);
          } catch (clearError) {
            Logger.warn('Не удалось очистить прогресс', clearError);
          }
        }
        State.complete();
      } catch (error) {
        if (error.name === 'RunCancelledError') {
          Logger.info(`Процесс прерван: ${error.message}`);
          State.stop(error.message);
        } else {
          Logger.error('Ошибка выполнения процесса', error);
          State.stop(error.message || 'Ошибка выполнения');
        }
        throw error;
      } finally {
        runningPromise = null;
      }
    })();

    return runningPromise;
  }

  return {
    start,
    requestStop,
    get isRunning() {
      return Boolean(runningPromise);
    },
  };
})();

