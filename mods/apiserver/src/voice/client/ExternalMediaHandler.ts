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
import { VoiceClientConfig } from "@fonoster/common";
import { getLogger } from "@fonoster/logger";
import { Bridge, Channel, Client } from "ari-client";
import { AriEvent } from "../types";
import { createExternalMediaConfig } from "../utils/createExternalMediaConfig";

const logger = getLogger({ service: "apiserver", filePath: __filename });

class ExternalMediaHandler {
  private ari: Client;
  private bridge: Bridge;
  private externalMediaChannel: Channel;
  private config: VoiceClientConfig;
  private closed = false;

  constructor(params: { ari: Client; config: VoiceClientConfig }) {
    this.ari = params.ari;
    this.config = params.config;
  }

  async setupExternalMedia(port: number): Promise<void> {
    const bridge = this.ari.Bridge();
    const channel = this.ari.Channel();
    this.externalMediaChannel = channel;

    await bridge.create({ type: "mixing" });

    logger.verbose("creating external media config", {
      port,
      mediaSessionRef: this.config.mediaSessionRef,
      bridgeId: bridge.id
    });

    channel.once(AriEvent.STASIS_START, async (_, channel) => {
      try {
        await bridge.addChannel({
          channel: [this.config.mediaSessionRef, channel.id]
        });
        logger.verbose("added channel to bridge", {
          mediaSessionRef: this.config.mediaSessionRef,
          channelId: channel.id
        });
      } catch (e) {
        logger.error("failed to add external media channel to bridge", {
          mediaSessionRef: this.config.mediaSessionRef,
          channelId: channel.id,
          bridgeId: bridge.id,
          message: e instanceof Error ? e.message : String(e)
        });

        try {
          await channel.hangup();
        } catch {
          // We can only try
        }
      }
    });

    channel.once("ChannelLeftBridge", async () => {
      logger.verbose("channel left bridge", {
        mediaSessionRef: this.config.mediaSessionRef,
        bridgeId: bridge.id
      });

      try {
        await bridge.destroy();
      } catch (e) {
        // We can only try
      }
    });

    await channel.externalMedia(createExternalMediaConfig(port));

    this.bridge = bridge;
  }

  getBridge(): Bridge {
    return this.bridge;
  }

  close(reason = "media_session_closed"): void {
    if (this.closed) {
      return;
    }

    this.closed = true;

    logger.verbose("closing external media resources", {
      mediaSessionRef: this.config.mediaSessionRef,
      bridgeId: this.bridge?.id,
      externalMediaChannelId: this.externalMediaChannel?.id,
      reason
    });

    void (async () => {
      try {
        await this.ari.channels.hangup({ channelId: this.config.mediaSessionRef });
      } catch (e) {
        logger.verbose("primary media channel already closed or hangup skipped", {
          mediaSessionRef: this.config.mediaSessionRef,
          reason,
          message: e instanceof Error ? e.message : String(e)
        });
      }

      try {
        await this.externalMediaChannel?.hangup();
      } catch (e) {
        logger.verbose("external media channel already closed or hangup skipped", {
          mediaSessionRef: this.config.mediaSessionRef,
          externalMediaChannelId: this.externalMediaChannel?.id,
          reason,
          message: e instanceof Error ? e.message : String(e)
        });
      }

      try {
        await this.bridge?.destroy();
      } catch (e) {
        logger.verbose("external media bridge already destroyed or destroy skipped", {
          mediaSessionRef: this.config.mediaSessionRef,
          bridgeId: this.bridge?.id,
          reason,
          message: e instanceof Error ? e.message : String(e)
        });
      }
    })();
  }
}

export { ExternalMediaHandler };
