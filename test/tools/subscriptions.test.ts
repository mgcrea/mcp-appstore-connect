import { Client } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";

import { baseConfig, connect, jsonResponse, patchCall, payloadOf, textOf } from "../helpers.js";

type Json = Record<string, unknown>;

const callTool = async (
  name: string,
  args: Json,
  fetchImpl: ReturnType<typeof vi.fn>,
): ReturnType<Client["callTool"]> => {
  const client = await connect(
    { ...baseConfig, allowWrites: true },
    fetchImpl as unknown as typeof fetch,
  );
  return client.callTool({ name: `app_store_connect_${name}`, arguments: args });
};

const methodCalls = (fetchImpl: ReturnType<typeof vi.fn>, method: string): [string, Json][] =>
  fetchImpl.mock.calls
    .filter((call) => (call[1] as RequestInit | undefined)?.method === method)
    .map((call) => {
      const body = (call[1] as RequestInit).body;
      return [
        new URL(String(call[0])).pathname,
        typeof body === "string" ? (JSON.parse(body) as Json) : {},
      ];
    });

const refusal = (detail: string): Response =>
  new Response(
    JSON.stringify({
      errors: [
        {
          status: "409",
          code: "STATE_ERROR.ENTITY_STATE_INVALID",
          title: "not in valid state",
          detail: "This resource cannot be reviewed, please check associated errors to see why.",
          meta: {
            associatedErrors: {
              "/v1/subscriptionVersions/sv-1": [
                {
                  status: "409",
                  code: "ENTITY_ERROR.RELATIONSHIP_REQUIRED",
                  title: detail,
                  detail,
                },
              ],
            },
          },
        },
      ],
    }),
    { status: 409, headers: { "content-type": "application/json" } },
  );

const SHOTS = "subscriptionAppStoreReviewScreenshots";

/** Shaped from a real app's answers, 2026-12-22: `data: null` and empty relationships included. */
const subscription = (id: string, state: string, complete = true): Json => ({
  id,
  type: "subscriptions",
  attributes: { name: `Plan ${id}`, productId: `app.${id}`, state },
  relationships: {
    group: { data: { type: "subscriptionGroups", id: "grp" } },
    subscriptionLocalizations: { data: [{ type: "subscriptionLocalizations", id: `loc-${id}` }] },
    appStoreReviewScreenshot: { data: complete ? { type: SHOTS, id: `shot-${id}` } : null },
    prices: { data: [{ type: "subscriptionPrices", id: "p" }] },
    subscriptionAvailability: { data: { type: "subscriptionAvailabilities", id } },
    versions: { data: [{ type: "subscriptionVersions", id: `sv-${id}` }] },
  },
});

const version = (type: string, id: string, state: string, number = 1): Json => ({
  id,
  type,
  attributes: { version: number, state },
});

describe("list_subscriptions", () => {
  const routed = (rows: Json[], groupLocalized = true): ReturnType<typeof vi.fn> =>
    vi.fn(async (url: string) =>
      new URL(url).pathname.endsWith("/subscriptionGroups")
        ? jsonResponse({
            data: [
              {
                id: "grp",
                type: "subscriptionGroups",
                attributes: { referenceName: "Plans" },
                relationships: {
                  subscriptionGroupLocalizations: {
                    data: groupLocalized
                      ? [{ type: "subscriptionGroupLocalizations", id: "gl" }]
                      : [],
                  },
                  versions: { data: [{ type: "subscriptionGroupVersions", id: "gv" }] },
                },
              },
            ],
            included: [
              version("subscriptionGroupVersions", "gv", "PREPARE_FOR_SUBMISSION"),
              {
                id: "gl",
                type: "subscriptionGroupLocalizations",
                attributes: { locale: "en-US", name: "Plans" },
              },
            ],
          })
        : jsonResponse({
            data: rows,
            included: [
              version("subscriptionVersions", "sv-a", "PREPARE_FOR_SUBMISSION"),
              { id: "shot-a", type: SHOTS, attributes: { fileName: "sheet.png" } },
            ],
          }),
    );

  type Body = { groups: { versions: Json[]; subscriptions: Json[] }[] };

  it("gives each subscription its own screenshot and versions, and says what one is missing", async () => {
    const result = await callTool(
      "list_subscriptions",
      { appId: "1" },
      routed([subscription("a", "READY_TO_SUBMIT"), subscription("b", "MISSING_METADATA", false)]),
    );

    const [group] = (payloadOf(result) as Body).groups;
    expect(group?.versions).toEqual([{ id: "gv", version: 1, state: "PREPARE_FOR_SUBMISSION" }]);
    const [a, b] = group?.subscriptions ?? [];
    expect(a).toMatchObject({
      id: "a",
      reviewScreenshot: { id: "shot-a", fileName: "sheet.png" },
      versions: [{ id: "sv-a", state: "PREPARE_FOR_SUBMISSION" }],
    });
    expect(a).not.toHaveProperty("missing");
    expect(b?.reviewScreenshot).toBeNull();
    expect(b?.missing).toEqual([expect.stringContaining("review screenshot")]);
  });

  it("says so when nothing it checks explains MISSING_METADATA", async () => {
    const result = await callTool(
      "list_subscriptions",
      { appId: "1" },
      routed([subscription("b", "MISSING_METADATA")]),
    );
    const row = (payloadOf(result) as Body).groups[0]?.subscriptions[0];
    expect(row?.missing).toEqual([]);
    expect(row?.missingNote).toContain("something else");
  });

  it("counts an unlocalized group as missing", async () => {
    const result = await callTool(
      "list_subscriptions",
      { appId: "1" },
      routed([subscription("b", "MISSING_METADATA")], false),
    );
    expect((payloadOf(result) as Body).groups[0]?.subscriptions[0]?.missing).toEqual([
      expect.stringContaining("subscription group"),
    ]);
  });
});

