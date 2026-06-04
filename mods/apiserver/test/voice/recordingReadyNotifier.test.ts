/*
 * Copyright (C) 2025 by Fonoster Inc (https://fonoster.com)
 * http://github.com/fonoster/fonoster
 *
 * This file is part of Fonoster
 *
 * Licensed under the MIT License (the "License");
 */
import { expect } from "chai";
import {
  isFonosterOwnedRecordingMode,
  isOnelinkAiRuntimeOwnedRecording,
  isRecordingDisabled
} from "../../src/voice/recordingReadyNotifier";

function getVoiceClientConfig(overrides: Record<string, unknown> = {}) {
  return {
    appRef: "operator-app-ref",
    callRef: "call-ref",
    mediaSessionRef: "media-session-ref",
    endpoint: "example.com:50062",
    metadata: {},
    ...overrides
  } as any;
}

describe("@voice/recordingReadyNotifier", function () {
  afterEach(function () {
    delete process.env.APISERVER_ONELINK_AI_RECORDING_APP_REFS;
  });

  it("should treat common disabled flags as disabled recording", function () {
    expect(isRecordingDisabled("off")).to.equal(true);
    expect(isRecordingDisabled("false")).to.equal(true);
    expect(isRecordingDisabled("disabled")).to.equal(true);
    expect(isRecordingDisabled("no")).to.equal(true);
    expect(isRecordingDisabled("on")).to.equal(false);
  });

  it("should skip recording_ready for OneLink AI runtime-owned mode", function () {
    const config = getVoiceClientConfig({
      appRef: "runtime-app-ref",
      metadata: { fonosterRecording: "on", onelinkMode: "ai_voice" }
    });

    expect(isOnelinkAiRuntimeOwnedRecording(config)).to.equal(true);
  });

  it("should read AI runtime-owned app refs from environment", function () {
    process.env.APISERVER_ONELINK_AI_RECORDING_APP_REFS =
      "f2498e07-2bb5-45a1-8c8c-6fecdb4c791a";
    const config = getVoiceClientConfig({
      appRef: "f2498e07-2bb5-45a1-8c8c-6fecdb4c791a",
      metadata: { fonosterRecording: "on" }
    });

    expect(isOnelinkAiRuntimeOwnedRecording(config)).to.equal(true);
  });

  it("should allow recording_ready only for Fonoster-owned operator/direct modes", function () {
    expect(
      isFonosterOwnedRecordingMode(
        getVoiceClientConfig({ metadata: { onelinkMode: "operator_direct_bridge" } })
      )
    ).to.equal(true);
    expect(
      isFonosterOwnedRecordingMode(
        getVoiceClientConfig({ metadata: { onelinkMode: "ai_voice" } })
      )
    ).to.equal(false);
  });
});
