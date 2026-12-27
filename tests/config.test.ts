import { describe, expect, it } from "vitest";
import { loadRelayConfig } from "../src/config.js";
import { env, route } from "./fixtures/extra-routes.js";

describe("A2 次级路由配置", () => {
  it.each([undefined, "", " \n ", "[]"])("未启用时保留主路由 %s", (value) => {
    const config = loadRelayConfig({ ...env, RELAY_EXTRA_ROUTES_JSON: value });
    expect(config.extraRoutes).toEqual([]);
    expect(config.multicaWorkspaceId).toBe("grm");
    expect(config.multicaAssigneeId).toBe("router-agent");
  });
  it("解析有序路由、默认 Agent 与主 API 凭据继承", () => {
    const config = loadRelayConfig(env);
    expect(config.extraRoutes[0]).toMatchObject({ id: "dorea", mode: "existing_thread_only",
      multicaAssigneeType: "agent", multicaAllowedAssigneeIds: ["reviewer"],
      multicaApiBaseUrl: env.MULTICA_API_BASE_URL, multicaApiToken: env.MULTICA_API_TOKEN });
  });
  it("支持独立 API token、scope 与 Team", () => {
    const config = loadRelayConfig({ ...env, LAB_TOKEN: "lab-test", RELAY_EXTRA_ROUTES_JSON: JSON.stringify([
      { ...route, multicaApiTokenEnv: "LAB_TOKEN", multicaApiBaseUrl: "https://lab.test/",
        multicaAssigneeType: "squad", multicaThreadScopeId: "stable" }, { ...route, id: "second" },
    ]) });
    expect(config.extraRoutes.map((item) => item.id)).toEqual(["dorea", "second"]);
    expect(config.extraRoutes[0]).toMatchObject({ multicaApiToken: "lab-test", multicaApiBaseUrl: "https://lab.test",
      multicaAssigneeType: "squad", multicaThreadScopeId: "stable" });
  });
  it.each(["{", "null", "{}", '[null]', '["text"]'])("拒绝非法 JSON / 结构 %s", (value) => {
    expect(() => loadRelayConfig({ ...env, RELAY_EXTRA_ROUTES_JSON: value })).toThrow("invalid_extra_routes:");
  });
  it.each([
    { id: "" }, { id: "A" }, { id: " dorea " }, { id: "a".repeat(65) }, { id: "a/b" }, { id: 1 },
    { mode: undefined }, { mode: "create" }, { allowedChannelIds: [] }, { allowedChannelIds: "all" },
    { allowedChannelIds: ["C-1"] }, { allowedChannelIds: [" C1"] }, { allowedChannelIds: [4] },
    { multicaWorkspaceId: " " }, { multicaProjectId: null }, { multicaAssigneeId: "" },
    { multicaAssigneeType: "human" }, { multicaAssigneeType: "" }, { multicaAssigneeType: null }, { allowedAssigneeIds: [] }, { allowedAssigneeIds: [""] },
    { allowedAssigneeIds: "reviewer" }, { multicaThreadScopeId: " " },
    { multicaApiBaseUrl: "http://lab.test" }, { multicaApiBaseUrl: "https://user:password@lab.test" },
    { multicaApiBaseUrl: "bad" }, { multicaApiBaseUrl: "https://lab.test?token=secret" },
    { multicaApiTokenEnv: "lower_case" }, { multicaApiTokenEnv: "TOKEN;cat" },
    { multicaApiTokenEnv: "MISSING_TOKEN" }, { multicaApiToken: "inline-secret" },
    { ignoreTextSubstrings: [""] }, { ignoreTextSubstrings: [1] }, { ignoreTextSubstrings: "marker" },
  ])("拒绝非法字段且不泄漏输入 %j", (patch) => {
    expect(() => loadRelayConfig({ ...env, RELAY_EXTRA_ROUTES_JSON: JSON.stringify([{ ...route, ...patch }]) }))
      .toThrow(/^invalid_extra_routes:/);
    try { loadRelayConfig({ ...env, RELAY_EXTRA_ROUTES_JSON: JSON.stringify([{ ...route, ...patch }]) }); }
    catch (error) { expect(String(error)).not.toContain("inline-secret"); }
  });
  it("拒绝重复 id 和空的引用 token，接受空忽略列表", () => {
    expect(() => loadRelayConfig({ ...env, RELAY_EXTRA_ROUTES_JSON: JSON.stringify([route, route]) }))
      .toThrow("[1].id");
    expect(() => loadRelayConfig({ ...env, LAB_TOKEN: " ", RELAY_EXTRA_ROUTES_JSON: JSON.stringify([
      { ...route, multicaApiTokenEnv: "LAB_TOKEN" },
    ]) })).toThrow("missing_env:LAB_TOKEN");
    expect(loadRelayConfig({ ...env, RELAY_EXTRA_ROUTES_JSON: JSON.stringify([
      { ...route, ignoreTextSubstrings: [] },
    ]) }).extraRoutes[0]?.ignoreTextSubstrings).toEqual([]);
  });
});

