/*
 * Copyright (C) 2025 by Fonoster Inc (https://fonoster.com)
 * http://github.com/fonoster/fonoster
 *
 * This file is part of Fonoster
 *
 * Licensed under the MIT License (the "License");
 */
import * as chai from "chai";
import { expect } from "chai";
import chaiAsPromised from "chai-as-promised";
import { SinonStub, createSandbox } from "sinon";
import sinonChai from "sinon-chai";
import { getAriStub, getCreateVoiceClient } from "./helper";
import {
  createAnswerHandler,
  getControlledAnswerDelayMs,
  getMediaSessionStartMs
} from "../../src/voice/handlers/createAnswerHandler";

chai.use(chaiAsPromised);
chai.use(sinonChai);
const sandbox = createSandbox();

const channelId = "channel-id";

describe("@voice/handler/Answer", function () {
  afterEach(function () {
    delete process.env.APISERVER_AI_ANSWER_RINGBACK_DELAY_MS;
    delete process.env.APISERVER_AI_ANSWER_RINGBACK_TARGET_TOTAL_MS;
    delete process.env.APISERVER_AI_ANSWER_RINGBACK_APP_REFS;
    return sandbox.restore();
  });

  it("should handle an Answer command", async function () {
    // Arrange
    const ari = getAriStub(sandbox);
    const createVoiceClient = getCreateVoiceClient(sandbox);
    const voiceClient = createVoiceClient();
    const verbRequest = {
      mediaSessionRef: channelId
    };

    // Act
    await createAnswerHandler(ari, voiceClient)(verbRequest);

    // Assert
    expect(ari.channels.answer).to.have.been.calledOnce;
    expect(voiceClient.sendResponse).to.have.been.calledOnce;
    expect(voiceClient.sendResponse).to.have.been.calledWith({
      answerResponse: {
        mediaSessionRef: verbRequest.mediaSessionRef
      }
    });
  });

  it("should hold a controlled ringback window before answering", async function () {
    // Arrange
    const ari = getAriStub(sandbox);
    const createVoiceClient = getCreateVoiceClient(sandbox);
    const voiceClient = createVoiceClient();
    voiceClient.config.appRef = "ai-app-ref";
    process.env.APISERVER_AI_ANSWER_RINGBACK_DELAY_MS = "25";
    process.env.APISERVER_AI_ANSWER_RINGBACK_APP_REFS = "ai-app-ref";

    const verbRequest = {
      mediaSessionRef: channelId
    };

    // Act
    await createAnswerHandler(ari, voiceClient)(verbRequest);

    // Assert
    expect(ari.channels.ring).to.have.been.calledOnceWith({ channelId });
    expect(ari.channels.ringStop).to.have.been.calledOnceWith({ channelId });
    expect(ari.channels.answer).to.have.been.calledOnceWith({ channelId });
    expect(ari.channels.ring as SinonStub).to.have.been.calledBefore(
      ari.channels.answer as unknown as SinonStub
    );
    expect(ari.channels.ringStop as SinonStub).to.have.been.calledBefore(
      ari.channels.answer as unknown as SinonStub
    );
  });

  it("should calculate controlled answer delay from media session target total", function () {
    // Arrange
    const createVoiceClient = getCreateVoiceClient(sandbox);
    const voiceClient = createVoiceClient();
    voiceClient.config.appRef = "ai-app-ref";
    process.env.APISERVER_AI_ANSWER_RINGBACK_DELAY_MS = "4500";
    process.env.APISERVER_AI_ANSWER_RINGBACK_TARGET_TOTAL_MS = "4500";
    process.env.APISERVER_AI_ANSWER_RINGBACK_APP_REFS = "ai-app-ref";

    // Act
    const mediaSessionRef = "1000.250";
    const delayMs = getControlledAnswerDelayMs(voiceClient, mediaSessionRef, 1003000);

    // Assert
    expect(getMediaSessionStartMs(mediaSessionRef)).to.equal(1000250);
    expect(delayMs).to.equal(1750);
  });

  it("should fall back to fixed controlled answer delay when media session target cannot be calculated", function () {
    // Arrange
    const createVoiceClient = getCreateVoiceClient(sandbox);
    const voiceClient = createVoiceClient();
    voiceClient.config.appRef = "ai-app-ref";
    process.env.APISERVER_AI_ANSWER_RINGBACK_DELAY_MS = "25";
    process.env.APISERVER_AI_ANSWER_RINGBACK_TARGET_TOTAL_MS = "4500";
    process.env.APISERVER_AI_ANSWER_RINGBACK_APP_REFS = "ai-app-ref";

    // Act
    const delayMs = getControlledAnswerDelayMs(voiceClient, channelId, 1003000);

    // Assert
    expect(delayMs).to.equal(25);
  });
});
