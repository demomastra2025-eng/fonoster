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
import { DialStatus } from "@fonoster/common";
import { getLogger } from "@fonoster/logger";
import { VoiceClient } from "../../types";

const logger = getLogger({ service: "apiserver", filePath: __filename });

type AppHandoff = {
  appRef: string;
  callRef: string;
  mediaSessionRef: string;
  streamRef?: string;
  startStreamResponseAt?: string;
  firstAudioInAt?: string;
  firstAudioOutAt?: string;
  firstAudioInBytes?: number;
  firstAudioOutBytes?: number;
  audioInBytesTotal: number;
  audioOutBytesTotal: number;
  cancelAt?: string;
  closeReason?: string;
  parentVoiceClient: VoiceClient;
  answered: boolean;
  terminal: boolean;
};

const handoffs = new Map<string, AppHandoff>();
const handoffsByCallRef = new Map<string, AppHandoff>();
const completedHandoffRefs = new Map<string, number>();
const COMPLETED_HANDOFF_REF_TTL_MS = 10 * 60 * 1000;

function pruneCompletedHandoffRefs(now = Date.now()) {
  completedHandoffRefs.forEach((expiresAt, ref) => {
    if (expiresAt <= now) {
      completedHandoffRefs.delete(ref);
    }
  });
}

function rememberCompletedHandoffRef(ref?: string) {
  const normalizedRef = String(ref || "").trim();
  if (!normalizedRef) return;
  const now = Date.now();
  pruneCompletedHandoffRefs(now);
  completedHandoffRefs.set(normalizedRef, now + COMPLETED_HANDOFF_REF_TTL_MS);
}

function isRecentlyCompletedAppHandoffRef(ref?: string) {
  const normalizedRef = String(ref || "").trim();
  if (!normalizedRef) return false;
  pruneCompletedHandoffRefs();
  return completedHandoffRefs.has(normalizedRef);
}

function deltaMs(from?: string, to?: string) {
  if (!from || !to) return 0;
  const delta = Date.parse(to) - Date.parse(from);
  return Number.isFinite(delta) && delta > 0 ? delta : 0;
}

function buildAccountingFields(handoff: AppHandoff) {
  return {
    sawAudioIn: Boolean(handoff.firstAudioInAt),
    sawAudioOut: Boolean(handoff.firstAudioOutAt),
    firstAudioInAt: handoff.firstAudioInAt || "",
    firstAudioOutAt: handoff.firstAudioOutAt || "",
    firstAudioInBytes: handoff.firstAudioInBytes || 0,
    firstAudioOutBytes: handoff.firstAudioOutBytes || 0,
    audioInBytesTotal: handoff.audioInBytesTotal,
    audioOutBytesTotal: handoff.audioOutBytesTotal,
    startStreamResponseAt: handoff.startStreamResponseAt || "",
    firstAudioInDeltaMs: deltaMs(
      handoff.startStreamResponseAt,
      handoff.firstAudioInAt
    ),
    firstAudioOutDeltaMs: deltaMs(
      handoff.startStreamResponseAt,
      handoff.firstAudioOutAt
    ),
    cancelDeltaMs: deltaMs(handoff.startStreamResponseAt, handoff.cancelAt),
    cancelAfterFirstAudioInDeltaMs: deltaMs(
      handoff.firstAudioInAt,
      handoff.cancelAt
    ),
    cancelAfterFirstAudioOutDeltaMs: deltaMs(
      handoff.firstAudioOutAt,
      handoff.cancelAt
    ),
    cancelAt: handoff.cancelAt || "",
    closeReason: handoff.closeReason || ""
  };
}

