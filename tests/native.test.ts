import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { createRequire } from "module";
import { fileURLToPath } from "url";

// The native surfaces: CommonJS with no types, shipped next to main.js.
const { createBackend } = createRequire(import.meta.url)("../native/backend.js");

// Run as the host runs them: a request in, a document out, the host's
// calls faked.
const ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "assets", "native");

function forecast(code: number) {
  return {
    current: { time: "2131-03-03T12:00", temperature_2m: 7.4, apparent_temperature: 4.6, relative_humidity_2m: 81, cloud_cover: 100, wind_speed_10m: 12.3, weather_code: code, is_day: 1 },
    daily: {
      time: ["2131-03-03", "2131-03-04", "2131-03-05", "2131-03-06"],
      weather_code: [61, 3, 0, 95],
      temperature_2m_min: [3.1, 2.2, -0.6, 5],
      temperature_2m_max: [8.9, 9.4, 11.5, 13],
      sunrise: ["2131-03-03T07:28", "2131-03-04T07:26", "2131-03-05T07:24", "2131-03-06T07:22"],
      sunset: ["2131-03-03T18:34", "2131-03-04T18:36", "2131-03-05T18:37", "2131-03-06T18:39"],
    },
  };
}
const CITIES = { results: [{ name: "Springfield", admin1: "Illinois", country: "United States", latitude: 39.80172, longitude: -89.64371 }] };

type Slot = "home.section" | "settings.user.appearance" | "admin.plugin.config";
const request = (slot: Slot, extra: Record<string, unknown> = {}) => ({ slot, schema_version: 1, surface: "tv", locale: "en", context: { media_id: "", library_id: "" }, viewer: "grant-1", ...extra });
const act = (slot: Slot, name: string, params: Record<string, string> = {}, extra: Record<string, unknown> = {}) => request(slot, { action: { name, params }, ...extra });

// The prefs a grant reaches are the web module's: stored here as
// "<grant>/<key>", with the keys of src/settings/ResidenceStore.ts.
function host(code = 0) {
  const config = new Map<string, string>([["city", "Paris"], ["lat", "48.85341"], ["lon", "2.3488"], ["units", "celsius"]]);
  const prefs = new Map<string, string>();
  const fetched: string[] = [];
  const backend = createBackend({
    getConfig: async (key: string) => config.get(key) ?? "",
    setConfig: async (key: string, value: string) => void config.set(key, value),
    getData: async (key: string, viewer: string) => prefs.get(`${viewer}/${key}`) ?? "",
    setData: async (key: string, viewer: string, value: string) => void prefs.set(`${viewer}/${key}`, value),
    deleteData: async (key: string, viewer: string) => void prefs.delete(`${viewer}/${key}`),
    fetchJson: async (url: string) => {
      fetched.push(url);
      return url.includes("geocoding-api") ? CITIES : forecast(code);
    },
    now: () => Date.UTC(2131, 2, 3, 12),
    sunPhoto: () => ({ src: "sun-photo.jpg", rev: "bundled" }),
    log: () => undefined,
  });
  const ask = (event: "sdui.render" | "sdui.action", req: unknown) => backend.answer(event, req);
  return { ask, config, prefs, fetched };
}