describe("subscription review screenshot", () => {
  const upload = {
    subscriptionId: "a",
    fileData: "iVBORw0KGgo=",
    fileName: "s.png",
    confirm: true,
  };

  const routed = (existing: Json | null): ReturnType<typeof vi.fn> =>
    vi.fn(async (url: string, init?: RequestInit) => {
      const { pathname, hostname } = new URL(url);
      if (hostname === "upload.example.com") return new Response(null, { status: 200 });
      if (pathname.endsWith("/appStoreReviewScreenshot")) return jsonResponse({ data: existing });
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      return jsonResponse({
        data: {
          id: "new-shot",
          type: SHOTS,
          attributes: {
            assetDeliveryState: { state: "COMPLETE" },
            uploadOperations: [
              {
                method: "PUT",
                url: "https://upload.example.com/x",
                offset: 0,
                length: 8,
                requestHeaders: [],
              },
            ],
          },
        },
      });
    });

  it("reads `data: null` as none attached", async () => {
    const result = await callTool(
      "get_subscription_review_screenshot",
      { subscriptionId: "a" },
      routed(null),
    );
    expect(payloadOf(result)).toEqual({ data: null, note: expect.stringContaining("No review") });
  });

  it("reserves against the subscription, uploads and commits", async () => {
    const fetchImpl = routed(null);
    const result = await callTool("upload_subscription_review_screenshot", upload, fetchImpl);

    expect(result.isError, textOf(result)).toBeFalsy();
    expect(methodCalls(fetchImpl, "POST")).toEqual([
      [
        `/v1/${SHOTS}`,
        {
          data: {
            type: SHOTS,
            attributes: { fileName: "s.png", fileSize: 8 },
            relationships: { subscription: { data: { type: "subscriptions", id: "a" } } },
          },
        },
      ],
    ]);
    expect(patchCall(fetchImpl)?.[0]).toContain(`/v1/${SHOTS}/new-shot`);
    expect(payloadOf(result)).toMatchObject({ id: "new-shot", state: "COMPLETE" });
  });

  it("refuses to upload over an existing one", async () => {
    const fetchImpl = routed({ id: "old", type: SHOTS });
    const result = await callTool("upload_subscription_review_screenshot", upload, fetchImpl);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("delete_subscription_review_screenshot");
    expect(methodCalls(fetchImpl, "POST")).toEqual([]);
  });

  it.each(["get", "upload", "delete"])(
    "does not read an unknown subscription as one without a screenshot (%s)",
    async (verb) => {
      const fetchImpl = vi.fn(
        async () => new Response(JSON.stringify({ errors: [{ status: "404" }] }), { status: 404 }),
      );
      const result = await callTool(`${verb}_subscription_review_screenshot`, upload, fetchImpl);
      expect(result.isError).toBe(true);
      expect(methodCalls(fetchImpl, "POST")).toEqual([]);
    },
  );

  it("deletes the attached one by looking it up", async () => {
    const fetchImpl = routed({ id: "old", type: SHOTS });
    await callTool(
      "delete_subscription_review_screenshot",
      { subscriptionId: "a", confirm: true },
      fetchImpl,
    );
    expect(methodCalls(fetchImpl, "DELETE").map(([path]) => path)).toEqual([`/v1/${SHOTS}/old`]);
  });
});