function sendDialStatus(handoff: AppHandoff, status: DialStatus) {
  try {
    handoff.parentVoiceClient.sendResponse({
      dialStatus: {
        mediaSessionRef: handoff.mediaSessionRef,
        status,
        runtimeCallRef: handoff.callRef,
        childCallRef: handoff.callRef,
        appRef: handoff.appRef,
        streamRef: handoff.streamRef || "",
        closeSource: handoff.terminal ? "app_handoff.terminal" : "app_handoff.status",
        ...buildAccountingFields(handoff)
      }
    });
    logger.verbose("sent app handoff dial status", {
      mediaSessionRef: handoff.mediaSessionRef,
      callRef: handoff.callRef,
      appRef: handoff.appRef,
      streamRef: handoff.streamRef || "",
      status,
      ...buildAccountingFields(handoff)
    });
  } catch (err) {
    logger.warn("failed to send app handoff dial status", {
      mediaSessionRef: handoff.mediaSessionRef,
      callRef: handoff.callRef,
      appRef: handoff.appRef,
      status,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

function registerAppHandoff(params: {
  appRef: string;
  callRef: string;
  mediaSessionRef: string;
  parentVoiceClient: VoiceClient;
}) {
  const handoff: AppHandoff = {
    ...params,
    audioInBytesTotal: 0,
    audioOutBytesTotal: 0,
    answered: false,
    terminal: false
  };

  handoffs.set(params.mediaSessionRef, handoff);
  handoffsByCallRef.set(params.callRef, handoff);

  logger.verbose("registered app handoff", {
    mediaSessionRef: params.mediaSessionRef,
    callRef: params.callRef,
    appRef: params.appRef
  });

  return handoff;
}

function getAppHandoff(mediaSessionRef: string) {
  return handoffs.get(mediaSessionRef) || handoffsByCallRef.get(mediaSessionRef);
}

function isAppHandoffParent(mediaSessionRef: string, voiceClient: VoiceClient) {
  const handoff = getAppHandoff(mediaSessionRef);
  return Boolean(handoff && handoff.parentVoiceClient === voiceClient);
}

function markAppHandoffAnswered(mediaSessionRef: string) {
  const handoff = getAppHandoff(mediaSessionRef);
  if (!handoff || handoff.terminal) return false;
  if (handoff.answered) return true;

  handoff.answered = true;
  sendDialStatus(handoff, DialStatus.ANSWER);

  logger.verbose("app handoff answered", {
    mediaSessionRef,
    callRef: handoff.callRef,
    appRef: handoff.appRef
  });

  return true;
}

function markAppHandoffStreamStarted(
  mediaSessionRef: string,
  streamRef: string,
  startedAt = new Date().toISOString()
) {
  const handoff = getAppHandoff(mediaSessionRef);
  if (!handoff || handoff.terminal || !streamRef) return false;

  handoff.streamRef = streamRef;
  handoff.startStreamResponseAt = startedAt;

  logger.info("app handoff stream started", {
    mediaSessionRef,
    callRef: handoff.callRef,
    appRef: handoff.appRef,
    streamRef,
    startStreamResponseAt: startedAt
  });

  return true;
}

function recordAppHandoffStreamPayload(params: {
  mediaSessionRef: string;
  streamRef: string;
  type: "AUDIO_IN" | "AUDIO_OUT" | string;
  byteLength: number;
  observedAt?: string;
}) {
  const handoff = getAppHandoff(params.mediaSessionRef);
  if (!handoff || handoff.terminal) return false;
  if (handoff.streamRef && params.streamRef !== handoff.streamRef) return false;

  const observedAt = params.observedAt || new Date().toISOString();
  const byteLength = Math.max(0, params.byteLength || 0);
  const deltaFromStartMs = deltaMs(handoff.startStreamResponseAt, observedAt);
  const payloadType = String(params.type || "");

  if (payloadType === "AUDIO_IN") {
    handoff.audioInBytesTotal += byteLength;
    if (!handoff.firstAudioInAt) {
      handoff.firstAudioInAt = observedAt;
      handoff.firstAudioInBytes = byteLength;
      logger.info("app handoff first stream payload", {
        mediaSessionRef: params.mediaSessionRef,
        callRef: handoff.callRef,
        appRef: handoff.appRef,
        streamRef: params.streamRef,
        payloadType,
        byteLength,
        observedAt,
        deltaFromStartMs
      });
    }
    return true;
  }

  if (payloadType === "AUDIO_OUT") {
    handoff.audioOutBytesTotal += byteLength;
    if (!handoff.firstAudioOutAt) {
      handoff.firstAudioOutAt = observedAt;
      handoff.firstAudioOutBytes = byteLength;
      logger.info("app handoff first stream payload", {
        mediaSessionRef: params.mediaSessionRef,
        callRef: handoff.callRef,
        appRef: handoff.appRef,
        streamRef: params.streamRef,
        payloadType,
        byteLength,
        observedAt,
        deltaFromStartMs
      });
    }
    return true;
  }

  return false;
}

function completeAppHandoff(
  mediaSessionRef: string,
  status: DialStatus = DialStatus.CANCEL
) {
  const handoff = getAppHandoff(mediaSessionRef);
  if (!handoff) return false;
  if (handoff.terminal) return true;

  handoff.terminal = true;
  handoff.cancelAt = new Date().toISOString();
  handoff.closeReason = DialStatus[status] || String(status);
  rememberCompletedHandoffRef(handoff.mediaSessionRef);
  rememberCompletedHandoffRef(handoff.callRef);
  sendDialStatus(handoff, status);
  handoffs.delete(handoff.mediaSessionRef);
  handoffsByCallRef.delete(handoff.callRef);

  setTimeout(() => {
    try {
      handoff.parentVoiceClient.close();
    } catch (err) {
      logger.warn("failed to close parent app handoff voice client", {
        mediaSessionRef,
        callRef: handoff.callRef,
        appRef: handoff.appRef,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }, 250);

  logger.info("completed app handoff", {
    mediaSessionRef,
    callRef: handoff.callRef,
    appRef: handoff.appRef,
    streamRef: handoff.streamRef || "",
    status,
    ...buildAccountingFields(handoff)
  });

  return true;
}

function failAppHandoff(mediaSessionRef: string) {
  return completeAppHandoff(mediaSessionRef, DialStatus.FAILED);
}

export {
  completeAppHandoff,
  failAppHandoff,
  getAppHandoff,
  isRecentlyCompletedAppHandoffRef,
  isAppHandoffParent,
  markAppHandoffAnswered,
  markAppHandoffStreamStarted,
  recordAppHandoffStreamPayload,
  registerAppHandoff
};
