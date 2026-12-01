import { setTimeout as wait } from "node:timers/promises";

const origin = "https://api.worldquantbrain.com";

export class BrainError extends Error {
  constructor(message, status, retryAfter = 0, data = null) {
    super(message);
    this.name = "BrainError";
    this.status = status;
    this.retryAfter = retryAfter;
    this.data = data;
  }
}

const beforeConnection = new Set(["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

export class BrainNetworkError extends Error {
  constructor(method, path, cause, receivedHeaders = false) {
    const source = cause?.cause ?? cause;
    const codes = Array.isArray(source?.errors) && source.errors.length
      ? source.errors.map(error => error.code) : [source?.code];
    const safeCodes = [...new Set(codes.filter(code => typeof code === "string" && /^[A-Z0-9_]+$/.test(code)))];
    const reason = safeCodes.length ? safeCodes.join("/") : cause?.name === "TimeoutError" ? "TIMEOUT" : "NETWORK";
    super("Mất kết nối BRAIN khi gọi " + method + " " + path + " (" + reason + ").", { cause });
    this.name = "BrainNetworkError";
    this.notSent = !receivedHeaders && codes.every(code => beforeConnection.has(code));
  }
}

function networkFailure(error) {
  return error?.name === "TimeoutError" || error?.name === "AbortError" ||
    (error instanceof TypeError && (error.cause || /fetch failed|terminated/i.test(error.message)));
}

function retryAfter(headers) {
  const header = headers.get("retry-after");
  if (header === null) return 0;
  const seconds = Number(header);
  return Math.max(0, Number.isFinite(seconds) ? seconds : (Date.parse(header) - Date.now()) / 1000) || 0;
}

function apiUrl(path) {
  const url = new URL(path, origin);
  if (url.origin !== origin || url.username || url.password) {
    throw new Error("BRAIN returned an unexpected API destination.");
  }
  return url;
}

function alphaPath(id) {
  if (!/^[a-z\d]+$/i.test(id)) throw new Error("BRAIN Alpha ID is invalid.");
  return `/alphas/${id}`;
}

export class BrainClient {
  #cookie;
  #fetch;
  #wait;

  constructor(fetch = globalThis.fetch, retryWait = wait) {
    this.#fetch = fetch;
    this.#wait = retryWait;
  }

  async #request(method, path, { body, authorization } = {}) {
    const url = apiUrl(path);
    const headers = { Accept: "application/json" };
    if (this.#cookie) headers.Cookie = this.#cookie;
    if (authorization) headers.Authorization = authorization;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response;
    try {
      response = await this.#fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      if (!networkFailure(error)) throw error;
      throw new BrainNetworkError(method, url.pathname, error);
    }
    const retry = retryAfter(response.headers);
    if (method === "POST" && url.pathname === "/authentication" && response.status === 401) {
      if (response.headers.get("www-authenticate")?.toLowerCase().includes("persona")) {
        throw new BrainError("BRAIN yêu cầu xác minh tài khoản trong luồng đăng nhập chính thức.", 401);
      }
      throw new BrainError("BRAIN từ chối đăng nhập API. Kiểm tra quyền API và thông tin đăng nhập.", 401);
    }
    if (!response.ok) {
      let detail = "";
      let data = null;
      if (response.status === 400 && url.pathname === "/simulations") {
        const text = await response.text().catch(() => "");
        detail = text ? ` ${text.slice(0, 500)}` : "";
      } else if (url.pathname.endsWith("/submit")) {
        data = await response.json().catch(() => null);
      } else {
        await response.body?.cancel().catch(() => {});
      }
      throw new BrainError(`${method} ${url.pathname} trả HTTP ${response.status}.${detail}`, response.status, retry, data);
    }
    const cookies = response.headers.getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .filter((value) => /^(?:t|jwt)=.+/.test(value));
    if (cookies.length) this.#cookie = cookies.join("; ");
    let text;
    try { text = await response.text(); }
    catch (error) {
      if (method === "POST" && response.headers.has("location")) text = "";
      else {
        if (!networkFailure(error)) throw error;
        throw new BrainNetworkError(method, url.pathname, error, true);
      }
    }
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (error) {
        // A simulation acceptance can be conveyed entirely by the Location header.
        if (!(method === "POST" && response.headers.has("location"))) {
          throw new Error(`BRAIN trả dữ liệu không phải JSON cho ${url.pathname}.`, { cause: error });
        }
      }
    }
    return { data, headers: response.headers, retry, status: response.status };
  }

  async login(email, password) {
    const authorization = `Basic ${Buffer.from(`${email}:${password}`).toString("base64")}`;
    const { data } = await this.#request("POST", "/authentication", { authorization });
    if (!this.#cookie) throw new Error("BRAIN không cấp cookie phiên API.");
    if (typeof data?.user?.id !== "string" || !data.user.id) throw new Error("BRAIN chưa trả ID tài khoản.");
    return data.user.id;
  }

  async #get(path) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#request("GET", path);
      } catch (error) {
        const retryable = error instanceof BrainNetworkError || error instanceof BrainError
          && (error.status === 429 || error.status >= 500);
        const delay = error.retryAfter || 2 ** (attempt + 1);
        if (!retryable || attempt >= 2 || delay > 60) throw error;
        await this.#wait(delay * 1000);
      }
    }
  }

  async start(candidate) {
    const { headers, data } = await this.#request("POST", "/simulations", {
      body: { type: "REGULAR", settings: candidate.settings, regular: candidate.expression },
    });
    const location = headers.get("location");
    if (location) {
      const url = apiUrl(location);
      if (!/^\/simulations\/[a-z\d_-]+\/?$/i.test(url.pathname)) {
        throw new Error("BRAIN returned an unexpected simulation Location.");
      }
      return { location: url.href, retrySeconds: retryAfter(headers) };
    }
    if (data?.alpha) return { alphaId: data.alpha };
    throw new Error("BRAIN chưa trả mã hoặc đường dẫn mô phỏng.");
  }

  async simulation(location) {
    const { data, retry, status } = await this.#get(location);
    const state = String(data?.status ?? "").toUpperCase();
    if (["ERROR", "FAILED", "CANCELED", "CANCELLED"].includes(state)) {
      return { error: String(data?.message ?? state).slice(0, 500) };
    }
    if (typeof data?.alpha === "string") return { alphaId: data.alpha };
    if (retry || status === 202 || !data || ["PENDING", "RUNNING", "IN_PROGRESS", "QUEUED", "WARNING"].includes(state)) {
      return { retrySeconds: retry || 10 };
    }
    throw new Error("BRAIN chưa cung cấp trạng thái mô phỏng có thể xác định.");
  }

  async alpha(id) {
    return (await this.#get(alphaPath(id))).data;
  }

  async checks(id) {
    const { data, retry } = await this.#get(`${alphaPath(id)}/check`);
    return { data, retrySeconds: retry };
  }

  async pnl(id) {
    const { data, retry } = await this.#get(`${alphaPath(id)}/recordsets/pnl`);
    return { data, retrySeconds: retry };
  }

  async fieldPage(universe, search, offset) {
    const query = new URLSearchParams({ region: "USA", delay: "1", instrumentType: "EQUITY",
      universe, search, offset: String(offset), limit: "50" });
    const { data } = await this.#get(`/data-fields?${query}`);
    if (!Array.isArray(data?.results)) throw new Error("BRAIN chưa trả danh mục trường dữ liệu.");
    return { rows: data.results, more: data.results.length > 0
      && (Boolean(data.next) || offset + data.results.length < data.count) };
  }

  async rename(id, name) {
    await this.#request("PATCH", alphaPath(id), { body: { name } });
  }

  async submit(id) {
    const { status, data, retry } = await this.#request("POST", `${alphaPath(id)}/submit`);
    return { status, data, retrySeconds: retry };
  }

  async submission(id) {
    const { status, data, retry } = await this.#get(`${alphaPath(id)}/submit`);
    return { status, data, retrySeconds: retry };
  }

  async *accountAlphas() {
    let next = "/users/self/alphas?limit=50&offset=0";
    const visited = new Set();
    let offset = 0;
    while (next) {
      const url = apiUrl(next);
      if (url.pathname !== "/users/self/alphas" || visited.has(url.href)) {
        throw new Error("BRAIN returned an invalid page of submitted Alphas.");
      }
      visited.add(url.href);
      const { data } = await this.#get(url);
      if (!Array.isArray(data?.results)) throw new Error("BRAIN chưa trả danh sách Alpha.");
      yield* data.results;
      offset += data.results.length;
      next = data.next ?? (data.results.length && offset < data.count
        ? `/users/self/alphas?limit=50&offset=${offset}` : null);
    }
  }
}
