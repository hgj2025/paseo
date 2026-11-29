import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";

import { createPushNotifications } from "./index.js";
import { PushService } from "./push-service.js";

function createLogger(): pino.Logger {
  const logger = {
    child: () => logger,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  return logger as unknown as pino.Logger;
}

describe("push notifications", () => {
  const homes: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const home of homes.splice(0)) {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each(["finished", "permission", "terminal"])(
    "sends only a generic reminder and routing identifiers to Expo for %s",
    async (reason) => {
      // Capture the third-party boundary without sending a real phone notification.
      const send = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(Response.json({ data: [{ status: "ok" }] }));
      const service = new PushService({
        logger: createLogger(),
        revokeToken: () => {},
      });
      const payload = {
        title: "Private project title",
        body: "Reply or permission details containing secret-fixture",
        data: {
          serverId: "srv-test",
          workspaceId: "wks-test",
          agentId: "agent-test",
          terminalId: "terminal-test",
          reason,
          cwd: "/Users/private/customer-repo",
          extra: { token: "secret-fixture" },
        },
      };

      await service.sendPush(["ExponentPushToken[test-device]"], payload);

      expect(send).toHaveBeenCalledTimes(1);
      const [url, options] = send.mock.calls[0]!;
      expect(url).toBe("https://exp.host/--/api/v2/push/send");
      expect(JSON.parse(String(options?.body))).toEqual([
        {
          to: "ExponentPushToken[test-device]",
          title: "Paseo",
          body: "An update is available. Open Paseo to view it.",
          data: {
            serverId: "srv-test",
            workspaceId: "wks-test",
            agentId: "agent-test",
            terminalId: "terminal-test",
          },
          sound: "default",
          priority: "high",
        },
      ]);
      // The encrypted in-app notification can still use the original payload.
      expect(payload.body).toContain("secret-fixture");
    },
  );

  test("an offline device stops receiving notifications after 48 hours", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const filePath = path.join(home, "push-tokens.json");
    let now = Date.parse("2026-08-10T00:00:00.000Z");
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath,
      now: () => now,
      deliver: async (tokens) => deliveries.push(tokens),
    });

    pushNotifications.renew("ExponentPushToken[offline-device]");
    now += 48 * 60 * 60 * 1000;
    await pushNotifications.send({ title: "Agent finished", body: "Done" });

    expect(deliveries).toEqual([]);
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({ subscriptions: [] });
  });

  test("online revocation stops notifications immediately", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      now: () => Date.parse("2026-08-10T00:00:00.000Z"),
      deliver: async (tokens) => deliveries.push(tokens),
    });

    pushNotifications.renew("ExponentPushToken[online-device]");
    pushNotifications.revoke("ExponentPushToken[online-device]");
    await pushNotifications.send({ title: "Agent finished", body: "Done" });

    expect(deliveries).toEqual([]);
  });

  test("revokes invalid devices without logging tokens or provider-echoed content", async () => {
    const token = "ExponentPushToken[private-device-fixture]";
    const logger = createLogger();
    const errors = vi.spyOn(logger, "error");
    const revoke = vi.fn();
    const sendRequest = vi.fn().mockResolvedValue(
      Response.json({
        data: [
          {
            status: "error",
            message: token + " private-reply",
            details: { error: "DeviceNotRegistered" },
          },
        ],
      }),
    );
    await new PushService({ logger, revokeToken: revoke, sendRequest }).sendPush([token], {
      title: "Private",
      body: "private-reply",
    });

    expect(revoke).toHaveBeenCalledWith(token);
    expect(errors).toHaveBeenCalledWith("Push delivery failed");
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/private-device-fixture|private-reply/);
  });

  test("tokens registered without preferences retain legacy push filtering while explicit defaults apply new defaults", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      now: () => Date.parse("2026-08-10T00:00:00.000Z"),
      deliver: async (tokens) => deliveries.push(tokens),
    });

    pushNotifications.renew("ExponentPushToken[legacy-device]");
    pushNotifications.renew("ExponentPushToken[modern-device]", DEFAULT_NOTIFICATION_PREFERENCES);

    // Legacy tokens keep finished pushes and skip error pushes; modern defaults flip that.
    await pushNotifications.send(
      { title: "Agent finished", body: "Done" },
      { kind: "agent", reason: "finished" },
    );
    expect(deliveries).toEqual([["ExponentPushToken[legacy-device]"]]);

    await pushNotifications.send(
      { title: "Agent needs attention", body: "Encountered an error." },
      { kind: "agent", reason: "error" },
    );
    expect(deliveries).toEqual([
      ["ExponentPushToken[legacy-device]"],
      ["ExponentPushToken[modern-device]"],
    ]);
  });

  test("per-token filtering delivers to eligible tokens and skips ineligible ones in the same send call", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      now: () => Date.parse("2026-08-10T00:00:00.000Z"),
      deliver: async (tokens) => deliveries.push(tokens),
    });

    const phoneAPrefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      events: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.events,
        agentFinished: true,
      },
      plugins: {
        enabled: true,
        muted: ["muted-on-a"],
      },
    };
    const phoneBPrefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      events: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.events,
        agentFinished: false,
      },
      plugins: {
        enabled: true,
        muted: [],
      },
    };
    const phoneCPrefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      enabled: false,
      events: {
        agentPermission: true,
        agentError: true,
        agentFinished: true,
        terminalNeedsInput: true,
        terminalFinished: true,
      },
    };

    pushNotifications.renew("ExponentPushToken[phone-a]", phoneAPrefs);
    pushNotifications.renew("ExponentPushToken[phone-b]", phoneBPrefs);
    pushNotifications.renew("ExponentPushToken[phone-c]", phoneCPrefs);

    await pushNotifications.send(
      { title: "Agent finished", body: "Done" },
      { kind: "agent", reason: "finished" },
    );
    expect(deliveries).toEqual([["ExponentPushToken[phone-a]"]]);

    await pushNotifications.send(
      { title: "Plugin alert", body: "Check failed" },
      { kind: "plugin", pluginId: "muted-on-a" },
    );
    expect(deliveries).toEqual([["ExponentPushToken[phone-a]"], ["ExponentPushToken[phone-b]"]]);
  });
});
