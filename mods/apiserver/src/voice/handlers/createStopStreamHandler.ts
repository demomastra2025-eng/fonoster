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
import { StopStreamRequest } from "@fonoster/common";
import { getLogger } from "@fonoster/logger";
import { z } from "zod";
import { VoiceClient } from "../types";
import {
  closeStreamForMediaSession,
  getStreamStateKey,
  activeStreams
} from "./createStreamHandler";
import { withErrorHandling } from "./utils/withErrorHandling";

const logger = getLogger({ service: "apiserver", filePath: __filename });

function createStopStreamHandler(voiceClient: VoiceClient) {
  return withErrorHandling(async (request: StopStreamRequest) => {
    z.object({ mediaSessionRef: z.string(), streamRef: z.string().uuid() }).parse(
      request
    );

    const { mediaSessionRef, streamRef } = request;
    const key = getStreamStateKey(mediaSessionRef, streamRef);
    const state = activeStreams.get(key);

    if (state) {
      closeStreamForMediaSession(voiceClient, state);
    } else {
      logger.warn("stop stream request for unknown session", {
        mediaSessionRef,
        streamRef
      });
    }

    voiceClient.sendResponse({
      stopStreamResponse: {
        mediaSessionRef
      }
    });
  });
}

export { createStopStreamHandler };
