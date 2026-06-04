/*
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
import * as chai from "chai";
import { expect } from "chai";
import chaiAsPromised from "chai-as-promised";
import { NatsConnection } from "nats";
import { createSandbox, match } from "sinon";
import sinonChai from "sinon-chai";
import { getAriStub } from "./helper";
import { AriEvent } from "../../src/voice/types";

chai.use(chaiAsPromised);
chai.use(sinonChai);
const sandbox = createSandbox();

describe("@voice/handler/VoiceDispatcher", function () {
  afterEach(function () {
    delete process.env.APISERVER_AI_ANSWER_RINGBACK_APP_REFS;
    delete process.env.APISERVER_AI_ANSWER_RINGBACK_DELAY_MS;
    delete process.env.APISERVER_AI_ANSWER_RINGBACK_TARGET_TOTAL_MS;

    return sandbox.restore();
  });

  it("should create a VoiceDispatcher", async function () {
    // Arrange
    const { VoiceDispatcher } = await import("../../src/voice/VoiceDispatcher");
    const ari = getAriStub(sandbox);
    const nc = {} as unknown as NatsConnection;
    const createVoiceClient = sandbox.stub();
    const voiceDispatcher = new VoiceDispatcher(ari, nc, createVoiceClient);

    // Act
    voiceDispatcher.start();

    // Assert
    expect(ari.on).to.have.been.called.calledThrice;
    expect(ari.on).to.have.been.calledWith(
      AriEvent.STASIS_START,
      match.func.and(
        match(function (fn) {
          return fn.name === "bound handleStasisStart";
        })
      )
    );
    expect(ari.on).to.have.been.calledWith(
      AriEvent.STASIS_END,
      match.func.and(
        match(function (fn) {
          return fn.name === "bound handleStasisEnd";
        })
      )
    );
  });

  it("should propagate terminal hangup to the voice application on caller-side StasisEnd", async function () {
    // Arrange
    const { VoiceDispatcher } = await import("../../src/voice/VoiceDispatcher");
    const ari = getAriStub(sandbox);
    const nc = {} as unknown as NatsConnection;
    const voiceClient = {
      config: {
        mediaSessionRef: "channelId",
        callRef: "callRef"
      },
      closeWithTerminal: sandbox.stub(),
      close: sandbox.stub(),
      sendResponse: sandbox.stub(),
      startSpeechGather: sandbox.stub(),
      startDtmfGather: sandbox.stub()
    };
    const voiceDispatcher = new VoiceDispatcher(
      ari,
      nc,
      sandbox.stub().resolves(voiceClient)
    );
    const channel = { id: "channelId", cause: "normal_clearing" };
    (voiceDispatcher as never as { voiceClients: Map<string, typeof voiceClient> })
      .voiceClients
      .set("channelId", voiceClient);

    // Act
    voiceDispatcher.handleStasisEnd(undefined, channel as never);

    // Assert
    expect(voiceClient.closeWithTerminal).to.have.been.calledOnceWith(
      "ari_stasis_end",
      "ari_channel_end",
      "normal_clearing"
    );
    expect(voiceClient.close).to.not.have.been.called;
  });

  it("should start early ringback on inbound AI call before app Answer", async function () {
    // Arrange
    process.env.APISERVER_AI_ANSWER_RINGBACK_APP_REFS = "ai-app-ref";
    process.env.APISERVER_AI_ANSWER_RINGBACK_TARGET_TOTAL_MS = "1500";
    process.env.APISERVER_AI_ANSWER_RINGBACK_DELAY_MS = "1500";

    const { VoiceDispatcher } = await import("../../src/voice/VoiceDispatcher");
    const ari = getAriStub(sandbox);
    const nc = {} as unknown as NatsConnection;
    const voiceClient = {
      config: {
        mediaSessionRef: "1779129031.36",
        callRef: "callRef",
        appRef: "ai-app-ref"
      },
      on: sandbox.stub(),
      connect: sandbox.stub().resolves(undefined),
      closeWithTerminal: sandbox.stub(),
      close: sandbox.stub(),
      sendResponse: sandbox.stub(),
      startSpeechGather: sandbox.stub(),
      startDtmfGather: sandbox.stub(),
      stopStreamGather: sandbox.stub()
    };
    const createVoiceClient = sandbox.stub().resolves(voiceClient);
    const getChannelVar = sandbox.stub().callsFake(({ variable }) => {
      const values: Record<string, string> = {
        APP_REF: "ai-app-ref",
        FROM_EXTERNAL_MEDIA: "false",
        CALL_REF: "callRef",
        METADATA: "{}"
      };
      return Promise.resolve({ value: values[variable] });
    });
    const channel = {
      id: "1779129031.36",
      getChannelVar,
      hangup: sandbox.stub().resolves(undefined)
    };
    const voiceDispatcher = new VoiceDispatcher(ari, nc, createVoiceClient);

    // Act
    await voiceDispatcher.handleStasisStart(
      { channel: { id: "1779129031.36", caller: {} } } as never,
      channel as never
    );

    // Assert
    expect(ari.channels.ring).to.have.been.calledOnceWith({
      channelId: "1779129031.36"
    });
    expect(voiceClient.connect).to.have.been.calledOnce;
  });

  it("should ignore late app handoff runtime re-entry after terminal handoff", async function () {
    // Arrange
    const { VoiceDispatcher } = await import("../../src/voice/VoiceDispatcher");
    const {
      completeAppHandoff,
      registerAppHandoff
    } = await import("../../src/voice/handlers/dial/appHandoffRegistry");
    const ari = getAriStub(sandbox);
    const nc = {} as unknown as NatsConnection;
    const createVoiceClient = sandbox.stub();
    const parentVoiceClient = {
      config: {
        mediaSessionRef: "parentMediaSessionRef",
        callRef: "bridgeCallRef"
      },
      closeWithTerminal: sandbox.stub(),
      close: sandbox.stub(),
      sendResponse: sandbox.stub(),
      startSpeechGather: sandbox.stub(),
      startDtmfGather: sandbox.stub()
    };
    registerAppHandoff({
      mediaSessionRef: "parentMediaSessionRef",
      callRef: "bridgeCallRef",
      appRef: "appRef",
      parentVoiceClient: parentVoiceClient as never
    });
    completeAppHandoff("parentMediaSessionRef");

    const getChannelVar = sandbox.stub().callsFake(({ variable }) => {
      const values: Record<string, string> = {
        APP_REF: "appRef",
        FROM_EXTERNAL_MEDIA: "false",
        CALL_REF: "lateRuntimeCallRef",
        METADATA: JSON.stringify({ bridge_call_ref: "bridgeCallRef" })
      };
      return Promise.resolve({ value: values[variable] });
    });
    const channel = {
      id: "lateMediaSessionRef",
      getChannelVar,
      hangup: sandbox.stub().resolves(undefined)
    };
    const voiceDispatcher = new VoiceDispatcher(ari, nc, createVoiceClient);

    // Act
    await voiceDispatcher.handleStasisStart(
      { channel: { id: "lateMediaSessionRef", caller: {} } } as never,
      channel as never
    );

    // Assert
    expect(createVoiceClient).to.not.have.been.called;
    expect(channel.hangup).to.have.been.calledOnce;
  });
});