describe("入站可选配置解析", () => {
  it("提供合理默认值并支持合法覆盖", () => {
    const defaults = loadRelayConfig(env);
    expect(defaults.controlUserIds).toEqual(defaults.targetUserIds);
    expect(defaults.allowEditMentionWake).toBe(true);
    expect(defaults.dispatchDelaySeconds).toBe(0);

    const custom = loadRelayConfig({
      ...env,
      SLACK_CONTROL_USER_IDS: "U9, U10",
      SLACK_EDIT_MENTION_WAKE: "false",
      SLACK_DISPATCH_DELAY_SECONDS: "8",
    });
    expect([...custom.controlUserIds]).toEqual(["U9", "U10"]);
    expect(custom.allowEditMentionWake).toBe(false);
    expect(custom.dispatchDelaySeconds).toBe(8);
  });

  it("拒绝非法的布尔、延迟秒数或控制者 ID", () => {
    expect(() => loadRelayConfig({ ...env, SLACK_EDIT_MENTION_WAKE: "maybe" })).toThrow("invalid_boolean_config");
    expect(() => loadRelayConfig({ ...env, SLACK_DISPATCH_DELAY_SECONDS: "16" })).toThrow("invalid_integer_config");
    expect(() => loadRelayConfig({ ...env, SLACK_DISPATCH_DELAY_SECONDS: "-1" })).toThrow("invalid_integer_config");
    expect(() => loadRelayConfig({ ...env, SLACK_CONTROL_USER_IDS: "bad-id" })).toThrow("invalid_identifier");
  });

  it("独立解析转发密钥与转发目标 ID，不混入 targetUserIds", () => {
    const defaults = loadRelayConfig(env);
    expect(defaults.forwardSecret).toBeUndefined();
    expect([...defaults.forwardedTargetUserIds]).toEqual([]);

    const enabled = loadRelayConfig({
      ...env,
      XIAOWIN_RELAY_FORWARD_SECRET: "  fwd-secret  ",
      SLACK_FORWARDED_TARGET_USER_IDS: "U0CMW74KAV8, U99999999",
    });
    expect(enabled.forwardSecret).toBe("fwd-secret");
    expect([...enabled.forwardedTargetUserIds]).toEqual(["U0CMW74KAV8", "U99999999"]);
    expect(enabled.targetUserIds.has("U0CMW74KAV8")).toBe(false);
    expect([...enabled.targetUserIds]).toEqual(["U1"]);

    expect(() =>
      loadRelayConfig({
        ...env,
        SLACK_TARGET_USER_IDS: "",
        SLACK_TARGET_SUBTEAM_IDS: "",
        SLACK_FORWARDED_TARGET_USER_IDS: "U0CMW74KAV8",
      }),
    ).toThrow("missing_mention_target");

    expect(() =>
      loadRelayConfig({
        ...env,
        SLACK_FORWARDED_TARGET_USER_IDS: "bad-id",
      }),
    ).toThrow("invalid_identifier");
  });
});
