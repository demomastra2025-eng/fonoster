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

const logger = getLogger({ service: "apiserver", filePath: __filename });

type ActiveStreamState = {
  streamRef: string;
  mediaSessionRef: string;
  direction: StreamDirection;
  format: StreamAudioFormat;
  onCallerAudio?: (data: Uint8Array) => void;
  onAppAudio?: (payload: StreamPayload) => void;
};

const activeStreams = new Map<string, ActiveStreamState>();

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
    format
  };
}

function canStreamFromCaller(direction: StreamDirection) {
  return direction === StreamDirection.IN || direction === StreamDirection.BOTH;
}

function canStreamToCaller(direction: StreamDirection) {
  return direction === StreamDirection.OUT || direction === StreamDirection.BOTH;
}

function bindInputAudioRoute(
  voiceClient: VoiceClient,
  state: ActiveStreamState
) {
  const onCallerAudio = (data: Uint8Array) => {
    if (!data || !data.length) {
      return;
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

    voiceClient.sendResponse({
      startStreamResponse: {
        mediaSessionRef,
        streamRef
      }
    });

    logger.verbose("stream started", {
      mediaSessionRef,
      streamRef,
      direction: effectiveDirection,
      format: effectiveFormat
    });
  });
}

function closeStreamForMediaSession(voiceClient: VoiceClient, state: ActiveStreamState) {
  unbindInputAudioRoute(voiceClient, state);
  activeStreams.delete(getStreamStateKey(state.mediaSessionRef, state.streamRef));
}

function closeStreamsForMediaSession(voiceClient: VoiceClient, mediaSessionRef: string) {
  const toClose = Array.from(activeStreams.values()).filter(
    (state) => state.mediaSessionRef === mediaSessionRef
  );

  toClose.forEach((state) => closeStreamForMediaSession(voiceClient, state));
}

function closeAllStreams(voiceClient: VoiceClient) {
  Array.from(activeStreams.values()).forEach((state) =>
    closeStreamForMediaSession(voiceClient, state)
  );
}

export {
  createStreamHandler,
  getStreamStateKey,
  activeStreams,
  closeStreamForMediaSession,
  closeStreamsForMediaSession,
  closeAllStreams
};
