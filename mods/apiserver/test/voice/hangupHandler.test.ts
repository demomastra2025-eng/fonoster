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
import { createSandbox } from "sinon";
import sinonChai from "sinon-chai";
import { getAriStub, getCreateVoiceClient } from "./helper";
import { createHangupHandler } from "../../src/voice/handlers/createHangupHandler";

chai.use(chaiAsPromised);
chai.use(sinonChai);
const sandbox = createSandbox();

const channelId = "channel-id";

describe("@voice/handler/Hangup", function () {
  afterEach(function () {
    return sandbox.restore();
  });

  it("should handle a Hangup command", async function () {
    // Arrange
    const clock = sandbox.useFakeTimers();
    const ari = getAriStub(sandbox);
    const createVoiceClient = getCreateVoiceClient(sandbox);
    const voiceClient = createVoiceClient();
    const hangupRequest = {
      mediaSessionRef: channelId
    };

    // Act
    await createHangupHandler(ari, voiceClient)(hangupRequest);
    await clock.tickAsync(2000);

    // Assert
    expect(voiceClient.close).to.have.been.calledOnce;
    expect(voiceClient.sendResponse).to.have.been.calledOnce;
    expect(ari.channels.hangup).to.have.been.calledOnce;
    expect(ari.channels.hangup).to.have.been.calledWith({ channelId });
  });

  it("should not create an unhandled rejection when hangup races with channel close", async function () {
    // Arrange
    const clock = sandbox.useFakeTimers();
    const ari = getAriStub(sandbox);
    const createVoiceClient = getCreateVoiceClient(sandbox);
    const voiceClient = createVoiceClient();
    const unhandledRejection = sandbox.stub();
    const hangupRequest = {
      mediaSessionRef: channelId
    };

    ari.channels.hangup = sandbox
      .stub()
      .rejects(new Error('{\n  "message": "Channel not found"\n}'));
    process.once("unhandledRejection", unhandledRejection);

    // Act
    await createHangupHandler(ari, voiceClient)(hangupRequest);
    await clock.tickAsync(2000);
    await Promise.resolve();
    process.removeListener("unhandledRejection", unhandledRejection);

    // Assert
    expect(ari.channels.hangup).to.have.been.calledOnce;
    expect(voiceClient.sendResponse).to.have.been.calledOnce;
    expect(voiceClient.close).to.have.been.calledOnce;
    expect(unhandledRejection).not.to.have.been.called;
  });
});
