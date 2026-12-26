// @vitest-environment jsdom
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AppProvider } from "../src/app/context";
import { SettingsScreen } from "../src/app/SettingsScreen";
import { siwcError, textClient, type Siwc } from "../src/platform/text";
import { fakePlatform } from "./helpers/platform";
import { tempRoot } from "./helpers/nodeFs";
import type { Platform } from "../src/platform/types";

function setup() {
  const p: Platform = fakePlatform(tempRoot());
  const account = { id:"local-1", email:null, connected:true, sharing:false };
  const s = {activeAccountId:account.id,accounts:[account]};
  const siwc: Siwc = {
    status: async () => s, select: async () => s,
    signIn: vi.fn(async (_, usage) => { account.sharing = usage; return s; }),
    disconnect: async () => ({status:s, remoteRevoked:false}),
    models: vi.fn(async () => [{slug:"mock",displayName:"Mock model"}]),
    generate: vi.fn(async () => "{}"), usage: async () => {},
  };
  p.siwc = siwc;
  return {p,siwc,account};
}
it("requires explicit sharing and model selection in settings, preserves Gemini", async () => {
  const {p,siwc} = setup();
  p.settings.set("geminiModel","my-model");
  expect(textClient(p).transport).toBe(p.gemini);
  render(<AppProvider initialLang="en" platform={p}><SettingsScreen /></AppProvider>);
  await screen.findByText(/Identity only/);
  expect(siwc.signIn).not.toHaveBeenCalled();
  expect(siwc.models).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Text provider"),{target:{value:"chatgpt"}});
  expect(await textClient(p).ready()).toBe(false);
  fireEvent.click(screen.getByText("Enable usage sharing"));
  await screen.findByText("Mock model");
  fireEvent.change(screen.getByLabelText("ChatGPT model"),{target:{value:"mock"}});
  expect(siwc.generate).not.toHaveBeenCalled();
  vi.mocked(siwc.generate).mockResolvedValueOnce("OK");
  fireEvent.click(screen.getByText("Test ChatGPT"));
  await screen.findByText("ChatGPT · OK");
  expect(siwc.generate).toHaveBeenCalledWith({accountId:"local-1",model:"mock",system:"",prompt:"Say exactly: OK"});
  vi.mocked(siwc.generate).mockRejectedValueOnce({step:"responses",status:400,code:"unsupported_parameter",param:"input",requestId:"req_mock",message:"private"});
  fireEvent.click(screen.getByText("Test ChatGPT"));
  const alert = await screen.findByRole("alert");
  await waitFor(() => expect(alert.textContent).toContain("unsupported_parameter · responses · HTTP 400 · request ID req_mock · param input"));
  expect(alert.textContent).not.toContain("private");
  const c = textClient(p);
  expect(await c.ready()).toBe(true);
  expect(c.mismatch({model:"mock"})).toBe(true);
  expect(c.mismatch({provider:"chatgpt",model:"mock"})).toBe(false);
  const request = {model:"mock",system:"test",prompt:"test",schema:{}};
  await c.transport.generate({...request,temperature:0.4});
  expect(siwc.generate).toHaveBeenCalledWith({...request,accountId:"local-1"});
  fireEvent.change(screen.getByLabelText("Text provider"),{target:{value:"gemini"}});
  await waitFor(() => expect(textClient(p).model).toBe("my-model"));
});
it("fails closed on revoked sharing, cancellation and backend failure", async () => {
  const {p,siwc,account} = setup();
  const fallback = vi.spyOn(p.gemini,"generate");
  p.settings.set("textProvider","chatgpt");
  p.settings.set("siwcModel","mock");
  p.settings.set("siwcAccount",account.id);
  const req = {model:"mock",system:"test",prompt:"test",schema:{}};
  await expect(textClient(p).transport.generate(req)).rejects.toThrow("ChatGPT");
  account.sharing = true;
  await expect(textClient(p,()=>true).transport.generate(req)).rejects.toThrow("cancelled");
  expect(siwc.generate).not.toHaveBeenCalled();
  vi.mocked(siwc.generate).mockRejectedValue({code:"quota",message:"sensitive"});
  await expect(textClient(p).transport.generate(req)).rejects.toThrow("ChatGPT");
  expect(fallback).not.toHaveBeenCalled();
});

it("shows only classified response types for a 200 stream error", () => {
  const failure = {code:"unexpected_content_type", step:"stream", status:200, message:"private"};
  expect(siwcError({...failure, mime:"text/html"})).toContain("unexpected_content_type · stream · HTTP 200 · MIME text/html");
  expect(siwcError({...failure, mime:"text/html; private"})).not.toContain("private");
});

it("restricts missing MIME diagnostics to safe body categories", () => {
  expect(siwcError({mime:"missing", shape:"json"})).toContain("MIME missing · body json");
  expect(siwcError({mime:"missing", shape:"private"})).not.toContain("private");
});
