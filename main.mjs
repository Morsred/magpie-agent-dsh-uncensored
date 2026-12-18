import { pathsFor, startBridge, sync } from "./sync.mjs";

const instance = Symbol.for("magpie.dsh-uncensored.bridge.v1");

export default async function DshUncensoredSyncPlugin() {
  if (!globalThis[instance]) {
    const paths = pathsFor();
    globalThis[instance] = { stop: startBridge(paths) };
    process.once("exit", () => {
      try {
        sync(paths);
      } catch (err) {
        console.error("[dsh-uncensored] Exit sync error:", err);
      }
    });
  }
  return {};
}
