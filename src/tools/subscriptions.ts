import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { AppStoreConnectClient } from "#/client/asc";
import {
  attributesOf,
  includedIndex,
  type Rec,
  relatedId,
  relatedIds,
  resourceOf,
  resourcesOf,
  summarizeResponse,
} from "#/client/shape";
import { commitAsset, idOf, pollAssetState, readImage, uploadOperationsOf } from "#/tools/assets";
import {
  appIdArg,
  confirmArg,
  PreconditionError,
  savePathArg,
  wrap,
  wrapSaved,
} from "#/tools/util";

// Auto-renewable subscriptions are a separate resource from in-app purchases:
// `/v1/subscriptions`, inside a subscription group. Every `inAppPurchases` route
// 404s on a subscription's id ("no resource of type 'inAppPurchases'"), which
// reads as a missing product rather than as the wrong tool.

const SCREENSHOTS = "subscriptionAppStoreReviewScreenshots";

const subscriptionIdArg = z
  .string()
  .min(1)
  .describe(
    "The subscription id (from app_store_connect_list_subscriptions), NOT the productId string " +
      "and NOT an inAppPurchase id.",
  );

/**
 * States a subscription's (or group's) version can be added to a review
 * submission from. Adding it moves it to READY_FOR_REVIEW, and removing the
 * item moves it back (measured on a draft, 2026-12-22).
 */
const ADDABLE_VERSION_STATES = new Set([
  "PREPARE_FOR_SUBMISSION",
  "REJECTED",
  "DEVELOPER_REJECTED",
]);

/** On some draft already. Which one is for the caller to check against its items. */
const STAGED_VERSION_STATE = "READY_FOR_REVIEW";

const WITH_APPLE_STATES = new Set(["WAITING_FOR_REVIEW", "IN_REVIEW"]);

/** Nothing left to review, so a submission is complete without it. */
const REVIEWED_STATES = new Set(["ACCEPTED", "APPROVED"]);

export type SubscriptionItemKind = "subscriptionGroupVersion" | "subscriptionVersion";

export type SubscriptionPlan = {
  kind: SubscriptionItemKind;
  /** The subscription's id, or the group's. */
  ownerId: string;
  name?: unknown;
  versionId?: string;
  versionState?: unknown;
  action: "add" | "staged" | "notAdded";
  reason?: string;
};

/** The newest version. An older one left open or rejected has been superseded by it. */
const currentVersion = (versions: Rec[]): Rec | undefined =>
  versions.toSorted(
    (a, b) => Number(attributesOf(b).version ?? 0) - Number(attributesOf(a).version ?? 0),
  )[0];

const planVersion = (
  owner: Pick<SubscriptionPlan, "kind" | "ownerId" | "name">,
  versions: Rec[],
): SubscriptionPlan => {
  const version = currentVersion(versions);
  if (typeof version?.id !== "string") {
    return { ...owner, action: "notAdded", reason: "Apple lists no version of it to review." };
  }
  const state = attributesOf(version).state;
  const row = { ...owner, versionId: version.id, versionState: state };
  if (ADDABLE_VERSION_STATES.has(String(state))) return { ...row, action: "add" };
  if (state === STAGED_VERSION_STATE) return { ...row, action: "staged" };
  return {
    ...row,
    action: "notAdded",
    reason: WITH_APPLE_STATES.has(String(state))
      ? "Already with App Review."
      : `Its latest version is ${String(state)}, so there is nothing to review.`,
  };
};

/**
 * Work out which versions put the named subscriptions in front of App Review:
 * each one's own, preceded by its group's when that has never been approved or
 * has changed. The group carries the customer-facing name of the plans, and is
 * a separate item Apple does not add by itself.
 *
 * Reads only, so a caller can refuse before anything is created. Every
 * incomplete subscription is reported at once, and so is every one with nothing
 * to add: sending the version without a subscription the caller named is not
 * something to discover afterwards. One already approved or already with Apple
 * is not missing from anything, and passes as `notAdded`.
 */
