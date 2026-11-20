import jwt from "jsonwebtoken";
import { ParticipantInfo, TrackInfo, TrackSource, TrackType } from "livekit-server-sdk";
import { LiveKitRooms, participantFromInfo } from "../src/livekit";

describe("LiveKitRooms.issueToken", () => {
  it("emite un JWT firmado con el secreto del SFU, identidad = userId y grants de microfono y pantalla", async () => {
    const raw = await new LiveKitRooms().issueToken({ room: "voice:abc", identity: "user-1", name: "Ana", avatarUrl: "http://x/a.png" });
    const claims = jwt.verify(raw, "devsecret-devsecret-devsecret-0123456789") as jwt.JwtPayload;

    expect(claims.iss).toBe("devkey");
    expect(claims.sub).toBe("user-1");
    expect(claims.name).toBe("Ana");
    expect(JSON.parse(claims.metadata)).toEqual({ avatarUrl: "http://x/a.png" });
    expect(claims.video).toMatchObject({ room: "voice:abc", roomJoin: true, canSubscribe: true, canPublish: true, canPublishData: false });
    expect(claims.video.canPublishSources).toEqual(["microphone", "camera", "screen_share", "screen_share_audio"]);
    // el token solo sirve para conectarse: expira rapido
    expect(claims.exp! - claims.nbf!).toBeLessThanOrEqual(300);
  });

  it("una cuenta de servicio lleva bot: true en la metadata firmada; los demas no", async () => {
    const decode = async (bot?: boolean) =>
      JSON.parse(
        (jwt.verify(
          await new LiveKitRooms().issueToken({ room: "voice:abc", identity: "bot-1", name: "MusicBot", avatarUrl: null, bot }),
          "devsecret-devsecret-devsecret-0123456789"
        ) as jwt.JwtPayload).metadata
      );

    expect(await decode(true)).toEqual({ avatarUrl: null, bot: true });
    expect(await decode(false)).toEqual({ avatarUrl: null });
    expect(await decode()).toEqual({ avatarUrl: null });
  });

  it("limita las fuentes publicables a las especificadas para una llamada privada", async () => {
    const raw = await new LiveKitRooms().issueToken({
      room: "dm:call-1",
      identity: "user-1",
      name: "Ana",
      avatarUrl: null,
      sources: [TrackSource.MICROPHONE, TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO],
    });
    const claims = jwt.verify(raw, "devsecret-devsecret-devsecret-0123456789") as jwt.JwtPayload;

    expect(claims.video.room).toBe("dm:call-1");
    expect(claims.video.canPublishSources).toEqual(["microphone", "camera", "screen_share", "screen_share_audio"]);
  });
});

describe("participantFromInfo", () => {
  const info = (over: Partial<ConstructorParameters<typeof ParticipantInfo>[0]>) =>
    new ParticipantInfo({ identity: "u-1", name: "Ana", metadata: JSON.stringify({ avatarUrl: "http://x/a.png" }), joinedAtMs: 1_700_000_000_000n, ...over });
  const mic = (muted: boolean) => new TrackInfo({ type: TrackType.AUDIO, source: TrackSource.MICROPHONE, muted });

  it("mapea identidad, nombre, avatar y fecha de ingreso", () => {
    const p = participantFromInfo(info({ tracks: [mic(false)] }));
    expect(p).toEqual({ userId: "u-1", name: "Ana", avatarUrl: "http://x/a.png", muted: false, streaming: false, joinedAt: new Date(1_700_000_000_000).toISOString() });
  });

  it("streaming=true solo si tiene publicada una pista de pantalla", () => {
    const screen = new TrackInfo({ type: TrackType.VIDEO, source: TrackSource.SCREEN_SHARE });
    const camera = new TrackInfo({ type: TrackType.VIDEO, source: TrackSource.CAMERA });
    expect(participantFromInfo(info({ tracks: [mic(false), screen] })).streaming).toBe(true);
    expect(participantFromInfo(info({ tracks: [mic(false), camera] })).streaming).toBe(false);
  });

  it("muted=true cuando el microfono publicado esta silenciado", () => {
    expect(participantFromInfo(info({ tracks: [mic(true)] })).muted).toBe(true);
  });

  it("muted=true cuando no hay pista de microfono (ej. permiso denegado)", () => {
    expect(participantFromInfo(info({ tracks: [] })).muted).toBe(true);
  });

  it("tolera metadata invalida y nombre vacio", () => {
    const p = participantFromInfo(info({ name: "", metadata: "no-json", tracks: [mic(false)] }));
    expect(p.avatarUrl).toBeNull();
    expect(p.name).toBe("Usuario");
  });

  it("usa joinedAt (segundos) si no viene joinedAtMs", () => {
    const p = participantFromInfo(info({ joinedAtMs: 0n, joinedAt: 1_700_000_000n, tracks: [mic(false)] }));
    expect(p.joinedAt).toBe(new Date(1_700_000_000_000).toISOString());
  });
});
