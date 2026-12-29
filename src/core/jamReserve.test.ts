import { describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  hold: vi.fn(async (_o: { hold?: boolean }) => {}),
  session: undefined as { status: string; state?: object } | undefined,
  guestChanged: () => {}, playerMoved: () => {},
}));
vi.mock("../native", () => ({ isNative: true, Audio: { setReserve: m.hold } }));
vi.mock("./AudioOrchestrator", () => ({
  setRemote: () => {}, remoteChanged: () => {},
  ownPlayer: { subscribe: (heard: () => void) => { m.playerMoved = heard; return () => {}; }, getSnapshot: () => ({}), pause: async () => {} },
}));
vi.mock("./jamGuest", () => ({
  jamGuest: () => m.session, onJamGuestChange: (heard: () => void) => { m.guestChanged = heard; },
  leaveJam: () => { m.session = undefined; m.guestChanged(); },
}));
await import("./jamPlayer");
const become = (session: typeof m.session) => { m.session = session; m.guestChanged(); };

describe("kept music while this phone is a guest of a JAM", () => {
  it("stops while the guest listens to the other phone, and is back on the way out", () => {
    // The service may come from an earlier JAM with the screens closed: it hears it once, not on every second.
    m.playerMoved();
    m.playerMoved();
    expect(m.hold.mock.calls).toEqual([[{ hold: false }]]);
    become({ status: "connecting" });
    become({ status: "live", state: { playing: true } });
    m.playerMoved();
    expect(m.hold.mock.calls.slice(1)).toEqual([[{ hold: true }]]);
    become(undefined);
    expect(m.hold.mock.calls.slice(2)).toEqual([[{ hold: false }]]);
  });
  it("also when the JAM is closed by the one who opened it", () => {
    m.hold.mockClear();
    become({ status: "live", state: { playing: true } });
    become({ status: "ended" });
    expect(m.hold.mock.calls).toEqual([[{ hold: true }], [{ hold: false }]]);
  });
});
