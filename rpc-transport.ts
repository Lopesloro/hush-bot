type RpcFetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function rpcTransport(isPublic: boolean, request: RpcFetch = fetch,
  wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))) {
  const nextRead = new Map<string, number>();
  let cooldown = 0;
  return async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const method: string = typeof init?.body === "string" ? JSON.parse(init.body).method ?? "" : "";
    const read = method.startsWith("get") || method === "simulateTransaction";
    const gap = !isPublic ? 0 : method === "getTokenAccountsByOwner" ? 1100
      : method === "simulateTransaction" ? 600
      : ["getMultipleAccounts", "getLatestBlockhash", "getFeeForMessage", "getGenesisHash", "getBalance"].includes(method) ? 350 : 0;
    for (let attempt = 0; ; attempt++) {
      if (read) {
        const now = Date.now();
        const start = Math.max(now, cooldown, nextRead.get(method) ?? 0);
        if (gap) nextRead.set(method, start + gap);
        if (start > now) await wait(start - now);
      }
      const deadline = AbortSignal.timeout(20_000);
      const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
      const retry = read && attempt < 2 && !init?.signal?.aborted;
      const delay = 1000 * 2 ** attempt;
      let response: Response;
      try {
        response = await request(url, { ...init, signal, redirect: "error" });
      } catch (error) {
        if (!retry || init?.signal?.aborted) throw error;
        await wait(delay);
        continue;
      }
      if (!retry || ![429, 502, 503, 504].includes(response.status)) return response;
      const header = response.headers.get("retry-after");
      const advised = header && !Number.isFinite(Number(header))
        ? Date.parse(header) - Date.now() : Number(header) * 1000;
      const ms = Math.max(delay, advised || 0);
      if (ms > 30_000) return response;
      if (response.status === 429) cooldown = Math.max(cooldown, Date.now() + ms);
      await response.body?.cancel();
      await wait(ms);
    }
  };
}
