// Private fork entry point. No command-line options or ambient credentials.
import { SenderBusy, watchSender, type SenderConfig } from "./sync-worker.js";

process.umask(0o077);
if (!process.send) throw new Error("Start the sender with philotic sync start");
const timer = setTimeout(() => process.exit(1), 25000);
const orphan = () => process.exit(1);
process.once("disconnect", orphan);
process.once("message", async (config: SenderConfig) => {
  try {
    await watchSender(config, async () => {
      // Acquire ownership before the CLI reports success. Do not start a
      // transfer if the enrolling process disappears before acknowledging.
      await new Promise<void>((resolve, reject) => {
        process.once("message", (msg) =>
          msg === "start" ? resolve() : reject(new Error()),
        );
        process.send?.("ready");
      });
      clearTimeout(timer);
      process.off("disconnect", orphan);
      if (process.connected) process.disconnect();
    });
  } catch (error) {
    clearTimeout(timer);
    if (process.connected)
      process.send?.(error instanceof SenderBusy ? "busy" : "failed", () =>
        process.disconnect(),
      );
    process.exitCode = 1;
  }
});
