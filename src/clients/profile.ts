export interface Profile {
  name: string;
  avatarUrl: string | null;
}

export interface ProfileClient {
  fetch(accessToken: string, traceId?: string): Promise<Profile | null>;
}

// Nombre y avatar salen de discordia-users, llamando a /users/me con el token
// del propio usuario (asi no hace falta un endpoint interno nuevo ni exponer
// datos de terceros). Es BEST-EFFORT: si users esta caido, el usuario igual
// entra a voz y aparece como "Usuario". No hay retry: no vale la pena demorar el join.
export class HttpProfileClient implements ProfileClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async fetch(accessToken: string, traceId?: string): Promise<Profile | null> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/users/me`, {
        headers: { Authorization: `Bearer ${accessToken}`, ...(traceId ? { "x-trace-id": traceId } : {}) },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { name?: unknown; avatar_url?: unknown };
      if (typeof body.name !== "string" || body.name.length === 0) return null;
      return { name: body.name, avatarUrl: typeof body.avatar_url === "string" ? body.avatar_url : null };
    } catch {
      return null;
    }
  }
}
