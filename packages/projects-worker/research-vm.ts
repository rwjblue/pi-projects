import { parentPort, workerData } from "node:worker_threads";
import type { WorkerToHostMessage } from "@earendil-works/pi-codemode/portable";

const MAX_CALLS = 16;
const MAX_OUTPUT_BYTES = 8192;
const MAX_OUTPUT_ITEMS = 64;

function prefix(value: string, size: number) {
  const bytes = Buffer.from(value);
  if (bytes.length <= size) return value;
  while ((bytes[size]! & 0xc0) === 0x80) size--;
  return bytes.subarray(0, size).toString();
}

// The pinned public worker entry translates QuickJS values to
// WorkerToHostMessage (exported from pi-codemode/portable). Bound those
// messages *before* the structured clone, not after buffering them on the
// host. This port belongs to one disposable VM and is not exposed to scripts.
const port = parentPort!; // This module only runs as the VM worker entry.
const post = port.postMessage.bind(port);
const interrupt = new Int32Array((workerData as { interrupt: SharedArrayBuffer }).interrupt);
let remaining = MAX_OUTPUT_BYTES, items = 0, issued = 0, ended = false;
function reject(message: string) {
  ended = true;
  Atomics.store(interrupt, 0, 1);
  post({ type: "crash", message });
}
port.postMessage = (message: WorkerToHostMessage) => {
  if (ended) return;
  switch (message.type) {
    case "output": {
      if (message.item.type !== "text" || !message.item.text || remaining === 0 || items >= MAX_OUTPUT_ITEMS) return;
      const text = prefix(message.item.text, remaining);
      items++;
      remaining -= Buffer.byteLength(text);
      post({ type: "output", item: { ...message.item, text } });
      break;
    }
    case "call":
      if (++issued > MAX_CALLS || message.id !== issued || Buffer.byteLength(message.args ?? "") > 2048) {
        reject("Research script exceeded its call budget.");
      } else post(message);
      break;
    case "done":
      ended = true;
      if (message.ok) {
        post({ ...message, value: Buffer.byteLength(message.value ?? "") <= remaining ? message.value : undefined, writes: "[]" });
      } else {
        const { message: error } = JSON.parse(message.error) as { message?: string };
        post({ ...message, error: JSON.stringify({ message: prefix(error ?? "Research script failed.", 1024) }) });
      }
      break;
    case "started":
    case "idle":
      post(message);
      break;
    case "crash":
      reject(prefix(message.message, 1024));
      break;
    default:
      reject("Unexpected research VM message; the bridge version may have changed.");
  }
};

await import("@earendil-works/pi-codemode/worker");
