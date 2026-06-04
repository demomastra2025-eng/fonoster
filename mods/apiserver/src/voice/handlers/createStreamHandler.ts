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
import { randomUUID } from "node:crypto";
import {
  StartStreamRequest,
  StreamAudioFormat,
  StreamDirection,
  StreamMessageType,
  StreamContent,
  StreamPayload
} from "@fonoster/common";
import { z } from "zod";
import { getLogger } from "@fonoster/logger";
import { VoiceClient } from "../types";
import { withErrorHandling } from "./utils/withErrorHandling";
import {
  markAppHandoffAnswered,
  markAppHandoffStreamStarted,
  recordAppHandoffStreamPayload
} from "./dial/appHandoffRegistry";

const logger = getLogger({ service: "apiserver", filePath: __filename });
const STREAM_GAP_EVIDENCE_THRESHOLD_MS = 500;
const MAX_STREAM_GAP_EVENTS = 20;

type StreamGapEvent = {
  previousObservedAt: string;
  observedAt: string;
  gapMs: number;
  chunkIndex: number;
  byteLength: number;
};

type ActiveStreamState = {
  streamRef: string;
  mediaSessionRef: string;
  direction: StreamDirection;
  format: StreamAudioFormat;
  callAnsweredAt?: string;
  startStreamResponseAt?: string;
  firstAudioOutObservedAt?: string;
  firstAudioOutBytes?: number;
  firstNonSilentAudioObservedAt?: string;
  firstNonSilentAudioBytes?: number;
  audioOutBytesTotal: number;
  audioOutChunks: number;
  audioOutStartedAt?: string;
  lastAudioOutObservedAt?: string;
  audioOutGapTotalMs: number;
  audioOutGapMaxMs: number;
  audioOutGapEvents: StreamGapEvent[];
  firstAudioInObservedAt?: string;
  firstAudioInBytes?: number;
  firstNonSilentAudioInObservedAt?: string;
  firstNonSilentAudioInBytes?: number;
  audioInBytesTotal: number;
  audioInChunks: number;
  audioInStartedAt?: string;
  lastAudioInObservedAt?: string;
  audioInGapTotalMs: number;
  audioInGapMaxMs: number;
  audioInGapEvents: StreamGapEvent[];
  onCallerAudio?: (data: Uint8Array) => void;
  onAppAudio?: (payload: StreamPayload) => void;
};

const activeStreams = new Map<string, ActiveStreamState>();
const answeredMediaSessions = new Map<string, string>();

const streamRequestSchema = z.object({
  direction: z
    .nativeEnum(StreamDirection, { message: "Invalid stream direction" })
    .optional(),
  format: z
    .nativeEnum(StreamAudioFormat, { message: "Invalid stream audio format" })
    .optional()
});

function getStreamStateKey(mediaSessionRef: string, streamRef: string) {
  return `${mediaSessionRef}:${streamRef}`;
}

function createStreamState(
  mediaSessionRef: string,
  streamRef: string,
  direction: StreamDirection,
  format: StreamAudioFormat
): ActiveStreamState {
  return {
    mediaSessionRef,
    streamRef,
    direction,
    format,
    audioOutBytesTotal: 0,
    audioOutChunks: 0,
    audioOutGapTotalMs: 0,
    audioOutGapMaxMs: 0,
    audioOutGapEvents: [],
    audioInBytesTotal: 0,
    audioInChunks: 0,
    audioInGapTotalMs: 0,
    audioInGapMaxMs: 0,
    audioInGapEvents: []
  };
}

function canStreamFromCaller(direction: StreamDirection) {
  return direction === StreamDirection.IN || direction === StreamDirection.BOTH;
}

function canStreamToCaller(direction: StreamDirection) {
  return direction === StreamDirection.OUT || direction === StreamDirection.BOTH;
}

function deltaMs(from?: string, to?: string) {
  if (!from || !to) return 0;
  const delta = Date.parse(to) - Date.parse(from);
  return Number.isFinite(delta) && delta >= 0 ? delta : 0;
}

