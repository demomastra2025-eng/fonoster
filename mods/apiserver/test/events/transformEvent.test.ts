import { expect } from "chai";

describe("@events/transformEvent", function () {
  it("keeps the same call ref when a terminal event loses X-Call-Ref", async function () {
    const { transformEvent } = await import("../../src/events/transformEvent");

    const started = transformEvent({
      callId: "asterisk-call-id-1",
      startTime: "2026-06-06T15:24:48.087Z",
      to: "sip:+77066318623@example.test",
      extraHeaders: {
        "X-Access-Key-Id": "access-key-id",
        "X-Call-Ref": "call-ref-1",
        "X-Dod-Number": "9098",
        "X-Is-Api-Originated-Type": "true",
        "X-Call-Direction": "peer-to-pstn"
      }
    });

    const ended = transformEvent({
      callId: "asterisk-call-id-1",
      endTime: "2026-06-06T15:24:54.107Z",
      hangupCause: "USER_BUSY",
      extraHeaders: {
        "X-Asterisk-HangupCause": "User alerting, no answer",
        "X-Asterisk-HangupCauseCode": "19"
      }
    });

    expect(started.ref).to.equal("call-ref-1");
    expect(started.to).to.equal("+77066318623");
    expect(ended.ref).to.equal("call-ref-1");
    expect(ended.status).to.equal("USER_BUSY");
    expect(ended).not.to.have.property("callId");
  });

  it("generates one stable ref for SIP-originated events without X-Call-Ref", async function () {
    const { transformEvent } = await import("../../src/events/transformEvent");

    const started = transformEvent({
      callId: "asterisk-call-id-2",
      startTime: "2026-06-06T15:24:48.087Z",
      extraHeaders: {
        "X-Access-Key-Id": "access-key-id"
      }
    });

    const ended = transformEvent({
      callId: "asterisk-call-id-2",
      endTime: "2026-06-06T15:24:54.107Z",
      hangupCause: "NORMAL_CLEARING",
      extraHeaders: {}
    });

    expect(started.ref).to.be.a("string").and.not.empty;
    expect(ended.ref).to.equal(started.ref);
  });
});
