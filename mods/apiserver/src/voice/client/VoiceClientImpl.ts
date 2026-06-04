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
import { SayOptions, VoiceClientConfig, VoiceIn } from "@fonoster/common";
import { getLogger } from "@fonoster/logger";
import { Bridge, Client } from "ari-client";
import { pickPort } from "pick-port";
import { SpeechResult } from "../stt/types";
import { SpeechToText, TextToSpeech, VoiceClient } from "../types";
import { AudioSocketHandler } from "./AudioSocketHandler";
import { AuthorizationHandler } from "./AuthorizationHandler";
import { ExternalMediaHandler } from "./ExternalMediaHandler";
import { GrpcClientHandler } from "./GrpcClientHandler";
import { SpeechHandler } from "./SpeechHandler";
import { closeStreamsForMediaSession } from "../handlers";

const logger = getLogger({ service: "apiserver", filePath: __filename });

function getTerminalCloseFromLocalStream(reason: string): {
  reason: string;
  source: string;
} {
  switch (reason) {
    case "audio_stream_closed":
      return { reason: "media_socket_closed", source: "media_socket_close" };
    case "audio_stream_closed_by_peer":
      return {
        reason: "media_socket_closed_by_peer",
        source: "media_socket_peer_close"
      };
    case "audio_stream_error":
      return { reason: "media_socket_error", source: "media_socket_error" };
    default:
      return { reason: reason || "local_stream_closed", source: "local_stream" };
  }
}

class VoiceClientImpl implements VoiceClient {
  config: VoiceClientConfig;
  verbsStream: Stream;
  transcriptionsStream: Stream;
  ari: Client;
  bridge: Bridge;
  streamPayloadHandlers: Map<
    string,
    Map<(data: any) => void | Promise<void>, (data: VoiceIn) => void>
  >;

  // Component handlers
  private authHandler: AuthorizationHandler;
  private audioSocketHandler: AudioSocketHandler;
  private externalMediaHandler: ExternalMediaHandler;
  private grpcHandler: GrpcClientHandler;
  private speechHandler: SpeechHandler;
  private closed = false;
  private terminalSent = false;

  // Store the speech services for initialization
  private _tts: TextToSpeech;
  private _stt: SpeechToText;

  constructor(params: {
    ari: Client;
    config: VoiceClientConfig;
    tts: TextToSpeech;
    stt: SpeechToText;
  }) {
    const { config, tts, stt, ari } = params;

    this.config = config;
    this.ari = ari;
    this._tts = tts;
    this._stt = stt;
    this.verbsStream = new Stream();
    this.transcriptionsStream = new Stream();
    this.streamPayloadHandlers = new Map();

    // Initialize component handlers
    this.authHandler = new AuthorizationHandler({
      config: this.config,
      ari: this.ari
    });

    this.audioSocketHandler = new AudioSocketHandler({
      transcriptionsStream: this.transcriptionsStream,
      config: this.config,
      onStreamClosed: (reason) => this.handleLocalStreamClosed(reason, true)
    });

    this.externalMediaHandler = new ExternalMediaHandler({
      ari: this.ari,
      config: this.config
    });

    this.grpcHandler = new GrpcClientHandler({
      config: this.config,
      verbsStream: this.verbsStream,
      onStreamClosed: (reason) => this.handleLocalStreamClosed(reason, false)
    });
  }

  private handleLocalStreamClosed(reason: string, notifyApplication: boolean) {
    logger.verbose("voice client local stream close observed", {
      mediaSessionRef: this.config.mediaSessionRef,
      callRef: this.config.callRef,
      reason,
      notifyApplication
    });

    if (notifyApplication) {
      const terminalClose = getTerminalCloseFromLocalStream(reason);
      this.closeWithTerminal(terminalClose.reason, terminalClose.source);
      return;
    }

    this.close(reason || "voice_application_stream_closed");
  }