function roundMetric(value: number) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

function isNonSilentAudio(data: Uint8Array | Buffer) {
  return Array.from(data).some((sample) => sample !== 0);
}

function recordGapEvent(
  events: StreamGapEvent[],
  previousObservedAt: string,
  observedAt: string,
  gapMs: number,
  chunkIndex: number,
  byteLength: number
) {
  if (gapMs < STREAM_GAP_EVIDENCE_THRESHOLD_MS) return;

  const event = {
    previousObservedAt,
    observedAt,
    gapMs,
    chunkIndex,
    byteLength
  };

  if (events.length < MAX_STREAM_GAP_EVENTS) {
    events.push(event);
    return;
  }

  const smallestGapIndex = events.reduce(
    (smallestIndex, candidate, index) =>
      candidate.gapMs < events[smallestIndex].gapMs ? index : smallestIndex,
    0
  );

  if (event.gapMs > events[smallestGapIndex].gapMs) {
    events[smallestGapIndex] = event;
  }
}

function calculateAudioOutMetrics(state: ActiveStreamState, closedAt: string) {
  const audioOutWallMs = deltaMs(
    state.audioOutStartedAt,
    state.lastAudioOutObservedAt || closedAt
  );
  const avgAudioOutGapMs = state.audioOutChunks > 1
    ? state.audioOutGapTotalMs / (state.audioOutChunks - 1)
    : 0;
  const chunksPerSecond = audioOutWallMs > 0
    ? state.audioOutChunks / (audioOutWallMs / 1000)
    : 0;

  return {
    audioOutWallMs,
    audioOutSpeechSeconds: roundMetric(state.audioOutChunks * 0.02),
    maxAudioOutGapMs: state.audioOutGapMaxMs,
    avgAudioOutGapMs: roundMetric(avgAudioOutGapMs),
    audioOutChunksPerSecond: roundMetric(chunksPerSecond)
  };
}

function calculateAudioInMetrics(state: ActiveStreamState, closedAt: string) {
  const audioInWallMs = deltaMs(
    state.audioInStartedAt,
    state.lastAudioInObservedAt || closedAt
  );
  const avgAudioInGapMs = state.audioInChunks > 1
    ? state.audioInGapTotalMs / (state.audioInChunks - 1)
    : 0;
  const chunksPerSecond = audioInWallMs > 0
    ? state.audioInChunks / (audioInWallMs / 1000)
    : 0;

  return {
    audioInWallMs,
    audioInSpeechSeconds: roundMetric(state.audioInChunks * 0.02),
    maxAudioInGapMs: state.audioInGapMaxMs,
    avgAudioInGapMs: roundMetric(avgAudioInGapMs),
    audioInChunksPerSecond: roundMetric(chunksPerSecond)
  };
}

function getAudioLogContext(voiceClient: VoiceClient, state: ActiveStreamState) {
  return {
    appRef: voiceClient.config.appRef,
    callRef: voiceClient.config.callRef,
    providerCallId: voiceClient.config.callRef,
    mediaSessionRef: state.mediaSessionRef,
    streamRef: state.streamRef,
    endpoint: voiceClient.config.endpoint,
    direction: state.direction,
    format: state.format,
    callAnsweredAt: state.callAnsweredAt || answeredMediaSessions.get(state.mediaSessionRef) || "",
    startStreamResponseAt: state.startStreamResponseAt || ""
  };
}

function markMediaSessionAnswered(mediaSessionRef: string, answeredAt = new Date().toISOString()) {
  answeredMediaSessions.set(mediaSessionRef, answeredAt);
  markAppHandoffAnswered(mediaSessionRef);

  Array.from(activeStreams.values())
    .filter((state) => state.mediaSessionRef === mediaSessionRef)
    .forEach((state) => {
      state.callAnsweredAt = state.callAnsweredAt || answeredAt;
    });
}

