import { afterEach, beforeEach, expect, test, vi } from "vitest";

const fetchMock = vi.fn<typeof fetch>();
const storage = { removeItem: vi.fn(), getItem: vi.fn(), setItem: vi.fn() };
const session = { session_id: "mock-session-id" };

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("localStorage", storage);
});
afterEach(() => vi.unstubAllGlobals());

function checkRequest(index: number, path: string, marker: string | null, method = "GET") {
  const [url, init] = fetchMock.mock.calls[index];
  expect(url).toBe(`${window.location.origin}/api${path}`);
  expect(init).toMatchObject({ credentials: "same-origin", mode: "same-origin", redirect: "error" });
  expect(init?.method ?? "GET").toBe(method);
  const headers = new Headers(init?.headers);
  expect(headers.get("X-Tuantuan-Session")).toBe(marker);
  expect(headers.has("Authorization")).toBe(false);
}

test("登录验证权限，刷新从 Cookie 恢复，仅删除旧存储键，退出向后端撤销会话", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(session)).mockResolvedValueOnce(Response.json({}));
  await (await import("./api")).login("admin@example.test", "mock");
  checkRequest(0, "/auth/login", "cookie", "POST");
  checkRequest(1, "/admin/me", session.session_id);

  vi.resetModules();
  const { restoreSession, request, logout } = await import("./api");
  fetchMock.mockResolvedValueOnce(Response.json(session)).mockResolvedValueOnce(Response.json({}));
  await expect(restoreSession()).resolves.toBe(true);
  checkRequest(2, "/auth/me", "cookie");
  checkRequest(3, "/admin/me", session.session_id);
  expect(storage.removeItem).toHaveBeenCalledWith("tuantuan-admin-token");
  expect(storage.getItem).not.toHaveBeenCalled();
  expect(storage.setItem).not.toHaveBeenCalled();

  fetchMock.mockResolvedValueOnce(Response.json({ detail: "至少保留一名管理员" }, { status: 409 }));
  await expect(request("/admin/users/1/role", { method: "PATCH" })).rejects.toThrow("至少保留一名管理员");
  checkRequest(4, "/admin/users/1/role", session.session_id, "PATCH");
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await logout();
  checkRequest(5, "/auth/logout", session.session_id, "POST");
  fetchMock.mockResolvedValueOnce(Response.json({}));
  await request("/admin/me");
  checkRequest(6, "/admin/me", null);
});

test("非管理员登录被拒绝并撤销刚签发的会话", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(session))
    .mockResolvedValueOnce(Response.json({ detail: "需要管理员权限" }, { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const { login } = await import("./api");
  await expect(login("user@example.test", "mock")).rejects.toThrow("需要管理员权限");
  checkRequest(2, "/auth/logout", session.session_id, "POST");
});

test("无有效 Cookie 时恢复为未登录，普通用户的已有会话不会被撤销", async () => {
  const { restoreSession } = await import("./api");
  fetchMock.mockResolvedValueOnce(Response.json({}, { status: 401 }));
  await expect(restoreSession()).resolves.toBe(false);
  fetchMock.mockResolvedValueOnce(Response.json(session))
    .mockResolvedValueOnce(Response.json({ detail: "需要管理员权限" }, { status: 403 }));
  await expect(restoreSession()).rejects.toThrow("需要管理员权限");
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

test("退出失败后可以使用同一会话重试", async () => {
  const { restoreSession, logout } = await import("./api");
  fetchMock.mockResolvedValueOnce(Response.json(session)).mockResolvedValueOnce(Response.json({}));
  await restoreSession();
  fetchMock.mockRejectedValueOnce(new TypeError("网络错误"));
  await expect(logout()).rejects.toThrow("网络错误");
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await logout();
  checkRequest(3, "/auth/logout", session.session_id, "POST");
});

test("跨源请求在调用 fetch 前被拒绝", async () => {
  const { restoreSession, request } = await import("./api");
  fetchMock.mockResolvedValueOnce(Response.json(session)).mockResolvedValueOnce(Response.json({}));
  await restoreSession();
  for (const path of ["https://external.example/admin/me", "//external.example/admin/me"]) {
    await expect(request(path)).rejects.toThrow("管理接口必须同源");
  }
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