describe("the native surfaces", () => {
  it("draws the banner from the city the web module saved for the profile", async () => {
    const h = host();
    h.prefs.set("grant-1/residence.city", "Springfield");
    h.prefs.set("grant-1/residence.lat", "39.80172");
    h.prefs.set("grant-1/residence.lon", "-89.64371");
    h.prefs.set("grant-1/residence.units", "fahrenheit");
    const doc = JSON.stringify(await h.ask("sdui.render", request("home.section")));
    expect(doc).toContain("SPRINGFIELD");
    const last = h.fetched[h.fetched.length - 1];
    expect(last).toContain("latitude=39.80172&longitude=-89.64371");
    expect(last).toContain("temperature_unit=fahrenheit");
  });

  it("falls back to the server's city for a profile without one", async () => {
    const h = host();
    expect(JSON.stringify(await h.ask("sdui.render", request("home.section")))).toContain("PARIS");
  });

  it("keeps a profile's pick in the prefs the web module reads", async () => {
    const h = host();
    await h.ask("sdui.action", act("settings.user.appearance", "city", { name: "Springfield", admin1: "Illinois", country: "United States", lat: "39.80172", lon: "-89.64371" }));
    await h.ask("sdui.action", act("settings.user.appearance", "units", { value: "fahrenheit" }));
    expect(Object.fromEntries([...h.prefs].filter(([k]) => k.includes("residence.")))).toEqual({
      "grant-1/residence.city": "Springfield",
      "grant-1/residence.region": "Illinois",
      "grant-1/residence.country": "United States",
      "grant-1/residence.lat": "39.80172",
      "grant-1/residence.lon": "-89.64371",
      "grant-1/residence.units": "fahrenheit",
    });
    expect(h.config.get("city")).toBe("Paris");
  });

  it("keeps nothing without a grant on the viewer's prefs", async () => {
    const h = host();
    await h.ask("sdui.action", act("settings.user.appearance", "units", { value: "fahrenheit" }, { viewer: undefined }));
    expect(h.prefs.size).toBe(0);
  });

  it("writes the server default, region and country included, from the administration only", async () => {
    const h = host();
    await h.ask("sdui.action", act("admin.plugin.config", "city", { name: "Springfield", admin1: "Illinois", country: "United States", lat: "39.80172", lon: "-89.64371" }));
    expect([h.config.get("city"), h.config.get("region"), h.config.get("country"), h.config.get("lat")]).toEqual(["Springfield", "Illinois", "United States", "39.80172"]);
    expect(h.prefs.size).toBe(0);
  });

  it("finds a city, and shows the results again on the next render, without knowing who is looking", async () => {
    const h = host();
    const req = { user: undefined };
    const answered = JSON.stringify(await h.ask("sdui.action", act("settings.user.appearance", "search", { q: "Springfield" }, req)));
    expect(answered).toContain("Illinois");
    // Kept in the viewer's own prefs, through the grant.
    expect([...h.prefs.keys()]).toEqual(["grant-1/search.profile"]);
    expect(JSON.stringify(await h.ask("sdui.render", request("settings.user.appearance", req)))).toContain("Illinois");
    // Another viewer, another grant: nothing of the first one's search.
    expect(JSON.stringify(await h.ask("sdui.render", request("settings.user.appearance", { ...req, viewer: "grant-2" })))).not.toContain("Illinois");
  });

  it("answers a search even without a grant to keep it in", async () => {
    const h = host();
    const answered = JSON.stringify(await h.ask("sdui.action", act("settings.user.appearance", "search", { q: "Springfield" }, { viewer: undefined })));
    expect(answered).toContain("Illinois");
    expect(h.prefs.size).toBe(0);
  });

  it("forgets the search once a city is picked", async () => {
    const h = host();
    await h.ask("sdui.action", act("settings.user.appearance", "search", { q: "Springfield" }));
    await h.ask("sdui.action", act("settings.user.appearance", "city", { name: "Springfield", admin1: "Illinois", country: "United States", lat: "39.80172", lon: "-89.64371" }));
    expect(h.prefs.has("grant-1/search.profile")).toBe(false);
  });

  it("removes a search left unfinished once it has lapsed", async () => {
    const h = host();
    const old = { at: Date.UTC(2131, 2, 3, 11, 50), search: { query: "Springfield", results: [], failed: false } };
    h.prefs.set("grant-1/search.profile", JSON.stringify(old));
    expect(JSON.stringify(await h.ask("sdui.render", request("settings.user.appearance")))).not.toContain("Springfield\"");
    expect(h.prefs.has("grant-1/search.profile")).toBe(false);
  });

  it("names only pictures the build puts under dist/", async () => {
    for (const code of [0, 3, 45, 63, 73, 95]) {
      const doc = JSON.stringify(await host(code).ask("sdui.render", request("home.section")));
      const files = (doc.match(/"(?:src|poster)":"[^"]+"/g) ?? []).map((m) => m.split('":"')[1].slice(0, -1));
      expect(files.length).toBeGreaterThan(0);
      for (const f of files) expect(fs.existsSync(path.join(ASSETS, f)), f).toBe(true);
    }
  });
});