function logStreamAudioSummary(
  voiceClient: VoiceClient,
  state: ActiveStreamState,
  closeReason: string
) {
  const closedAt = new Date().toISOString();
  const context = getAudioLogContext(voiceClient, state);

  logger.info("stream_audio_summary", {
    ...context,
    firstAudioOutObservedAt: state.firstAudioOutObservedAt || "",
    firstAudioOutBytes: state.firstAudioOutBytes || 0,
    firstNonSilentAudioObservedAt: state.firstNonSilentAudioObservedAt || "",
    firstNonSilentAudioBytes: state.firstNonSilentAudioBytes || 0,
    audioOutBytesTotal: state.audioOutBytesTotal,
    audioOutChunks: state.audioOutChunks,
    audioOutGapEvents: state.audioOutGapEvents,
    ...calculateAudioOutMetrics(state, closedAt),
    firstAudioInObservedAt: state.firstAudioInObservedAt || "",
    firstAudioInBytes: state.firstAudioInBytes || 0,
    firstNonSilentAudioInObservedAt: state.firstNonSilentAudioInObservedAt || "",
    firstNonSilentAudioInBytes: state.firstNonSilentAudioInBytes || 0,
    audioInBytesTotal: state.audioInBytesTotal,
    audioInChunks: state.audioInChunks,
    audioInGapEvents: state.audioInGapEvents,
    ...calculateAudioInMetrics(state, closedAt),
    deltaFromAnswerMs: deltaMs(context.callAnsweredAt, state.firstAudioOutObservedAt),
    deltaToFirstNonSilentAudioFromAnswerMs: deltaMs(
      context.callAnsweredAt,
      state.firstNonSilentAudioObservedAt
    ),
    deltaToFirstInboundAudioFromAnswerMs: deltaMs(
      context.callAnsweredAt,
      state.firstAudioInObservedAt
    ),
    deltaToFirstNonSilentInboundAudioFromAnswerMs: deltaMs(
      context.callAnsweredAt,
      state.firstNonSilentAudioInObservedAt
    ),
    deltaFromStartStreamResponseMs: deltaMs(
      state.startStreamResponseAt,
      state.firstAudioOutObservedAt
    ),
    closedAt,
    closeReason
  });
}

function bindInputAudioRoute(
  voiceClient: VoiceClient,
  state: ActiveStreamState
) {
  const onCallerAudio = (data: Uint8Array) => {
    if (!data || !data.length) {
      return;
    }

    const byteLength = data.byteLength || data.length || 0;

    if (byteLength <= 0) {
      return;
    }

    const observedAt = new Date().toISOString();
    if (state.lastAudioInObservedAt) {
      const previousObservedAt = state.lastAudioInObservedAt;
      const gapMs = deltaMs(previousObservedAt, observedAt);
      state.audioInGapTotalMs += gapMs;
      state.audioInGapMaxMs = Math.max(state.audioInGapMaxMs, gapMs);
      recordGapEvent(
        state.audioInGapEvents,
        previousObservedAt,
        observedAt,
        gapMs,
        state.audioInChunks + 1,
        byteLength
      );
    }

    state.audioInStartedAt = state.audioInStartedAt || observedAt;
    state.lastAudioInObservedAt = observedAt;
    state.audioInBytesTotal += byteLength;
    state.audioInChunks += 1;

    if (!state.firstAudioInObservedAt) {
      recordAppHandoffStreamPayload({
        mediaSessionRef: state.mediaSessionRef,
        streamRef: state.streamRef,
        type: StreamMessageType.AUDIO_IN,
        byteLength,
        observedAt
      });
      state.firstAudioInObservedAt = observedAt;
      state.firstAudioInBytes = byteLength;
      const context = getAudioLogContext(voiceClient, state);

      logger.info("first_audio_in_observed", {
        ...context,
        firstAudioInObservedAt: observedAt,
        audioBytes: byteLength,
        audioInBytesTotal: state.audioInBytesTotal,
        audioInChunks: state.audioInChunks,
        deltaFromAnswerMs: deltaMs(context.callAnsweredAt, observedAt),
        deltaFromStartStreamResponseMs: deltaMs(state.startStreamResponseAt, observedAt),
        validAudioIn: true,
        validityReason: "audio_in_payload_bytes_gt_zero"
      });
    }

    if (!state.firstNonSilentAudioInObservedAt && isNonSilentAudio(data)) {
      state.firstNonSilentAudioInObservedAt = observedAt;
      state.firstNonSilentAudioInBytes = byteLength;
      const context = getAudioLogContext(voiceClient, state);

      logger.info("first_non_silent_audio_in_observed", {
        ...context,
        firstNonSilentAudioInObservedAt: observedAt,
        audioBytes: byteLength,
        audioInBytesTotal: state.audioInBytesTotal,
        audioInChunks: state.audioInChunks,
        deltaFromAnswerMs: deltaMs(context.callAnsweredAt, observedAt),
        deltaFromStartStreamResponseMs: deltaMs(state.startStreamResponseAt, observedAt),
        validAudioIn: true,
        validityReason: "audio_in_payload_contains_non_zero_byte"
      });
    }

    voiceClient.sendResponse({
      streamPayload: {
        mediaSessionRef: state.mediaSessionRef,
        streamRef: state.streamRef,
        format: state.format,
        type: StreamMessageType.AUDIO_IN,
        data
      }
    });
  };

  voiceClient.getTranscriptionsStream().on("data", onCallerAudio);
  state.onCallerAudio = onCallerAudio;
}

