import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "./auth";
import { footfiveApi, pb } from "./pocketbase";

// Real PocketBase client and storage; only the network is faked.
const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, "");
const jwt = (id: string) => `${b64({ alg: "HS256" })}.${b64({ id, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
const record = { id: "u1", email: "u1@t.local", role: "user", collectionId: "c", collectionName: "users" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let alive: string; // the one token the server accepts
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes("/auth/login")) return reply(401, { message: "Invalid credentials." });
  if (new Headers(init?.headers).get("Authorization") !== alive) return reply(401, { message: "The request requires valid record authorization token." });
  return reply(200, url.includes("auth-refresh") ? { token: alive, record } : record);
});

function Probe() {
  const { user, loading } = useAuth();
  return <div>{loading ? "loading" : user ? user.email : "anon"}</div>;
}
const signedIn = async () => {
  render(<AuthProvider><Probe /></AuthProvider>);
  await screen.findByText("u1@t.local");
};

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  localStorage.clear();
  alive = jwt("u1");
  pb.authStore.save(alive, record as never);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("keeps its session when another PocketBase app on the same origin signs in or out", async () => {
  await signedIn();
  for (const value of [JSON.stringify({ token: jwt("other"), record: { ...record, id: "other", email: "other@t.local" } }), null]) {
    if (value) localStorage.setItem("pocketbase_auth", value);
    else localStorage.removeItem("pocketbase_auth");
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key: "pocketbase_auth", newValue: value })));
    expect(pb.authStore.token).toBe(alive);
    expect(screen.getByText("u1@t.local")).toBeTruthy();
  }
});

it("signs out when the server refuses the token during ordinary polling", async () => {
  await signedIn();
  alive = "revoked";
  await act(async () => void (await footfiveApi.live().catch(() => {})));
  expect(screen.getByText("anon")).toBeTruthy();
  expect(pb.authStore.token).toBe("");
});

it("signs out when the stored session has gone missing", async () => {
  await signedIn();
  localStorage.clear();
  await act(async () => void (await footfiveApi.live().catch(() => {})));
  expect(screen.getByText("anon")).toBeTruthy();
});

it("ignores a refusal that belongs to an older token", async () => {
  await signedIn();
  const old = alive;
  alive = jwt("u1-again");
  const late = footfiveApi.live().catch(() => {}); // sent with the old token
  pb.authStore.save(alive, record as never);
  await act(async () => void (await late));
  expect(alive).not.toBe(old);
  expect(pb.authStore.token).toBe(alive);
});

it("a mistyped login does not end a working session", async () => {
  await signedIn();
  await act(async () => void (await footfiveApi.loginIdentity("someone", "wrong").catch(() => {})));
  expect(pb.authStore.token).toBe(alive);
});
