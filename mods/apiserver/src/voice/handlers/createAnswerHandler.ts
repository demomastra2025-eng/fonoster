/**
 * Copyright (C) 2025 by Fonoster Inc (https://fonoster.com)
 * http://github.com/fonoster/fonoster
 *
 * This file is part of Fonoster
 *
 * Licensed under the MIT License (the "License");
 * you may not use this file except in compliance with
 * the License. You may obtain a copy of the License at
 *
 *    https://opensource.org/licenses/MIT
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { VerbRequest } from "@fonoster/common";
import { getLogger } from "@fonoster/logger";
import { Client } from "ari-client";
import { VoiceClient } from "../types";
import { markMediaSessionAnswered } from "./createStreamHandler";
import { withErrorHandling } from "./utils/withErrorHandling";

const logger = getLogger({ service: "apiserver", filePath: __filename });

type AriChannelsWithRingback = {
  ring?: (params: { channelId: string }) => Promise<void> | void;
  ringStop?: (params: { channelId: string }) => Promise<void> | void;
};

function parseNonNegativeInteger(value?: string) {
  if (!value) return 0;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function splitCsv(value?: string) {
  return (value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function getMediaSessionStartMs(mediaSessionRef: string) {
  const uniqueIdSeconds = Number.parseFloat(mediaSessionRef);

  if (!Number.isFinite(uniqueIdSeconds) || uniqueIdSeconds <= 0) {
    return 0;
  }

  return Math.floor(uniqueIdSeconds * 1000);
}

function getControlledAnswerDelayMs(
  voiceClient: VoiceClient,
  mediaSessionRef?: string,
  nowMs = Date.now()
) {
  return getControlledAnswerPolicy(voiceClient, mediaSessionRef, nowMs).ringbackDelayMs;
}

function getControlledAnswerPolicy(
  voiceClient: VoiceClient,
  mediaSessionRef?: string,
  nowMs = Date.now()
) {
  const enabledAppRefs = splitCsv(process.env.APISERVER_AI_ANSWER_RINGBACK_APP_REFS);
  const targetTotalMs = parseNonNegativeInteger(
    process.env.APISERVER_AI_ANSWER_RINGBACK_TARGET_TOTAL_MS
  );
  const fallbackDelayMs = parseNonNegativeInteger(
    process.env.APISERVER_AI_ANSWER_RINGBACK_DELAY_MS
  );
  const appRefEnabled =
    !enabledAppRefs.length || enabledAppRefs.includes(voiceClient.config.appRef);
  const mediaSessionStartMs = mediaSessionRef
    ? getMediaSessionStartMs(mediaSessionRef)
    : 0;
  const elapsedSinceMediaSessionStartMs = mediaSessionStartMs > 0
    ? Math.max(0, nowMs - mediaSessionStartMs)
    : 0;

  let ringbackDelayMs = 0;
  let decisionReason = "app_ref_not_enabled";

  if (appRefEnabled) {
    if (targetTotalMs > 0 && mediaSessionStartMs > 0) {
      ringbackDelayMs = Math.max(0, targetTotalMs - elapsedSinceMediaSessionStartMs);
      decisionReason = ringbackDelayMs > 0
        ? "target_total_window_remaining"
        : "target_total_already_elapsed";
    } else {
      ringbackDelayMs = fallbackDelayMs;
      decisionReason = ringbackDelayMs > 0
        ? "fallback_delay_configured"
        : "no_ringback_delay_configured";
    }
  }

  return {
    appRefEnabled,
    enabledAppRefsCount: enabledAppRefs.length,
    targetTotalMs,
    fallbackDelayMs,
    mediaSessionStartMs,
    elapsedSinceMediaSessionStartMs,
    ringbackDelayMs,
    decisionReason
  };
}

async function wait(ms: number) {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function safeRing(ari: Client, mediaSessionRef: string) {
  try {
    const channels = ari.channels as unknown as AriChannelsWithRingback;
    if (typeof channels.ring === "function") {
      await channels.ring({ channelId: mediaSessionRef });
    }
  } catch (error) {
    logger.warn("failed to start controlled ringback", {
      mediaSessionRef,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

async function safeRingStop(ari: Client, mediaSessionRef: string) {
  try {
    const channels = ari.channels as unknown as AriChannelsWithRingback;
    if (typeof channels.ringStop === "function") {
      await channels.ringStop({ channelId: mediaSessionRef });
    }
  } catch (error) {
    logger.warn("failed to stop controlled ringback", {
      mediaSessionRef,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

async function startEarlyRingbackIfEnabled(
  ari: Client,
  voiceClient: VoiceClient,
  mediaSessionRef: string
) {
  const answerPolicy = getControlledAnswerPolicy(voiceClient, mediaSessionRef);

  logger.info("early inbound ringback policy decision", {
    appRef: voiceClient.config.appRef,
    callRef: voiceClient.config.callRef,
    mediaSessionRef,
    ...answerPolicy
  });

  if (!answerPolicy.appRefEnabled) {
    return;
  }

  if (answerPolicy.targetTotalMs <= 0 && answerPolicy.fallbackDelayMs <= 0) {
    return;
  }

  logger.info("early inbound ringback started", {
    appRef: voiceClient.config.appRef,
    callRef: voiceClient.config.callRef,
    mediaSessionRef,
    ringbackTargetTotalMs: answerPolicy.targetTotalMs,
    fallbackDelayMs: answerPolicy.fallbackDelayMs,
    decisionReason: answerPolicy.decisionReason,
    elapsedSinceMediaSessionStartMs: answerPolicy.elapsedSinceMediaSessionStartMs
  });

  await safeRing(ari, mediaSessionRef);
}

function createAnswerHandler(ari: Client, voiceClient: VoiceClient) {
  return withErrorHandling(async (request: VerbRequest) => {
    const { mediaSessionRef } = request;

    const answerPolicy = getControlledAnswerPolicy(voiceClient, mediaSessionRef);
    const { ringbackDelayMs } = answerPolicy;

    logger.info("controlled answer policy decision", {
      appRef: voiceClient.config.appRef,
      callRef: voiceClient.config.callRef,
      mediaSessionRef,
      ...answerPolicy
    });

    if (ringbackDelayMs > 0) {
      logger.info("controlled answer ringback window started", {
        appRef: voiceClient.config.appRef,
        callRef: voiceClient.config.callRef,
        mediaSessionRef,
        ringbackDelayMs,
        ringbackTargetTotalMs: answerPolicy.targetTotalMs,
        decisionReason: answerPolicy.decisionReason,
        elapsedSinceMediaSessionStartMs: answerPolicy.elapsedSinceMediaSessionStartMs
      });
      await safeRing(ari, mediaSessionRef);
      await wait(ringbackDelayMs);
      await safeRingStop(ari, mediaSessionRef);
    } else {
      await safeRingStop(ari, mediaSessionRef);
    }

    await ari.channels.answer({ channelId: mediaSessionRef });
    const callAnsweredAt = new Date().toISOString();
    markMediaSessionAnswered(mediaSessionRef, callAnsweredAt);

    if (ringbackDelayMs > 0) {
      logger.info("controlled answer completed after ringback window", {
        appRef: voiceClient.config.appRef,
        callRef: voiceClient.config.callRef,
        mediaSessionRef,
        ringbackDelayMs,
        ringbackTargetTotalMs: answerPolicy.targetTotalMs,
        decisionReason: answerPolicy.decisionReason,
        elapsedSinceMediaSessionStartMs: answerPolicy.elapsedSinceMediaSessionStartMs,
        callAnsweredAt
      });
    }

    voiceClient.sendResponse({
      answerResponse: {
        mediaSessionRef
      }
    });
  });
}

export {
  createAnswerHandler,
  startEarlyRingbackIfEnabled,
  getControlledAnswerPolicy,
  getControlledAnswerDelayMs,
  getMediaSessionStartMs
};
