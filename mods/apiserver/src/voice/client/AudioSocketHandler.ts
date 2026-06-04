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
import { Stream } from "stream";
import { VoiceClientConfig } from "@fonoster/common";
import { getLogger } from "@fonoster/logger";
import { AudioSocket, AudioStream } from "@fonoster/streams";
import { transcribeOnConnection } from "../transcribeOnConnection";
import { completeAppHandoff } from "../handlers/dial/appHandoffRegistry";

const logger = getLogger({ service: "apiserver", filePath: __filename });

type StreamError = Error & { code?: string };

class AudioSocketHandler {
  private audioSocket: AudioSocket;
  private audioStream: AudioStream;
  private transcriptionsStream: Stream;
  private config: VoiceClientConfig;
  private audioStreamClosed = false;
  private onStreamClosed?: (reason: string) => void;

  constructor(params: {
    transcriptionsStream: Stream;
    config: VoiceClientConfig;
    onStreamClosed?: (reason: string) => void;
  }) {
    this.transcriptionsStream = params.transcriptionsStream;
    this.config = params.config;
    this.onStreamClosed = params.onStreamClosed;
  }

  async setupAudioSocket(port: number): Promise<void> {
    return new Promise((resolve) => {
      logger.verbose("creating audio socket", { port });
      this.audioSocket = new AudioSocket();

      this.audioSocket.onConnection(async (req, res) => {
        this.audioStreamClosed = false;

        logger.verbose("audio socket connection received", {
          ref: req.ref,
          mediaSessionRef: this.config.mediaSessionRef
        });

        transcribeOnConnection(this.transcriptionsStream)(req, res);

        res.onClose(() => {
          this.audioStreamClosed = true;
          completeAppHandoff(this.config.mediaSessionRef);
          logger.verbose("session audio stream closed", {
            mediaSessionRef: this.config.mediaSessionRef
          });
          this.onStreamClosed?.("audio_stream_closed");
        });

        res.onError((err) => {
          const streamError = err as StreamError;
          const appHandoffCompleted = completeAppHandoff(
            this.config.mediaSessionRef
          );

          if (this.audioStreamClosed || streamError?.code === "ECONNRESET") {
            logger.verbose("session audio stream closed by peer", {
              code: streamError?.code,
              message: streamError?.message,
              mediaSessionRef: this.config.mediaSessionRef,
              appHandoffCompleted
            });
            this.onStreamClosed?.("audio_stream_closed_by_peer");
            return;
          }

          logger.error("session audio stream error", {
            error: err,
            mediaSessionRef: this.config.mediaSessionRef,
            appHandoffCompleted
          });
          this.onStreamClosed?.("audio_stream_error");
        });

        this.audioStream = res;

        resolve();
      });

      this.audioSocket.listen(port, () => {
        logger.verbose("audio socket listening", {
          port,
          appRef: this.config.appRef
        });
      });
    });
  }

  getAudioStream(): AudioStream {
    return this.audioStream;
  }

  close(): void {
    try {
      this.audioSocket.close();
    } catch (e) {
      // Ignore errors on close
    }
  }
}

export { AudioSocketHandler };
