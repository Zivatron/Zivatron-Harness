import "@testing-library/jest-dom/vitest";
import { configure } from "@testing-library/react";
import WebSocket from "ws";

configure({ asyncUtilTimeout: 4000 });

// Ensure jsdom uses a real standards-compatible WebSocket capable of connecting to local ACP test servers
if (typeof globalThis.WebSocket === "undefined" || globalThis.WebSocket.name !== "WebSocket") {
  Object.defineProperty(globalThis, "WebSocket", {
    value: WebSocket,
    writable: true,
    configurable: true
  });
} else {
  // jsdom provides a stub WebSocket that may differ from Node ws; replace with ws for reliable local TCP tests
  Object.defineProperty(globalThis, "WebSocket", {
    value: WebSocket,
    writable: true,
    configurable: true
  });
}
