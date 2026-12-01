import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasErrnoCode } from "../infra/errno.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createGatewayConfigPath,
  removeGatewayTempHome,
  setupGatewayTempHome,
} from "./gateway-temp-home.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it(
  "compares main and WAL scheduler logs across an accepted file reload",
  { timeout: 240_000 },
  async () => {
    const options = kernelGatewayTestStateOptions("log-reload-worker");
    await withOpenClawTestState(
      {
        ...options,
        env: {
          ...options.env,
          OPENCLAW_TEST_FILE_LOG: "1",
          OPENCLAW_LOG_LEVEL: undefined,
          OPENCLAW_GATEWAY_URL: undefined,
          OPENCLAW_PROFILE: undefined,
          OPENCLAW_SUPERVISOR_MODE: undefined,
        },
      },
      async () => {
        const home = await setupGatewayTempHome({ prefix: "openclaw-log-reload-worker-" });
        const configPath = await createGatewayConfigPath(home.tempHome);
        const file = path.join(home.tempHome, "gateway-proof.log");
        const token = randomUUID();
        let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
        const cfg = {
          gateway: { mode: "local", auth: { mode: "token", token }, reload: { mode: "hybrid" } },
          agents: { defaults: { workspace: home.workspaceDir } },
          logging: { file, level: "debug", consoleLevel: "silent" },
          plugins: { enabled: false, slots: { memory: "none" } },
          update: { checkOnStart: false },
        } satisfies OpenClawConfig;
        const readLines = async () => {
          try {
            return (await readFile(file, "utf8")).split("\n").filter(Boolean);
          } catch (error) {
            if (hasErrnoCode(error, "ENOENT")) {
              return [];
            }
            throw error;
          }
        };
        const main = (line: string) => line.includes("running event-loop-health");
        const wal = (line: string) => /running sqlite-wal:\d+:tick/.test(line);
        const accepted = (line: string) =>
          /config source revision \d+ accepted \(file\)/.test(line);
        try {
          gateway = await startGatewayWithClient({ cfg, configPath, token });
          await gateway.server.startupSettled;
          const client = gateway.client;
          console.log("PROOF gateway", JSON.stringify({ pid: process.pid, port: gateway.port }));
          const phase = async (label: string, seconds: number) => {
            const offset = (await readLines()).length;
            for (let elapsed = 0; elapsed < seconds; elapsed += 5) {
              // A normal local write gives the WAL checkpoint timer work in each phase.
              await client.request("sessions.create", { agentId: "main" });
              await delay(5_000);
            }
            const lines = (await readLines()).slice(offset);
            const counts = { main: lines.filter(main).length, wal: lines.filter(wal).length };
            console.log(
              "PROOF window",
              JSON.stringify({ label, startedAfterLine: offset, ...counts }),
            );
            for (const line of lines.filter((entry) => main(entry) || wal(entry)).slice(0, 10)) {
              console.log(
                "PROOF raw",
                line.replaceAll(/"hostname":"[^"]*"/g, '"hostname":"<redacted>"'),
              );
            }
            return counts;
          };
          const change = async (level: "info" | "debug") => {
            const offset = (await readLines()).length;
            await writeFile(
              configPath,
              JSON.stringify({ ...cfg, logging: { ...cfg.logging, level } }),
            );
            await expect
              .poll(() => getRuntimeConfig().logging?.level, {
                timeout: 12_000,
              })
              .toBe(level);
            let line: string | undefined;
            await expect
              .poll(
                async () => {
                  line = (await readLines()).slice(offset).find(accepted);
                  return Boolean(line);
                },
                { timeout: 8_000 },
              )
              .toBe(true);
            console.log(
              "PROOF reload",
              level,
              line?.replaceAll(/"hostname":"[^"]*"/g, '"hostname":"<redacted>"'),
            );
          };
          const before = await phase("debug-before", 25);
          await change("info");
          const during = await phase("info", 25);
          await change("debug");
          const after = await phase("debug-after", 25);
          expect(before.main, "main debug baseline must be observable").toBeGreaterThan(0);
          expect(after.main, "main debug after restoration must be observable").toBeGreaterThan(0);
          expect(during.main, "main debug should stop at info").toBe(0);
          expect(before.wal, "WAL baseline not observable: proof inconclusive").toBeGreaterThan(0);
          expect(
            after.wal,
            "WAL not observable after restoration: proof inconclusive",
          ).toBeGreaterThan(0);
          expect(during.wal, "WAL debug should stop at info").toBe(0);
        } finally {
          try {
            if (gateway) {
              try {
                await disconnectGatewayClient(gateway.client);
              } finally {
                await gateway.server.close({ reason: "logging hot-reload proof complete" });
              }
              console.log("PROOF teardown gateway closed");
            }
          } finally {
            await removeGatewayTempHome(home.tempHome);
            home.envSnapshot.restore();
          }
        }
      },
    );
  },
);
