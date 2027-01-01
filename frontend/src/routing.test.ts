// @vitest-environment node
import { describe, expect, it } from "vitest";
import { appRouteHash, initialAppRoute, parseAppHash, routeForSection } from "./routing";

describe("primary route", () => {
  it("opens home after login when no route is specified", () => {
    expect(initialAppRoute("")).toEqual({ section: "dashboard" });
    expect(initialAppRoute("#")).toEqual({ section: "dashboard" });
    expect(parseAppHash("#/home")).toEqual({ section: "dashboard" });
    expect(parseAppHash("#/dashboard")).toEqual({ section: "dashboard" });
    expect(parseAppHash("#/files")).toEqual({ section: "files" });
    expect(parseAppHash("#/resources")).toEqual({ section: "files" });
    expect(parseAppHash("#/resources/files")).toEqual({ section: "files" });
    expect(parseAppHash("#/library")).toEqual({ section: "files" });
    expect(appRouteHash({ section: "dashboard" })).toBe("#/home");
    expect(appRouteHash({ section: "files" })).toBe("#/files");
    expect(routeForSection("dashboard")).toEqual({ section: "dashboard" });
    expect(routeForSection("files")).toEqual({ section: "files" });
  });
});

describe("product destination routes", () => {
  it.each([
    ["images", "#/images"],
    ["video", "#/video"],
    ["skills", "#/skills"]
  ] as const)("keeps %s addressable after refresh", (section, hash) => {
    expect(parseAppHash(hash)).toEqual({ section });
    expect(initialAppRoute(hash)).toEqual({ section });
    expect(routeForSection(section)).toEqual({ section });
    expect(appRouteHash({ section })).toBe(hash);
  });
  it("routes works and legacy #/resources/works alias", () => {
    const works = { section: "works" } as const;
    const linked = { section: "works", work: "a/b & c" } as const;
    expect(parseAppHash("#/works")).toEqual(works);
    expect(parseAppHash("#/resources/works")).toEqual(works);
    expect(routeForSection("works")).toEqual(works);
    expect(appRouteHash(works)).toBe("#/works");
    expect(parseAppHash("#/works?work=a%2Fb+%26+c")).toEqual(linked);
    expect(parseAppHash("#/resources/works?work=a%2Fb+%26+c")).toEqual(linked);
    expect(appRouteHash(linked)).toBe("#/works?work=a%2Fb+%26+c");
  });
  it("keeps old history and project links within their new sections", () => {
    const records = { section: "dashboard", page: "records" } as const;
    const project = { section: "chat", page: "projects", projectId: "a/b & c" } as const;
    const start = { ...project, startProjectChat: true } as const;
    expect(parseAppHash("#/history")).toEqual(records);
    expect(parseAppHash(appRouteHash(records))).toEqual(records);
    expect(parseAppHash("#/projects?id=a%2Fb+%26+c")).toEqual(project);
    expect(parseAppHash(appRouteHash(start))).toEqual(start);
  });
  it("opens a specific video task after refresh", () => {
    const clip = { section: "video", taskId: "clip/1 & 2" } as const;
    expect(appRouteHash(clip)).toBe("#/video?task=clip%2F1+%26+2");
    expect(initialAppRoute(appRouteHash(clip))).toEqual(clip);
    expect(parseAppHash("#/video?task=")).toEqual({ section: "video" });
  });
  it("preserves encoded image record links without changing the old workspace URL", () => {
    const task = { section: "images", taskId: "a/b & c" } as const;
    expect(parseAppHash(appRouteHash(task))).toEqual(task);
    expect(parseAppHash("#/images?task=")).toEqual({ section: "images" });
  });
});

describe("retired product routes", () => {
  it.each([
    "search",
    "workspace",
    "workbench",
    "workbench/jobs/42/evaluation",
    "opportunities",
    "opportunities/jobs/9",
    "interview-prep",
    "interview-records",
    "projects/experience-1/questions/experience-1-contribution",
    "project",
    "project/project-1/interview",
    "knowledge",
    "knowledge/experience-1/experience-1-skill-fastapi",
    "evidence",
    "settings/profile"
  ])("does not recognize #%s", (path) => {
    expect(parseAppHash(`#/${path}`)).toBeNull();
    expect(initialAppRoute(`#/${path}`)).toEqual({ section: "dashboard" });
  });
});

describe("conversation route", () => {
  it("routes legacy settings library links to files", () => {
    expect(parseAppHash("#/chat/library")).toEqual({ section: "files" });
    expect(appRouteHash({ section: "files" })).toBe("#/files");
    expect(parseAppHash("#/settings/library")).toEqual({ section: "files" });
  });
  it("keeps a specific conversation addressable", () => {
    expect(parseAppHash("#/chat/42")).toEqual({ section: "chat", conversationId: 42 });
    expect(appRouteHash({ section: "chat", conversationId: 42 })).toBe("#/chat/42");
  });
});

describe("account settings route", () => {
  it("keeps account settings distinct from the library", () => {
    expect(parseAppHash("#/settings/account")).toEqual({ section: "settings", page: "account" });
    expect(appRouteHash({ section: "settings", page: "account" })).toBe("#/settings/account");
    expect(parseAppHash("#/library?return=workbench")).toEqual({ section: "files" });
  });
});

describe("model settings route", () => {
  it("keeps model settings addressable inside settings", () => {
    expect(parseAppHash("#/settings/model")).toEqual({ section: "settings", page: "model" });
    expect(parseAppHash("#/settings/models")).toEqual({ section: "settings", page: "model" });
    expect(appRouteHash({ section: "settings", page: "model" })).toBe("#/settings/model");
  });

  it.each(["image", "video"] as const)("restores the %s default-model intent when reloading model settings", purpose => {
    const route = { section: "settings", page: "model", purpose } as const;
    expect(appRouteHash(route)).toBe(`#/settings/model?purpose=${purpose}`);
    expect(initialAppRoute(appRouteHash(route))).toEqual(route);
    expect(parseAppHash(`#/settings/models?purpose=${purpose}`)).toEqual(route);
    expect(parseAppHash("#/settings/model?purpose=unknown")).toEqual({ section: "settings", page: "model" });
    expect(parseAppHash("#/settings/appearance?purpose=image")).toEqual({ section: "settings", page: "general" });
  });
});

describe("general settings", () => {
  it("lands on the general section and keeps retired settings links working", () => {
    for (const hash of ["#/settings", "#/settings/overview", "#/settings/general", "#/settings/appearance", "#/settings/personalization"]) {
      expect(parseAppHash(hash)).toEqual({ section: "settings", page: "general" });
    }
    expect(appRouteHash({ section: "settings", page: "general" })).toBe("#/settings");
  });

  it("opens agent run records from the new and the retired agent address", () => {
    expect(parseAppHash("#/settings/runs")).toEqual({ section: "settings", page: "runs" });
    expect(parseAppHash("#/settings/agent")).toEqual({ section: "settings", page: "runs" });
    expect(appRouteHash({ section: "settings", page: "runs" })).toBe("#/settings/runs");
  });
});