export const planSubscriptions = async (
  client: AppStoreConnectClient,
  subscriptionIds: string[],
): Promise<SubscriptionPlan[]> => {
  const subscriptions: SubscriptionPlan[] = [];
  const groupIds = new Set<string>();
  const incomplete: string[] = [];
  const unreviewable: string[] = [];

  for (const id of new Set(subscriptionIds)) {
    const response = await client.get(`/v1/subscriptions/${id}`, { include: "group" });
    const subscription = resourceOf(response);
    const { name, state } = attributesOf(subscription);
    if (state === "MISSING_METADATA") {
      incomplete.push(`${String(name)} (${id})`);
      continue;
    }
    const versions = await client.getAll<Rec>(`/v1/subscriptions/${id}/versions`, { limit: 200 });
    const plan = planVersion({ kind: "subscriptionVersion", ownerId: id, name }, versions.data);
    const versionState = String(plan.versionState);
    if (
      plan.action === "notAdded" &&
      !REVIEWED_STATES.has(versionState) &&
      !WITH_APPLE_STATES.has(versionState)
    ) {
      unreviewable.push(`${String(name)} (${id}): ${String(plan.reason)}`);
      continue;
    }
    subscriptions.push(plan);
    const groupId = relatedId(subscription, "group");
    if (groupId !== undefined && plan.action !== "notAdded") groupIds.add(groupId);
  }

  if (incomplete.length > 0) {
    throw new PreconditionError(
      `Apple refuses a subscription that is MISSING_METADATA: ${incomplete.join(", ")}. ` +
        `app_store_connect_list_subscriptions says what each one lacks. Nothing was staged or ` +
        `submitted.`,
      { incomplete },
    );
  }

  if (unreviewable.length > 0) {
    throw new PreconditionError(
      `Nothing can be added to a review for ${unreviewable.join("; ")} Nothing was staged or ` +
        `submitted. Leave those ids out of subscriptionIds to submit without them.`,
      { unreviewable },
    );
  }

  const groups: SubscriptionPlan[] = [];
  for (const groupId of groupIds) {
    const versions = await client.getAll<Rec>(`/v1/subscriptionGroups/${groupId}/versions`, {
      limit: 200,
    });
    groups.push(planVersion({ kind: "subscriptionGroupVersion", ownerId: groupId }, versions.data));
  }
  return [...groups, ...subscriptions];
};

const versionRow = (version: Rec): Rec => ({ id: version.id, ...attributesOf(version) });

/**
 * What a MISSING_METADATA subscription visibly lacks. Apple's state names no
 * cause, so this checks what it is known to require; an empty list means the
 * gap is something else, which is said rather than implied.
 */
const missingOf = (subscription: Rec, groupLocalizations: number): string[] => {
  const missing: string[] = [];
  if (relatedIds(subscription, "subscriptionLocalizations").length === 0) {
    missing.push("a localization (display name and description)");
  }
  if (relatedId(subscription, "appStoreReviewScreenshot") === undefined) {
    missing.push("a review screenshot (app_store_connect_upload_subscription_review_screenshot)");
  }
  if (relatedIds(subscription, "prices").length === 0) missing.push("a price");
  if (relatedId(subscription, "subscriptionAvailability") === undefined) {
    missing.push("availability (the territories it is sold in)");
  }
  if (groupLocalizations === 0) missing.push("a localization of its subscription group");
  return missing;
};