  async connect() {
    // Check authorization
    const isAuthorized = await this.authHandler.checkAuthorization();
    if (!isAuthorized) {
      return;
    }

    // Set up GRPC client
    await this.grpcHandler.setupGrpcClient();

    // Set up audio socket and external media
    const externalMediaPort = await pickPort({ type: "tcp" });
    logger.verbose("picked external media port", { port: externalMediaPort });

    // Wait for both audio socket and external media setup to complete
    await Promise.all([
      this.audioSocketHandler.setupAudioSocket(externalMediaPort),
      this.externalMediaHandler.setupExternalMedia(externalMediaPort)
    ]);

    // Get the bridge from the external media handler
    this.bridge = this.externalMediaHandler.getBridge();

    // Initialize speech handler now that we have the audio stream
    this.speechHandler = new SpeechHandler({
      tts: this._tts,
      stt: this._stt,
      ari: this.ari,
      transcriptionsStream: this.transcriptionsStream,
      audioStream: this.audioSocketHandler.getAudioStream(),
      mediaSessionRef: this.config.mediaSessionRef
    });

    logger.verbose("voice client setup completed");
  }

  // Public API methods required by VoiceClient interface

  sendResponse(response: VoiceIn): void {
    this.grpcHandler.sendResponse(response);
  }

  on(type: string, callback: (data: any) => void | Promise<void>): void {
    const content = type.toString();
    const wrapper = (data: VoiceIn) => {
      try {
        const result = callback(data[type]);
        if (result && typeof result.catch === "function") {
          result.catch((error) => {
            logger.error("voice verb handler failed", {
              type,
              message: error instanceof Error ? error.message : String(error)
            });
          });
        }
      } catch (error) {
        logger.error("voice verb handler failed", {
          type,
          message: error instanceof Error ? error.message : String(error)
        });
      }
    };

    this.verbsStream.on(content, wrapper);
    const bucket = this.streamPayloadHandlers.get(content) || new Map();
    bucket.set(callback, wrapper);
    this.streamPayloadHandlers.set(content, bucket);
  }

  off(type: string, callback: (data: any) => void | Promise<void>): void {
    const content = type.toString();
    const bucket = this.streamPayloadHandlers.get(content);
    const wrapper = bucket?.get(callback);
    if (!wrapper) {
      return;
    }

    this.verbsStream.removeListener(content, wrapper);
    bucket.delete(callback);
    if (!bucket.size) {
      this.streamPayloadHandlers.delete(content);
    }
  }

  async synthesize(text: string, options: SayOptions): Promise<string> {
    return this.speechHandler.synthesize(text, options);
  }

  writeAudio(data: Uint8Array | Buffer): void {
    this.speechHandler.writeAudio(data);
  }

  async stopSynthesis(): Promise<void> {
    return this.speechHandler.stopSynthesis();
  }

  async transcribe(): Promise<SpeechResult> {
    return this.speechHandler.transcribe();
  }

  startSpeechGather(
    callback: (stream: { speech: string; responseTime: number }) => void
  ): void {
    this.speechHandler.startSpeechGather(callback);
  }

  async startDtmfGather(
    mediaSessionRef: string,
    callback: (event: { digit: string }) => void
  ): Promise<void> {
    return this.speechHandler.startDtmfGather(callback);
  }

  async waitForDtmf(params: {
    mediaSessionRef: string;
    finishOnKey: string;
    maxDigits: number;
    timeout: number;
    onDigitReceived: () => void;
  }): Promise<{ digits: string }> {
    const { finishOnKey, maxDigits, timeout, onDigitReceived } = params;
    return this.speechHandler.waitForDtmf({
      finishOnKey,
      maxDigits,
      timeout,
      onDigitReceived
    });
  }

  stopStreamGather(): void {
    this.speechHandler.stopStreamGather();
  }

  getTranscriptionsStream(): Stream {
    return this.transcriptionsStream;
  }

  close(reason = "voice_client_closed"): void {
    if (this.closed) {
      return;
    }

    this.closed = true;
    closeStreamsForMediaSession(this, this.config.mediaSessionRef);
    this.grpcHandler.close();
    this.audioSocketHandler.close();
    this.externalMediaHandler.close(reason);
  }

  closeWithTerminal(
    reason = "caller_hangup",
    terminalSource = "unknown",
    hangupCause?: string
  ): void {
    if (!this.terminalSent) {
      this.terminalSent = true;
      this.grpcHandler.sendTerminalHangup(reason, terminalSource, hangupCause);
    }
    this.close(reason);
  }

  get tts(): TextToSpeech {
    return this._tts;
  }

  get stt(): SpeechToText {
    return this._stt;
  }
}

export { VoiceClientImpl };