describe("submit_version_for_review with subscriptionIds", () => {
  type Setup = {
    subscriptions?: Json[];
    /** subscriptionVersion states, oldest first. */
    versionStates?: string[];
    groupState?: string;
    versionState?: string;
    draft?: boolean;
    returned?: boolean;
    items?: Json[];
    /** A second page of items, behind `links.next`. */
    moreItems?: Json[];
    refuse?: string;
  };

  const versionItem = {
    id: "item-v",
    type: "reviewSubmissionItems",
    relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: "v" } } },
  };

  const routed = (setup: Setup = {}): ReturnType<typeof vi.fn> =>
    vi.fn(async (url: string, init?: RequestInit) => {
      const { pathname } = new URL(url);
      const method = init?.method ?? "GET";
      const submission = (state: string): Json => ({
        id: "sub",
        type: "reviewSubmissions",
        attributes: { platform: "MAC_OS", state },
        ...(setup.returned
          ? {
              relationships: {
                appStoreVersionForReview: { data: { type: "appStoreVersions", id: "v" } },
              },
            }
          : {}),
      });
      if (pathname.includes("/subscriptionGroups/")) {
        return jsonResponse({
          data: [
            version(
              "subscriptionGroupVersions",
              "gv",
              setup.groupState ?? "PREPARE_FOR_SUBMISSION",
            ),
          ],
        });
      }
      if (pathname.startsWith("/v1/subscriptions/")) {
        const id = String(pathname.split("/")[3]);
        if (pathname.endsWith("/versions")) {
          return jsonResponse({
            data: (setup.versionStates ?? ["PREPARE_FOR_SUBMISSION"]).map((state, index) =>
              version("subscriptionVersions", `sv-${id}-${index + 1}`, state, index + 1),
            ),
          });
        }
        return jsonResponse({
          data:
            setup.subscriptions?.find((row) => row.id === id) ??
            subscription(id, "READY_TO_SUBMIT"),
        });
      }
      if (pathname.endsWith("/backgroundAssets")) return jsonResponse({ data: [] });
      if (pathname.endsWith("/items")) {
        if (new URL(url).searchParams.has("cursor")) return jsonResponse({ data: setup.moreItems });
        return jsonResponse({
          data: setup.items ?? [],
          ...(setup.moreItems
            ? { links: { next: `https://${new URL(url).host}${pathname}?cursor=2` } }
            : {}),
        });
      }
      if (pathname === "/v1/reviewSubmissionItems") {
        return setup.refuse !== undefined && String(init?.body).includes('"subscriptionVersion"')
          ? refusal(setup.refuse)
          : jsonResponse({ data: { id: "item", type: "reviewSubmissionItems" } });
      }
      if (pathname.endsWith("/reviewSubmissions") && method === "GET") {
        const state = setup.returned ? "UNRESOLVED_ISSUES" : "READY_FOR_REVIEW";
        const wanted = new URL(url).searchParams.get("filter[state]")?.split(",").includes(state);
        return jsonResponse({
          data: wanted && (setup.draft || setup.returned) ? [submission(state)] : [],
        });
      }
      if (pathname.startsWith("/v1/appStoreVersions/")) {
        return jsonResponse({
          data: {
            id: "v",
            type: "appStoreVersions",
            attributes: {
              platform: "MAC_OS",
              appStoreState: setup.versionState ?? "PREPARE_FOR_SUBMISSION",
            },
            relationships: {
              build: { data: { type: "builds", id: "b" } },
              app: { data: { type: "apps", id: "1" } },
            },
          },
        });
      }
      return jsonResponse({ data: submission("READY_FOR_REVIEW") });
    });

  const submit = (
    args: Json,
    fetchImpl: ReturnType<typeof vi.fn>,
  ): ReturnType<Client["callTool"]> =>
    callTool("submit_version_for_review", { versionId: "v", confirm: true, ...args }, fetchImpl);

  /** Each added item as `relationship:id`, in order. */
  const added = (fetchImpl: ReturnType<typeof vi.fn>): string[] =>
    methodCalls(fetchImpl, "POST")
      .filter(([path]) => path === "/v1/reviewSubmissionItems")
      .flatMap(([, body]) =>
        Object.entries((body.data as { relationships: Json }).relationships)
          .filter(([name]) => name !== "reviewSubmission")
          .map(([name, rel]) => `${name}:${(rel as { data: { id: string } }).data.id}`),
      );

  const actions = (result: Awaited<ReturnType<typeof submit>>): string[] =>
    (payloadOf(result) as { subscriptions: { action: string }[] }).subscriptions.map(
      (row) => row.action,
    );

  it("adds the version, the group once and each subscription, then submits", async () => {
    const fetchImpl = routed();
    const result = await submit({ subscriptionIds: ["a", "b", "a"] }, fetchImpl);

    expect(result.isError, textOf(result)).toBeFalsy();
    expect(added(fetchImpl)).toEqual([
      "appStoreVersion:v",
      "subscriptionGroupVersion:gv",
      "subscriptionVersion:sv-a-1",
      "subscriptionVersion:sv-b-1",
    ]);
    const methods = fetchImpl.mock.calls.map((call) => (call[1] as RequestInit)?.method);
    expect(methods.indexOf("PATCH")).toBeGreaterThan(methods.lastIndexOf("POST"));
    expect(actions(result)).toEqual(["added", "added", "added"]);
  });

  it("stages them on a dry run without submitting", async () => {
    const fetchImpl = routed();
    const result = await submit({ subscriptionIds: ["a"], dryRun: true }, fetchImpl);

    expect(result.isError).toBeFalsy();
    expect(added(fetchImpl)).toContain("subscriptionVersion:sv-a-1");
    expect(patchCall(fetchImpl)).toBeUndefined();
  });

  it("does not add again what the dry run staged", async () => {
    const fetchImpl = routed({
      versionState: "READY_FOR_REVIEW",
      draft: true,
      groupState: "READY_FOR_REVIEW",
      versionStates: ["READY_FOR_REVIEW"],
      items: [
        versionItem,
        {
          id: "i1",
          relationships: {
            subscriptionGroupVersion: { data: { type: "subscriptionGroupVersions", id: "gv" } },
          },
        },
        {
          id: "i2",
          relationships: {
            subscriptionVersion: { data: { type: "subscriptionVersions", id: "sv-a-1" } },
          },
        },
      ],
    });
    const result = await submit({ subscriptionIds: ["a"] }, fetchImpl);

    expect(result.isError, textOf(result)).toBeFalsy();
    expect(added(fetchImpl)).toEqual([]);
    expect(actions(result)).toEqual(["alreadyOnSubmission", "alreadyOnSubmission"]);
    expect(patchCall(fetchImpl)).toBeDefined();
  });

  const groupItem = {
    id: "i1",
    relationships: {
      subscriptionGroupVersion: { data: { type: "subscriptionGroupVersions", id: "gv" } },
    },
  };
  const subscriptionItem = (id: string): Json => ({
    id: `item-${id}`,
    relationships: {
      subscriptionVersion: { data: { type: "subscriptionVersions", id: `sv-${id}-1` } },
    },
  });
  const staged: Setup = {
    versionState: "READY_FOR_REVIEW",
    draft: true,
    groupState: "READY_FOR_REVIEW",
  };

  it("adds only what is missing when resuming a partly staged draft", async () => {
    const fetchImpl = routed({ ...staged, items: [versionItem, groupItem] });
    const result = await submit({ subscriptionIds: ["a"] }, fetchImpl);

    expect(added(fetchImpl)).toEqual(["subscriptionVersion:sv-a-1"]);
    expect(actions(result)).toEqual(["alreadyOnSubmission", "added"]);
    expect(patchCall(fetchImpl)).toBeDefined();
  });

  it("finds a staged subscription on a later page of items", async () => {
    const fetchImpl = routed({
      ...staged,
      items: [versionItem, groupItem],
      moreItems: [subscriptionItem("a")],
    });
    const result = await submit({ subscriptionIds: ["a"] }, fetchImpl);

    expect(result.isError, textOf(result)).toBeFalsy();
    expect(added(fetchImpl)).toEqual([]);
  });

  it.each([
    { name: "one of them", ids: ["a"], also: ["sv-b-1"] },
    { name: "none", ids: undefined, also: ["gv", "sv-a-1", "sv-b-1"] },
  ])("reports staged subscriptions the call did not name ($name named)", async ({ ids, also }) => {
    const fetchImpl = routed({
      ...staged,
      items: [versionItem, groupItem, subscriptionItem("a"), subscriptionItem("b")],
    });
    const result = await submit(ids ? { subscriptionIds: ids } : {}, fetchImpl);

    const rows = (payloadOf(result) as { subscriptionsAlsoOnDraft: { targetId: string }[] })
      .subscriptionsAlsoOnDraft;
    expect(rows.map((row) => row.targetId)).toEqual(also);
  });

  it.each([{ states: [] }, { states: ["REPLACED_WITH_NEW_VERSION"] }])(
    "refuses a named subscription with nothing to review, before staging ($states)",
    async ({ states }) => {
      for (const setup of [{}, { ...staged, items: [versionItem] }]) {
        const fetchImpl = routed({ ...setup, versionStates: states });
        const result = await submit({ subscriptionIds: ["a"] }, fetchImpl);

        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("Plan a (a)");
        expect(methodCalls(fetchImpl, "POST")).toEqual([]);
        expect(patchCall(fetchImpl)).toBeUndefined();
      }
    },
  );

  it.each(["APPROVED", "IN_REVIEW"])("submits past a subscription already %s", async (state) => {
    // An older rejected version is superseded, not a reason to add it.
    const fetchImpl = routed({ versionStates: ["DEVELOPER_REJECTED", state] });
    const result = await submit({ subscriptionIds: ["a"] }, fetchImpl);

    expect(added(fetchImpl)).toEqual(["appStoreVersion:v"]);
    expect(actions(result)).toEqual(["notAdded"]);
    expect(patchCall(fetchImpl)).toBeDefined();
  });

  it("adds the newest open version, and leaves an approved group alone", async () => {
    const fetchImpl = routed({
      versionStates: ["APPROVED", "PREPARE_FOR_SUBMISSION"],
      groupState: "APPROVED",
    });
    const result = await submit({ subscriptionIds: ["a"] }, fetchImpl);

    expect(added(fetchImpl)).toEqual(["appStoreVersion:v", "subscriptionVersion:sv-a-2"]);
    expect(actions(result)).toEqual(["notAdded", "added"]);
  });

  it("refuses an incomplete subscription before touching the version", async () => {
    const fetchImpl = routed({ subscriptions: [subscription("a", "MISSING_METADATA", false)] });
    const result = await submit({ subscriptionIds: ["a"] }, fetchImpl);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Plan a (a)");
    expect(methodCalls(fetchImpl, "POST")).toEqual([]);
    expect(patchCall(fetchImpl)).toBeUndefined();
  });

  it("does not submit when Apple refuses one, and passes on Apple's reason", async () => {
    const fetchImpl = routed({ refuse: "You must upload a screenshot." });
    const result = await submit({ subscriptionIds: ["a", "b"] }, fetchImpl);

    expect(result.isError).toBe(true);
    expect(patchCall(fetchImpl)).toBeUndefined();
    const text = textOf(result);
    expect(text).toContain("You must upload a screenshot.");
    expect(text).toContain("subscription a");
    expect(text).toContain("subscription b");
  });

  it.each(["REJECTED", "READY_FOR_REVIEW"])(
    "refuses rather than drop them when resubmitting a rejected submission (version %s)",
    async (versionState) => {
      const fetchImpl = routed({ returned: true, versionState, items: [versionItem] });
      const result = await submit({ subscriptionIds: ["a"] }, fetchImpl);

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("came back from Apple");
      expect(patchCall(fetchImpl)).toBeUndefined();
    },
  );

  it("reads nothing about subscriptions when none are named", async () => {
    const fetchImpl = routed();
    const result = await submit({}, fetchImpl);

    expect(fetchImpl.mock.calls.some((call) => String(call[0]).includes("/subscription"))).toBe(
      false,
    );
    expect(payloadOf(result)).not.toHaveProperty("subscriptions");
  });

  it("says a cancelled subscription goes back through subscriptionIds", async () => {
    const fetchImpl = routed({
      items: [
        versionItem,
        {
          id: "i2",
          relationships: {
            subscriptionVersion: { data: { type: "subscriptionVersions", id: "sv-a-1" } },
          },
        },
      ],
    });
    const result = await callTool(
      "cancel_review_submission",
      { submissionId: "sub", dryRun: true, confirm: true },
      fetchImpl,
    );
    const [item] = (payloadOf(result) as { otherItems: Json[] }).otherItems;
    expect(item).toMatchObject({
      restoredBy: "api",
      how: expect.stringContaining("subscriptionIds"),
    });
  });
});