function bindOutputAudioRoute(
  voiceClient: VoiceClient,
  state: ActiveStreamState
) {
  const onAppAudio = (payload: StreamPayload) => {
    if (!payload || payload.streamRef !== state.streamRef) {
      return;
    }

    if (payload.mediaSessionRef !== state.mediaSessionRef) {
      return;
    }

    if (payload.type !== StreamMessageType.AUDIO_OUT || !payload.data) {
      return;
    }

    const byteLength = payload.data.byteLength || payload.data.length || 0;

    if (byteLength <= 0) {
      return;
    }

    const observedAt = new Date().toISOString();
    if (state.lastAudioOutObservedAt) {
      const previousObservedAt = state.lastAudioOutObservedAt;
      const gapMs = deltaMs(previousObservedAt, observedAt);
      state.audioOutGapTotalMs += gapMs;
      state.audioOutGapMaxMs = Math.max(state.audioOutGapMaxMs, gapMs);
      recordGapEvent(
        state.audioOutGapEvents,
        previousObservedAt,
        observedAt,
        gapMs,
        state.audioOutChunks + 1,
        byteLength
      );
    }

    state.audioOutStartedAt = state.audioOutStartedAt || observedAt;
    state.lastAudioOutObservedAt = observedAt;
    state.audioOutBytesTotal += byteLength;
    state.audioOutChunks += 1;

    if (!state.firstAudioOutObservedAt) {
      recordAppHandoffStreamPayload({
        mediaSessionRef: state.mediaSessionRef,
        streamRef: state.streamRef,
        type: StreamMessageType.AUDIO_OUT,
        byteLength,
        observedAt
      });
      state.firstAudioOutObservedAt = observedAt;
      state.firstAudioOutBytes = byteLength;
      const context = getAudioLogContext(voiceClient, state);

      logger.info("first_audio_out_observed", {
        ...context,
        firstAudioOutObservedAt: observedAt,
        audioBytes: byteLength,
        audioOutBytesTotal: state.audioOutBytesTotal,
        audioOutChunks: state.audioOutChunks,
        deltaFromAnswerMs: deltaMs(context.callAnsweredAt, observedAt),
        deltaFromStartStreamResponseMs: deltaMs(state.startStreamResponseAt, observedAt),
        validAudioOut: true,
        validityReason: "audio_out_payload_bytes_gt_zero"
      });
    }

    if (!state.firstNonSilentAudioObservedAt && isNonSilentAudio(payload.data)) {
      state.firstNonSilentAudioObservedAt = observedAt;
      state.firstNonSilentAudioBytes = byteLength;
      const context = getAudioLogContext(voiceClient, state);

      logger.info("first_non_silent_audio_out_observed", {
        ...context,
        firstNonSilentAudioObservedAt: observedAt,
        audioBytes: byteLength,
        audioOutBytesTotal: state.audioOutBytesTotal,
        audioOutChunks: state.audioOutChunks,
        deltaFromAnswerMs: deltaMs(context.callAnsweredAt, observedAt),
        deltaFromStartStreamResponseMs: deltaMs(state.startStreamResponseAt, observedAt),
        validAudioOut: true,
        validityReason: "audio_out_payload_contains_non_zero_byte"
      });
    }

    voiceClient.writeAudio(payload.data);
  };

  state.onAppAudio = onAppAudio;
  voiceClient.on(StreamContent.STREAM_PAYLOAD, onAppAudio);
}

