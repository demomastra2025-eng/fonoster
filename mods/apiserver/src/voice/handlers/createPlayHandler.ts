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
import { PlayRequest } from "@fonoster/common";
import { getLogger } from "@fonoster/logger";
import { Client } from "ari-client";
import { nanoid } from "nanoid";
import { VoiceClient } from "../types";
import { awaitForPlaybackFinished } from "./utils/awaitForPlaybackFinished";
import { withErrorHandling } from "./utils/withErrorHandling";

const logger = getLogger({ service: "apiserver", filePath: __filename });

function createPlayHandler(ari: Client, voiceClient: VoiceClient) {
  return withErrorHandling(async (request: PlayRequest) => {
    const { mediaSessionRef } = request;

    const playbackRef = request.playbackRef || nanoid(10);

    await ari.channels.play({
      channelId: mediaSessionRef,
      media: `sound:${request.url}`,
      playbackId: playbackRef
    });

    const playbackFinished = await awaitForPlaybackFinished(ari, playbackRef);

    if (!playbackFinished) {
      logger.warn("playback finished event timed out", {
        mediaSessionRef,
        playbackRef,
        url: request.url
      });
    }

    voiceClient.sendResponse({
      playResponse: {
        mediaSessionRef,
        playbackRef
      }
    });
  });
}

export { createPlayHandler };
