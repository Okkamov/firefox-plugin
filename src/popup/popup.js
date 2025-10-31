'use strict';

const port = browser.runtime.connect({ name: 'popup' });

const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const statusText = document.getElementById('statusText');
const progress = document.getElementById('progress');
const logContainer = document.getElementById('logContainer');
const outputPrefixInput = document.getElementById('outputPrefix');

function appendLog(entry) {
  let timestamp = new Date().toLocaleTimeString();
  let level = 'info';
  let message = entry;

  if (entry && typeof entry === 'object') {
    if (entry.timestamp) {
      timestamp = new Date(entry.timestamp).toLocaleTimeString();
    }
    level = entry.level || level;
    message = entry.message || JSON.stringify(entry);
  }

  if (typeof message !== 'string') {
    message = String(message);
  }

  logContainer.textContent += `[${timestamp}] [${level.toUpperCase()}] ${message}\n`;
  logContainer.scrollTop = logContainer.scrollHeight;
}

function setStatus(text) {
  statusText.textContent = text;
}

function setRunning(running) {
  startBtn.disabled = running;
  stopBtn.disabled = !running;
}

async function getActiveTabId() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

startBtn.addEventListener('click', async () => {
  const tabId = await getActiveTabId();
  if (!tabId) {
    appendLog('No active tab detected');
    return;
  }

  const message = {
    type: 'start-run',
    payload: {
      tabId,
      outputRoot: outputPrefixInput.value || 'otus_harvest',
    },
  };

  setRunning(true);
  setStatus('Starting…');
  port.postMessage(message);
});

stopBtn.addEventListener('click', () => {
  port.postMessage({ type: 'stop-run', payload: { reason: 'user' } });
  setStatus('Stopping…');
});

port.onMessage.addListener((event) => {
  const { type, payload } = event;
  if (type === 'log') {
    appendLog(payload);
    return;
  }

  if (type === 'status') {
    handleStatus(payload);
  }
});

function handleStatus(payload) {
  switch (payload.state) {
    case 'running':
      setRunning(true);
      setStatus(`Running — lesson ${payload.lessonNumber || '?'} (${payload.lessonTitle || ''})`);
      if (payload.mediaIndex) {
        progress.textContent = `Media ${payload.mediaIndex}/${payload.mediaTotal}`;
      } else {
        progress.textContent = '';
      }
      break;
    case 'completed':
      appendLog('Run completed');
      setRunning(false);
      setStatus('Completed');
      progress.textContent = '';
      break;
    case 'stopped':
      appendLog(`Run stopped: ${payload.reason}`);
      setRunning(false);
      setStatus('Stopped');
      progress.textContent = '';
      break;
    default:
      appendLog(`Unknown status: ${JSON.stringify(payload)}`);
  }
}