function unbindInputAudioRoute(
  voiceClient: VoiceClient,
  state: ActiveStreamState
) {
  if (state.onCallerAudio) {
    voiceClient.getTranscriptionsStream().removeListener("data", state.onCallerAudio);
  }

  if (state.onAppAudio) {
    voiceClient.off(StreamContent.STREAM_PAYLOAD, state.onAppAudio);
  }
}

function createStreamHandler(voiceClient: VoiceClient) {
  return withErrorHandling(async (request: StartStreamRequest) => {
    const { mediaSessionRef, direction, format } = request;

    streamRequestSchema.parse(request);

    const effectiveDirection = direction || StreamDirection.BOTH;
    const effectiveFormat = format || StreamAudioFormat.WAV;
    const streamRef = randomUUID();
    const state = createStreamState(
      mediaSessionRef,
      streamRef,
      effectiveDirection,
      effectiveFormat
    );
    const key = getStreamStateKey(mediaSessionRef, streamRef);

    if (canStreamFromCaller(effectiveDirection)) {
      bindInputAudioRoute(voiceClient, state);
    }

    if (canStreamToCaller(effectiveDirection)) {
      bindOutputAudioRoute(voiceClient, state);
    }

    activeStreams.set(key, state);
    const startStreamResponseAt = new Date().toISOString();
    state.startStreamResponseAt = startStreamResponseAt;
    state.callAnsweredAt = answeredMediaSessions.get(mediaSessionRef);
    markAppHandoffStreamStarted(mediaSessionRef, streamRef, startStreamResponseAt);

    voiceClient.sendResponse({
      startStreamResponse: {
        mediaSessionRef,
        streamRef
      }
    });

    logger.verbose("stream started", {
      ...getAudioLogContext(voiceClient, state),
      direction: effectiveDirection,
      format: effectiveFormat,
      startStreamResponseAt
    });
  });
}

function closeStreamForMediaSession(
  voiceClient: VoiceClient,
  state: ActiveStreamState,
  closeReason = "media_session_closed"
) {
  logStreamAudioSummary(voiceClient, state, closeReason);
  unbindInputAudioRoute(voiceClient, state);
  activeStreams.delete(getStreamStateKey(state.mediaSessionRef, state.streamRef));
}

function closeStreamsForMediaSession(voiceClient: VoiceClient, mediaSessionRef: string) {
  const toClose = Array.from(activeStreams.values()).filter(
    (state) => state.mediaSessionRef === mediaSessionRef
  );

  toClose.forEach((state) =>
    closeStreamForMediaSession(voiceClient, state, "media_session_closed")
  );
  answeredMediaSessions.delete(mediaSessionRef);
}

function closeAllStreams(voiceClient: VoiceClient) {
  Array.from(activeStreams.values()).forEach((state) =>
    closeStreamForMediaSession(voiceClient, state, "voice_client_closed")
  );
}

export {
  markMediaSessionAnswered,
  createStreamHandler,
  getStreamStateKey,
  activeStreams,
  closeStreamForMediaSession,
  closeStreamsForMediaSession,
  closeAllStreams
};
