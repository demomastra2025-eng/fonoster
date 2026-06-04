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
import { withErrorHandling } from "./utils/withErrorHandling";

const logger = getLogger({ service: "apiserver", filePath: __filename });

type AriError = Error & { message?: string };

function isChannelNotFoundError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error || "");
  return message.includes("Channel not found");
}

function createHangupHandler(ari: Client, voiceClient: VoiceClient) {
  return withErrorHandling(async (request: VerbRequest) => {
    const { mediaSessionRef } = request;

    // Give some time for the last sound to play
    setTimeout(() => {
      void (async () => {
        try {
          await ari.channels.hangup({ channelId: mediaSessionRef });
        } catch (error) {
          const ariError = error as AriError;
          const logContext = {
            mediaSessionRef,
            error: ariError?.message || String(error)
          };

          if (isChannelNotFoundError(error)) {
            logger.verbose(
              "hangup skipped because channel is already closed",
              logContext
            );
          } else {
            logger.warn("hangup failed", logContext);
          }
        }

        voiceClient.sendResponse({
          hangupResponse: {
            mediaSessionRef
          }
        });

        voiceClient.close();
      })();
    }, 2000);
  });
}

export { createHangupHandler };
