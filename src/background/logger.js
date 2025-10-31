/* global browser */

const Logger = (() => {
  const listeners = new Set();

  function notify(entry) {
    listeners.forEach((port) => {
      try {
        port.postMessage({ type: "log", payload: entry });
      } catch (err) {
        console.error("Failed to post log entry", err);
      }
    });
  }

  function log(level, message, details = undefined) {
    const timestamp = new Date().toISOString();
    const entry = { timestamp, level, message, details };
    console[level === "error" ? "error" : "log"](
      `[${timestamp}] [${level.toUpperCase()}] ${message}`,
      details || ""
    );
    notify(entry);
  }

  return {
    attach(port) {
      listeners.add(port);
      port.onDisconnect.addListener(() => listeners.delete(port));
    },
    debug(message, details) {
      log("debug", message, details);
    },
    info(message, details) {
      log("info", message, details);
    },
    warn(message, details) {
      log("warn", message, details);
    },
    error(message, details) {
      log("error", message, details);
    },
  };
})();