/** One group's subscriptions, on Apple's largest page: `getAll` drops the sideloaded rows. */
const readSubscriptions = async (
  client: AppStoreConnectClient,
  groupId: string,
  groupLocalizations: number,
): Promise<Rec[]> => {
  const response = await client.get(`/v1/subscriptionGroups/${groupId}/subscriptions`, {
    include:
      "subscriptionLocalizations,appStoreReviewScreenshot,prices,subscriptionAvailability,versions",
    "limit[subscriptionLocalizations]": 50,
    "limit[prices]": 1,
    "limit[versions]": 50,
    limit: 200,
  });
  const localizations = includedIndex(response, "subscriptionLocalizations");
  const screenshots = includedIndex(response, SCREENSHOTS);
  const versions = includedIndex(response, "subscriptionVersions");

  return resourcesOf(response).map((subscription) => {
    const attributes = attributesOf(subscription);
    const screenshotId = relatedId(subscription, "appStoreReviewScreenshot");
    const screenshot =
      screenshotId === undefined ? undefined : attributesOf(screenshots.get(screenshotId) ?? {});
    const missing =
      attributes.state === "MISSING_METADATA" ? missingOf(subscription, groupLocalizations) : [];
    return {
      id: subscription.id,
      ...attributes,
      localizations: relatedIds(subscription, "subscriptionLocalizations").map((id) =>
        versionRow(localizations.get(id) ?? { id }),
      ),
      reviewScreenshot:
        screenshot === undefined
          ? null
          : {
              id: screenshotId,
              fileName: screenshot.fileName,
              assetDeliveryState: screenshot.assetDeliveryState,
            },
      versions: relatedIds(subscription, "versions").map((id) =>
        versionRow(versions.get(id) ?? { id }),
      ),
      ...(attributes.state === "MISSING_METADATA"
        ? {
            missing,
            ...(missing.length === 0
              ? {
                  missingNote:
                    "Everything this tool can check is present, so Apple wants something else. " +
                    "The subscription's page in App Store Connect names it.",
                }
              : {}),
          }
        : {}),
    };
  });
};

