'use strict';

/* global browser, Logger, State, Downloads, Runner, Progress */

function injectGlobals() {
  if (typeof window !== 'undefined') {
    window.Logger = Logger;
    window.State = State;
    window.Downloads = Downloads;
    window.Runner = Runner;
    window.Progress = Progress;
  }
}

injectGlobals();

function handleMessage(port, message) {
  const { type, payload } = message;

  switch (type) {
    case 'start-run':
      return startRun(port, payload);
    case 'stop-run':
      return stopRun(payload);
    case 'log-request':
      return Logger.info(payload.message, payload.details);
    default:
      Logger.warn(`Unknown message type received: ${type}`);
      return null;
  }
}

async function startRun(port, payload) {
  try {
    if (Runner.isRunning) {
      Logger.warn('Запуск отклонен: процесс уже выполняется');
      return null;
    }

    if (port.name === 'popup') {
      State.registerPopupPort(port);
    }

    await Runner.start({
      tabId: payload.tabId,
      outputRoot: payload.outputRoot || 'otus_harvest',
    });
  } catch (error) {
    if (error.name !== 'RunCancelledError') {
      Logger.error('Failed to execute run', error);
    }
  }
  return null;
}

function stopRun(payload) {
  Runner.requestStop(payload?.reason || 'user');
}

browser.runtime.onConnect.addListener((port) => {
  Logger.info(`Port connected: ${port.name}`);
  if (port.name === 'popup') {
    State.registerPopupPort(port);
    Logger.attach(port);
  }

  port.onMessage.addListener((message) => handleMessage(port, message));
});