export const registerSubscriptionTools = (
  server: McpServer,
  client: AppStoreConnectClient,
  allowWrites: boolean,
): void => {
  server.registerTool(
    "app_store_connect_list_subscriptions",
    {
      title: "App Store Connect: List Subscriptions",
      description:
        "List an app's auto-renewable subscriptions, by subscription group: each one's name, " +
        "productId, period, group level, review state and review note, its localizations, its " +
        "review screenshot and its versions. One that is `MISSING_METADATA` also says what it " +
        "is `missing`, which Apple's state does not. Returns the subscription ids the " +
        "screenshot tools and app_store_connect_submit_version_for_review take. One-time " +
        "purchases are app_store_connect_list_in_app_purchases.",
      inputSchema: z.object({ appId: appIdArg, savePath: savePathArg }),
      annotations: { readOnlyHint: true },
    },
    async ({ appId, savePath }) =>
      wrapSaved(savePath, async () => {
        const response = await client.get(`/v1/apps/${appId}/subscriptionGroups`, {
          include: "subscriptionGroupLocalizations,versions",
          "limit[subscriptionGroupLocalizations]": 50,
          "limit[versions]": 50,
          limit: 200,
        });
        const localizations = includedIndex(response, "subscriptionGroupLocalizations");
        const versions = includedIndex(response, "subscriptionGroupVersions");
        const groups: Rec[] = [];
        for (const group of resourcesOf(response)) {
          const localizationIds = relatedIds(group, "subscriptionGroupLocalizations");
          groups.push({
            id: group.id,
            ...attributesOf(group),
            localizations: localizationIds.map((id) => versionRow(localizations.get(id) ?? { id })),
            versions: relatedIds(group, "versions").map((id) =>
              versionRow(versions.get(id) ?? { id }),
            ),
            subscriptions: await readSubscriptions(
              client,
              String(group.id),
              localizationIds.length,
            ),
          });
        }
        return { groups };
      }),
  );

  server.registerTool(
    "app_store_connect_get_subscription_review_screenshot",
    {
      title: "App Store Connect: Get Subscription Review Screenshot",
      description:
        "Get the review screenshot attached to an auto-renewable subscription, including its " +
        "`assetDeliveryState` (whether an upload finished processing) and an `imageAsset` URL " +
        "template to look at it. `data: null` when none is attached, which keeps the " +
        "subscription at `MISSING_METADATA`.",
      inputSchema: z.object({ subscriptionId: subscriptionIdArg, savePath: savePathArg }),
      annotations: { readOnlyHint: true },
    },
    async ({ subscriptionId, savePath }) =>
      wrapSaved(savePath, async () => {
        const response = await client.get(
          `/v1/subscriptions/${subscriptionId}/appStoreReviewScreenshot`,
        );
        // Apple answers 200 with `data: null` here, where an IAP's answers 404. So a
        // 404 means no such subscription, and must not read as a missing screenshot.
        if (idOf(response) === undefined) {
          return { data: null, note: "No review screenshot has been attached." };
        }
        return summarizeResponse(response);
      }),
  );

  if (!allowWrites) return;

  server.registerTool(
    "app_store_connect_upload_subscription_review_screenshot",
    {
      title: "App Store Connect: Upload Subscription Review Screenshot",
      description:
        "Attach the review screenshot an auto-renewable subscription needs before it can be " +
        "submitted. Runs the whole flow: reserves the asset, uploads the bytes, commits the " +
        "checksum, then waits for processing. Shown to App Review only, never to customers. A " +
        "subscription holds one: when it already has one this refuses, so replace it with " +
        "app_store_connect_delete_subscription_review_screenshot first. Several subscriptions " +
        "sold on the same sheet can each take the same picture.",
      inputSchema: z.object({
        subscriptionId: subscriptionIdArg,
        filePath: z
          .string()
          .optional()
          .describe(
            "Absolute path to a PNG/JPEG readable BY THIS SERVER. If the server runs in Docker, " +
              "this must be a path inside the container.",
          ),
        fileData: z
          .string()
          .optional()
          .describe(
            "Base64-encoded image bytes, as an alternative to `filePath` for a containerized " +
              "server. Requires `fileName`. Small images only — this travels through the " +
              "conversation.",
          ),
        fileName: z
          .string()
          .optional()
          .describe(
            "Name to register with App Store Connect. Defaults to the basename of `filePath`. " +
              "Required with `fileData`.",
          ),
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(180)
          .default(40)
          .describe(
            "How long to wait for processing to finish (0 = don't wait). Timing out is not a " +
              "failure — the upload has already succeeded at that point.",
          ),
        confirm: confirmArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ subscriptionId, filePath, fileData, fileName, waitSeconds }) =>
      wrap(async () => {
        const { bytes, name } = await readImage(filePath, fileData, fileName, "review screenshot");

        const existing = idOf(
          await client.get(`/v1/subscriptions/${subscriptionId}/appStoreReviewScreenshot`),
        );
        if (existing !== undefined) {
          throw new PreconditionError(
            `This subscription already has a review screenshot (${existing}). Remove it with ` +
              `app_store_connect_delete_subscription_review_screenshot, then upload again.`,
            { subscriptionId, screenshotId: existing },
          );
        }

        const reserved = await client.post(`/v1/${SCREENSHOTS}`, {
          data: {
            type: SCREENSHOTS,
            attributes: { fileName: name, fileSize: bytes.byteLength },
            relationships: {
              subscription: { data: { type: "subscriptions", id: subscriptionId } },
            },
          },
        });
        const screenshotId = idOf(reserved);
        if (!screenshotId) throw new Error("Reserving the review screenshot returned no id.");

        await commitAsset(client, SCREENSHOTS, screenshotId, uploadOperationsOf(reserved), bytes);

        return pollAssetState(client, {
          resourcePath: `/v1/${SCREENSHOTS}`,
          assetId: screenshotId,
          waitSeconds,
          meta: { subscriptionId, fileName: name, fileSize: bytes.byteLength },
          failureHint:
            "A review screenshot must be a screenshot of the purchase inside your app, at a " +
            "supported device resolution and with no alpha channel.",
          deleteToolName: "app_store_connect_delete_subscription_review_screenshot",
          pollToolName: "app_store_connect_get_subscription_review_screenshot",
        });
      }),
  );

  server.registerTool(
    "app_store_connect_delete_subscription_review_screenshot",
    {
      title: "App Store Connect: Delete Subscription Review Screenshot",
      description:
        "Remove the review screenshot attached to an auto-renewable subscription, to clear one " +
        "that failed processing or to replace it. Takes the subscription id and looks the " +
        "screenshot up itself. Without one, a subscription not yet approved goes back to " +
        "`MISSING_METADATA`.",
      inputSchema: z.object({ subscriptionId: subscriptionIdArg, confirm: confirmArg }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ subscriptionId }) =>
      wrap(async () => {
        const screenshotId = idOf(
          await client.get(`/v1/subscriptions/${subscriptionId}/appStoreReviewScreenshot`),
        );
        if (!screenshotId) {
          return { deleted: null, subscriptionId, note: "No review screenshot was attached." };
        }
        await client.del(`/v1/${SCREENSHOTS}/${screenshotId}`);
        return { deleted: screenshotId, subscriptionId };
      }),
  );
};
